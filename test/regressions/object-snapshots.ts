import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import type { DebugAnswer } from '../../src/game-debugger.js';
import { GameDebugger } from '../../src/game-debugger.js';
import { DebuggerStream, framedCommand } from '../../src/godot-variant.js';
import {
  countSnapshot,
  diffAnswer,
  isSnapshotCounts,
  SNAPSHOT_SLICE_BYTES,
  SnapshotStore,
  SPAWNING_START,
  snapshotAnswer,
} from '../../src/object-snapshot.js';
import { spawnHidden } from '../../src/spawn.js';
import { asArray, get } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/** [param value] in Godot's binary Variant format, for the values a stand-in snapshot holds. */
function encodedSnapshotValue(value: unknown): Buffer {
  const word = (number: number): Buffer => {
    const out = Buffer.alloc(4);
    out.writeUInt32LE(number);
    return out;
  };
  if (typeof value === 'number') {
    const out = Buffer.alloc(4);
    out.writeInt32LE(value);
    return Buffer.concat([word(2), out]);
  }
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([word(4), word(bytes.length), bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4)]);
  }
  if (Array.isArray(value)) {
    return Buffer.concat([word(28), word(value.length), ...value.map((one) => encodedSnapshotValue(one))]);
  }
  assert.ok(isRecord(value), 'a stand-in snapshot holds numbers, strings, lists and records');
  if (typeof value['objectId'] === 'bigint') {
    // An object as the debugger sends one, as its id.
    const id = Buffer.alloc(8);
    id.writeBigUInt64LE(value['objectId']);
    return Buffer.concat([word(24 | (1 << 16)), id]);
  }
  const entries = Object.entries(value);
  return Buffer.concat([
    word(27),
    word(entries.length),
    ...entries.flatMap(([key, one]) => [encodedSnapshotValue(key), encodedSnapshotValue(one)]),
  ]);
}

/**
 * A snapshot as the engine's collector deflates it: a header, then each object's id, engine class,
 * properties and the extra the collector adds. Each object holds a random text, so the snapshot
 * does not deflate below the size [param count] objects make.
 */
function standInSnapshot(count: number, script: string, kind: 'ref_count' | 'node_name'): Buffer {
  const all: unknown[] = [{ mem_usage: 1234 }];
  for (let at = 0; at < count; at += 1) {
    all.push(
      at + 1,
      kind === 'ref_count' ? 'Resource' : 'Node',
      [
        ['script', 24, 17, 'Script', 6, script],
        ['label', 4, 0, '', 6, randomUUID()],
      ],
      { [kind]: 1 },
    );
  }
  return deflateSync(encodedSnapshotValue(all));
}

/**
 * An object whose script has no file, as an inner class's has none, is counted under its native
 * class, and the answers of every snapshot holding such objects say how many.
 */
export function testAnInnerClassIsCountedUnderItsNativeClass(): void {
  const snapshotOf = (inner: number): Buffer => {
    const all: unknown[] = [
      { mem_usage: 1 },
      1,
      'Node',
      [['script', 24, 17, 'Script', 6, 'res://main.gd']],
      { node_name: 'Main' },
    ];
    for (let at = 0; at < inner; at += 1) {
      all.push(
        at + 2,
        'RefCounted',
        [['script', 24, 17, 'Script', 6, { objectId: 0x8000_0000_0000_0042n }]],
        {
          ref_count: 1,
        },
      );
    }
    return deflateSync(encodedSnapshotValue(all));
  };
  const store = new SnapshotStore();
  const none = store.keep('run', 1, countSnapshot(snapshotOf(0)), '');
  const two = store.keep('run', 1, countSnapshot(snapshotOf(2)), '');
  assert.equal(snapshotAnswer(none)['note'], undefined, 'a snapshot with none says nothing of them');
  const answered = snapshotAnswer(two);
  assert.deepEqual(answered['classes'], [
    { class: 'RefCounted', kind: 'RefCounted', count: 2 },
    { class: 'res://main.gd', kind: 'Node', count: 1, engineClass: 'Node' },
  ]);
  assert.equal(
    answered['note'],
    "2 objects have a script with no file, such as an inner class's, which the game names only by an id, so they are counted under their native class.",
  );
  assert.equal(
    diffAnswer(none, two)['note'],
    "Objects of s1 (0) and of s2 (2) have a script with no file, such as an inner class's, which the game names only by an id, so they are counted under their native class.",
  );
}

/**
 * A stand-in game dialled into a new keeper, returned once the keeper has taken the connection. The
 * game's own `connect` comes as the handshake ends, which can be before the keeper's accept has run.
 * [param beforeDialling] asks the keeper whatever it is asked with no game yet. `taken` settles once
 * the keeper has taken the next message of that name, as an observer is told only after it has.
 */
async function aStandInGame(
  beforeDialling: (peer: GameDebugger) => Promise<void> = () => Promise.resolve(),
): Promise<{ peer: GameDebugger; game: Socket; taken: (message: string) => Promise<void> }> {
  let accept = (): void => undefined;
  const accepted = new Promise<void>((settle) => {
    accept = settle;
  });
  const waiting = new Map<string, () => void>();
  const peer = await GameDebugger.open(
    [],
    [
      {
        connected: () => {
          accept();
        },
        message: (received) => {
          if ('message' in received) {
            waiting.get(received.message)?.();
            waiting.delete(received.message);
          }
        },
      },
    ],
  );
  await beforeDialling(peer);
  const game = createConnection({ host: '127.0.0.1', port: peer.port });
  await accepted;
  const taken = (message: string): Promise<void> =>
    new Promise((settle) => {
      waiting.set(message, settle);
    });
  return { peer, game, taken };
}

