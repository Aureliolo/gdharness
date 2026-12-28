import assert from 'node:assert/strict';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { bootNotePath, MAIN_SCENE, readBootNoteAsync, writeBootNote } from '../../src/boot-note.js';
import {
  breakpointNotePath,
  readBreakpointNote,
  writeBreakpointNote,
  writeBreakpointNoteAsync,
} from '../../src/breakpoint-note.js';
import { announceBridge, announcementPath } from '../../src/bridge-announce.js';
import { cachedClassesAsync } from '../../src/class-cache.js';
import { classNotePath, readClassNote, updateClassNote } from '../../src/class-note.js';
import { keepCutTestRun, keepCutTestRunAsync } from '../../src/cut-test-run.js';
import { type Sample, Spent } from '../../src/engine-spent.js';
import { errorMessage } from '../../src/errors.js';
import { ownStart } from '../../src/file-lock.js';
import { freeLibraryCopiesAsync } from '../../src/library-copies.js';
import { readProfileMark, writeProfileMarkAsync } from '../../src/profile-files.js';
import { noteRestartBegun, restartNotePath, restartSettled } from '../../src/restart-note.js';
import {
  notesInTurn,
  removeWhole,
  removeWholeAsync,
  writeJsonAsync,
  writeWhole,
  writeWholeAsync,
} from '../../src/whole-file.js';
import { watchTheLoop } from '../support/loop-gaps.js';
import { heldOpenByAReader, metTheHold, untilTheReaderIsInTime } from '../support/regression/held-reader.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

export async function testEveryNoteIsReplacedWholeAndNeverRewrittenInPlace(): Promise<void> {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'gdharness-notes-')));
  let count = 0;
  const script = join(project, 'a.gd');
  const notes: [string, string, () => unknown][] = [
    [
      'boot note',
      bootNotePath(project),
      () => {
        writeBootNote(project, MAIN_SCENE, 1_000 + count);
      },
    ],
    [
      'breakpoint note',
      breakpointNotePath(project),
      () => {
        writeBreakpointNote(project, [{ scriptPath: script, lines: [count + 1] }]);
      },
    ],
    [
      'bridge announcement',
      announcementPath(project),
      () => announceBridge(project, { host: '127.0.0.1', port: 6_000 + count, version: '1.0.0' }),
    ],
    [
      'cut run',
      join(project, '.godot', 'gdharness-reports', 'cut-run.json'),
      () => {
        keepCutTestRun(project, { cutAt: `t${count}`, paths: ['res://t'] });
      },
    ],
  ];
  try {
    for (const [said, path, write] of notes) {
      count += 1;
      await write();
      const first = readFileSync(path, 'utf8');
      linkSync(path, `${path}.link`);
      count += 1;
      await write();
      const second = readFileSync(path, 'utf8');
      assert.notEqual(second, first, `${said}: the second write landed`);
      assert.equal(
        readFileSync(`${path}.link`, 'utf8'),
        first,
        `${said}: the old file was replaced, not rewritten`,
      );
      assert.deepEqual(
        readdirSync(dirname(path)).filter((name) => name.endsWith('.partial')),
        [],
        `${said}: no partial file is left`,
      );
    }
  } finally {
    sweep(project);
  }
}

export function testABreakpointNoteWithBackslashesCannotLeaveTheProject(): void {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'gdharness-breakpoints-')));
  try {
    mkdirSync(join(project, '.godot'), { recursive: true });
    writeFileSync(
      breakpointNotePath(project),
      JSON.stringify({
        breakpoints: [
          { script: '..\\outside.gd', lines: [1] },
          { script: 'core\\..\\..\\outside.gd', lines: [3] },
          { script: 'core/../../outside.gd', lines: [2] },
          { script: 'core/../inside.gd', lines: [4] },
        ],
      }),
    );
    assert.deepEqual(
      readBreakpointNote(project),
      [{ scriptPath: join(project, 'inside.gd'), lines: [4] }],
      'only the path that stays inside is taken on',
    );
  } finally {
    sweep(project);
  }
}

const HELD_FILE_WIDEST_GAP_MS = 700;

