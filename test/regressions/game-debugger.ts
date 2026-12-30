import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';
import { framesOf, shownValue } from '../../src/debug-values.js';
import { GameDebugger } from '../../src/game-debugger.js';
import {
  type DebuggerMessage,
  DebuggerStream,
  framedCommand,
  type SentValue,
} from '../../src/godot-variant.js';
import { shippedAddonsDirectory } from '../../src/setup.js';
import { get, text } from '../support/json.js';
import { delay } from '../support/regression/waiting.js';

export async function testAnExitedGamesLastMessagesAreRead(): Promise<void> {
  const seen: string[] = [];
  let accepted: () => void = () => undefined;
  const taken = new Promise<void>((settle) => {
    accepted = settle;
  });
  const peer = await GameDebugger.open(
    [],
    [
      {
        connected: () => {
          accepted();
        },
        message: (received) => {
          if ('message' in received) {
            seen.push(received.message);
          }
        },
      },
    ],
  );
  try {
    const game = createConnection({ host: '127.0.0.1', port: peer.port });
    await taken;
    for (let frame = 0; frame < 50; frame += 1) {
      game.write(framedCommand('servers:profile_frame', [frame]));
    }
    game.end();
    await peer.drained(5000);
    assert.equal(
      seen.filter((name) => name === 'servers:profile_frame').length,
      50,
      `every frame sent before the game closed is read before the drain settles: ${seen.length}`,
    );
  } finally {
    peer.close();
  }
}

export function testAKeptGamesStackAndValuesRead(): void {
  assert.deepEqual(framesOf([6, 'res://a.gd', 12, 'inner', 'res://b.gd', 3, '_ready']), [
    { id: 0, name: 'inner', line: 12, script: 'res://a.gd' },
    { id: 1, name: '_ready', line: 3, script: 'res://b.gd' },
  ]);
  assert.deepEqual(framesOf([0]), [], 'a game held where no script runs has no frames');
  assert.equal(shownValue({ kind: 'Object', values: [26642220497] }, 'Node'), '<Node#26642220497>');
  assert.equal(shownValue({ kind: 'Object', values: [7] }), '<Object#7>', 'an object with no class named');
  assert.equal(shownValue({ kind: 'Vector2', values: [1, 2.5] }), 'Vector2(1, 2.5)');
  assert.equal(
    shownValue({
      kind: 'dictionary',
      entries: [
        ['hp', 3],
        ['name', 'Ada'],
      ],
    }),
    '{"hp": 3, "name": "Ada"}',
  );
  assert.equal(
    shownValue({
      kind: 'dictionary',
      entries: [
        ['4', { kind: 'float', values: [1] }],
        [4, [{ kind: 'StringName', values: ['sn'] }, { kind: 'NodePath', values: ['a/b'] }, 'say "hi"']],
      ],
    }),
    '{"4": 1.0, 4: [&"sn", ^"a/b", "say \\"hi\\""]}',
  );
  assert.deepEqual(
    [
      shownValue('Ada'),
      shownValue({ kind: 'StringName', values: ['sn'] }),
      shownValue({ kind: 'NodePath', values: ['a/b'] }),
      shownValue({ kind: 'float', values: [2.5] }),
      shownValue({ kind: 'float', values: [Number.POSITIVE_INFINITY] }),
    ],
    ['Ada', 'sn', 'a/b', '2.5', 'inf'],
  );
  assert.equal(
    shownValue(Array.from({ length: 25 }, (_, at) => at)),
    `[${Array.from({ length: 20 }, (_, at) => at).join(', ')}, and 5 more]`,
    'a long list is cut, and says how much was left out',
  );
  assert.equal(shownValue(null), 'null');
}

export async function testAPauseAnswersWithTheGamesOwnScript(): Promise<void> {
  await pausesPast('res://addons/gdharness_runtime/runtime_autoload.gd');
}