/**
 * Two snapshots asked for together each get their own, and a snapshot that takes several slices
 * comes back whole.
 *
 * The game answers every snapshot message with the id it was asked for, and nothing else tells two
 * apart. So the stand-in game answers the second request first, and slices them in turns.
 */
export async function testObjectSnapshotsAskedTogetherGetTheirOwnAnswers(): Promise<void> {
  const big = standInSnapshot(5000, 'res://item.gd', 'ref_count');
  const small = standInSnapshot(3, 'res://mob.gd', 'node_name');
  assert.ok(big.length > 2 * SNAPSHOT_SLICE_BYTES, `the big one takes several slices: ${big.length}`);
  const { peer, game } = await aStandInGame();
  try {
    const stream = new DebuggerStream();
    const asked: number[] = [];
    const held = new Map<number, Buffer>();
    const prepare = (id: number): void => {
      asked.push(id);
      held.set(id, asked.length === 1 ? big : small);
      for (const one of asked.length === 2 ? asked.toReversed() : []) {
        game.write(framedCommand('snapshot:snapshot_prepared', [one, held.get(one)?.length ?? 0]));
      }
    };
    const answer = (message: string, [id = 0, begin = 0, end = 0]: number[]): void => {
      if (message === 'snapshot:request_prepare_snapshot') {
        prepare(id);
      } else if (message === 'snapshot:request_snapshot_chunk') {
        const part = [...(held.get(id) ?? Buffer.alloc(0)).subarray(begin, end)];
        game.write(framedCommand('snapshot:snapshot_chunk', [id, part]));
      }
    };
    game.on('data', (chunk: Buffer) => {
      for (const received of stream.push(chunk)) {
        if ('message' in received) {
          answer(received.message, received.data.map(Number));
        }
      }
    });
    const [first, second] = await Promise.all([peer.ask({ op: 'snapshot' }), peer.ask({ op: 'snapshot' })]);
    assert.deepEqual(
      [first, second],
      [
        {
          classes: [{ engineClass: 'Resource', script: 'res://item.gd', kind: 'RefCounted', count: 5000 }],
          bytes: big.length,
          unnamed: 0,
          memoryBytes: 1234,
        },
        {
          classes: [{ engineClass: 'Node', script: 'res://mob.gd', kind: 'Node', count: 3 }],
          bytes: small.length,
          unnamed: 0,
          memoryBytes: 1234,
        },
      ],
      'each request reads the snapshot asked for under its own id, whole',
    );
  } finally {
    game.destroy();
    peer.close();
  }
}

/**
 * Each reason the keeper gives for no snapshot comes with its own fix. A game that never connected,
 * or that exited part way through sending, is started again. Neither is told to change its engine,
 * which a game that had begun to send plainly has the snapshot in.
 */
export async function testEachSnapshotRefusalNamesItsOwnFix(): Promise<void> {
  const { peer, game } = await aStandInGame(async (keeper) => {
    const unconnected = await keeper.ask({ op: 'snapshot' });
    assert.match(String(unconnected['refused']), /^The game never connected to its debugger/);
    assert.equal(unconnected['next'], SPAWNING_START);
  });
  try {
    const stream = new DebuggerStream();
    game.on('data', (chunk: Buffer) => {
      for (const received of stream.push(chunk)) {
        if ('message' in received && received.message === 'snapshot:request_prepare_snapshot') {
          game.end(framedCommand('snapshot:snapshot_prepared', [Number(received.data[0]), 1000]));
        }
      }
    });
    const exited = await peer.ask({ op: 'snapshot' });
    assert.deepEqual(exited, {
      refused: 'The game stopped sending its snapshot after 0 of 1000 bytes, as it exited.',
      next: SPAWNING_START,
    });
  } finally {
    peer.close();
  }
}

/**
 * Why a game gave no snapshot is told from what it answered, in the order it answers.
 * - A game that answers the inspection asked right after the request, then sends its next frame
 *   with no answer to the request, has an engine without the snapshot, since the engine drops a
 *   message for a capture it lacks. That is known at that frame.
 * - One whose main thread stops at a breakpoint after that answer is told to let it go on first,
 *   since a break inside a prepare reads the same.
 * - One that has sent no frame since it connected is refused at the answer, saying a snapshot
 *   still being prepared reads the same and naming the call that sends frames.
 * - One whose frames stop after that answer is refused at the end of the wait, saying so, and
 *   naming that call as what to try if the game turned its profiler off.
 * - A game that answers neither while its frames go on has no debug features at all.
 * - A game that sends nothing more was busy. The frames it had sent before it read the request,
 *   which arrive together as the request goes out, do not count as frames past it.
 */