async function aNoteHeldShutLeavesTheLoopRunning(
  what: string,
  noteIn: (project: string) => string,
  call: (project: string, file: string) => Promise<unknown>,
  refuses = false,
): Promise<void> {
  if (process.platform !== 'win32') {
    console.log(`held ${what} regression ran on Windows alone: elsewhere no open shuts another out`);
    return;
  }
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-note-'));
  const file = noteIn(directory);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ pid: process.pid, started: ownStart(), count: 2 }));
  const reader = await heldOpenByAReader(file, 'ReadWrite', 3000, 'None');
  const loop = await watchTheLoop();
  const began = Date.now();
  let refusal = '';
  try {
    await call(directory, file);
  } catch (error) {
    refusal = errorMessage(error);
  } finally {
    const waited = Date.now() - began;
    const watched = await loop.stop();
    await reader.letGo();
    rmSync(directory, { recursive: true, force: true });
    assert.ok(waited >= 900, `${what} is waited on for its second: ${String(waited)} ms`);
    assert.ok(
      watched.widest < HELD_FILE_WIDEST_GAP_MS,
      `the process runs while ${what} is held shut: ticks ${watched.widest.toFixed(0)} ms apart, the gap's time went to ${watched.accounted}`,
    );
    if (refuses) {
      assert.ok(refusal !== '', `${what} held shut past the second refuses the read`);
    }
  }
}

export async function testABootNoteHeldShutIsWaitedOnWithoutStoppingTheProcess(): Promise<void> {
  await aNoteHeldShutLeavesTheLoopRunning('a boot note', bootNotePath, async (project) => {
    await readBootNoteAsync(project, MAIN_SCENE);
  });
}

export async function testAClassCacheHeldShutIsWaitedOnWithoutStoppingTheProcess(): Promise<void> {
  await aNoteHeldShutLeavesTheLoopRunning(
    'the class cache',
    (project) => join(project, '.godot', 'global_script_class_cache.cfg'),
    async (project) => {
      await cachedClassesAsync(project);
    },
  );
}

export async function testABridgeAnnouncementHeldShutIsWaitedOnWithoutStoppingTheProcess(): Promise<void> {
  await aNoteHeldShutLeavesTheLoopRunning('the bridge announcement', announcementPath, async (project) => {
    await announceBridge(project, { host: '127.0.0.1', port: 6000, version: '1.0.0' });
  });
}

export async function testAClassNoteHeldShutIsWaitedOnWithoutStoppingTheProcess(): Promise<void> {
  await aNoteHeldShutLeavesTheLoopRunning('the class note', classNotePath, async (project) => {
    await updateClassNote(project, () => ({ rebuiltWith: [] }));
  });
}

export async function testARestartNoteHeldShutIsWaitedOnWithoutStoppingTheProcess(): Promise<void> {
  await aNoteHeldShutLeavesTheLoopRunning('the restart note', restartNotePath, async (project) => {
    await noteRestartBegun({
      projectPath: project,
      editorPid: null,
      ports: { lsp: 6005, dap: 6006 },
      quitAt: '2026-10-08T11:42:49.000Z',
      byPid: 1,
    });
  });
}

export async function testABreakpointNoteHeldShutIsWaitedOnWithoutStoppingTheProcess(): Promise<void> {
  await aNoteHeldShutLeavesTheLoopRunning('the breakpoint note', breakpointNotePath, async (project) => {
    await writeBreakpointNoteAsync(project, [{ scriptPath: join(project, 'a.gd'), lines: [1] }]);
  });
}

async function withAHeldNote(
  file: string,
  forMs: number,
  body: (pause: () => Promise<void>) => Promise<void>,
): Promise<boolean> {
  const reader = await heldOpenByAReader(file, 'Read', forMs, 'ReadWrite', { releases: {} });
  const pause = (): Promise<void> =>
    new Promise((settle) => {
      setTimeout(settle, 100);
    });
  return await metTheHold(reader, async () => {
    await body(pause);
  });
}

