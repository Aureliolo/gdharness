import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DebugAnswer } from '../../src/debug-requests.js';
import { GameDebugger } from '../../src/game-debugger.js';
import { DebuggerStream, framedCommand } from '../../src/godot-variant.js';
import { isSnapshotCounts, SNAPSHOT_SLICE_BYTES, SPAWNING_START } from '../../src/object-snapshot.js';
import { spawnHidden } from '../../src/spawn.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { aStandInGame, standInSnapshot } from '../support/regression/snapshot-stand-ins.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

export async function testObjectSnapshotsAskedTogetherGetTheirOwnAnswers(): Promise<void> {
  const big = standInSnapshot(8000, 'res://item.gd', 'ref_count');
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
          classes: [{ engineClass: 'Resource', script: 'res://item.gd', kind: 'RefCounted', count: 8000 }],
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

export async function testASnapshotTellsAnEngineWithoutItFromABusyGame(): Promise<void> {
  type Game = 'inspects' | 'breaks' | 'silent' | 'stops' | 'frames' | 'busy';
  const answerOf = async (kind: Game): Promise<{ answer: DebugAnswer; ms: number }> => {
    const { peer, game } = await aStandInGame();
    const frame = (): boolean => game.write(framedCommand('performance:profile_frame', [[1, 2, 3]]));
    let asked = false;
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