export async function testASnapshotTellsAnEngineWithoutItFromABusyGame(): Promise<void> {
  type Game = 'inspects' | 'breaks' | 'silent' | 'stops' | 'frames' | 'busy';
  const answerOf = async (kind: Game): Promise<{ answer: DebugAnswer; ms: number }> => {
    const { peer, game } = await aStandInGame();
    const frame = (): boolean => game.write(framedCommand('performance:profile_frame', [[1, 2, 3]]));
    let asked = false;
    // What each game without the snapshot sends after its answer to the inspection.
    const afterInspection: Partial<Record<Game, () => unknown>> = {
      inspects: frame,
      breaks: () => game.write(framedCommand('debug_enter', [true, 'Breakpoint', true])),
      silent: () => undefined,
      stops: () => undefined,
    };
    const reply = (message: string): void => {
      asked ||= message === 'snapshot:request_prepare_snapshot';
      const after = afterInspection[kind];
      if (after !== undefined && message === 'scene:inspect_object') {
        game.write(framedCommand('scene:inspect_object', []));
        after();
      }
      // What was sent before the request was read, still on its way as the request goes out.
      if (kind === 'busy' && message === 'snapshot:request_prepare_snapshot') {
        for (let sent = 0; sent < 5; sent += 1) {
          frame();
        }
      }
    };
    const stream = new DebuggerStream();
    game.on('data', (chunk: Buffer) => {
      for (const received of stream.push(chunk)) {
        if ('message' in received) {
          reply(received.message);
        }
      }
    });
    const ticking = setInterval(() => (kind === 'frames' || (kind === 'stops' && !asked)) && frame(), 200);
    try {
      if (kind === 'silent') {
        await delay(3500);
      }
      const began = Date.now();
      const answer = await peer.ask({ op: 'snapshot' });
      return { answer, ms: Date.now() - began };
    } finally {
      clearInterval(ticking);
      game.destroy();
      peer.close();
    }
  };
  const [inspected, breaks, silent, stops, frames, busy] = await Promise.all([
    answerOf('inspects'),
    answerOf('breaks'),
    answerOf('silent'),
    answerOf('stops'),
    answerOf('frames'),
    answerOf('busy'),
  ]);
  const noSnapshot =
    'The game answered a question asked after the snapshot request and not the request, so its engine has no snapshot. Only an engine built with debug features has it, as the editor and the debug export templates are.';
  const debugEngine =
    'editor_run start with godot naming an editor build or a debug export template runs a game that has the snapshot';
  assert.deepEqual(inspected.answer, { refused: noSnapshot, next: debugEngine });
  assert.deepEqual(breaks.answer, {
    refused:
      "The game's main thread stopped at a breakpoint as it was asked for the snapshot, and a held main thread finishes no snapshot until it goes on.",
    next: 'debug_control resume lets the held thread go, then debug_objects snapshot asks again',
  });
  assert.deepEqual(silent.answer, {
    refused: `${noSnapshot} It has sent no performance frame since its debugger connected either, so a snapshot still being prepared cannot be told apart from a missing one.`,
    next: 'EngineDebugger.profiler_enable("performance", true) in the game sends its performance frames again, then debug_objects snapshot asks again',
  });
  for (const [name, known] of Object.entries({ inspected, breaks, silent })) {
    assert.ok(known.ms < 2000, `${name} is known from the order, not the wait: ${known.ms} ms`);
  }
  assert.deepEqual(stops.answer, {
    refused: `${noSnapshot} It sent no frame in the 20 s after that answer either, which a game still preparing a snapshot that large does too.`,
    next: 'debug_objects snapshot asks again, after EngineDebugger.profiler_enable("performance", true) in the game if it turned its performance profiler off',
  });
  assert.match(
    String(frames.answer['refused']),
    /^The game answered neither the snapshot request nor the inspection asked after it within 20 s, while its frames went on/,
  );
  assert.match(String(frames.answer['next']), /godot naming an editor build or a debug export template/);
  assert.deepEqual(busy.answer, {
    refused:
      'The game answered no object snapshot within 20 s, and the frames a running game sends each second stopped meanwhile, so it was busy.',
    next: 'debug_objects snapshot asks again, which the game answers once its frames go on',
  });
}

/**
 * A running game can answer the inspection asked after a snapshot request while it still prepares
 * the snapshot: reading its objects runs their script, and every 2048 lines of script the engine
 * reads and answers the messages waiting. Its snapshot is taken all the same:
 * - also when it was asked while a continue was on its way, and the game left its break before
 *   reading the request;
 * - also after a hold of over three seconds, with no frame sent until the one the game sends as it
 *   goes on, just before it reads the request;
 * - also from a game whose frames come more than three seconds apart, which prepares for a while
 *   after its answer.
 * A main thread held at a breakpoint reads nothing during a prepare, so there an inspection
 * answered with no snapshot before it is refused at once, with no frame to wait for.
 */