export async function testAPauseInTheServersOwnRuntimeAnswersWithTheGamesScript(): Promise<void> {
  const shipped = join(shippedAddonsDirectory(), 'gdharness_runtime', 'runtime_autoload.gd');
  await pausesPast(shipped.replaceAll('\\', '/'));
}

async function pausesPast(addon: string): Promise<void> {
  const moved: string[] = [];
  let stops: SentValue[][] = [];
  let now: SentValue[] = [0];
  const frameEnd =
    readFileSync('src/godot/addons/gdharness_runtime/runtime_autoload.gd', 'utf8')
      .split('\n')
      .findIndex((line) => line.includes('if what == NOTIFICATION_WM_CLOSE_REQUEST')) + 1;
  assert.ok(frameEnd > 0, 'the runtime addon has its frame end');
  const armed = new Set<string>();
  let short: SentValue[][] = [];
  let accepted: () => void = () => undefined;
  const taken = new Promise<void>((settle) => {
    accepted = settle;
  });
  const peer = await GameDebugger.open(
    [],
    [
      {
        connected: () => {
          accepted();
        },
        message: () => undefined,
      },
    ],
  );
  const game = createConnection({ host: '127.0.0.1', port: peer.port });
  try {
    const stream = new DebuggerStream();
    const view: PausedGameView = {
      moved,
      armed,
      addon,
      frameEnd,
      stepToTheNextStop: () => {
        now = stops.shift() ?? now;
        return now;
      },
      currentStack: () => now,
      stopAtTheFrameEnd: () => {
        now = short.shift() ?? [3, addon, frameEnd, '_notification'];
        return now;
      },
    };
    game.on('data', (chunk: Buffer) => {
      for (const received of stream.push(chunk)) {
        if ('message' in received) {
          answerAsAPausedGame(received, game, view);
        }
      }
    });
    await taken;
    const top = (answer: unknown): string =>
      `${text(get(answer, 'stack', 0, 'script'))}:${String(get(answer, 'stack', 0, 'line'))}`;

    stops = [
      [6, addon, 677, 'note_frame', addon, 364, '_process'],
      [3, 'res://main.gd', 7, '_process'],
    ];
    const paused = await peer.ask({ op: 'pause' });
    assert.equal(
      top(paused),
      'res://main.gd:7',
      `the pause shows the game's own line: ${JSON.stringify(paused)}`,
    );
    assert.deepEqual(
      moved,
      ['break', `set ${String(frameEnd)}`, 'continue', `clear ${String(frameEnd)}`, 'step'],
      'let go to the frame end and stepped from there',
    );
    assert.equal(get(paused, 'note'), undefined, JSON.stringify(paused));
    await peer.ask({ op: 'resume', how: 'continue' });

    moved.length = 0;
    stops = [
      [3, addon, frameEnd, '_notification'],
      [3, 'res://main.gd', 7, '_process'],
    ];
    assert.equal(top(await peer.ask({ op: 'pause' })), 'res://main.gd:7');
    assert.deepEqual(moved, ['break', 'step'], 'stepped from the frame end');
    await peer.ask({ op: 'resume', how: 'continue' });

    moved.length = 0;
    stops = [[3, addon, 362, '_process']];
    short = [[6, 'res://main.gd', 11, 'add', addon, 380, '_process']];
    const held = await peer.ask({ op: 'pause' });
    assert.equal(top(held), 'res://main.gd:11', JSON.stringify(held));
    assert.deepEqual(
      moved,
      ['break', `set ${String(frameEnd)}`, 'continue', `clear ${String(frameEnd)}`],
      'not stepped on from where it stopped short',
    );
    assert.equal(get(held, 'note'), undefined, JSON.stringify(held));
    await peer.ask({ op: 'resume', how: 'continue' });

    assert.equal(
      get(await peer.ask({ op: 'breakpoint', script: addon, line: frameEnd, set: true }), 'sent'),
      true,
    );
    moved.length = 0;
    stops = [
      [3, addon, 362, '_process'],
      [3, 'res://main.gd', 7, '_process'],
    ];
    assert.equal(top(await peer.ask({ op: 'pause' })), 'res://main.gd:7');
    assert.deepEqual(moved, ['break', 'continue', 'step'], 'the caller keeps their breakpoint');
    await peer.ask({ op: 'breakpoint', script: addon, line: frameEnd, set: false });
    await peer.ask({ op: 'resume', how: 'continue' });

    moved.length = 0;
    stops = Array.from({ length: 6 }, () => [3, addon, 362, '_process']);
    const idle = await peer.ask({ op: 'pause' });
    assert.equal(top(idle), `${addon}:362`, JSON.stringify(idle));
    assert.equal(
      get(idle, 'note'),
      "The game is held in gdharness's runtime addon, whose _process runs first in every frame: 5 frames went by without a line of the game's own script, so it runs none from frame to frame. A breakpoint in the game's script stops it there.",
      JSON.stringify(idle),
    );
    assert.equal(get(idle, 'paused'), true, JSON.stringify(idle));
    assert.deepEqual(
      [moved.filter((one) => one === 'continue').length, moved.filter((one) => one === 'step').length],
      [5, 5],
      moved.join(', '),
    );
    await peer.ask({ op: 'resume', how: 'continue' });

    moved.length = 0;
    now = [0];
    game.write(framedCommand('debug_enter', [true, '', false]));
    for (
      let waited = 0;
      waited < 5000 && get(await peer.ask({ op: 'stack' }), 'held') === undefined;
      waited += 50
    ) {
      await delay(50);
    }
    stops = [[3, 'res://main.gd', 7, '_process']];
    const over = await peer.ask({ op: 'resume', how: 'next' });
    assert.deepEqual(moved, ['step'], 'a step over from nowhere is sent as a step in');
    assert.equal(top(over), 'res://main.gd:7', JSON.stringify(over));
    stops = [[3, 'res://main.gd', 8, '_process']];
    const again = await peer.ask({ op: 'resume', how: 'next' });
    assert.deepEqual(moved, ['step', 'next'], 'held on a line, a step over is sent as asked');
    assert.equal(top(again), 'res://main.gd:8', JSON.stringify(again));

    stops = [
      ...Array.from({ length: 8 }, () => [3, addon, 362, '_process']),
      [3, 'res://main.gd', 23, '_on_customer'],
    ];
    const onward = await peer.ask({ op: 'resume', how: 'next' });
    assert.equal(top(onward), 'res://main.gd:23', JSON.stringify(onward));
    assert.equal(get(onward, 'note'), undefined, JSON.stringify(onward));
    stops = [[3, addon, 362, '_process']];
    const spent = await peer.ask({ op: 'resume', how: 'next' });
    assert.deepEqual([get(spent, 'stepped'), get(spent, 'heldAgain')], [true, true], JSON.stringify(spent));
    assert.equal(
      get(spent, 'note'),
      "The step went on through gdharness's runtime addon, whose _process runs first in every frame, for 10s without the game running a line of its own script, and is held in the addon. debug_control continue lets the game go, and a breakpoint in its script stops it there.",
      JSON.stringify(spent),
    );
    assert.ok(top(spent).startsWith(`${addon}:`), JSON.stringify(spent));
  } finally {
    game.destroy();
    peer.close();
  }
}

