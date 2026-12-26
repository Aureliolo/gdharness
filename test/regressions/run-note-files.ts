import assert from 'node:assert/strict';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  clearRunRecord,
  everyRunRecord,
  openTranscript,
  profileMarkPath,
  profilePath,
  readRunRecord,
  recordRunEnded,
  runRecordPath,
  sweepTranscripts,
  writeRunRecord,
} from '../../src/run-record.js';
import { sweep } from '../support/sweep.js';

export function testTwoRunsStartedInOneMillisecondKeepTheirOwnFiles(): void {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-same-start-'));
  const had = process.env['GDHARNESS_RUNTIME_DIR'];
  process.env['GDHARNESS_RUNTIME_DIR'] = runtimeDir;
  try {
    const startedAt = 1_762_070_000_000;
    const first = openTranscript(startedAt);
    const second = openTranscript(startedAt);
    writeSync(first.fd, 'the first game\n');
    writeSync(second.fd, 'the second game\n');
    closeSync(first.fd);
    closeSync(second.fd);
    assert.notEqual(first.path, second.path, 'each run has a transcript of its own');
    assert.equal(readFileSync(first.path, 'utf8'), 'the first game\n');
    assert.equal(readFileSync(second.path, 'utf8'), 'the second game\n');
    assert.notEqual(profilePath(first.path), profilePath(second.path), 'and a profile of its own');
    assert.notEqual(
      profileMarkPath({ transcript: first.path, startedAt }),
      profileMarkPath({ transcript: second.path, startedAt }),
      'and a profile mark of its own',
    );
    assert.equal(
      basename(profilePath(second.path)),
      basename(second.path).replace(/\.log$/, '.profile.json'),
    );
  } finally {
    if (had === undefined) {
      delete process.env['GDHARNESS_RUNTIME_DIR'];
    } else {
      process.env['GDHARNESS_RUNTIME_DIR'] = had;
    }
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

export function testRunNotesAreKeptPerProject(): void {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-notes-'));
  const shop = join(tmpdir(), 'the-shop');
  const bench = join(tmpdir(), 'the-bench');
  const had = process.env['GDHARNESS_RUNTIME_DIR'];
  process.env['GDHARNESS_RUNTIME_DIR'] = runtimeDir;
  try {
    const runs = join(runtimeDir, 'runs');
    mkdirSync(runs, { recursive: true });
    const shopLog = join(runs, 'run-1.log');
    const benchLog = join(runs, 'run-2.log');
    writeFileSync(shopLog, 'shop\n');
    writeFileSync(benchLog, 'bench\n');
    const note = (projectPath: string, pid: number, transcript: string) => ({
      pid,
      transcript,
      startedAt: Date.now(),
      startedBy: Date.now(),
      projectPath,
      arguments: ['--path', projectPath],
      command: 'godot',
    });
    writeRunRecord(note(shop, 22520, shopLog));
    const benchNote = note(bench, 31337, benchLog);
    writeRunRecord(benchNote);
    assert.equal(readRunRecord(shop)?.pid, 22520, 'the shop run is still its note after the bench started');
    assert.equal(readRunRecord(bench)?.pid, 31337, 'and the bench has its own');
    assert.equal(readRunRecord(shop.replaceAll('\\', '/'))?.pid, 22520, 'whichever way the path is spelled');

    recordRunEnded(benchNote, { exitCode: 0, exitSignal: null });
    assert.equal(readRunRecord(bench)?.exitCode, 0, "the bench's ending goes into the bench's note");
    assert.equal(readRunRecord(shop)?.exitCode, undefined, 'and not into the shop run');

    const aDayAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    utimesSync(shopLog, aDayAgo, aDayAgo);
    utimesSync(benchLog, aDayAgo, aDayAgo);
    const shopRecord = readRunRecord(shop);
    assert.ok(shopRecord !== null, 'the shop run has a note');
    const shopMark = profileMarkPath(shopRecord);
    const strayMark = join(runs, 'run-3.profile-mark.json');
    for (const mark of [shopMark, strayMark]) {
      writeFileSync(mark, '{}');
      utimesSync(mark, aDayAgo, aDayAgo);
    }
    sweepTranscripts();
    assert.ok(existsSync(shopLog), "the shop run's transcript is kept while its note names it");
    assert.ok(existsSync(benchLog), "and so is the bench's");
    assert.deepEqual(
      [existsSync(shopMark), existsSync(strayMark)],
      [true, false],
      "the shop run's mark is kept, and a day-old mark of no run is swept",
    );

    clearRunRecord(bench);
    assert.equal(readRunRecord(bench), null, 'clearing the bench takes its note away');
    assert.equal(readRunRecord(shop)?.pid, 22520, 'and leaves the shop run');
  } finally {
    if (had === undefined) {
      delete process.env['GDHARNESS_RUNTIME_DIR'];
    } else {
      process.env['GDHARNESS_RUNTIME_DIR'] = had;
    }
    sweep(runtimeDir);
  }
}

export function testAListingOfNotesFollowsEveryChangeToThem(): void {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-listed-notes-'));
  const had = process.env['GDHARNESS_RUNTIME_DIR'];
  process.env['GDHARNESS_RUNTIME_DIR'] = runtimeDir;
  try {
    const runs = join(runtimeDir, 'runs');
    mkdirSync(runs, { recursive: true });
    const note = (projectPath: string, pid: number) => ({
      pid,
      transcript: join(runs, `run-${pid}.log`),
      startedAt: pid,
      startedBy: pid,
      projectPath,
      arguments: ['--path', projectPath],
      command: 'godot',
    });
    const shop = note(join(tmpdir(), 'the-shop'), 22520);
    const bench = note(join(tmpdir(), 'the-bench'), 31337);
    writeRunRecord(shop);
    writeRunRecord(bench);
    const anHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    for (const entry of [runs, runRecordPath(shop.projectPath), runRecordPath(bench.projectPath)]) {
      utimesSync(entry, anHourAgo, anHourAgo);
    }
    const pids = () => everyRunRecord().map((one) => one.pid);
    assert.deepEqual(pids(), [31337, 22520], 'both notes are listed, newest first');
    assert.deepEqual(pids(), [31337, 22520], 'and again');

    recordRunEnded(bench, { exitCode: 3, exitSignal: null });
    assert.equal(everyRunRecord()[0]?.exitCode, 3, 'a note rewritten is read again');
    writeRunRecord(note(join(tmpdir(), 'the-arena'), 40000));
    assert.deepEqual(pids(), [40000, 31337, 22520], 'a note added is listed');
    clearRunRecord(shop.projectPath);
    assert.deepEqual(pids(), [40000, 31337], 'and a note removed is gone');
  } finally {
    if (had === undefined) {
      delete process.env['GDHARNESS_RUNTIME_DIR'];
    } else {
      process.env['GDHARNESS_RUNTIME_DIR'] = had;
    }
    sweep(runtimeDir);
  }
}

export function testASweepKeepsWhatANoteNamesUnderAnySpelling(): void {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-sweep-spelling-'));
  const had = process.env['GDHARNESS_RUNTIME_DIR'];
  try {
    const project = join(scratch, 'project');
    const threeDays = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    const sweepFrom = (spelling: string, real: string, named = real): void => {
      const runs = join(real, 'runs');
      mkdirSync(runs, { recursive: true });
      const transcript = join(runs, 'run-1.log');
      const profile = profilePath(transcript);
      const stray = join(runs, 'run-9.log');
      for (const file of [transcript, profile, stray]) {
        writeFileSync(file, '');
        utimesSync(file, threeDays, threeDays);
      }
      process.env['GDHARNESS_RUNTIME_DIR'] = spelling;
      const noted = join(named, 'runs', 'run-1.log');
      writeRunRecord({
        pid: 4242,
        transcript: noted,
        startedAt: Date.now(),
        startedBy: Date.now(),
        projectPath: project,
        profile: profilePath(noted),
        arguments: [],
        command: 'godot',
      });
      sweepTranscripts(24 * 60 * 60 * 1000, Date.now() + 2 * 24 * 60 * 60 * 1000);
      assert.deepEqual(
        [existsSync(transcript), existsSync(profile), existsSync(stray)],
        [true, true, false],
        `the files a note names are kept and a stray one is swept, through ${spelling} named as ${named}`,
      );
    };
    const flipped = (path: string): string => {
      const letter = path.charAt(0);
      return (letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()) + path.slice(1);
    };
    const respelt = join(scratch, 'respelt');
    mkdirSync(respelt);
    if (process.platform === 'win32') {
      sweepFrom(flipped(respelt), respelt);
      const named = join(scratch, 'named');
      mkdirSync(named);
      sweepFrom(named, named, flipped(named));
    } else {
      console.log('respelt drive letter case skipped (Windows only)');
    }
    const real = join(scratch, 'real');
    mkdirSync(real);
    const link = join(scratch, 'link');
    symlinkSync(real, link, 'junction');
    sweepFrom(link, real);
    const read = join(scratch, 'read');
    mkdirSync(read);
    const through = join(scratch, 'through');
    symlinkSync(read, through, 'junction');
    sweepFrom(read, read, through);
  } finally {
    if (had === undefined) {
      delete process.env['GDHARNESS_RUNTIME_DIR'];
    } else {
      process.env['GDHARNESS_RUNTIME_DIR'] = had;
    }
    sweep(scratch);
  }
}