export async function testASnapshotPreparedAfterItsInspectionIsTaken(): Promise<void> {
  const prepared = standInSnapshot(3, 'res://mob.gd', 'node_name');
  type Game = 'running' | 'held' | 'continued' | 'continuedLate' | 'slow';
  const frame = framedCommand('performance:profile_frame', [[1, 2, 3]]);
  const answerOf = async (kind: Game): Promise<{ answer: DebugAnswer; ms: number }> => {
    const { peer, game, taken } = await aStandInGame();
    const held = kind === 'held';
    const goesOn = kind === 'continued' || kind === 'continuedLate';
    let id = 0;
    let continued = (): void => undefined;
    const toldToGoOn = new Promise<void>((settle) => {
      continued = settle;
    });
    const sizeAndFrame = (): Uint8Array[] => [
      framedCommand('snapshot:snapshot_prepared', [id, prepared.length]),
      frame,
    ];
    const replies: Record<string, (data: number[]) => void> = {
      continue: () => {
        continued();
      },
      'snapshot:request_prepare_snapshot': ([asked = 0]) => {
        id = asked;
        // Its break was left as the continue came, and that news reaches the keeper only now, with
        // the frame its main loop sends before it reads the request.
        if (goesOn) {
          game.write(
            Buffer.concat([framedCommand('debug_exit', []), ...(kind === 'continuedLate' ? [frame] : [])]),
          );
        }
      },
      'scene:inspect_object': () => {
        const after = held || kind === 'slow' ? [] : sizeAndFrame();
        game.write(Buffer.concat([framedCommand('scene:inspect_object', []), ...after]));
        if (kind === 'slow') {
          setTimeout(() => game.write(Buffer.concat(sizeAndFrame())), 500);
        }
      },
      'snapshot:request_snapshot_chunk': ([asked = 0, begin = 0, end = 0]) => {
        game.write(framedCommand('snapshot:snapshot_chunk', [asked, [...prepared.subarray(begin, end)]]));
      },
    };
    const stream = new DebuggerStream();
    game.on('data', (chunk: Buffer) => {
      for (const received of stream.push(chunk)) {
        if ('message' in received) {
          replies[received.message]?.(received.data.map(Number));
        }
      }
    });
    try {
      if (held || goesOn) {
        const entered = taken('debug_enter');
        game.write(framedCommand('debug_enter', [true, 'Breakpoint', true]));
        await entered;
      }
      if (kind === 'slow') {
        game.write(frame);
      }
      // Past the three seconds in which a game with its profiler on sends a frame.
      await delay({ slow: 3500, continuedLate: 3500 }[kind as string] ?? 0);
      const going = goesOn ? peer.ask({ op: 'resume', how: 'continue' }) : undefined;
      if (going !== undefined) {
        await toldToGoOn;
      }
      const began = Date.now();
      const answer = await peer.ask({ op: 'snapshot' });
      const ms = Date.now() - began;
      assert.deepEqual(await going, going === undefined ? undefined : { continued: true }, kind);
      return { answer, ms };
    } finally {
      game.destroy();
      peer.close();
    }
  };
  const [running, held, continued, continuedLate, slow] = await Promise.all([
    answerOf('running'),
    answerOf('held'),
    answerOf('continued'),
    answerOf('continuedLate'),
    answerOf('slow'),
  ]);
  const counts = {
    classes: [{ engineClass: 'Node', script: 'res://mob.gd', kind: 'Node', count: 3 }],
    bytes: prepared.length,
    unnamed: 0,
    memoryBytes: 1234,
  };
  assert.deepEqual(running.answer, counts, 'the snapshot prepared after its inspection is taken');
  assert.deepEqual(continued.answer, counts, 'a snapshot asked as a continue goes out is taken');
  assert.deepEqual(continuedLate.answer, counts, 'a snapshot asked as a long hold ends is taken');
  assert.deepEqual(slow.answer, counts, 'a snapshot of a game with seconds between frames is taken');
  assert.deepEqual(held.answer, {
    refused:
      'The game answered a question asked after the snapshot request and not the request, so its engine has no snapshot. Only an engine built with debug features has it, as the editor and the debug export templates are.',
    next: 'editor_run start with godot naming an editor build or a debug export template runs a game that has the snapshot',
  });
  assert.ok(held.ms < 2000, `a held main thread is known from the order: ${held.ms} ms`);
}

/**
 * A pause asked beside a snapshot of a running game stops it inside the prepare, after it answered
 * the inspection. The snapshot is refused for the break, with the resume that lets the prepare
 * finish, and the pause still gets the break it asked for.
 */
export async function testAPauseAskedBesideASnapshotGetsItsBreak(): Promise<void> {
  const { peer, game } = await aStandInGame();
  const replies: Record<string, () => void> = {
    'scene:inspect_object': () => game.write(framedCommand('scene:inspect_object', [])),
    break: () => game.write(framedCommand('debug_enter', [true, '', true])),
    get_stack_dump: () => game.write(framedCommand('stack_dump', [1, 'res://main.gd', 8, '@tally_getter'])),
  };
  const stream = new DebuggerStream();
  game.on('data', (chunk: Buffer) => {
    for (const received of stream.push(chunk)) {
      if ('message' in received) {
        replies[received.message]?.();
      }
    }
  });
  try {
    const [snapshot, pause] = await Promise.all([peer.ask({ op: 'snapshot' }), peer.ask({ op: 'pause' })]);
    assert.deepEqual(snapshot, {
      refused:
        "The game's main thread stopped at a breakpoint as it was asked for the snapshot, and a held main thread finishes no snapshot until it goes on.",
      next: 'debug_control resume lets the held thread go, then debug_objects snapshot asks again',
    });
    assert.equal(pause['paused'], true, JSON.stringify(pause));
  } finally {
    game.destroy();
    peer.close();
  }
}

/** The thread a stand-in game holds at a breakpoint. */
const HELD_WORKER = 5;

/**
 * A stand-in game with thread [constant HELD_WORKER] held at a breakpoint. Each message the keeper
 * sends goes to [param reply] with the thread it was addressed to, and is tallied by name.
 */
async function aGameWithAHeldWorker(
  reply: (message: string, data: number[], thread: number) => void,
): Promise<{ peer: GameDebugger; game: Socket; got: Map<string, number> }> {
  const { peer, game, taken } = await aStandInGame();
  const got = new Map<string, number>();
  const stream = new DebuggerStream();
  game.on('data', (chunk: Buffer) => {
    for (const received of stream.push(chunk)) {
      if ('message' in received) {
        got.set(received.message, (got.get(received.message) ?? 0) + 1);
        reply(received.message, received.data.map(Number), received.thread);
      }
    }
  });
  const entered = taken('debug_enter');
  game.write(framedCommand('debug_enter', [true, 'Breakpoint', true, HELD_WORKER], HELD_WORKER));
  await entered;
  return { peer, game, got };
}

/**
 * A snapshot asked while a worker is held is asked once, even when the answer to it, the answer to
 * the inspection after it and the worker leaving its break all arrive in one read. A request sent
 * twice is answered twice, and the spare answers make the next snapshot read as refused.
 */