type UnansweredRead = 'stopped anew' | 'let go' | 'silent';

function answerWithStopsLetGo(message: string, game: Socket, reads: UnansweredRead[], moved: string[]): void {
  const enter = framedCommand('debug_enter', [true, 'Breakpoint', true]);
  const exit = framedCommand('debug_exit', []);
  if (message === 'break' || message === 'next') {
    moved.push(message);
    game.write(enter);
  } else if (message === 'continue') {
    game.write(exit);
  } else if (message === 'get_stack_dump') {
    const read = reads.shift();
    if (read === undefined) {
      game.write(framedCommand('stack_dump', [3, 'res://walker.gd', 7, '_process']));
    } else if (read === 'stopped anew') {
      game.write(Buffer.concat([exit, enter]));
    } else if (read === 'let go') {
      game.write(exit);
    }
  }
}

export async function testAStackTheGameDidNotGiveIsNeverAnsweredAsEmpty(): Promise<void> {
  let reads: UnansweredRead[] = [];
  const moved: string[] = [];
  let accepted: () => void = () => undefined;
  const taken = new Promise<void>((settle) => {
    accepted = settle;
  });
  const peer = await GameDebugger.open(
    [],
    [
      {
        connected: () => {
          accepted();
        },
        message: () => undefined,
      },
    ],
  );
  const game = createConnection({ host: '127.0.0.1', port: peer.port });
  try {
    const stream = new DebuggerStream();
    game.on('data', (chunk: Buffer) => {
      for (const received of stream.push(chunk)) {
        if ('message' in received) {
          answerWithStopsLetGo(received.message, game, reads, moved);
        }
      }
    });
    await taken;
    const real = [{ id: 0, name: '_process', line: 7, script: 'res://walker.gd' }];

    reads = ['stopped anew'];
    const anew = await peer.ask({ op: 'pause' });
    assert.deepEqual([get(anew, 'paused'), get(anew, 'stack')], [true, real], JSON.stringify(anew));
    await peer.ask({ op: 'resume', how: 'continue' });

    moved.length = 0;
    reads = ['let go'];
    const again = await peer.ask({ op: 'pause' });
    assert.deepEqual([get(again, 'paused'), get(again, 'stack')], [true, real], JSON.stringify(again));
    assert.deepEqual(moved, ['break', 'break'], 'a game the break let go is asked to stop again');
    await peer.ask({ op: 'resume', how: 'continue' });

    const unread =
      'The stack could not be read: the game did not answer within 5s. debug_state stack asks again.';
    const held = { thread: 1, reason: 'Paused' };
    reads = ['silent'];
    assert.deepEqual(await peer.ask({ op: 'pause' }), { paused: true, held, note: unread });
    reads = ['silent'];
    assert.deepEqual(await peer.ask({ op: 'resume', how: 'next' }), {
      stepped: true,
      heldAgain: true,
      held: { thread: 1, reason: 'Stepped' },
      note: unread,
    });
  } finally {
    game.destroy();
    peer.close();
  }
}

