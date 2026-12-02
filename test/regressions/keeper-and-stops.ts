import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { alive, exitOf } from '../../src/alive.js';
import { engineJobName } from '../../src/desktop.js';
import { heldRunSaid, KEPT_RUN_DIRECTORIES, sweepRunDirectories } from '../../src/engine-launch.js';
import type { DebugRequest } from '../../src/game-debugger.js';
import {
  DEBUG_REQUESTS,
  debugRequestOf,
  framesOf,
  GameDebugger,
  shownValue,
} from '../../src/game-debugger.js';
import type { DebuggerMessage, SentValue } from '../../src/godot-variant.js';
import { DebuggerStream, framedCommand } from '../../src/godot-variant.js';
import {
  askTheKeepersDebugger,
  askTheKeeperToStop,
  endedOnce,
  listenForTheServer,
} from '../../src/keeper-channel.js';
import { readLatestRun, runRecordPath } from '../../src/run-record.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { asArray, asNumber, asObject, get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { killTheTree } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS, WINDOWED_BOOT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { answeredWithin, delay, isAlive, sweepAKeeperCase } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * What an exiting game sent last is read before its keeper finishes with it.
 *
 * The process exit is told before the socket's last reads, and a profile finished on the exit
 * alone was summed from twenty frames of a thirty-frame scene. The keeper waits for the connection
 * to close, which comes after everything the game sent.
 */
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
    // Accepted on the debugger's side, which the game's side can learn of first: a game that exits
    // that early is one that never connected, and the drain rightly settles for it at once.
    await taken;
    for (let frame = 0; frame < 50; frame += 1) {
      game.write(framedCommand('servers:profile_frame', [frame]));
    }
    game.end();
    // Asked straight after the game hung up, as the keeper asks when it is told the game exited.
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

/**
 * A kept game's stack and values read as the debugger sends them. A stack dump is its size and then
 * three entries a frame, and a value is shown as text a caller can read: an object by the class the
 * game named it with, a long list cut with how much more there was.
 */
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
  // Text inside a container is quoted as the engine prints it, so the key "4" is not the key 4, and
  // a whole float keeps its .0. On its own a value is its text.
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

/**
 * A pause answers with the game's own script, and a step from where no script runs stops at the
 * next line.
 *
 * The runtime addon is an autoload whose _process runs first in every frame, and the engine takes a
 * pause every 2048 lines of script wherever they fall, so an idle game paused in gdharness's code.
 * A Windows runner caught one in the addon's note_frame. The case wanting _process passed otherwise
 * only because the addon's frame is called that too. And a game held where no script runs, as one
 * is when it takes a pause asked for long before, ran on for good after a step over or out, which
 * count lines only at the depth they start from.
 */
export async function testAPauseAnswersWithTheGamesOwnScript(): Promise<void> {
  const addon = 'res://addons/gdharness_runtime/runtime_autoload.gd';
  const moved: string[] = [];
  // The stacks the stand-in game stops at, one for each break or step, the last kept once they run
  // out. And the stack it holds now, [0] where no script runs.
  let stops: SentValue[][] = [];
  let now: SentValue[] = [0];
  // The addon's last line in a frame, found by its text: a continue with a breakpoint there stops on
  // it, unless the frame stops short of it on one of these first.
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

    // Caught in the addon partway through its frame, let go to the end of it, then stepped once.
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

    // Caught at the frame end itself, which is outside _process: a step is all it takes.
    moved.length = 0;
    stops = [
      [3, addon, frameEnd, '_notification'],
      [3, 'res://main.gd', 7, '_process'],
    ];
    assert.equal(top(await peer.ask({ op: 'pause' })), 'res://main.gd:7');
    assert.deepEqual(moved, ['break', 'step'], 'stepped from the frame end');
    await peer.ask({ op: 'resume', how: 'continue' });

    // A breakpoint in what the frame runs stops it short of the end, and that is where it is held.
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

    // A caller's own breakpoint on that line is left where it is.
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

    // A game with no script of its own each frame is taken through a few of the addon's frames: the
    // break and every step from the frame end land at the start of the next.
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

    // Held where no script runs, by a pause the game took on its own time: a step over goes in.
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
    // From a line, a step over is a step over.
    stops = [[3, 'res://main.gd', 8, '_process']];
    const again = await peer.ask({ op: 'resume', how: 'next' });
    assert.deepEqual(moved, ['step', 'next'], 'held on a line, a step over is sent as asked');
    assert.equal(top(again), 'res://main.gd:8', JSON.stringify(again));

    // A step off a function's last line goes on into the addon's next frame, and through as many
    // frames as the game takes to run a line of its own, as a timer a second away does: five frames
    // in, a step was answered with the addon's stack.
    stops = [
      ...Array.from({ length: 8 }, () => [3, addon, 362, '_process']),
      [3, 'res://main.gd', 23, '_on_customer'],
    ];
    const onward = await peer.ask({ op: 'resume', how: 'next' });
    assert.equal(top(onward), 'res://main.gd:23', JSON.stringify(onward));
    assert.equal(get(onward, 'note'), undefined, JSON.stringify(onward));
    // A game that runs none of its own script is held in the addon once the step's wait is spent.
    stops = [[3, addon, 362, '_process']];
    const spent = await peer.ask({ op: 'resume', how: 'next' });
    assert.deepEqual([get(spent, 'stepped'), get(spent, 'heldAgain')], [true, true], JSON.stringify(spent));
    assert.equal(
      get(spent, 'note'),
      "The step went on through gdharness's runtime addon, whose _process runs first in every frame, for 10s without the game running a line of its own script, and is held in the addon. debug_control continue lets the game go, and a breakpoint in its script stops it there.",
      JSON.stringify(spent),
    );
    assert.match(
      top(spent),
      /^res:\/\/addons\/gdharness_runtime\/runtime_autoload\.gd:/,
      JSON.stringify(spent),
    );
  } finally {
    game.destroy();
    peer.close();
  }
}

/** One message the game's debugger peer sends, as the stand-in game reads it. */
type GameMessage = Extract<DebuggerMessage, { readonly message: string }>;

/** What the stand-in game of the pause case holds, and the stack changes it makes when it is told to move. */
interface PausedGameView {
  readonly moved: string[];
  readonly armed: Set<string>;
  readonly addon: string;
  readonly frameEnd: number;
  /** Takes the next stop, or keeps the stack it holds, and answers the stack it holds. */
  readonly stepToTheNextStop: () => readonly SentValue[];
  readonly currentStack: () => readonly SentValue[];
  /** Stops at the addon's frame end unless the frame stops short of it first. */
  readonly stopAtTheFrameEnd: () => readonly SentValue[];
}

/** Answers one message from the debugger peer as a game paused in its own script would. */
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

/**
 * A keeper hands a question to its game's debugger and answers with what it said. One without a
 * debugger says so, and an answer that is not one is quoted rather than taken as one.
 */