export async function testASnapshotAskedOnceAsAHeldWorkerLeaves(): Promise<void> {
  const taken = standInSnapshot(3, 'res://mob.gd', 'node_name');
  const prepared: number[] = [];
  const { peer, game, got } = await aGameWithAHeldWorker((message, [id = 0, begin = 0, end = 0], thread) => {
    if (message === 'snapshot:request_prepare_snapshot') {
      prepared.push(id);
      if (prepared.length > 1) {
        game.write(framedCommand('snapshot:snapshot_prepared', [id, taken.length], thread));
      }
    } else if (message === 'scene:inspect_object' && got.get(message) === 1) {
      game.write(
        Buffer.concat([
          framedCommand('snapshot:snapshot_prepared', [prepared[0] ?? 0, taken.length], thread),
          framedCommand('scene:inspect_object', [], thread),
          framedCommand('debug_exit', [], HELD_WORKER),
        ]),
      );
    } else if (message === 'scene:inspect_object') {
      game.write(framedCommand('scene:inspect_object', [], thread));
    } else if (message === 'snapshot:request_snapshot_chunk') {
      game.write(framedCommand('snapshot:snapshot_chunk', [id, [...taken.subarray(begin, end)]], thread));
    }
  });
  try {
    const counts = {
      classes: [{ engineClass: 'Node', script: 'res://mob.gd', kind: 'Node', count: 3 }],
      bytes: taken.length,
      unnamed: 0,
      memoryBytes: 1234,
    };
    assert.deepEqual(await peer.ask({ op: 'snapshot' }), counts, 'the snapshot is taken');
    assert.deepEqual(await peer.ask({ op: 'snapshot' }), counts, 'the next snapshot is taken too');
    // Whatever the first sent reached the game before the second's answers came back.
    assert.deepEqual(
      [got.get('snapshot:request_prepare_snapshot'), got.get('scene:inspect_object')],
      [2, 2],
      'each snapshot and its inspection are asked once',
    );
  } finally {
    game.destroy();
    peer.close();
  }
}

/**
 * A command is taken once the thread it went to answers the inspection sent after it. Another
 * thread's answer is not that one. A worker that leaves its break drops the inspections it never
 * read, so the next one sent to it after it is held again is its first.
 */
export async function testACommandIsTakenWhenTheThreadItWentToAnswers(): Promise<void> {
  let answerOn: number | null = null;
  const { peer, game } = await aGameWithAHeldWorker((message, _data, thread) => {
    if (message === 'scene:inspect_object' && thread === HELD_WORKER && answerOn !== null) {
      game.write(framedCommand('scene:inspect_object', [], answerOn));
    }
  });
  const breakpoint = { op: 'breakpoint', script: 'res://main.gd', line: 3, set: true } as const;
  try {
    answerOn = 0;
    assert.deepEqual(
      await peer.ask(breakpoint),
      { sent: true, taken: false },
      'the main thread answering is not the worker answering',
    );
    answerOn = null;
    game.write(framedCommand('debug_exit', [], HELD_WORKER));
    game.write(framedCommand('debug_enter', [true, 'Breakpoint', true, HELD_WORKER], HELD_WORKER));
    await delay(200);
    answerOn = HELD_WORKER;
    assert.deepEqual(
      await peer.ask(breakpoint),
      { sent: true, taken: true },
      'what the worker dropped as it left is not owed',
    );
  } finally {
    game.destroy();
    peer.close();
  }
}

/**
 * Two snapshots asked together of an engine without the snapshot, while a worker is held, are both
 * refused as soon as the inspections are answered. The worker leaves its break with what was asked
 * of it unread, which must not leave either waiting the full 20 s.
 */
export async function testSnapshotsOfAnEngineWithoutItAreRefusedWhileAWorkerIsHeld(): Promise<void> {
  let toWorker = 0;
  const { peer, game } = await aGameWithAHeldWorker((message, _data, thread) => {
    if (thread === HELD_WORKER) {
      toWorker += 1;
      if (toWorker === 4) {
        game.write(framedCommand('debug_exit', [], HELD_WORKER));
      }
    } else if (message === 'scene:inspect_object') {
      game.write(framedCommand('scene:inspect_object', [], thread));
      game.write(framedCommand('performance:profile_frame', [[1, 2, 3]]));
    }
  });
  try {
    const began = Date.now();
    const answers = await Promise.all([peer.ask({ op: 'snapshot' }), peer.ask({ op: 'snapshot' })]);
    const ms = Date.now() - began;
    const refused = {
      refused:
        'The game answered a question asked after the snapshot request and not the request, so its engine has no snapshot. Only an engine built with debug features has it, as the editor and the debug export templates are.',
      next: 'editor_run start with godot naming an editor build or a debug export template runs a game that has the snapshot',
    };
    assert.deepEqual(answers, [refused, refused], 'both are refused for the engine');
    assert.ok(ms < 2000, `both are refused at once: ${ms} ms`);
  } finally {
    game.destroy();
    peer.close();
  }
}

/**
 * A main loop waiting on a held worker answers nothing. The refusal names the worker and the resume
 * that lets the main loop go on, since asking again changes nothing while the worker stays held.
 */
export async function testASnapshotStalledByAHeldWorkerNamesTheResume(): Promise<void> {
  const { peer, game } = await aGameWithAHeldWorker(() => undefined);
  try {
    assert.deepEqual(await peer.ask({ op: 'snapshot' }), {
      refused: `The game answered no object snapshot within 20 s, and the frames a running game sends each second stopped meanwhile, so it was busy. Thread ${HELD_WORKER} is held at a breakpoint, and a main loop that waits on it stops too, while the main loop is what answers a snapshot.`,
      next: 'debug_control resume lets the held thread go, then debug_objects snapshot asks again',
    });
  } finally {
    game.destroy();
    peer.close();
  }
}

/**
 * A snapshot asked as soon as a large one is answered is taken too. The game sends a frame each
 * second while the keeper reads and counts the first, and those frames are still unread as the
 * second request goes out. Counted as frames past it, they read as an engine without the snapshot.
 */