export async function testABreakpointClearedWhileAnEarlierWriteWaitsStaysCleared(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('held breakpoint note regression ran on Windows alone: elsewhere no rename is refused');
    return;
  }
  await untilTheReaderIsInTime(async () => {
    const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-cleared-'));
    try {
      const note = breakpointNotePath(project);
      mkdirSync(dirname(note), { recursive: true });
      writeFileSync(note, '{"breakpoints":[]}\n');
      const met = await withAHeldNote(note, 500, async (pause) => {
        const written = writeBreakpointNoteAsync(project, [
          { scriptPath: join(project, 'a.gd'), lines: [1] },
        ]);
        await pause();
        writeBreakpointNote(project, []);
        await written;
      });
      if (!met) {
        return false;
      }
      assert.equal(
        existsSync(note),
        false,
        'the note cleared stays cleared once the earlier write is let through',
      );
      return true;
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
}

export async function testTwoWritesOfOneNoteAtOnceBothLandInOrder(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('held note regression ran on Windows alone: elsewhere no rename is refused');
    return;
  }
  await untilTheReaderIsInTime(async () => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-two-writes-'));
    try {
      const note = join(directory, 'note.json');
      writeFileSync(note, 'old');
      const answers: boolean[] = [];
      const met = await withAHeldNote(note, 500, async (pause) => {
        const first = writeWholeAsync(note, 'first');
        await pause();
        const second = writeWholeAsync(note, 'second');
        answers.push(await first, await second);
      });
      if (!met) {
        return false;
      }
      assert.deepEqual(answers, [true, true]);
      assert.equal(readFileSync(note, 'utf8'), 'second');
      assert.deepEqual(readdirSync(directory), ['note.json'], 'no partial file is left beside the note');
      return true;
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

export async function testAWriteMadeAfterARemovalWaitsIsNotRemovedByIt(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('held removal regression ran on Windows alone: elsewhere no removal is refused');
    return;
  }
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-removal-'));
  try {
    const note = join(directory, 'note.json');
    writeFileSync(note, 'old');
    const reader = await heldOpenByAReader(note, 'Read');
    try {
      const removed = removeWholeAsync(note);
      await new Promise((settle) => {
        setTimeout(settle, 100);
      });
      const letGo = reader.letGo();
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
      const written = writeWholeAsync(note, 'later');
      await Promise.all([letGo, removed, written]);
    } finally {
      await reader.letGo();
    }
    assert.equal(existsSync(note), true, 'the write made after the removal began is not removed by it');
    assert.equal(readFileSync(note, 'utf8'), 'later');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function testARestartSettledWhileTheNoteWaitsStaysSettled(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('held restart note regression ran on Windows alone: elsewhere no rename is refused');
    return;
  }
  await untilTheReaderIsInTime(async () => {
    const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-settled-'));
    try {
      const note = restartNotePath(project);
      mkdirSync(dirname(note), { recursive: true });
      writeFileSync(note, '{}\n');
      const met = await withAHeldNote(note, 500, async (pause) => {
        const begun = noteRestartBegun({
          projectPath: project,
          editorPid: 1,
          ports: { lsp: 6005, dap: 6006 },
          quitAt: '2026-10-08T11:42:49.000Z',
          byPid: 1,
        });
        await pause();
        restartSettled(project);
        await begun;
      });
      if (!met) {
        return false;
      }
      assert.equal(
        existsSync(note),
        false,
        'the note settled stays settled once the earlier write is let through',
      );
      return true;
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
}

export async function testAMarkSetBesideALaterOneAnswersWhatBecameOfIt(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('held mark regression ran on Windows alone: elsewhere no rename is refused');
    return;
  }
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-two-marks-'));
  const file = join(directory, 'mark.json');
  const markAt = (takenAt: number): Parameters<typeof writeProfileMarkAsync>[1] => ({
    takenAt,
    projectPath: null,
    runStartedAt: 0,
    coveredMs: 0,
    totals: { startedAt: 0, lastFrameAt: null, frames: 0, complete: false, unreadable: 0, functions: {} },
  });
  writeFileSync(file, JSON.stringify(markAt(1)));
  const reader = await heldOpenByAReader(file, 'Read');
  try {
    const first = writeProfileMarkAsync(file, markAt(100));
    await delay(300);
    const second = writeProfileMarkAsync(file, markAt(200));
    const answers = [await first, await second];
    assert.equal(readProfileMark(file)?.takenAt, 1, 'the reader kept the old mark in place');
    assert.deepEqual(answers, [false, false], 'neither mark landed, so neither answers that it is set');
  } finally {
    await reader.letGo();
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function testABreakpointClearedUnderAnotherSpellingOfTheProjectStaysCleared(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('respelled breakpoint note regression ran on Windows alone: elsewhere no rename is refused');
    return;
  }
  await untilTheReaderIsInTime(async () => {
    const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-Respelled-'));
    try {
      const note = breakpointNotePath(project);
      mkdirSync(dirname(note), { recursive: true });
      writeFileSync(note, '{"breakpoints":[]}\n');
      const met = await withAHeldNote(note, 500, async (pause) => {
        const written = writeBreakpointNoteAsync(project, [
          { scriptPath: join(project, 'a.gd'), lines: [1] },
        ]);
        await pause();
        writeBreakpointNote(project.toLowerCase().replaceAll('\\', '/'), []);
        await written;
      });
      if (!met) {
        return false;
      }
      assert.equal(existsSync(note), false, 'the note cleared under another spelling stays cleared');
      return true;
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
}

export async function testANoteNoCallWaitsOnKeepsNoEntry(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('waiting-calls regression ran on Windows alone: elsewhere no rename is refused');
    return;
  }
  await untilTheReaderIsInTime(async () => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-entries-'));
    try {
      const before = notesInTurn();
      const [timed, slept] = [join(directory, 'timed.json'), join(directory, 'slept.json')];
      writeFileSync(timed, 'old');
      writeFileSync(slept, 'old');
      assert.equal(await writeWholeAsync(join(directory, 'free.json'), 'text'), true);
      assert.equal(notesInTurn(), before, 'a write that lands at once leaves no entry');
      const met = await withAHeldNote(timed, 500, async () => {
        const calls = [
          writeWholeAsync(timed, 'first'),
          writeWholeAsync(timed, 'second'),
          removeWholeAsync(timed),
        ];
        assert.equal(notesInTurn(), before + 1, 'three calls on one held note wait under one entry');
        assert.deepEqual(await Promise.all(calls), [true, true, true]);
      });
      if (!met) {
        return false;
      }
      assert.equal(notesInTurn(), before, 'the entry goes with the last call answered on a timer');
      const metAgain = await withAHeldNote(slept, 500, async () => {
        const waiting = writeWholeAsync(slept, 'first');
        assert.equal(notesInTurn(), before + 1);
        assert.equal(writeWhole(slept, 'second'), true);
        assert.equal(
          notesInTurn(),
          before,
          'the entry goes once a call that sleeps the thread has finished it',
        );
        assert.equal(await waiting, true, 'the write finished ahead of the later one answers that it landed');
      });
      if (!metAgain) {
        return false;
      }
      assert.equal(readFileSync(slept, 'utf8'), 'second');
      assert.equal(existsSync(timed), false);
      return true;
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

export async function testTwoUpdatesOfTheClassNoteUnderTwoSpellingsBothStay(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('respelled class note regression ran on Windows alone: elsewhere no rename is refused');
    return;
  }
  await untilTheReaderIsInTime(async () => {
    const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-Class-Note-'));
    try {
      const note = classNotePath(project);
      mkdirSync(dirname(note), { recursive: true });
      writeFileSync(note, JSON.stringify({ rebuiltWith: ['Old'] }));
      const adding = (name: string) => (held: ReturnType<typeof readClassNote>) => ({
        rebuiltWith: [...(held?.rebuiltWith ?? []), name],
      });
      const met = await withAHeldNote(note, 500, async (pause) => {
        const first = updateClassNote(project, adding('First'));
        await pause();
        const second = updateClassNote(project.toLowerCase().replaceAll('\\', '/'), adding('Second'));
        await Promise.all([first, second, updateClassNote(project, () => null)]);
      });
      if (!met) {
        return false;
      }
      assert.deepEqual(readClassNote(project)?.rebuiltWith, ['Old', 'First', 'Second']);
      return true;
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
}

export async function testAnUnreadableClassNoteLeavesTheUpdateAnsweringWithoutAThrow(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-class-folder-'));
  try {
    const note = classNotePath(project);
    mkdirSync(note, { recursive: true });
    let changed = 0;
    await updateClassNote(project, () => {
      changed += 1;
      return { rebuiltWith: ['Kept'] };
    });
    assert.equal(statSync(note).isDirectory(), true, 'the folder at the note path stays');
    assert.equal(readClassNote(project), null);
    assert.ok(changed <= 1, 'the change is not run again');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export async function testASyncWriteBehindThreeWaitingWritesBlocksForOneWaitInAll(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('held sync finish regression ran on Windows alone: elsewhere no rename is refused');
    return;
  }
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-sync-finish-'));
  try {
    const note = join(directory, 'note.json');
    const syncCalls = {
      write: () => writeWhole(note, 'sync'),
      removal: () => removeWhole(note),
    };
    for (const [name, call] of Object.entries(syncCalls)) {
      writeFileSync(note, 'old');
      const reader = await heldOpenByAReader(note, 'Read');
      try {
        const waiting = [writeWholeAsync(note, 'a'), writeWholeAsync(note, 'b'), writeWholeAsync(note, 'c')];
        await new Promise((settle) => {
          setTimeout(settle, 20);
        });
        const started = Date.now();
        const landed = call();
        const blocked = Date.now() - started;
        assert.ok(blocked < 1490, `the sync ${name} blocked ${blocked} ms, over one wait and its own retry`);
        assert.equal(
          landed,
          false,
          `the note is still held, so the sync ${name} answers that it did not land`,
        );
        assert.deepEqual(await Promise.all(waiting), [false, false, false]);
      } finally {
        await reader.letGo();
      }
      assert.equal(readFileSync(note, 'utf8'), 'old');
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function testACutRunHeldShutIsWaitedOnWithoutStoppingTheProcess(): Promise<void> {
  await aNoteHeldShutLeavesTheLoopRunning(
    'the cut run',
    (project) => join(project, '.godot', 'gdharness-reports', 'cut-run.json'),
    async (project) => {
      await keepCutTestRunAsync(project, { cutAt: 't', paths: ['res://t'] });
    },
  );
}

export async function testAProfileMarkHeldShutIsWaitedOnWithoutStoppingTheProcess(): Promise<void> {
  await aNoteHeldShutLeavesTheLoopRunning(
    'the profile mark',
    (project) => join(project, 'mark.json'),
    async (_project, file) => {
      await writeProfileMarkAsync(file, {
        takenAt: 0,
        projectPath: null,
        runStartedAt: 0,
        coveredMs: 0,
        totals: {
          startedAt: 0,
          lastFrameAt: null,
          frames: 0,
          complete: false,
          unreadable: 0,
          functions: {},
        },
      });
    },
  );
}

export async function testAnExtensionListHeldShutIsWaitedOnWithoutStoppingTheProcess(): Promise<void> {
  await aNoteHeldShutLeavesTheLoopRunning(
    'the extension list',
    (project) => join(project, '.godot', 'extension_list.cfg'),
    async (project) => {
      await freeLibraryCopiesAsync(project, 'win32');
    },
  );
}

export async function testASuiteRecordHeldShutIsWaitedOnWithoutStoppingTheProcess(): Promise<void> {
  await aNoteHeldShutLeavesTheLoopRunning(
    'a suite record',
    (project) => join(project, 'times.json'),
    async (_project, file) => {
      await writeJsonAsync(file, { peaks: {} });
    },
  );
}

export function testARestartedCountDoesNotTakeWorkFromBeforeTheRestart(): void {
  const pid = 7;
  const sample = (at: number, machine: number, processor: number): Sample => ({
    at,
    machine,
    processors: new Map([[pid, processor]]),
  });
  const spent = new Spent(0, sample(0, 0, 0), pid, 4);
  spent.counted(sample(1, 1.1, 1), pid);
  spent.restart(1.9);
  spent.counted(sample(2, 2.2, 2), pid);
  assert.equal(spent.byWork, 0);
  assert.ok(Math.abs(spent.byClock - 0.1) < 1e-9, String(spent.byClock));
  spent.counted(sample(12, 2.2 + 10 * 4 * 0.5, 2), pid);
  assert.ok(
    Math.abs(spent.byClock - 0.1) < 1e-9,
    `a stuck engine in a crowded machine gains nothing: ${spent.byClock}`,
  );
  spent.counted(sample(22, 2.2 + 10 * 4 * 0.5 + 10 * 4 * 0.5 + 2.5, 4.5), pid);
  assert.equal(spent.byWork, 2.5, 'and a crowded stretch counts the engine own work');
}

export function testACrowdedCountEndsAtTheBoundItIsGiven(): void {
  const pid = 7;
  const crowded = (at: number): Sample => ({ at, machine: at * 4 * 0.5, processors: new Map([[pid, 0]]) });
  const stuck = new Spent(0, crowded(0), pid, 4);
  stuck.counted(crowded(299), pid);
  assert.equal(stuck.past(300, 299.5, 300), null, 'within the bound');
  assert.equal(stuck.past(300, 301, 300), 'clock', 'past the bound, though it did no work');
  assert.equal(stuck.past(300, 301), null, 'while the usual bound is eight times the limit');
  assert.equal(stuck.past(300, 2401), 'clock', 'and holds until then');

  const free = new Spent(0, { at: 0, machine: 0, processors: null }, pid, 4);
  free.counted({ at: 299.8, machine: 0, processors: null }, pid);
  assert.equal(free.past(300, 300.2, 300), 'own', 'a free machine counts by the clock as its own');
}