export async function testTheKeeperAnswersItsDebuggersQuestions(): Promise<void> {
  // A keeper with a debugger hands it the question and sends back what it answers, whole.
  const asked: unknown[] = [];
  const debugged = await listenForTheServer(
    () => 'gone',
    (request) => {
      asked.push(request);
      return Promise.resolve({
        paused: true,
        stack: [{ id: 0, name: '_ready', line: 9, script: 'res://main.gd' }],
      });
    },
  );
  assert.ok(debugged !== null, 'the keeper listens');
  try {
    assert.deepEqual(await askTheKeepersDebugger(debugged.address, { op: 'pause' }, 5_000), {
      paused: true,
      stack: [{ id: 0, name: '_ready', line: 9, script: 'res://main.gd' }],
    });
    assert.deepEqual(asked, [{ op: 'pause' }], 'the question reached the debugger as it was asked');
  } finally {
    debugged.close();
  }
  // One whose run has no debugger says so, rather than leaving the question unanswered.
  const without = await listenForTheServer(() => 'gone', null);
  assert.ok(without !== null, 'the keeper listens');
  try {
    assert.deepEqual(await askTheKeepersDebugger(without.address, { op: 'stack' }, 5_000), {
      refused: 'This run has no debugger.',
    });
  } finally {
    without.close();
  }
  const garbled = createServer((socket) => {
    socket.on('data', () => {
      socket.end('unknown\n');
    });
  });
  const address =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\gdharness-garbled-keeper-${process.pid}`
      : join(mkdtempSync(join(tmpdir(), 'gdharness-garbled-keeper-')), 'k.sock');
  await new Promise<void>((settle) => {
    garbled.listen(address, settle);
  });
  try {
    assert.deepEqual(await askTheKeepersDebugger(address, { op: 'stack' }, 5_000), {
      unreached: 'it answered "unknown"',
    });
  } finally {
    garbled.close();
  }
}

/**
 * A request is checked field by field against the table both the type and the wire check read: every
 * op keeps its fields and only those, a field of another type or a missing one refuses it, and the
 * keeper's listener and sender use the same check.
 */
export async function testADebugRequestIsCheckedAgainstItsTable(): Promise<void> {
  // `how` takes the four values of the table, not any string, so the widened request is no request.
  const narrowed: { op: 'resume'; how: string } extends DebugRequest ? false : true = true;
  assert.equal(narrowed, true);
  const valid: Readonly<Record<string, unknown>> = {
    breakpoint: { op: 'breakpoint', script: 'res://main.gd', line: 3, set: true },
    pause: { op: 'pause' },
    resume: { op: 'resume', how: 'step' },
    stack: { op: 'stack' },
    variables: { op: 'variables', frame: 0 },
    evaluate: { op: 'evaluate', frame: 1, expression: 'a + 1' },
    output: { op: 'output' },
    snapshot: { op: 'snapshot' },
  };
  assert.deepEqual(
    Object.keys(valid).toSorted(),
    Object.keys(DEBUG_REQUESTS).toSorted(),
    'every op is covered',
  );
  const wrong: Readonly<Record<string, unknown>> = {
    script: 1,
    line: '3',
    set: 1,
    how: 'jump',
    frame: '0',
    expression: 7,
  };
  for (const [op, request] of Object.entries(valid)) {
    assert.ok(isRecord(request), `${op} is a record`);
    assert.deepEqual(debugRequestOf(request), request, `${op} with every field valid`);
    for (const field of Object.keys(request).filter((name) => name !== 'op')) {
      assert.equal(
        debugRequestOf({ ...request, [field]: wrong[field] }),
        null,
        `${op} with ${field} of another type`,
      );
      const { [field]: _left, ...without } = request;
      assert.equal(debugRequestOf(without), null, `${op} without ${field}`);
    }
  }
  assert.deepEqual(
    debugRequestOf({ op: 'pause', how: 'next', extra: 1 }),
    { op: 'pause' },
    'fields the table does not name are dropped',
  );
  for (const asked of [null, [], 'pause', {}, { op: 'state' }, { op: 'toString' }]) {
    assert.equal(debugRequestOf(asked), null, `${JSON.stringify(asked)} is no request`);
  }

  const calls: unknown[] = [];
  const listening = await listenForTheServer(
    () => 'gone',
    (request) => {
      calls.push(request);
      return Promise.resolve({ paused: true });
    },
  );
  assert.ok(listening !== null, 'the keeper listens');
  try {
    const said = await saidToPieces(listening.address, ['debug {"op":"variables","frame":"0"}\n']);
    assert.match(said, /^\{"refused":"The debugger takes no request like /u, 'a request of the wrong type');
    assert.equal(said.split('\n').length, 2, 'is one line');
    assert.equal(calls.length, 0, 'never reaches the debugger');
    assert.deepEqual(
      await askTheKeepersDebugger(listening.address, { op: 'resume', how: 'out' }, 30_000),
      { paused: true },
      'a request the sender and the listener agree on is answered',
    );
    assert.deepEqual(calls, [{ op: 'resume', how: 'out' }], 'and reaches the debugger as it was sent');
  } finally {
    listening.close();
  }
}

/** What the listener at [param address] says to [param pieces] written one after another, to the connection's end. */
async function saidToPieces(address: string, pieces: readonly string[]): Promise<string> {
  return await new Promise<string>((answer, reject) => {
    let said = '';
    const socket = createConnection(address);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`the listener did not answer ${JSON.stringify(pieces)} within 5 s`));
    }, 5_000);
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      said += chunk;
    });
    socket.on('error', reject);
    socket.on('close', () => {
      clearTimeout(timer);
      answer(said);
    });
    socket.on('connect', () => {
      void (async () => {
        for (const piece of pieces) {
          socket.write(piece);
          await delay(50);
        }
      })();
    });
  });
}

/**
 * The keeper's listener answers the first line of a connection and nothing after it, whatever
 * arrives and however it is cut.
 *
 * A line in two pieces is waited for, two lines at once are answered once, and a line that is not a
 * stop, or is a debugger request that cannot be read, is refused with why rather than ending the
 * keeper. The listener is the real one, and a stop that throws what has no text is still answered.
 */
/**
 * Two servers that ask one keeper to end its game are told once that it was signalled: the second is
 * answered that it had gone, and the game is signalled once. A stop that threw is no answer, so the
 * stop after it still ends the game.
 */
export async function testTwoStopsOfOneKeeperSignalItsGameOnce(): Promise<void> {
  let signals = 0;
  let throws = true;
  const listening = await listenForTheServer(
    endedOnce(() => {
      if (throws) {
        throws = false;
        throw new Error('not yet');
      }
      signals += 1;
      return 'signalled';
    }),
    null,
  );
  assert.ok(listening !== null, 'the keeper listens');
  try {
    const failed = await askTheKeeperToStop(listening.address, 10_000);
    assert.equal(
      typeof failed,
      'object',
      `a stop that threw is not answered as an end: ${JSON.stringify(failed)}`,
    );
    const answers = await Promise.all([
      askTheKeeperToStop(listening.address, 10_000),
      askTheKeeperToStop(listening.address, 10_000),
    ]);
    assert.deepEqual(
      ['signalled', 'gone'].map((said) => answers.filter((answer) => answer === said).length),
      [1, 1],
      'one of two stops at once signals the game',
    );
    assert.equal(signals, 1, 'and the game is signalled once');
    assert.equal(await askTheKeeperToStop(listening.address, 10_000), 'gone', 'a later stop is told it went');
  } finally {
    listening.close();
  }
}

export async function testTheKeepersListenerAnswersTheFirstLineOnly(): Promise<void> {
  let stops = 0;
  const requests: unknown[] = [];
  const listening = await listenForTheServer(
    () => {
      stops += 1;
      return 'signalled';
    },
    (request) => {
      requests.push(request);
      return Promise.resolve({ paused: true });
    },
  );
  assert.ok(listening !== null, 'the keeper listens');
  try {
    assert.equal(
      await saidToPieces(listening.address, ['sto', 'p\n']),
      'signalled\n',
      'a stop in two pieces',
    );
    assert.equal(stops, 1, 'is one stop');
    assert.equal(
      await saidToPieces(listening.address, ['stop\nstop\n']),
      'signalled\n',
      'two lines at once get one answer',
    );
    assert.equal(stops, 2, 'and one stop');
    assert.equal(await saidToPieces(listening.address, ['go away\n']), 'unknown\n', 'a line nothing takes');
    assert.equal(
      await saidToPieces(listening.address, ['debug {"op":"pause"}\n']),
      '{"paused":true}\n',
      'a debugger request reaches the debugger',
    );
    assert.deepEqual(requests, [{ op: 'pause' }], 'as the request it is');
    assert.match(
      await saidToPieces(listening.address, ['debug {"op":"breakpoint","script":1}\n']),
      /^\{"refused":"The debugger takes no request like \{\\"op\\":\\"breakpoint\\",\\"script\\":1\}\.?/u,
      'a request of the wrong shape',
    );
    assert.match(
      await saidToPieces(listening.address, ['debug {"op":"state"}\n']),
      /^\{"refused":"The debugger takes no request like /u,
      'and one nothing sends',
    );
    assert.match(
      await saidToPieces(listening.address, ['debug {not json\n']),
      /^\{"refused":"The debugger could not answer: /u,
      'and JSON that does not parse',
    );
    assert.deepEqual(requests, [{ op: 'pause' }], 'none of the refused ones reached the debugger');
  } finally {
    listening.close();
  }

  const symbolic = await listenForTheServer(() => {
    // An object with no `toString`, which `String` cannot turn into text.
    throw Object.create(null);
  }, null);
  assert.ok(symbolic !== null, 'a second keeper listens');
  try {
    assert.match(
      await saidToPieces(symbolic.address, ['stop\n']),
      /^could not end it: Unknown error\n$/u,
      'a stop that throws what has no text is answered rather than ending the keeper',
    );
    assert.match(
      await saidToPieces(symbolic.address, ['debug {"op":"pause"}\n']),
      /^\{"refused":"This run has no debugger\."\}\n$/u,
      'and a run with no debugger says so',
    );
  } finally {
    symbolic.close();
  }
}

/**
 * A process the real launcher starts with no run to keep, which is the keeper's launcher exiting
 * once the pid is known, runs on after the launcher has gone and is still in its named job.
 */
export async function testAProcessTheLauncherStartsOutlivesItAndKeepsItsJob(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const { openJob } = await import('../support/job-objects.js');
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-launch-outlives-'));
  const release = join(scratch, 'release');
  let kept: number | undefined;
  try {
    const spec = {
      command: process.execPath,
      args: [
        '-e',
        "const t = setInterval(() => { if (require('node:fs').existsSync(process.argv[1])) { clearInterval(t); } }, 50);",
        release,
      ],
      envChanges: {},
    };
    const ran = spawnSyncHidden(process.execPath, [resolve('build', 'keeper.js'), 'launch'], {
      encoding: 'utf8',
      input: JSON.stringify(spec),
      timeout: 120_000,
    });
    const pid = Number(/^pid (\d+)/m.exec(ran.stdout)?.[1]);
    assert.ok(Number.isInteger(pid) && pid > 0, `the launcher names the process: ${ran.stdout}`);
    kept = pid;
    await delay(1000);
    assert.ok(alive(pid), 'the process runs on after the launcher has exited');
    const job = openJob(engineJobName(pid));
    assert.ok(job !== null, 'and is in the job named for its pid');
    assert.ok(job.holds(pid), 'which holds it');
    job.close();
    writeFileSync(release, '');
    assert.equal(await answeredWithin(() => (alive(pid) ? undefined : true), 30_000), true, 'until it ends');
  } finally {
    if (kept !== undefined && alive(kept)) {
      process.kill(kept);
    }
    sweep(scratch);
  }
}

/**
 * The launcher says why a run could not be started, in one line, whichever step failed.
 *
 * A command that does not exist fails the keeper's start, and a transcript in a folder that is not
 * there ends the keeper before it says anything. Each is read back from the real launcher and
 * keeper, run as the server runs them.
 */
export function testTheLauncherSaysWhyARunDidNotStart(): void {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-launch-failures-'));
  try {
    const launched = (command: string, transcript: string): string => {
      const spec = {
        command,
        args: [],
        envChanges: {},
        run: { transcript, startedAt: Date.now(), projectPath: scratch },
      };
      const ran = spawnSyncHidden(process.execPath, [resolve('build', 'keeper.js'), 'launch'], {
        encoding: 'utf8',
        input: JSON.stringify(spec),
        timeout: 60_000,
      });
      return ran.stdout;
    };
    const missing = launched(join(scratch, 'no-such-program'), join(scratch, 'run.log'));
    assert.match(
      missing,
      /^error [^\r\n]*no-such-program[^\r\n]*\r?\n$/u,
      `a command that is not there: ${missing}`,
    );
    assert.match(
      missing,
      process.platform === 'win32' ? /cannot find the (file|path) specified/iu : /ENOENT/u,
      `and the system's reason: ${missing}`,
    );
    if (process.platform === 'win32') {
      const notAProgram = join(scratch, 'not a program.exe');
      writeFileSync(notAProgram, 'this is text');
      const notRun = launched(notAProgram, join(scratch, 'text.log'));
      assert.match(
        notRun,
        /^error [^\r\n]*: (This version of [^\r\n]*not a program\.exe is not compatible|[^\r\n]*not a program\.exe is not a valid Win32 application)[^\r\n]*\r?\n$/iu,
        `a file that is not a program names the reason, with the program's name filled in: ${notRun}`,
      );
      assert.doesNotMatch(notRun, /%1/u, 'and no placeholder is left');
    }
    const cut = launched(process.execPath, join(scratch, 'no-such-folder', 'run.log'));
    assert.match(
      cut,
      /^error the keeper ended before it said anything: .+\r?\n$/u,
      `a keeper that ends first says why on one line: ${cut}`,
    );
  } finally {
    sweep(scratch);
  }
}