export async function testASnapshotRightAfterALargeOneIsTaken(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('snapshot after a large one regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-snapshot-backlog-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Backlog"\nrun/main_scene="res://main.tscn"\n',
  );
  writeFileSync(
    join(project, 'main.gd'),
    'extends Node\n\nvar kept: Array[Resource] = []\n\n\nfunc _ready() -> void:\n' +
      '\tfor at: int in 200000:\n\t\tvar one: Resource = Resource.new()\n\t\tone.resource_name = str(at)\n\t\tkept.append(one)\n',
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  let running = (): void => undefined;
  const ran = new Promise<boolean>((settle) => {
    running = () => {
      settle(true);
    };
    setTimeout(() => {
      settle(false);
    }, 60_000).unref();
  });
  const peer = await GameDebugger.open(
    [],
    [
      {
        connected: () => undefined,
        message: (received) => {
          if ('message' in received && received.message === 'performance:profile_frame') {
            running();
          }
        },
      },
    ],
  );
  const game = spawnHidden(engine, ['--headless', '--path', project, ...peer.engineArguments], {
    stdio: 'ignore',
  });
  try {
    assert.ok(await ran, 'the game runs and sends its frames');
    const first = await peer.ask({ op: 'snapshot' });
    const second = await peer.ask({ op: 'snapshot' });
    for (const [which, answer] of [
      ['first', first],
      ['second', second],
    ] as const) {
      assert.ok(
        isSnapshotCounts(answer) &&
          answer.classes.some((one) => one.engineClass === 'Resource' && one.count >= 200000),
        `the ${which} snapshot is taken: ${JSON.stringify(answer).slice(0, 600)}`,
      );
    }
  } finally {
    game.kill();
    peer.close();
    await delay(300);
    sweep(project);
  }
}

/**
 * A snapshot asked while a worker thread is held at a breakpoint comes back whole when the worker
 * leaves its break before the first slice is asked. A worker drops what it has not read as it
 * leaves, so every snapshot message goes to the main loop, which never does.
 */
export async function testASnapshotOfAThreadLetGoMidFetchComesBackWhole(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('snapshot of a thread let go regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-snapshot-thread-'));
  const script = [
    'extends Node',
    '',
    'var kept: Array[Resource] = []',
    'var worker: Thread = null',
    '',
    '',
    'func _ready() -> void:',
    '\tfor at: int in 20000:',
    '\t\tvar one: Resource = Resource.new()',
    '\t\tone.resource_name = str(at)',
    '\t\tkept.append(one)',
    '',
    '',
    'func _process(_delta: float) -> void:',
    '\tif worker == null and Time.get_ticks_msec() > 2000:',
    '\t\tworker = Thread.new()',
    '\t\tworker.start(work)',
    '',
    '',
    'func work() -> void:',
    '\tvar held: int = 2',
    '\tprint(held)',
  ];
  writeFileSync(join(project, 'main.gd'), `${script.join('\n')}\n`);
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Thread"\nrun/main_scene="res://main.tscn"\n',
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  const seen = { worker: -1, letGo: false };
  let leftNow = (): void => undefined;
  const left = new Promise<boolean>((settle) => {
    leftNow = () => {
      settle(true);
    };
    setTimeout(() => {
      settle(false);
    }, 60_000).unref();
  });
  let heldNow = (): void => undefined;
  const held = new Promise<boolean>((settle) => {
    heldNow = () => {
      settle(true);
    };
    setTimeout(() => {
      settle(false);
    }, 60_000).unref();
  });
  const peer = await GameDebugger.open(
    [`res://main.gd:${script.indexOf('\tvar held: int = 2') + 1}`],
    [
      {
        connected: () => undefined,
        message: (received, send) => {
          if (!('message' in received)) {
            return;
          }
          if (received.message === 'debug_enter' && seen.worker === -1) {
            seen.worker = received.thread;
            heldNow();
          }
          // Let go as the size arrives, before the snapshot's first slice is asked.
          if (received.message === 'snapshot:snapshot_prepared' && !seen.letGo) {
            seen.letGo = true;
            send('continue', [], seen.worker);
          }
          if (received.message === 'debug_exit' && received.thread === seen.worker) {
            leftNow();
          }
        },
      },
    ],
  );
  const game = spawnHidden(engine, ['--headless', '--path', project, ...peer.engineArguments], {
    stdio: 'ignore',
  });
  try {
    assert.ok(await held, 'the worker stops on its breakpoint');
    const answer = await peer.ask({ op: 'snapshot' });
    assert.ok(seen.letGo, 'the worker was let go mid-fetch');
    assert.ok(await left, 'the worker left its break');
    assert.ok(
      isSnapshotCounts(answer) &&
        answer.classes.some((one) => one.engineClass === 'Resource' && one.count >= 20000),
      `the snapshot comes back whole: ${JSON.stringify(answer).slice(0, 600)}`,
    );
  } finally {
    game.kill();
    peer.close();
    await delay(300);
    sweep(project);
  }
}

/**
 * A snapshot with no game running says how to start one, and a diff names the ids it does have.
 */
export async function testAnObjectSnapshotNeedsAGameThisServerStarted(): Promise<void> {
  await withStdioServer(async (call) => {
    assert.match(
      await call('debug_objects', { op: 'snapshot' }),
      /^No game is running, so there are no objects to count\.[\s\S]*editor_run start/,
    );
    assert.match(
      await call('debug_objects', { op: 'diff', before: 's1', after: 's2' }),
      /^No snapshot is kept as "s1"\. None has been taken since this server started\.[\s\S]*debug_objects snapshot/,
    );
  });
}

