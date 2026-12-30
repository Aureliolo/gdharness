import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { alive } from '../../src/alive.js';
import { DEBUG_REQUESTS, type DebugRequest, debugRequestOf } from '../../src/debug-requests.js';
import { engineJobName } from '../../src/desktop.js';
import {
  askTheKeepersDebugger,
  askTheKeeperToStop,
  endedOnce,
  listenForTheServer,
} from '../../src/keeper-channel.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { isRecord } from '../support/json-rpc.js';
import { answeredWithin, delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

export async function testTheKeeperAnswersItsDebuggersQuestions(): Promise<void> {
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

export async function testADebugRequestIsCheckedAgainstItsTable(): Promise<void> {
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
    messages: { op: 'messages' },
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