/**
 * A keeper answers a stop with what it did, and a keeper that cannot be reached says why.
 *
 * The stop asks the keeper before it asks the operating system anything, so what comes back decides
 * whether the proof that failed on a loaded Windows runner is needed at all. Each answer is taken
 * from a listener that did that thing, and the two ways of not being reached are real: an address
 * nothing listens on, and a peer that takes the question and says nothing. Outside Windows the
 * socket sits in a directory only this user can enter, since the runs directory can be shared.
 */
export async function testTheKeeperAnswersAStop(): Promise<void> {
  for (const answer of ['signalled', 'gone'] as const) {
    let asked = 0;
    const listening = await listenForTheServer(() => {
      asked += 1;
      return answer;
    }, null);
    assert.ok(listening !== null, 'the keeper listens');
    try {
      assert.equal(await askTheKeeperToStop(listening.address, 5_000), answer);
      assert.equal(asked, 1, 'and the keeper was asked once');
      if (process.platform !== 'win32') {
        const mode = statSync(dirname(listening.address)).mode & 0o777;
        assert.equal(mode, 0o700, `the socket's directory is this user's alone: ${mode.toString(8)}`);
      }
    } finally {
      listening.close();
    }
    const closed = await askTheKeeperToStop(listening.address, 5_000);
    assert.ok(typeof closed !== 'string', `a keeper that has gone is not reached: ${JSON.stringify(closed)}`);
  }
  // A stop that throws is answered with why, which the server reads as a keeper it could not reach
  // and ends the run by its pid. Thrown from inside the listener, it ended the keeper instead.
  let tries = 0;
  const failing = await listenForTheServer(() => {
    tries += 1;
    throw new Error('the stop file\ncould not be written');
  }, null);
  assert.ok(failing !== null, 'the keeper listens');
  try {
    for (const attempt of [1, 2]) {
      assert.deepEqual(
        await askTheKeeperToStop(failing.address, 5_000),
        { unreached: 'it answered "could not end it: the stop file could not be written"' },
        `attempt ${String(attempt)}`,
      );
    }
    assert.equal(tries, 2, 'and the keeper is still there to be asked again');
  } finally {
    failing.close();
  }
  const silent = createServer((socket) => {
    socket.on('error', () => undefined);
  });
  const address =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\gdharness-silent-${randomUUID()}`
      : join(mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-silent-')), 'silent.sock');
  await new Promise<void>((ready) => {
    silent.listen(address, ready);
  });
  try {
    const said = await askTheKeeperToStop(address, 300);
    assert.deepEqual(said, { unreached: 'it did not answer within 300 ms' });
  } finally {
    silent.close();
    if (process.platform !== 'win32') {
      rmSync(dirname(address), { recursive: true, force: true });
    }
  }
}

/**
 * The fixtures' record of the processes they met follows a number to the process now under it, and
 * calls one met without a start unsaid rather than gone. Windows hands a freed number out again
 * within seconds, and testAStopGoesThroughTheKeeper read a game it had started as not running while
 * it ran, which a number kept at an earlier game's start answers. This process stands in for every
 * holder, so the number is alive, and each case says what the platform answers when asked.
 */
export async function testAMetNumberIsTheProcessUnderItNow(): Promise<void> {
  const pid = process.pid;
  const answering = (answers: (number | undefined)[]): MetProcesses => {
    let asked = 0;
    return new MetProcesses(async (pids) => {
      const start = answers[Math.min(asked, answers.length - 1)];
      asked += 1;
      return await Promise.resolve(
        new Map(start === undefined ? [] : pids.map((one): [number, number] => [one, start])),
      );
    });
  };

  const reused = answering([100, 100, 200, 200, 200]);
  await reused.meet(pid);
  assert.equal(await reused.runs(pid), true, 'the process met runs');
  assert.equal(await reused.runs(pid), false, 'another process under the number is not the one met');
  await reused.meet(pid);
  assert.equal(await reused.runs(pid), true, 'met again, the number is the process under it now');

  const askedAgain = answering([undefined, 400]);
  await askedAgain.meet(pid);
  assert.equal(await askedAgain.runs(pid), true, 'a start the platform did not give is asked for again');

  const neverSaid = answering([undefined, undefined, 300]);
  await neverSaid.meet(pid);
  assert.equal(
    await neverSaid.runs(pid),
    'unsaid',
    'a process met with no start is neither running nor gone',
  );
  assert.equal(await neverSaid.gone(pid), false, 'and is not taken for gone while its number runs');
}

/**
 * A stop ends a run through the keeper holding it, whichever server asks, and does without it when
 * the keeper does not answer.
 *
 * A stop on the Windows engine leg refused its own game three times in a day: proving the pid was
 * still the run took a PowerShell query and `tasklist`, and the windowed game rendering in software
 * left the machine too loaded to start either in time. The keeper started the game and holds it, so
 * it ends it with no proof needed. The first run is stopped by a replacement server, which knows the
 * keeper only from the note. The second has its note pointed at a keeper that is not there, and the
 * stop still ends it the old way. On Windows a third runs windowed on the server's own desktop,
 * which is the start that goes through the helper and the one that failed.
 */
export async function testAStopGoesThroughTheKeeper(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('stop through the keeper regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-through-keeper-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-through-keeper-rt-'));
  const env = { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime };
  const servers: ServerProcess[] = [];
  const games = new MetProcesses();
  const serve = async (extra: Record<string, string> = {}): Promise<ServerProcess> => {
    const server = new ServerProcess({ env: { ...env, ...extra } });
    servers.push(server);
    await server.initialize('regression-test');
    return server;
  };
  const start = async (server: ServerProcess, headless: boolean): Promise<number> => {
    const started = await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { projectPath: project, op: 'start', headless, runtimeWaitMs: WINDOWED_BOOT_MS },
      },
      WINDOWED_BOOT_MS + ENGINE_CALL_TIMEOUT_MS,
    );
    const answer = parseTextContent(started);
    assert.equal(get(answer, 'runtime', 'listening'), true, `the game should announce: ${textOf(started)}`);
    const game = asNumber(get(answer, 'runtime', 'pid'));
    await games.meet(game);
    return game;
  };
  const note = (): Record<string, unknown> =>
    asObject(JSON.parse(readFileSync(runRecordPath(project, runtime), 'utf8')), 'the run record');
  const status = async (server: ServerProcess): Promise<unknown> =>
    parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }, ENGINE_CALL_TIMEOUT_MS),
    );
  const stop = async (server: ServerProcess, game: number, logged: string): Promise<void> => {
    const asked = Date.now();
    // Not asked to close first: the game has the runtime addon, and a close would end it before the
    // keeper or the signal were reached.
    const answered = await server.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop', graceful: false } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    assert.equal(
      get(parseTextContent(answered), 'stopped'),
      true,
      `the stop ends pid ${game}: ${textOf(answered)}`,
    );
    // Said in the answer too, which is where a caller checking the stop looks.
    assert.equal(
      get(parseTextContent(answered), 'endedThrough'),
      logged.includes('through the keeper') ? 'keeper' : 'signal',
      `the answer says how: ${textOf(answered)}`,
    );
    const read = await server.request('tools/call', { name: 'editor_output', arguments: {} });
    const output = textOf(read) ?? '';
    assert.ok(output.includes(logged), `the run says how it was ended, ${logged}: ${output}`);
    // And when, from the keeper's note or the stop seen landing, whichever way it was ended.
    const ended = Date.parse(String(get(parseTextContent(read), 'endedAt')));
    assert.ok(ended >= asked && ended <= Date.now(), `the run says when the stop ended it: ${output}`);
    assert.equal(await games.gone(game, 10_000), true, `pid ${game} should be gone`);
  };
  const replace = async (server: ServerProcess): Promise<void> => {
    const pid = server.child.pid;
    assert.ok(pid !== undefined, 'the server should have a pid');
    await killTheTree(pid);
    // Until it has gone, so whatever it was writing is written before the note is rewritten here.
    for (let waited = 0; waited < 10_000 && isAlive(pid); waited += 50) {
      await delay(50);
    }
    assert.equal(isAlive(pid), false, `the replaced server, pid ${pid}, has gone`);
  };
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Through the keeper"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n\n' +
        '[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );

    const first = await serve();
    assert.equal(get(await status(first), 'game', 'run'), null, 'a status with no run names none');
    const kept = await start(first, true);
    // Written down as the run this project's servers started last, which is what a successor adopts.
    assert.deepEqual(
      [readLatestRun(project, runtime)?.pid, resolve(readLatestRun(project, runtime)?.projectPath ?? '')],
      [kept, resolve(project)],
      'a spawned run is written down as the latest started',
    );
    assert.equal(typeof note()['keeper'], 'string', `the note names the keeper: ${JSON.stringify(note())}`);
    await replace(first);
    assert.ok(isAlive(kept), `the run outlives its server: pid ${kept}`);
    const second = await serve();
    // The status names the run it calls active, and says this server did not start it.
    const adopted = get(await status(second), 'game', 'run');
    assert.equal(get(adopted, 'pid'), kept, `the status names the adopted run: ${JSON.stringify(adopted)}`);
    assert.equal(get(adopted, 'adopted'), true, `and says it was adopted: ${JSON.stringify(adopted)}`);
    assert.equal(
      resolve(String(get(adopted, 'project'))).toLowerCase(),
      resolve(project).toLowerCase(),
      `and whose project it is: ${JSON.stringify(adopted)}`,
    );
    await stop(second, kept, `gdharness ended pid ${kept} through the keeper holding it.`);

    const unanswered = await start(second, true);
    await replace(second);
    const nobody =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\gdharness-keeper-${randomUUID()}`
        : join(runtime, 'nobody.sock');
    writeFileSync(runRecordPath(project, runtime), JSON.stringify({ ...note(), keeper: nobody }), 'utf8');
    const third = await serve();
    await stop(
      third,
      unanswered,
      `gdharness ended pid ${unanswered}, which the operating system described as`,
    );

    // A start that ends the run before it says how, as a stop does.
    const earlier = await start(third, true);
    // A run this server started is named without the mark an adopted one carries.
    const own = get(await status(third), 'game', 'run');
    assert.equal(get(own, 'pid'), earlier, `the status names the run it started: ${JSON.stringify(own)}`);
    assert.equal(get(own, 'adopted'), undefined, `and does not call it adopted: ${JSON.stringify(own)}`);
    const replacing = parseTextContent(
      await third.request(
        'tools/call',
        {
          name: 'editor_run',
          arguments: {
            projectPath: project,
            op: 'start',
            headless: true,
            runtimeWaitMs: WINDOWED_BOOT_MS,
            graceful: false,
          },
        },
        WINDOWED_BOOT_MS + ENGINE_CALL_TIMEOUT_MS,
      ),
    );
    assert.equal(get(replacing, 'endedPreviousRun'), earlier, JSON.stringify(replacing));
    assert.equal(
      get(replacing, 'endedPreviousRunThrough'),
      'keeper',
      `the start says how it ended the run before it: ${JSON.stringify(replacing)}`,
    );
    const replacement = asNumber(get(replacing, 'runtime', 'pid'));
    await games.meet(replacement);
    await stop(third, replacement, `gdharness ended pid ${replacement} through the keeper holding it.`);

    // A keeper answering that the game has gone while it runs: the stop waits on the process, so the
    // answer cannot make a running game read as ended.
    const misled = await start(third, true);
    await replace(third);
    const liar = await listenForTheServer(() => 'gone', null);
    assert.ok(liar !== null, 'the lying keeper listens');
    try {
      writeFileSync(
        runRecordPath(project, runtime),
        JSON.stringify({ ...note(), keeper: liar.address }),
        'utf8',
      );
      // A short stop wait: the game is meant to outlive it, so all of it is waited out.
      const fourth = await serve({ GDHARNESS_STOP_WAIT_MS: '2000' });
      const answered = parseTextContent(
        await fourth.request(
          'tools/call',
          { name: 'editor_run', arguments: { op: 'stop', graceful: false } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
      assert.equal(
        get(answered, 'stopped'),
        false,
        `a game still running is not stopped: ${JSON.stringify(answered)}`,
      );
      assert.equal(get(answered, 'stillGoing'), misled, JSON.stringify(answered));
      assert.equal(await games.runs(misled), true, `pid ${misled} is still running`);
      process.kill(misled);
    } finally {
      liar.close();
    }

    if (process.platform === 'win32') {
      const fifth = await serve();
      const windowed = await start(fifth, false);
      await stop(fifth, windowed, `gdharness ended pid ${windowed} through the keeper holding it.`);
    }
  } finally {
    await games.end();
    for (const server of servers) {
      await server.stop().catch(() => undefined);
    }
    await sweepAKeeperCase(project, runtime);
  }
}

/**
 * A stop asks the game to close the way a player's close does, and ends it otherwise only when the
 * close does not.
 *
 * Reported from game-a as #1121: a stop ended the process, so a game keeping a crash mark until its
 * close never took the mark down. Its next start then reported a crash that had not happened. The
 * game here notes the close request and leaving the tree as files, in
 * a directory of each run's own. One closes, which is the stop the issue asked for. One turns off
 * auto_accept_quit and stays, so the stop sits out the close wait, ends it and says why. One is
 * stopped with graceful: false and sees no close at all. And a start ending the run before it closes
 * that run too.
 *
 * One is stopped during a frame held for four seconds, as a game loading on a loaded machine holds
 * one. Reported from game-b: the runtime answered the close only after its three seconds, so the stop
 * ended the game mid-close and its crash mark stayed. It is given the close wait to answer.
 */
export async function testAStopAsksTheGameToCloseFirst(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('stop asks the game to close regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-close-first-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-close-first-rt-'));
  const notes = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-close-first-notes-'));
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_RUNTIME_DIR: runtime,
      GDHARNESS_CLOSE_WAIT_MS: '6000',
    },
  });
  const games = new MetProcesses();
  const call = async (args: Record<string, unknown>): Promise<unknown> => {
    const response = await server.request(
      'tools/call',
      { name: 'editor_run', arguments: args },
      WINDOWED_BOOT_MS + ENGINE_CALL_TIMEOUT_MS,
    );
    return parseTextContent(response) ?? textOf(response);
  };
  const start = async (name: string, extra: Record<string, unknown> = {}): Promise<unknown> => {
    mkdirSync(join(notes, name));
    const started = await call({
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: WINDOWED_BOOT_MS,
      env: {
        CLOSE_NOTES: join(notes, name),
        ...(extra['env'] === undefined ? {} : asObject(extra['env'], 'the env asked for')),
      },
      ...Object.fromEntries(Object.entries(extra).filter(([key]) => key !== 'env')),
    });
    assert.equal(
      get(started, 'runtime', 'listening'),
      true,
      `the game should announce: ${JSON.stringify(started)}`,
    );
    await games.meet(asNumber(get(started, 'runtime', 'pid')));
    // The runtime is an autoload, in the tree before the main scene, so it can announce before the
    // scene's _ready has run. A stop that kills at once then met a game that had not reached it,
    // and its notes read [] on a loaded Windows runner. Each step is about a game that is running.
    const ready = join(notes, name, 'ready');
    for (const deadline = Date.now() + ENGINE_CALL_TIMEOUT_MS; !existsSync(ready); ) {
      assert.ok(
        Date.now() < deadline,
        `the ${name} game should reach its _ready: ${JSON.stringify(started)}`,
      );
      await delay(50);
    }
    return started;
  };
  const noted = (name: string): string[] => readdirSync(join(notes, name)).toSorted();
  const until = async (name: string, what: string): Promise<void> => {
    for (const deadline = Date.now() + ENGINE_CALL_TIMEOUT_MS; !existsSync(join(notes, name, what)); ) {
      assert.ok(Date.now() < deadline, `the ${name} game should note ${what}`);
      await delay(50);
    }
  };
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Close first"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      [
        'extends Node',
        '',
        'var _busy: bool = OS.get_environment("BUSY") == "1"',
        '',
        '',
        'func _process(_delta: float) -> void:',
        '\tif _busy:',
        '\t\t_busy = false',
        '\t\t_note("busy")',
        '\t\tOS.delay_msec(4000)',
        '',
        '',
        'func _ready() -> void:',
        '\tif OS.get_environment("KEEP_OPEN") == "1":',
        '\t\tget_tree().auto_accept_quit = false',
        '\t_note("ready")',
        '',
        '',
        'func _notification(what: int) -> void:',
        '\tif what == NOTIFICATION_WM_CLOSE_REQUEST:',
        '\t\t_note("close_request")',
        '\telif what == NOTIFICATION_EXIT_TREE:',
        '\t\t_note("exit_tree")',
        '',
        '',
        'func _note(what: String) -> void:',
        '\tvar _made: Error = DirAccess.make_dir_absolute(OS.get_environment("CLOSE_NOTES").path_join(what))',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    await server.initialize('regression-test');

    const closing = await start('closes');
    const closed = await call({ op: 'stop' });
    const closedShown = JSON.stringify(closed);
    assert.equal(get(closed, 'stopped'), true, closedShown);
    assert.equal(get(closed, 'endedThrough'), 'close', `the close ended it: ${closedShown}`);
    assert.equal(get(closed, 'exitCode'), 0, `with its own exit code: ${closedShown}`);
    assert.equal(get(closed, 'exitSignal'), undefined, closedShown);
    assert.equal(get(closed, 'notClosedBecause'), undefined, closedShown);
    assert.match(
      text(get(closed, 'note')),
      /^The game was asked to close, as a player's close asks it, and exited/,
      closedShown,
    );
    assert.deepEqual(noted('closes'), ['close_request', 'exit_tree', 'ready'], 'its own close ran');
    assert.equal(isAlive(asNumber(get(closing, 'runtime', 'pid'))), false, 'and it has gone');

    // A game that does not quit on a close is given the wait and then ended, as a stop always did.
    const staying = await start('stays', { env: { KEEP_OPEN: '1' } });
    const kept = await call({ op: 'stop' });
    const keptShown = JSON.stringify(kept);
    assert.equal(get(kept, 'stopped'), true, keptShown);
    assert.match(text(get(kept, 'endedThrough')), /^(keeper|signal)$/, keptShown);
    assert.match(
      text(get(kept, 'notClosedBecause')),
      /^it was asked to close and was still running 6 seconds later\. Its tree does not quit on a close by itself \(auto_accept_quit is off\)/,
      keptShown,
    );
    assert.match(
      text(get(kept, 'note')),
      /It was asked to close first and was not ended by that: it was asked/,
      keptShown,
    );
    assert.match(text(get(kept, 'note')), /Ended that way, the game ran none of its own close\./, keptShown);
    assert.deepEqual(noted('stays'), ['close_request', 'ready'], 'the close reached it and it stayed');
    assert.equal(isAlive(asNumber(get(staying, 'runtime', 'pid'))), false, 'and it has gone');

    // Stopped while a frame holds it: the close is answered once the frame ends, and runs.
    const busy = await start('busy', { env: { BUSY: '1' } });
    await until('busy', 'busy');
    const waited = await call({ op: 'stop' });
    const waitedShown = JSON.stringify(waited);
    assert.equal(get(waited, 'endedThrough'), 'close', `the close ended it: ${waitedShown}`);
    assert.equal(get(waited, 'notClosedBecause'), undefined, waitedShown);
    assert.deepEqual(noted('busy'), ['busy', 'close_request', 'exit_tree', 'ready'], 'its own close ran');
    assert.equal(isAlive(asNumber(get(busy, 'runtime', 'pid'))), false, 'and it has gone');

    // Asked not to: no close reaches the game.
    await start('killed');
    const killed = await call({ op: 'stop', graceful: false });
    const killedShown = JSON.stringify(killed);
    assert.equal(get(killed, 'stopped'), true, killedShown);
    assert.match(text(get(killed, 'endedThrough')), /^(keeper|signal)$/, killedShown);
    assert.equal(get(killed, 'notClosedBecause'), undefined, killedShown);
    assert.match(
      text(get(killed, 'note')),
      /It was not asked to close first, since graceful was false, so it ran none of its own close/,
      killedShown,
    );
    assert.deepEqual(noted('killed'), ['ready'], 'no close reached it');

    // A runtime announced under the game's number for another project is not asked: a close ends a
    // game as surely as a kill, and the number alone does not say whose game it is.
    const disowned = asNumber(get(await start('disowned'), 'runtime', 'pid'));
    const announcement = readdirSync(runtime, { recursive: true, encoding: 'utf8' })
      .map((name) => join(runtime, name))
      .find((file) => {
        try {
          return get(JSON.parse(readFileSync(file, 'utf8')) as unknown, 'pid') === disowned;
        } catch {
          return false;
        }
      });
    assert.ok(announcement !== undefined, `the game's announcement under ${runtime}`);
    const announced = asObject(JSON.parse(readFileSync(announcement, 'utf8')), "the game's announcement");
    const elsewhere = join(notes, 'elsewhere');
    writeFileSync(
      announcement,
      JSON.stringify({ ...announced, project: { name: 'Elsewhere', path: elsewhere } }),
    );
    const refused = await call({ op: 'stop' });
    const refusedShown = JSON.stringify(refused);
    assert.equal(get(refused, 'stopped'), true, refusedShown);
    assert.match(text(get(refused, 'endedThrough')), /^(keeper|signal)$/, refusedShown);
    assert.equal(
      get(refused, 'notClosedBecause'),
      `the runtime announced under pid ${disowned} is a game of ${elsewhere}, not of this run's project`,
      refusedShown,
    );
    assert.deepEqual(noted('disowned'), ['ready'], 'no close reached it');

    // A start that ends the run before it closes that run the same way.
    await start('replaced');
    const replacing = await start('replacing');
    assert.equal(
      get(replacing, 'endedPreviousRunThrough'),
      'close',
      `the start closed the run before it: ${JSON.stringify(replacing)}`,
    );
    assert.deepEqual(noted('replaced'), ['close_request', 'exit_tree', 'ready'], 'the replaced run closed');
    const last = await call({ op: 'stop' });
    assert.equal(get(last, 'endedThrough'), 'close', JSON.stringify(last));
  } finally {
    await games.end();
    await server.stop().catch(() => undefined);
    sweep(project);
    sweep(runtime);
    sweep(notes);
  }
}