/**
 * A game the editor plays is refused with why and with the start that makes one this server can
 * snapshot: the editor is its debugger, and its own profiler takes the snapshot messages.
 */
export async function testAnObjectSnapshotOfAPlayedGameIsRefused(): Promise<void> {
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'play_scene' || tool === 'playing_status'
          ? { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter }
          : { ok: true },
    async ({ server, start }) => {
      await start(300);
      const said = textOf(
        await server.request('tools/call', { name: 'debug_objects', arguments: { op: 'snapshot' } }, 30_000),
      );
      assert.match(
        said ?? '',
        /^The game is one the editor plays, so the editor is its debugger, and the editor's ObjectDB Profiler answers every snapshot such a game sends in its own way\.[\s\S]*editor_run stop, then editor_run start with headless: true and any of args, engineArgs, env or savesIn\. The editor cannot hand a game any of them, so this server starts it/,
      );
    },
  );
}

/**
 * Every start a snapshot refusal names is spawned by this server, even in a project whose run
 * arguments already make the editor's games headless. There the editor plays a start asking only
 * for headless or silent itself, and its debugger is the editor's.
 */
export async function testTheStartASnapshotRefusalNamesIsSpawnedHere(): Promise<void> {
  const tools: string[] = [];
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) => {
        tools.push(tool);
        return tool === 'play_scene' || tool === 'playing_status'
          ? { ok: true, playing: tool === 'play_scene', scenePath: 'res://main.tscn', debugPort: adapter }
          : { ok: true };
      },
    async ({ server, project }) => {
      const asked = async (name: string, args: Record<string, unknown>): Promise<string> =>
        textOf(await server.request('tools/call', { name, arguments: args }, 60_000)) ?? '';
      const named = await asked('debug_objects', { op: 'snapshot' });
      const spawning = /editor_run start with headless: true and any of args, engineArgs, env or savesIn\./;
      assert.match(named, new RegExp(`^No game is running[\\s\\S]*${spawning.source}`));
      // The keeper's fix for a game whose debugger is gone names the same start.
      const keeper = await GameDebugger.open([]);
      try {
        assert.match(String((await keeper.ask({ op: 'snapshot' }))['next']), spawning);
      } finally {
        keeper.close();
      }
      const starts: Record<string, unknown>[] = [
        { args: ['--level=1'] },
        { engineArgs: ['--verbose'] },
        { env: { SNAPSHOT_RUN: '1' } },
        { savesIn: join(project, 'saves') },
      ];
      for (const start of starts) {
        tools.length = 0;
        const said = await asked('editor_run', {
          projectPath: project,
          op: 'start',
          headless: true,
          runtimeWaitMs: 300,
          ...start,
        });
        assert.ok(
          !tools.includes('play_scene'),
          `${JSON.stringify(start)} is not played by the editor: ${said}`,
        );
        await asked('editor_run', { op: 'stop' });
      }
      // The two the editor does play here, which a refusal must not name on their own.
      for (const start of [{ headless: true }, { headless: false, silent: true }]) {
        tools.length = 0;
        await asked('editor_run', { projectPath: project, op: 'start', runtimeWaitMs: 300, ...start });
        assert.ok(tools.includes('play_scene'), `${JSON.stringify(start)} is played by the editor here`);
        await asked('editor_run', { op: 'stop' });
      }
    },
  );
}

/**
 * On a real engine, a hundred Resources kept by one call show as +100 of their class_name between
 * a snapshot before and one after, and the classes the call did not touch do not move. Objects of
 * inner classes, nested ones too, are counted under their native class with a note. A fresh game's counts keep
 * RefCounted and Node apart, thousands of objects come back whole over several slices, and a
 * snapshot of an earlier run is refused for a diff.
 *
 * The root's getter runs more than 2048 lines each time a snapshot reads it, so the engine answers
 * the inspection sent after every request while it still prepares that request's snapshot.
 */