type GameMessage = Extract<DebuggerMessage, { readonly message: string }>;

interface PausedGameView {
  readonly moved: string[];
  readonly armed: Set<string>;
  readonly addon: string;
  readonly frameEnd: number;
  readonly stepToTheNextStop: () => readonly SentValue[];
  readonly currentStack: () => readonly SentValue[];
  readonly stopAtTheFrameEnd: () => readonly SentValue[];
}

function answerAsAPausedGame(received: GameMessage, game: Socket, view: PausedGameView): void {
  const { moved, armed, addon, frameEnd } = view;
  if (['break', 'step', 'next', 'out'].includes(received.message)) {
    moved.push(received.message);
    const now = view.stepToTheNextStop();
    game.write(framedCommand('debug_enter', [true, '', now.length > 1]));
  } else if (received.message === 'get_stack_dump') {
    game.write(framedCommand('stack_dump', view.currentStack()));
  } else if (received.message === 'breakpoint') {
    const [script, line, set] = received.data;
    const where = `${typeof script === 'string' ? script : ''}:${String(Number(line))}`;
    moved.push(`${set === true ? 'set' : 'clear'} ${String(Number(line))}`);
    if (set === true) {
      armed.add(where);
    } else {
      armed.delete(where);
    }
  } else if (received.message === 'scene:inspect_object') {
    game.write(framedCommand('scene:inspect_object', []));
  } else if (received.message === 'continue') {
    game.write(framedCommand('debug_exit', []));
    if (armed.has(`${addon}:${String(frameEnd)}`)) {
      moved.push('continue');
      view.stopAtTheFrameEnd();
      game.write(framedCommand('debug_enter', [true, '', true]));
    }
  }
}