/**
 * A headless run that quits on its own still has its output read back.
 *
 * That is the ordinary shape of a headless run, not an edge case: a bench, a report, a one-shot
 * tool scene all print an answer and call quit. editor_run dropped its reference to the process
 * the moment it exited, so the log went with it and editor_output answered "No game is running"
 * about a run that had just finished printing. Everything needed was already there: spawnGame
 * keeps the log and records exitCode, and editor_output reports `running: false` off it.
 */
export async function testAFinishedRunCanStillBeRead(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('finished-run output regression skipped (Godot not found)');
    return;
  }

  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-finished-run-'));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="FinishedRun"\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(projectDir, 'main.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tprint("the answer is 42")\n\tfor _i in 5:\n\t\tprint("once per frame")\n\tget_tree().quit()\n',
    );
    writeFileSync(
      join(projectDir, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );

    await withStdioServer(
      async (call) => {
        const started: unknown = JSON.parse(
          await call(
            'editor_run',
            { projectPath: projectDir, op: 'start', headless: true },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        assert.equal(get(started, 'started'), true, JSON.stringify(started));

        // It quits itself, so there is nothing to stop and nothing to wait on but the exit.
        let output: unknown = null;
        for (let attempt = 0; attempt < 100; attempt += 1) {
          await delay(200);
          const answered = await call('editor_output', { limit: 200 }, ENGINE_CALL_TIMEOUT_MS);
          assert.doesNotMatch(
            answered,
            /No game is running/,
            'a finished run is still the run editor_output answers about',
          );
          output = JSON.parse(answered);
          if (get(output, 'running') === false) {
            break;
          }
        }

        assert.equal(
          get(output, 'running'),
          false,
          `it should report as finished: ${JSON.stringify(output)}`,
        );
        assert.equal(get(output, 'exitCode'), 0, JSON.stringify(output));
        const printed = asArray(get(output, 'entries')).map((entry) => text(get(entry, 'text')));
        assert.ok(
          printed.some((line) => line.includes('the answer is 42')),
          `what it printed before quitting survives:\n${JSON.stringify(output, null, 2)}`,
        );
        // A line printed again and again comes back once, counted, as a per-frame print would.
        assert.deepEqual(
          asArray(get(output, 'entries'))
            .filter((entry) => text(get(entry, 'text')) === 'once per frame')
            .map((entry) => get(entry, 'times')),
          [5],
          `repeated lines fold:\n${JSON.stringify(output, null, 2)}`,
        );

        // And a readable log is not a debug session. The refusal names which of the two states it
        // is in, because "nothing ran" and "it finished" are answered by different things.
        const refused = await call('debug_state', { op: 'stack' });
        assert.match(
          refused,
          /already finished \(exit code 0\)/,
          'a finished run is not something the debugger can answer for',
        );
        assert.match(refused, /editor_output still reads what it printed/, refused);

        // editor_status agrees it is not active, so "is something running" stays a real question.
        const status: unknown = JSON.parse(await call('editor_status', {}, ENGINE_CALL_TIMEOUT_MS));
        assert.equal(get(status, 'game', 'processActive'), false, JSON.stringify(status));

        // And who ended it, which is the question a bench that stopped mid-measurement asks. This
        // one quit on its own, and the answer says so rather than leaving the two silences to be
        // told apart by guesswork: a run gdharness ended looks exactly like one that died.
        assert.equal(get(output, 'endedBy'), null, `nothing ended it: ${JSON.stringify(output)}`);
        // A clean exit is not one of the two silences, so the note says that rather than leaving
        // the question open: this scene printed its answer and quit, which is what exit code 0
        // means and what reading it as an incident got wrong on every finish.
        assert.match(
          text(get(output, 'note')),
          /quit on its own, cleanly: exit code 0/,
          `and the note says so: ${JSON.stringify(output)}`,
        );

        // The start names the file it is writing, so a watch can be armed off the start. Learning
        // it from a second call is where a name gets reconstructed from the clock instead, and a
        // tail on a path that does not exist reports nothing, which reads exactly like a run that
        // has not printed yet. Both calls naming the same file is the part that matters: two
        // answers about where the output is would be the same guess wearing a different hat.
        const named = text(get(started, 'transcript'));
        assert.equal(named, text(get(output, 'transcript')), JSON.stringify(started));
        assert.ok(
          readFileSync(named, 'utf8').includes('the answer is 42'),
          `and the file it named holds what the run printed: ${named}`,
        );

        // A stop after it quit ends nothing, and the run is still answered as the one that quit on
        // its own. The stop keeps the run it was asked about, so marking it on the way through
        // would have this server claim an exit it had nothing to do with.
        const late: unknown = JSON.parse(await call('editor_run', { op: 'stop' }, ENGINE_CALL_TIMEOUT_MS));
        assert.equal(get(late, 'exitedBeforeStop'), true, JSON.stringify(late));
        const afterStop: unknown = JSON.parse(
          await call('editor_output', { limit: 200 }, ENGINE_CALL_TIMEOUT_MS),
        );
        assert.equal(get(afterStop, 'endedBy'), null, `still nothing ended it: ${JSON.stringify(afterStop)}`);
        assert.match(
          text(get(afterStop, 'note')),
          /quit on its own, cleanly: exit code 0/,
          JSON.stringify(afterStop),
        );
      },
      { GODOT_PATH: godotPath },
    );
  } finally {
    sweep(projectDir);
  }
}

/**
 * The sweep before a run keeps the logs of the most recent runs that ended without passing. It
 * removed all of them, so running the one suite that had crashed an engine, to reproduce it, took
 * the log that explained the crash.
 */
export async function testAFailedRunsLogsOutlastTheNextRun(): Promise<void> {
  const runs = mkdtempSync(join(tmpdir(), 'gdharness-kept-runs-'));
  try {
    const ended = spawnSyncHidden(process.execPath, ['-e', '0']).pid;
    assert.ok(ended > 0, `a process that has ended: ${String(ended)}`);
    const endedRuns = Array.from({ length: KEPT_RUN_DIRECTORIES + 2 }, (_, at) => `${1000 + at}-${ended}`);
    // The oldest by start time, which is not the order the directory lists them in.
    const live = `999-${String(process.pid)}`;
    for (const entry of [...endedRuns, live, 'stray']) {
      mkdirSync(join(runs, entry, 'engine-0'), { recursive: true });
      writeFileSync(join(runs, entry, 'engine-0', 'engine.log'), entry);
    }
    assert.deepEqual(sweepRunDirectories(runs), [], 'nothing holds a directory, so none is left');
    assert.deepEqual(
      readdirSync(runs).toSorted(),
      [...endedRuns.slice(2), live].toSorted(),
      'the five newest ended runs and the one still going stay, and the rest go',
    );
    assert.equal(
      readFileSync(join(runs, endedRuns.at(-1) ?? '', 'engine-0', 'engine.log'), 'utf8'),
      endedRuns.at(-1),
      'with their logs',
    );

    // An engine that outlived its run, in a directory the sweep removes. Windows refuses to remove a
    // directory a process runs in, which ended the next gdharness test on EBUSY.
    const outlived = `1-${String(ended)}`;
    mkdirSync(join(runs, outlived, 'engine-0'), { recursive: true });
    writeFileSync(join(runs, outlived, 'engine-0', 'engine.log'), outlived);
    const holder = spawnHidden(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], {
      cwd: join(runs, outlived, 'engine-0'),
      stdio: 'ignore',
    });
    try {
      await delay(500);
      const held = sweepRunDirectories(runs);
      const windows = process.platform === 'win32';
      assert.deepEqual(held, windows ? [join(runs, outlived)] : [], 'the held directory is left and named');
      assert.equal(existsSync(join(runs, outlived)), windows, 'where the platform holds it');
      assert.deepEqual(
        readdirSync(runs)
          .filter((entry) => entry !== outlived)
          .toSorted(),
        [...endedRuns.slice(2), live].toSorted(),
        'and the rest of the sweep goes ahead',
      );
      assert.match(heldRunSaid(join(runs, outlived)), /^left .+, which another process holds/);
    } finally {
      holder.kill();
      await exitOf(holder);
    }
  } finally {
    rmSync(runs, { recursive: true, force: true });
  }
}

