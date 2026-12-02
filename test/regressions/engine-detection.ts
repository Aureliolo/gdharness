import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { versionNamed, versionPrinted } from '../../src/engine-launch.js';
import type { Judged, Located } from '../../src/godot-path.js';
import { GodotLocator, VERSION_ANSWER_MS, VERSION_STARTS, versionStartOf } from '../../src/godot-path.js';
import { unmodelledAnswer } from '../../src/server/answers.js';
import { runHidden, spawnSyncHidden } from '../../src/spawn.js';
import { withHome } from '../support/cli-home.js';
import { get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * A GODOT_PATH that names something broken is refused as that. The refusal names the path and the
 * fault.
 *
 * The locator answered null for two states: nothing set and nothing found, and a variable set to
 * something that does not answer. Both became "No Godot executable found. Set GODOT_PATH", which
 * told somebody who had set it to set it, and never named what they had set or why it was refused.
 * The two states also call for opposite next steps, since the first is a machine without an engine
 * and the second is one line in a config.
 *
 * Both broken shapes, because they fail in different places: a path that is not there never
 * reaches the engine, and a file that is there and is not an engine fails inside `--version`, and a
 * fixture holding only the first would pass a locator that had gone back to null for the second.
 * The nothing-set answer is held beside them as the positive, from the same server shape.
 */
export async function testAnEngineThatDoesNotAnswerIsNamed(): Promise<void> {
  const missing = join(tmpdir(), 'gdharness-no-such-engine');
  const notAnEngine = join(process.cwd(), 'package.json');
  const project = mkdtempSync(join(tmpdir(), 'gdharness-no-engine-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');

  const folder = mkdtempSync(join(tmpdir(), 'gdharness-engine-folder-'));
  // The program running this case is a real one that exits 0 on --version and is no engine.
  const printedByThis = (await runHidden(process.execPath, ['--version'])).stdout.trim();
  const quotedPrint = JSON.stringify(printedByThis).replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  for (const [label, path, reason] of [
    ['a path that is not there', missing, /does not exist/],
    ['a file that is not an engine', notAnEngine, /does not answer --version/],
    ['a folder', folder, /is a folder, not a program/],
    [
      'a program that is no engine',
      process.execPath,
      new RegExp(`is not a Godot engine: --version printed ${quotedPrint}`, 'u'),
    ],
  ] as const) {
    const server = new ServerProcess({ env: { GODOT_PATH: path } });
    try {
      await server.initialize('regression-test');
      const status = parseTextContent(
        await server.request('tools/call', { name: 'editor_status', arguments: {} }),
      );
      assert.equal(get(status, 'godot', 'path'), null, `${label}: no engine is reported`);
      const problem = text(get(status, 'godot', 'problem'));
      assert.match(problem, /GODOT_PATH is set to/, `${label}: and why is said in editor_status: ${problem}`);
      assert.ok(problem.includes(path), `${label}: naming the path that was set: ${problem}`);
      assert.match(problem, reason, `${label}: and what is wrong with it: ${problem}`);

      const refused =
        textOf(
          await server.request('tools/call', {
            name: 'project_import',
            arguments: { projectPath: project, op: 'refresh_classes' },
          }),
        ) ?? '';
      assert.match(
        refused,
        /GODOT_PATH is set to/,
        `${label}: a tool that needs the engine says the same: ${refused}`,
      );
      assert.match(
        refused,
        /Point GODOT_PATH at a Godot 4\.7 or newer executable/,
        `${label}: and what to do: ${refused}`,
      );
      assert.doesNotMatch(
        refused,
        /No Godot executable found/,
        `${label}: rather than the answer for nothing set`,
      );
    } finally {
      await server.stop();
    }
  }
  sweep(project, folder);
}

/**
 * A server answers its first request while its engine has yet to answer `--version`.
 *
 * The engine was looked for before stdio opened, and on a loaded Windows runner a fresh copy's first
 * starts held server/discover past the client's thirty seconds. The stand-in waits on its input as
 * a hung engine would, and leaves when the server's end closes it.
 */
export async function testAServerAnswersBeforeItsEngineDoes(): Promise<void> {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-slow-engine-'));
  let engine = process.env['ComSpec'] ?? 'C:\\Windows\\System32\\cmd.exe';
  if (process.platform !== 'win32') {
    engine = join(dir, 'godot');
    writeFileSync(engine, '#!/bin/sh\nread line\n', { mode: 0o755 });
  }
  const server = new ServerProcess({ env: { GODOT_PATH: engine } });
  try {
    const answer = await server.request('server/discover', {}, 10_000);
    assert.ok(answer.result !== undefined, `discover is answered: ${JSON.stringify(answer)}`);
    assert.match(server.stderr, /gdharness running on stdio/);
    assert.doesNotMatch(
      server.stderr,
      /Using Godot at|GODOT_PATH is set to/,
      'while the engine has yet to answer',
    );
  } finally {
    await server.stop();
    sweep(dir);
  }
}

/**
 * An engine that crashes as it starts is asked again, and refused only once it answers as something
 * else.
 *
 * Godot on Windows crashes now and then at start under load with 0xC06D007F and prints nothing, and
 * one such `--version` start refused a GODOT_PATH naming a working engine, which failed a gate's
 * setup outright, with only "Command failed" to go on. A crash says nothing about what the path is,
 * so only an answer decides: output with a failing exit, or a program that cannot be started. The
 * crash code and what was printed go into the reason, and a path that only crashed is asked afresh
 * by the next find rather than refused from memory.
 *
 * The real runs at the end hold what the injected errors stand for: a child that exits is reported
 * with its code and its output, which every case above takes as given.
 */
export async function testAnEngineThatCrashesAtStartIsAskedAgain(): Promise<void> {
  const before = process.env['GODOT_PATH'];
  const path = join(process.cwd(), 'package.json');
  const failure = (fields: Record<string, unknown>): Error =>
    Object.assign(new Error('Command failed'), fields);
  const startCrash = failure({ code: 0xc06d007f, signal: null, stdout: '', stderr: '' });
  const version = '4.7.2.stable.official.0123456789';
  const located = async (
    answers: readonly (Error | null)[],
  ): Promise<{ found: Located; judged: Judged; starts: number; waits: number[] }> => {
    let starts = 0;
    const waits: number[] = [];
    const locator = new GodotLocator({
      start: () => {
        const answer = answers[Math.min(starts, answers.length - 1)] ?? null;
        starts += 1;
        return answer === null ? Promise.resolve({ stdout: `${version}\n` }) : Promise.reject(answer);
      },
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    });
    const found = await locator.find();
    const startsToFind = starts;
    // The same path judged directly on a locator of its own, from the same script of answers.
    starts = 0;
    const alone = new GodotLocator({
      start: () => {
        const answer = answers[Math.min(starts, answers.length - 1)] ?? null;
        starts += 1;
        return answer === null ? Promise.resolve({ stdout: `${version}\n` }) : Promise.reject(answer);
      },
      sleep: () => Promise.resolve(),
    });
    const judged = await alone.judge(path);
    assert.equal(starts, startsToFind, 'find and judge start the path as often as each other');
    return { found, judged, starts: startsToFind, waits };
  };
  try {
    process.env['GODOT_PATH'] = path;

    const recovered = await located([startCrash, null]);
    assert.deepEqual(
      recovered.found,
      { ok: true, path, version },
      'an engine that crashed once and then answered is found',
    );
    assert.deepEqual(recovered.judged, { ok: true, path, version }, 'and judged');
    assert.equal(recovered.starts, 2, 'after a second start');
    assert.deepEqual(recovered.waits, [500], 'with a wait between them');

    const silent = await located([failure({ code: 1, signal: null, stdout: '', stderr: '' }), null]);
    assert.deepEqual(
      silent.found,
      { ok: true, path, version },
      'a failing exit that printed nothing is a crash too',
    );

    const signalled = await located([
      failure({ code: null, signal: 'SIGSEGV', stdout: '', stderr: '' }),
      null,
    ]);
    assert.deepEqual(signalled.found, { ok: true, path, version }, 'and so is a signal');

    const refused = await located([
      failure({ code: 2, signal: null, stdout: '', stderr: 'unknown option --version\n' }),
    ]);
    assert.equal(refused.starts, 1, 'a program that answers is asked once');
    assert.deepEqual(
      refused.found,
      {
        ok: false,
        named: path,
        reason: 'does not answer --version: it exited 2 and printed "unknown option --version"',
      },
      'and refused with its exit code and what it printed',
    );

    const unstartable = await located([failure({ code: 'EACCES', errno: -13 })]);
    assert.equal(unstartable.starts, 1, 'a file that cannot be started is asked once');
    assert.deepEqual(
      unstartable.found,
      {
        ok: false,
        named: path,
        reason: 'does not answer --version: it could not be started: Command failed',
      },
      'and refused as that',
    );

    let starts = 0;
    const waits: number[] = [];
    const crashing = new GodotLocator({
      start: async () => {
        starts += 1;
        return await Promise.reject(startCrash);
      },
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    });
    const crashed = await crashing.find();
    assert.equal(starts, VERSION_STARTS, 'an engine that crashes every time is started as often as allowed');
    assert.deepEqual(waits, [500, 1000, 2000, 4000], 'with longer waits between');
    assert.deepEqual(
      crashed,
      {
        ok: false,
        named: path,
        reason:
          'crashed on each of 5 starts with --version, the last time it exited 0xC06D007F and printed nothing',
      },
      'and refused naming the crash code',
    );
    await crashing.find();
    assert.equal(starts, 2 * VERSION_STARTS, 'a path that only crashed is asked again by the next find');
    const together = await Promise.all([crashing.find(), crashing.find()]);
    assert.equal(starts, 3 * VERSION_STARTS, 'two finds at once share one search');
    assert.deepEqual(together[0], together[1], 'and its answer');

    const signed = versionStartOf(
      failure({ code: Math.trunc(0xc06d007f), signal: null, stdout: '', stderr: '' }),
    );
    assert.deepEqual(
      signed,
      { kind: 'crashed', said: 'it exited 0xC06D007F and printed nothing' },
      'an exception code read as a signed number is the same crash',
    );

    const exiting = async (script: string): Promise<unknown> => {
      try {
        await runHidden(process.execPath, ['-e', script]);
        return null;
      } catch (error) {
        return error;
      }
    };
    assert.deepEqual(
      versionStartOf(await exiting('process.stderr.write("not an engine"); process.exit(3)')),
      { kind: 'refused', said: 'it exited 3 and printed "not an engine"' },
      'a real child that prints and fails is read with its code and output',
    );
    assert.deepEqual(
      versionStartOf(await exiting('process.exit(3)')),
      { kind: 'crashed', said: 'it exited 3 and printed nothing' },
      'and one that fails silently is a crash',
    );
  } finally {
    if (before === undefined) {
      delete process.env['GODOT_PATH'];
    } else {
      process.env['GODOT_PATH'] = before;
    }
  }
}

/**
 * A locator that has answered is asked again when the engine appears at the path after the server
 * started, and when the engine it found has gone, since the file system is cheap to ask and the
 * answer of a server's whole life is not.
 */
export async function testALocatorAsksAgainWhenTheEngineAppearsOrGoes(): Promise<void> {
  const before = process.env['GODOT_PATH'];
  const root = mkdtempSync(join(tmpdir(), 'gdharness-engine-moves-'));
  const path = join(root, 'godot.exe');
  const missing = { ok: false, named: path, reason: 'does not exist' } as const;
  let starts = 0;
  const version = '4.7.2.stable.official.0123456789';
  const locator = new GodotLocator({
    start: () => {
      starts += 1;
      return Promise.resolve({ stdout: `${version}\n` });
    },
    sleep: () => Promise.resolve(),
  });
  try {
    process.env['GODOT_PATH'] = path;
    assert.deepEqual(await locator.find(), missing, 'before the engine is installed');
    assert.equal(starts, 0, 'nothing was started');
    writeFileSync(path, '');
    assert.deepEqual(await locator.find(), { ok: true, path, version }, 'once it is installed');
    assert.deepEqual(await locator.find(), { ok: true, path, version }, 'and again');
    assert.equal(starts, 1, 'the engine answered once');
    rmSync(path);
    assert.deepEqual(await locator.find(), missing, 'after it is deleted');
    assert.equal(
      GodotLocator.refusal(missing).message,
      `GODOT_PATH is set to ${path}, which does not exist.`,
      'and the refusal says why',
    );
  } finally {
    if (before === undefined) {
      delete process.env['GODOT_PATH'];
    } else {
      process.env['GODOT_PATH'] = before;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * Whether a path is an engine is answered one way, for every caller: it exists, is a file, and
 * prints a Godot version for `--version`.
 *
 * Five judges answered differently. A program that exits 0 on `--version` passed as an engine, a
 * folder was told as a sentence about PATH, a missing file and a folder were started, and the
 * version was read by a second start that dropped it after one crash. Here a folder and a missing
 * file are refused without a start, a real program that is no engine is refused quoting what it
 * printed, the version comes from the start that judged the path, and a bare `godot` is asked on
 * every call since only the system can look it up.
 */
export async function testAPathIsJudgedAnEngineOneWay(): Promise<void> {
  const before = process.env['GODOT_PATH'];
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-judge-'));
  const version = '4.7.2.stable.official.0123456789';
  const quick = (): Promise<void> => Promise.resolve();
  try {
    const folder = join(root, 'folder');
    mkdirSync(folder);
    const missing = join(root, 'missing.exe');
    let counted = 0;
    const counting = new GodotLocator({
      start: () => {
        counted += 1;
        return Promise.resolve({ stdout: `${version}\n` });
      },
      sleep: quick,
    });
    for (const [path, reason] of [
      [folder, 'is a folder, not a program'],
      [missing, 'does not exist'],
    ] as const) {
      assert.deepEqual(await counting.judge(path), { ok: false, named: path, reason }, reason);
      process.env['GODOT_PATH'] = path;
      assert.deepEqual(await counting.find(), { ok: false, named: path, reason }, `${reason}, as GODOT_PATH`);
    }
    assert.equal(counted, 0, 'neither was started');

    // A real program that exits 0 on --version and is no engine, by the default start.
    const printed = (await runHidden(process.execPath, ['--version'])).stdout.trim();
    assert.deepEqual(
      await new GodotLocator().judge(process.execPath),
      {
        ok: false,
        named: process.execPath,
        reason: `is not a Godot engine: --version printed ${JSON.stringify(printed)}`,
      },
      'a program that exits 0 is refused with what it printed',
    );
    const file = join(root, 'godot.exe');
    writeFileSync(file, 'a');
    const silent = await new GodotLocator({
      start: () => Promise.resolve({ stdout: '' }),
      sleep: quick,
    }).judge(file);
    assert.ok(
      !silent.ok && silent.reason.startsWith('is not a Godot engine'),
      `and so is one that prints nothing: ${JSON.stringify(silent)}`,
    );

    // The shape of a version, once, for the judge and the flag.
    assert.equal(versionPrinted('4.7.2\n'), null, 'three numbers alone are not an engine version');
    assert.equal(versionPrinted(`${version}\r\n`), version, 'a full version with its carriage return is');
    assert.equal(versionPrinted(`a warning\n${version}\n`), version, 'a line before it is passed over');
    assert.equal(versionNamed('4.7.2'), '4.7.2', 'the flag takes numbers alone');
    assert.equal(versionNamed(version), version, 'and what an engine prints');

    // One start for two calls, a second once the file is another build.
    let starts = 0;
    const answering = new GodotLocator({
      start: () => {
        starts += 1;
        return Promise.resolve({ stdout: `${version}\n` });
      },
      sleep: quick,
    });
    const answered = { ok: true, path: file, version } as const;
    assert.deepEqual(await answering.judge(file), answered, 'the version is the one printed');
    assert.deepEqual(await answering.judge(file), answered, 'and the same again');
    assert.equal(starts, 1, 'from one start');
    writeFileSync(file, 'a longer file');
    assert.deepEqual(await answering.judge(file), answered, 'a rewritten file is judged again');
    assert.equal(starts, 2, 'by a second start');
    assert.equal(answering.ownVersion(), null, 'a judge alone is no engine of this server');
    process.env['GODOT_PATH'] = file;
    assert.deepEqual(await answering.find(), answered, 'the search answers with the version');
    assert.equal(answering.ownVersion(), version, 'which is read back without a start');
    assert.equal(starts, 2, 'the build was already judged');

    // A bare godot is looked up by the system alone, so neither its refusal nor its answer is kept.
    const notFound = Object.assign(new Error('spawn godot ENOENT'), { code: 'ENOENT' });
    const first = '4.7.2.stable.official.aaaaaaaaaa';
    const second = '4.7.3.stable.official.bbbbbbbbbb';
    const script: (() => Promise<{ stdout: string }>)[] = [
      () => Promise.reject(notFound),
      () => Promise.resolve({ stdout: `${first}\n` }),
      () => Promise.resolve({ stdout: `${second}\n` }),
    ];
    let bareStarts = 0;
    const bare = new GodotLocator({
      start: () => {
        const next = script[bareStarts];
        bareStarts += 1;
        return next === undefined ? Promise.reject(notFound) : next();
      },
      sleep: quick,
    });
    process.env['GODOT_PATH'] = 'godot';
    const refused = await bare.find();
    assert.ok(
      !refused.ok && 'reason' in refused && refused.reason.startsWith('does not answer --version'),
      `a bare name that cannot be started is refused: ${JSON.stringify(refused)}`,
    );
    assert.deepEqual(await bare.find(), { ok: true, path: 'godot', version: first }, 'then answers');
    assert.deepEqual(await bare.find(), { ok: true, path: 'godot', version: second }, 'and is asked again');
    assert.equal(bareStarts, 3, 'once per call');
  } finally {
    if (before === undefined) {
      delete process.env['GODOT_PATH'];
    } else {
      process.env['GODOT_PATH'] = before;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * A start that never ends is ended at its limit, refused once, and asked again by the next call.
 *
 * The default start set no limit, so one hung program held every caller sharing the search. A kill
 * reads as a crash to the retry rule, so a hung program was also started five times. A hang is
 * neither retried nor remembered, since a slow start on a loaded machine would otherwise refuse a
 * working engine for the server's life.
 */
export async function testAStartThatHangsIsEndedAndAskedAgain(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-hung-engine-'));
  try {
    const file = join(root, 'godot.exe');
    writeFileSync(file, 'a');
    const hung = Object.assign(new Error('Command failed'), {
      killed: true,
      signal: 'SIGTERM',
      code: null,
      stdout: '',
      stderr: '',
    });
    let starts = 0;
    const limits: number[] = [];
    const hanging = new GodotLocator({
      start: (_path, limitMs) => {
        starts += 1;
        limits.push(limitMs);
        return Promise.reject(hung);
      },
      sleep: () => Promise.resolve(),
    });
    const reason = `was still running ${String(VERSION_ANSWER_MS / 1000)} seconds after its --version start`;
    assert.deepEqual(await hanging.judge(file), { ok: false, named: file, reason }, 'a hang is refused');
    assert.equal(starts, 1, 'after one start');
    assert.deepEqual(limits, [VERSION_ANSWER_MS], 'given the limit');
    await hanging.judge(file);
    assert.equal(starts, 2, 'and asked again by the next call');

    // The stand-in of a server answering before its engine does, through the default start.
    let engine = process.env['ComSpec'] ?? 'C:\\Windows\\System32\\cmd.exe';
    if (process.platform !== 'win32') {
      engine = join(root, 'godot');
      writeFileSync(engine, '#!/bin/sh\nread line\n', { mode: 0o755 });
    }
    const startedAt = Date.now();
    const real = await new GodotLocator({ answerMs: 300 }).judge(engine);
    assert.ok(Date.now() - startedAt < 10_000, 'the default start ends a program that does not answer');
    assert.deepEqual(
      real,
      { ok: false, named: engine, reason: 'was still running 300 ms after its --version start' },
      'and refuses it as hung',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * A console wrapper is judged as the plain program beside it, wherever the path comes from.
 *
 * The wrapper starts the plain program as its child and forwards the console to it, so a run's
 * process id was the wrapper's and the engine its child. Only the search swapped them. A refusal
 * still names the path as it was set, since it would otherwise say GODOT_PATH holds a path it does
 * not.
 */
export async function testAConsoleWrapperIsJudgedAsThePlainProgram(): Promise<void> {
  const before = process.env['GODOT_PATH'];
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-wrapper-'));
  const version = '4.7.2.stable.official.0123456789';
  try {
    const plain = join(root, 'godot.exe');
    const wrapper = join(root, 'godot_console.exe');
    writeFileSync(plain, 'a');
    writeFileSync(wrapper, 'b');
    const alone = join(root, 'alone');
    mkdirSync(alone);
    const lonely = join(alone, 'godot_console.exe');
    writeFileSync(lonely, 'c');
    const started: string[] = [];
    const locatorOn = (platform: NodeJS.Platform): GodotLocator =>
      new GodotLocator({
        start: (path) => {
          started.push(path);
          return Promise.resolve({ stdout: `${version}\n` });
        },
        sleep: () => Promise.resolve(),
        platform,
      });
    process.env['GODOT_PATH'] = wrapper;
    const windows = locatorOn('win32');
    assert.deepEqual(
      await windows.judge(wrapper),
      { ok: true, path: plain, version },
      'judged as the plain one',
    );
    assert.deepEqual(await windows.find(), { ok: true, path: plain, version }, 'and found as it');
    assert.deepEqual([...new Set(started)], [plain], 'and the wrapper was never started');

    started.length = 0;
    assert.deepEqual(
      await locatorOn('linux').judge(wrapper),
      { ok: true, path: wrapper, version },
      'off Windows it is judged as itself',
    );
    assert.deepEqual(started, [wrapper], 'and started');
    assert.deepEqual(
      await locatorOn('win32').judge(lonely),
      { ok: true, path: lonely, version },
      'with no plain program beside it, the wrapper is judged as itself',
    );

    const refusing = new GodotLocator({
      start: () =>
        Promise.reject(Object.assign(new Error('Command failed'), { code: 2, stdout: 'no', stderr: '' })),
      sleep: () => Promise.resolve(),
      platform: 'win32',
    });
    const refused = await refusing.find();
    assert.ok(
      !refused.ok && refused.named === wrapper,
      `a refusal names the path as GODOT_PATH holds it: ${JSON.stringify(refused)}`,
    );
    assert.ok(
      'reason' in refused &&
        refused.reason.startsWith(`is Godot's console wrapper, and the engine beside it, ${plain}, `),
      JSON.stringify(refused),
    );
    assert.ok(GodotLocator.refusal(refused).message.startsWith(`GODOT_PATH is set to ${wrapper}, which `));
  } finally {
    if (before === undefined) {
      delete process.env['GODOT_PATH'];
    } else {
      process.env['GODOT_PATH'] = before;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * A defect report carries the engine version its server last learned.
 *
 * Whatever failure nothing models, the report has a field for the version, and asking the engine
 * on the failure path would start a subprocess at the worst moment. It is read from the locator
 * that answered earlier. No live failure is relied on here: a failure standing for "unmodelled"
 * stops being one when it is modelled, and the case would pass on another refusal. The function
 * that writes the report is handed a locator instead, and its `Where` line is asserted beside the
 * version, so a report about another failure fails the case.
 */
export async function testADefectReportNamesTheEngineItLearned(): Promise<void> {
  const before = process.env['GODOT_PATH'];
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-defect-engine-'));
  const version = '4.7.2.stable.official.0123456789';
  try {
    const file = join(root, 'godot.exe');
    writeFileSync(file, 'a');
    const locator = new GodotLocator({
      start: () => Promise.resolve({ stdout: `${version}\n` }),
      sleep: () => Promise.resolve(),
    });
    const reportOf = (): string => {
      const answer = unmodelledAnswer('project_info', new Error('EISDIR: illegal operation'), 0, locator);
      assert.equal(answer.isError, true, 'the answer is an error');
      return text(get(answer.content[0], 'text'));
    };
    assert.match(reportOf(), /Godot +not known at the point this failed/, 'before the engine has answered');
    process.env['GODOT_PATH'] = file;
    assert.equal((await locator.find()).ok, true, 'the engine answers');
    const report = reportOf();
    assert.match(report, /Where +project_info\b/, 'the report is about the failure it was handed');
    assert.match(
      report,
      new RegExp(`Godot +${version.replaceAll('.', '\\.')}`, 'u'),
      'and holds the version',
    );
  } finally {
    if (before === undefined) {
      delete process.env['GODOT_PATH'];
    } else {
      process.env['GODOT_PATH'] = before;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * The command line refuses a harness config's engine that is no engine, and names the config.
 *
 * The record was taken for an engine on its file existing, so a config naming a program that
 * answers anything was run. Here the config names a real program that is no engine, with no
 * GODOT_PATH, nothing on PATH and a home with no engine in it.
 */
export function testTheCommandLineJudgesAConfigsEngine(): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-cli-record-'));
  try {
    const project = join(root, 'game');
    mkdirSync(project);
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(
      join(project, '.mcp.json'),
      JSON.stringify({
        mcpServers: { gdharness: { command: 'npx', env: { GODOT_PATH: process.execPath } } },
      }),
    );
    const empty = join(root, 'empty');
    mkdirSync(empty);
    const env = withHome(process.env, join(root, 'home'));
    delete env['GODOT_PATH'];
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'path') {
        env[key] = empty;
      }
    }
    const ran = spawnSyncHidden(
      process.execPath,
      [join(process.cwd(), 'build', 'cli.js'), 'classes', project],
      {
        encoding: 'utf8',
        cwd: root,
        timeout: 60000,
        env,
      },
    );
    assert.equal(ran.status, 2, `${ran.stdout}${ran.stderr}`);
    assert.ok(
      ran.stderr.includes(
        `The harness config of ${project} names ${process.execPath} under GODOT_PATH, which is not a Godot engine`,
      ),
      ran.stderr,
    );
  } finally {
    sweep(root);
  }
}

/**
 * `gdharness spread` judges the engine `--godot` names before it plays anything. A folder and a
 * program that is no engine are refused as usage errors with the judge's reason.
 */
export function testTheSpreadCommandJudgesTheEngineItIsGiven(): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-spread-engine-'));
  try {
    const project = join(root, 'game');
    mkdirSync(project);
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(join(project, 'bench.tscn'), '[gd_scene format=3]\n\n[node name="Bench" type="Node"]\n');
    const folder = join(root, 'folder');
    mkdirSync(folder);
    const printed = spawnSyncHidden(process.execPath, ['--version'], { encoding: 'utf8' }).stdout.trim();
    for (const [godot, said] of [
      [folder, `--godot names ${folder}, which is a folder, not a program.`],
      [
        process.execPath,
        `--godot names ${process.execPath}, which is not a Godot engine: --version printed ${JSON.stringify(printed)}.`,
      ],
    ] as const) {
      const ran = spawnSyncHidden(
        process.execPath,
        [join(process.cwd(), 'build', 'cli.js'), 'spread', project, 'bench.tscn', '--godot', godot],
        { encoding: 'utf8', cwd: root, timeout: 60000, env: withHome(process.env, join(root, 'home')) },
      );
      assert.equal(ran.status, 2, `${ran.stdout}${ran.stderr}`);
      assert.ok(ran.stderr.includes(said), ran.stderr);
    }
  } finally {
    sweep(root);
  }
}

/** The versions `--godot-version` takes are the shape an engine prints, with or without a `v`. */
export function testAGodotVersionFlagTakesTheShapeAnEnginePrints(): void {
  for (const [given, taken] of [
    ['4.7.2', '4.7.2'],
    ['4.7.2.stable', '4.7.2.stable'],
    ['4.7.2.stable.official.abc123', '4.7.2.stable.official.abc123'],
    ['v4.7.2', '4.7.2'],
  ] as const) {
    assert.equal(versionNamed(given), taken, `${given} is taken`);
  }
  for (const given of ['4.7.2.1', '4.x']) {
    assert.throws(
      () => versionNamed(given),
      (error: unknown) =>
        error instanceof Error &&
        error.message === `--godot-version takes a version such as 4.7.2 or 4.7.2.stable, not ${given}.`,
      `${given} is refused with the usage text`,
    );
  }
  assert.equal(versionNamed(undefined), null, 'and none given is none');
}
