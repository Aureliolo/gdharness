import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GameDebugger } from '../../src/game-debugger.js';
import { DebuggerStream, framedCommand } from '../../src/godot-variant.js';
import { isSnapshotCounts } from '../../src/object-snapshot.js';
import { spawnHidden } from '../../src/spawn.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { aStandInGame, standInSnapshot } from '../support/regression/snapshot-stand-ins.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

const HELD_WORKER = 5;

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