/**
 * A run of a scene under a folder the project lists as quiet neither serves nor announces, and nor
 * do the engines it starts. A run started to be profiled from its start does.
 *
 * Reported from game-b as #1197: a bench is handed to the engine as a scene, the way a screen is,
 * so the runtime announced it as the game for the twenty minutes it ran, and each worker engine it
 * started as another, all under the project's own path. Each game refused it in its own loader. The
 * issue's four checks, on a real headless engine:
 * - the bench is quiet, given as a `res://` path or as an absolute one
 * - a profiled bench is served, and the worker it starts is not, since it inherits the bench's
 *   environment
 * - a screen is served
 * - with the setting absent the bench is served.
 *
 * Every quiet run is paired with its scene saying it ran.
 */
export async function testAQuietSceneIsNotServed(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('quiet scene regression skipped (Godot not found)');
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-quiet-scenes-'));
  const project = join(scratch, 'project');
  const ended = new MetProcesses();
  try {
    mkdirSync(join(project, 'tests'), { recursive: true });
    mkdirSync(join(project, 'ui'), { recursive: true });
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    const settings =
      'config_version=5\n\n[application]\nconfig/name="Quiet"\n\n[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n';
    const quiet = `${settings}\n[gdharness]\n\nruntime/quiet_scenes_under=PackedStringArray("res://tests/")\n`;
    writeFileSync(
      join(project, 'scene.gd'),
      [
        'extends Node',
        '',
        '',
        'func _ready() -> void:',
        '\tprint("SCENE READY ", scene_file_path)',
        '\tif OS.get_environment("SPAWN_WORKER") == "1":',
        '\t\tvar worker_args: PackedStringArray = ["--headless", "--path", ProjectSettings.globalize_path("res://"), "res://tests/worker.tscn"]',
        '\t\tprint("WORKER ", OS.create_process(OS.get_executable_path(), worker_args))',
        '\tawait get_tree().create_timer(2.0).timeout',
        '\tget_tree().quit()',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'worker.gd'),
      [
        'extends Node',
        '',
        '',
        'func _ready() -> void:',
        '\tvar _made: Error = DirAccess.make_dir_absolute(OS.get_environment("WORKER_NOTES").path_join("ready"))',
        '\tawait get_tree().create_timer(2.0).timeout',
        '\tget_tree().quit()',
        '',
      ].join('\n'),
    );
    const scene = (script: string): string =>
      `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://${script}" id="1"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n`;
    writeFileSync(join(project, 'tests', 'bench_run.tscn'), scene('scene.gd'));
    writeFileSync(join(project, 'tests', 'worker.tscn'), scene('worker.gd'));
    writeFileSync(join(project, 'ui', 'match.tscn'), scene('scene.gd'));

    const { GDHARNESS_PROFILE_FROM_START: _inherited, ...base } = process.env;
    let runs = 0;
    const run = async (
      sceneArgument: string,
      projectSettings: string,
      extra: Record<string, string> = {},
    ): Promise<{ said: string; announced: boolean; runtime: string; notes: string }> => {
      runs += 1;
      const runtime = join(scratch, `runtime-${String(runs)}`);
      const notes = join(scratch, `notes-${String(runs)}`);
      mkdirSync(runtime);
      mkdirSync(notes);
      writeFileSync(join(project, 'project.godot'), projectSettings);
      const game = spawnHidden(engine, ['--headless', '--path', project, sceneArgument], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...base, GDHARNESS_RUNTIME_DIR: runtime, WORKER_NOTES: notes, ...extra },
      });
      let said = '';
      game.stdout.on('data', (chunk: Buffer) => {
        said += String(chunk);
      });
      game.stderr.on('data', (chunk: Buffer) => {
        said += String(chunk);
      });
      const pid = game.pid ?? 0;
      await ended.meet(pid);
      let announced = false;
      for (let waited = 0; waited < 60_000 && game.exitCode === null; waited += 100) {
        announced ||= existsSync(join(runtime, `runtime-${String(pid)}.json`));
        await delay(100);
      }
      return { said, announced, runtime, notes };
    };
    const listening = '[gdharness] runtime listening on';
    const ranQuietly = (what: string, ran: { said: string; announced: boolean }, path: string): void => {
      assert.ok(ran.said.includes(`SCENE READY ${path}`), `${what}: the scene ran:\n${ran.said}`);
      assert.ok(!ran.said.includes(listening), `${what}: and nothing listened:\n${ran.said}`);
      assert.equal(ran.announced, false, `${what}: nor announced:\n${ran.said}`);
    };
    const served = (what: string, ran: { said: string; announced: boolean }, path: string): void => {
      assert.ok(ran.said.includes(`SCENE READY ${path}`), `${what}: the scene ran:\n${ran.said}`);
      assert.ok(ran.said.includes(listening), `${what}: and the runtime listened:\n${ran.said}`);
      assert.equal(ran.announced, true, `${what}: and announced:\n${ran.said}`);
    };

    const bench = 'res://tests/bench_run.tscn';
    ranQuietly('a bench', await run(bench, quiet), bench);
    ranQuietly(
      'a bench named by its absolute path',
      await run(join(project, 'tests', 'bench_run.tscn'), quiet),
      bench,
    );

    const profiled = await run(bench, quiet, { GDHARNESS_PROFILE_FROM_START: '1', SPAWN_WORKER: '1' });
    served('a bench profiled from its start', profiled, bench);
    const worker = Number(/WORKER (\d+)/.exec(profiled.said)?.[1] ?? '0');
    assert.ok(worker > 0, `the profiled bench started a worker:\n${profiled.said}`);
    await ended.meet(worker);
    let workerAnnounced = false;
    for (let waited = 0; waited < 60_000 && isAlive(worker); waited += 100) {
      workerAnnounced ||= existsSync(join(profiled.runtime, `runtime-${String(worker)}.json`));
      await delay(100);
    }
    assert.ok(existsSync(join(profiled.notes, 'ready')), 'the worker ran its scene');
    assert.equal(
      workerAnnounced,
      false,
      'and the worker, which inherits the bench environment, did not announce',
    );

    served('a screen', await run('res://ui/match.tscn', quiet), 'res://ui/match.tscn');
    served('a bench with no quiet folders', await run(bench, settings), bench);
  } finally {
    await ended.end();
    sweep(scratch);
  }
}