export async function testObjectSnapshotsShowWhatAnActionKept(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('object snapshot regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-snapshots-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-snapshots-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Snapshots"\nrun/main_scene="res://main.tscn"\n\n' +
      '[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
  );
  writeFileSync(
    join(project, 'item.gd'),
    'class_name Item\nextends Resource\n\n@export var label: String = ""\n',
  );
  writeFileSync(
    join(project, 'note.gd'),
    'class_name Note\nextends Resource\n\n@export var text: String = ""\n',
  );
  writeFileSync(
    join(project, 'main.gd'),
    [
      'extends Node',
      '',
      'const ITEM: GDScript = preload("res://item.gd")',
      'const NOTE: GDScript = preload("res://note.gd")',
      '',
      'var items: Array[Resource] = []',
      'var notes: Array[Resource] = []',
      'var inners: Array[RefCounted] = []',
      'var tally: int:',
      '\tget:',
      '\t\tvar total: int = 0',
      '\t\tfor at: int in 2100:',
      '\t\t\ttotal += at',
      '\t\treturn total',
      '',
      '',
      'class Inner extends RefCounted:',
      '\tclass Deep extends RefCounted:',
      '\t\tvar depth: int = 1',
      '',
      '\tvar at: int = 0',
      '',
      '',
      'func keep_inners(count: int) -> void:',
      '\tfor at: int in count:',
      '\t\tinners.append(Inner.new())',
      '\t\tif at % 2 == 0:',
      '\t\t\tinners.append(Inner.Deep.new())',
      '',
      '',
      'func keep_items(count: int) -> void:',
      '\tfor at: int in count:',
      '\t\tvar item: Resource = ITEM.new()',
      '\t\titem.set("label", str(at))',
      '\t\titems.append(item)',
      '',
      '',
      'func keep_notes(count: int) -> void:',
      '\tfor at: int in count:',
      '\t\tvar note: Resource = NOTE.new()',
      '\t\tnote.set("text", "%x%x%x%x%x%x" % [randi(), randi(), randi(), randi(), randi(), randi()])',
      '\t\tnotes.append(note)',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n\n' +
      '[node name="Marker" type="Marker2D" parent="."]\n',
  );
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ said: string; answer: unknown }> => {
    const answered = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
    const said = textOf(answered) ?? JSON.stringify(answered);
    return { said, answer: get(answered, 'result', 'isError') === true ? null : parseTextContent(answered) };
  };
  const classOf = (answer: unknown, name: string): unknown =>
    asArray(get(answer, 'classes')).find((one) => get(one, 'class') === name);
  const play = async (): Promise<void> => {
    const start = await call('editor_run', {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 30_000,
    });
    assert.equal(get(start.answer, 'started'), true, start.said);
  };
  try {
    await server.initialize('regression-test');
    await play();

    // A fresh game: the scripted root under its script's path, the plain node under its class,
    // and RefCounted and Node totalled apart.
    const fresh = await call('debug_objects', { op: 'snapshot' });
    assert.equal(get(fresh.answer, 'snapshot'), 's1', fresh.said);
    assert.deepEqual(
      [
        classOf(fresh.answer, 'res://main.gd'),
        classOf(fresh.answer, 'Marker2D'),
        classOf(fresh.answer, 'Item'),
      ],
      [
        { class: 'res://main.gd', kind: 'Node', count: 1, engineClass: 'Node' },
        { class: 'Marker2D', kind: 'Node', count: 1 },
        undefined,
      ],
      fresh.said,
    );
    const counted = (field: string): number => Number(get(fresh.answer, field));
    assert.ok(counted('nodes') >= 3 && counted('refCounted') > 0, fresh.said);
    assert.ok(counted('objects') > counted('nodes') + counted('refCounted'), fresh.said);

    // A game that exits and one whose debugger frame is too large both read as a closed debugger
    // connection, and only how the run ended tells them apart.
    const told = async (said: string): Promise<string> => {
      const output = await call('editor_output', {});
      return `${said}\nThe run's output: ${output.said.slice(-3000)}\nServer stderr tail:\n${server.stderr.slice(-2000)}`;
    };
    const keptItems = await call('runtime_invoke', {
      op: 'call',
      nodePath: '/root/Main',
      method: 'keep_items',
      args: [100],
    });
    if (keptItems.answer === null) {
      assert.fail(await told(keptItems.said));
    }
    const kept = await call('debug_objects', { op: 'diff', before: 's1' });
    if (get(kept.answer, 'after') !== 's2') {
      assert.fail(await told(kept.said));
    }
    const changed = asArray(get(kept.answer, 'changed'));
    assert.deepEqual(
      changed.find((one) => get(one, 'class') === 'Item'),
      { class: 'Item', kind: 'RefCounted', before: 0, after: 100, change: 100 },
      kept.said,
    );
    for (const untouched of ['res://main.gd', 'Marker2D', 'Note']) {
      assert.equal(
        changed.find((one) => get(one, 'class') === untouched),
        undefined,
        `${untouched} did not move: ${kept.said}`,
      );
    }
    assert.ok(Number(get(kept.answer, 'unchangedClasses')) > 10, kept.said);

    // An inner class's script has no file, so the game names it only by an id. Its objects go
    // under their native class, and the note counts them.
    await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'keep_inners', args: [40] });
    const inner = await call('debug_objects', { op: 'diff', before: 's2' });
    const [, then = '', later = ''] =
      /^Objects of s2 \((\d+)\) and of s3 \((\d+)\) have a script with no file/.exec(
        String(get(inner.answer, 'note')),
      ) ?? [];
    assert.deepEqual(
      [
        Number(later) - Number(then),
        asArray(get(inner.answer, 'changed')).some((one) => String(get(one, 'class')).includes('::')),
      ],
      [60, false],
      inner.said,
    );

    // Thousands of objects, each with text that does not deflate, come back whole over slices.
    await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'keep_notes', args: [6000] });
    const [many, alongside] = await Promise.all([
      call('debug_objects', { op: 'snapshot' }),
      call('debug_objects', { op: 'snapshot' }),
    ]);
    for (const one of [many, alongside]) {
      assert.deepEqual(
        classOf(one.answer, 'Note'),
        { class: 'Note', kind: 'RefCounted', count: 6000, engineClass: 'Resource' },
        one.said,
      );
      assert.ok(Number(get(one.answer, 'bytes')) > 2 * SNAPSHOT_SLICE_BYTES, one.said);
    }
    assert.deepEqual(
      [get(many.answer, 'snapshot'), get(alongside.answer, 'snapshot')].toSorted((a, b) =>
        String(a).localeCompare(String(b)),
      ),
      ['s4', 's5'],
      'two snapshots asked together are kept apart',
    );

    await call('editor_run', { op: 'stop' });
    await play();
    const refused = await call('debug_objects', { op: 'diff', before: 's1' });
    assert.equal(refused.answer, null, refused.said);
    assert.match(
      refused.said,
      /^s1 was taken in an earlier run of the game than s6 \(process \d+, then \d+\)\.[\s\S]*in the same run/,
    );
    // Two snapshots of one earlier run still compare, since both counts are of the same objects.
    const earlier = await call('debug_objects', { op: 'diff', before: 's1', after: 's2' });
    assert.equal(get(earlier.answer, 'changed', 0, 'class'), 'Item', earlier.said);
  } finally {
    await server.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    await server.stop();
    sweep(project, runtimeDir);
  }
}
