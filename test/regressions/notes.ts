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
import { exitOf } from '../../src/alive.js';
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
import type { Sample } from '../../src/engine-spent.js';
import { Spent } from '../../src/engine-spent.js';
import { errorMessage } from '../../src/errors.js';
import { ownStart } from '../../src/file-lock.js';
import { freeLibraryCopiesAsync } from '../../src/library-copies.js';
import { noteRestartBegun, restartNotePath, restartSettled } from '../../src/restart-note.js';
import { readProfileMark, writeProfileMarkAsync } from '../../src/script-profile.js';
import { spawnHidden } from '../../src/spawn.js';
import { writeJsonAsync } from '../../src/suite-plan.js';
import {
  notesInTurn,
  removeWhole,
  removeWholeAsync,
  writeWhole,
  writeWholeAsync,
} from '../../src/whole-file.js';
import { watchTheLoop } from '../support/loop-gaps.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

// A reader landing on a note mid-write would meet half a file, so each rewrite replaces the file
// rather than the bytes in it. A hard link to the old file keeps the old bytes only if it did.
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

// A script path that climbs out of the project is refused whichever separator the note spells it with.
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

/**
 * A hidden PowerShell opening [param path] for [param access] while sharing [param sharing], reads and
 * writes but no removal by default, as a tool that locks the file itself does, on Windows. Settles once it holds the file. It
 * closes it after [param forMs], and else at [method letGo] or after 30 s, so a run killed before its
 * `finally` leaves no process holding a file for good.
 */
async function heldOpenByAReader(
  path: string,
  access: 'ReadWrite' | 'Read',
  forMs?: number,
  sharing: 'ReadWrite' | 'None' = 'ReadWrite',
): Promise<{ letGo(): Promise<void> }> {
  const reader = spawnHidden(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      // A .NET sleep: Start-Sleep's first use loads its module, which lengthens the hold past the
      // second a removal waits on a slow runner.
      `$f = [IO.File]::Open('${path.replaceAll("'", "''")}', 'Open', '${access}', '${sharing}'); 'held'; [System.Threading.Thread]::Sleep(${String(forMs ?? 30_000)}); $f.Close()`,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const letGo = async (): Promise<void> => {
    reader.kill();
    await exitOf(reader);
  };
  try {
    await new Promise<void>((settle, fail) => {
      reader.stdout.once('data', () => {
        settle();
      });
      reader.once('exit', () => {
        fail(new Error(`the reader of ${path} ended before it held the file`));
      });
    });
  } catch (error) {
    await letGo();
    throw error;
  }
  return { letGo };
}

/**
 * The widest gap between the loop's 20 ms ticks that a wait on a held file may cost. The fault is a
 * call that sleeps the thread for its whole second, a gap of about 1000 ms, so 700 fails it and
 * leaves a loaded machine 680 ms of stall. No case waits for a quiet processor.
 */
const HELD_FILE_WIDEST_GAP_MS = 700;

/**
 * Holds the note that [param noteIn] places in a scratch project shut for 3 s from a hidden child
 * that shares nothing, calls [param call] with the project and the note, and asserts the process
 * keeps ticking while the call waits its second: the widest gap stays under
 * {@link HELD_FILE_WIDEST_GAP_MS}. A call that [param refuses] must throw once the second is spent.
 * Windows alone.
 */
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
  writeFileSync(file, JSON.stringify({ pid: process.pid, started: await ownStart(), count: 2 }));
  const reader = await heldOpenByAReader(file, 'ReadWrite', 3000, 'None');
  const loop = await watchTheLoop();
  const began = Date.now();
  let refusal = '';
  try {
    await call(directory, file);
  } catch (error) {
    // A read held shut past its second refuses, and a write answers that it could not land.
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

/** The boot note a reader holds shut is waited on without stopping the process. */
export async function testABootNoteHeldShutIsWaitedOnWithoutStoppingTheProcess(): Promise<void> {
  await aNoteHeldShutLeavesTheLoopRunning('a boot note', bootNotePath, async (project) => {
    await readBootNoteAsync(project, MAIN_SCENE);
  });
}

/** The class cache a reader holds shut is waited on without stopping the process. */
export async function testAClassCacheHeldShutIsWaitedOnWithoutStoppingTheProcess(): Promise<void> {
  await aNoteHeldShutLeavesTheLoopRunning(
    'the class cache',
    (project) => join(project, '.godot', 'global_script_class_cache.cfg'),
    async (project) => {
      await cachedClassesAsync(project);
    },
  );
}

/** The bridge announcement a reader holds shut is waited on without stopping the process. */
export async function testABridgeAnnouncementHeldShutIsWaitedOnWithoutStoppingTheProcess(): Promise<void> {
  await aNoteHeldShutLeavesTheLoopRunning('the bridge announcement', announcementPath, async (project) => {
    await announceBridge(project, { host: '127.0.0.1', port: 6000, version: '1.0.0' });
  });
}

/** The class note a reader holds shut is waited on without stopping the process. */
export async function testAClassNoteHeldShutIsWaitedOnWithoutStoppingTheProcess(): Promise<void> {
  await aNoteHeldShutLeavesTheLoopRunning('the class note', classNotePath, async (project) => {
    await updateClassNote(project, () => ({ rebuiltWith: [] }));
  });
}

/** The restart note a reader holds shut is waited on without stopping the process. */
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

/** The breakpoint note a reader holds shut is waited on without stopping the process. */
export async function testABreakpointNoteHeldShutIsWaitedOnWithoutStoppingTheProcess(): Promise<void> {
  await aNoteHeldShutLeavesTheLoopRunning('the breakpoint note', breakpointNotePath, async (project) => {
    await writeBreakpointNoteAsync(project, [{ scriptPath: join(project, 'a.gd'), lines: [1] }]);
  });
}

/**
 * Runs [param body] with [param file] held by a reader that allows reads and writes but no rename or
 * removal, for [param forMs]. Windows alone, where a rename over an open file is refused.
 */
async function withAHeldNote(
  file: string,
  forMs: number,
  body: (pause: () => Promise<void>) => Promise<void>,
): Promise<void> {
  const reader = await heldOpenByAReader(file, 'Read', forMs, 'ReadWrite');
  try {
    await body(
      () =>
        new Promise((settle) => {
          setTimeout(settle, 100);
        }),
    );
  } finally {
    await reader.letGo();
  }
}

/** A breakpoint cleared while an earlier write of the note waits stays cleared. */
export async function testABreakpointClearedWhileAnEarlierWriteWaitsStaysCleared(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('held breakpoint note regression ran on Windows alone: elsewhere no rename is refused');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-cleared-'));
  try {
    const note = breakpointNotePath(project);
    mkdirSync(dirname(note), { recursive: true });
    writeFileSync(note, '{"breakpoints":[]}\n');
    await withAHeldNote(note, 500, async (pause) => {
      const written = writeBreakpointNoteAsync(project, [{ scriptPath: join(project, 'a.gd'), lines: [1] }]);
      await pause();
      writeBreakpointNote(project, []);
      await written;
    });
    assert.equal(
      existsSync(note),
      false,
      'the note cleared stays cleared once the earlier write is let through',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** Two writes of one note at once both answer that they landed, the second's text stays and no partial is left. */
export async function testTwoWritesOfOneNoteAtOnceBothLandInOrder(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('held note regression ran on Windows alone: elsewhere no rename is refused');
    return;
  }
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-two-writes-'));
  try {
    const note = join(directory, 'note.json');
    writeFileSync(note, 'old');
    const answers: boolean[] = [];
    await withAHeldNote(note, 500, async (pause) => {
      const first = writeWholeAsync(note, 'first');
      await pause();
      const second = writeWholeAsync(note, 'second');
      answers.push(await first, await second);
    });
    assert.deepEqual(answers, [true, true]);
    assert.equal(readFileSync(note, 'utf8'), 'second');
    assert.deepEqual(readdirSync(directory), ['note.json'], 'no partial file is left beside the note');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * A removal waiting on a reader, then a write made in the moment the reader lets go: the removal's
 * next try must not take the write away. The loop is stalled after the let-go, so the removal's
 * timer cannot fire before the write is made.
 */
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

/** A restart settled while the note of its beginning waits on a reader leaves no note behind. */
export async function testARestartSettledWhileTheNoteWaitsStaysSettled(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('held restart note regression ran on Windows alone: elsewhere no rename is refused');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-settled-'));
  try {
    const note = restartNotePath(project);
    mkdirSync(dirname(note), { recursive: true });
    writeFileSync(note, '{}\n');
    await withAHeldNote(note, 500, async (pause) => {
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
    assert.equal(
      existsSync(note),
      false,
      'the note settled stays settled once the earlier write is let through',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * Two marks of one run set 300 ms apart, while a reader holds the mark file past both waits: each
 * answers what became of its own mark. A mark that never landed answered that it was set.
 */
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

/**
 * A breakpoint written under the project path a caller typed and cleared under the one the editor
 * reports, which differs in case and separators, stays cleared.
 */
export async function testABreakpointClearedUnderAnotherSpellingOfTheProjectStaysCleared(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('respelled breakpoint note regression ran on Windows alone: elsewhere no rename is refused');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-Respelled-'));
  try {
    const note = breakpointNotePath(project);
    mkdirSync(dirname(note), { recursive: true });
    writeFileSync(note, '{"breakpoints":[]}\n');
    await withAHeldNote(note, 500, async (pause) => {
      const written = writeBreakpointNoteAsync(project, [{ scriptPath: join(project, 'a.gd'), lines: [1] }]);
      await pause();
      writeBreakpointNote(project.toLowerCase().replaceAll('\\', '/'), []);
      await written;
    });
    assert.equal(existsSync(note), false, 'the note cleared under another spelling stays cleared');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A note keeps an entry among the waiting calls only while one waits on it, whether the last call
 * answers on a timer or a call that sleeps the thread finishes it. A server runs for days and writes
 * a note for every slot wait.
 */
export async function testANoteNoCallWaitsOnKeepsNoEntry(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('waiting-calls regression ran on Windows alone: elsewhere no rename is refused');
    return;
  }
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-entries-'));
  try {
    const before = notesInTurn();
    const [timed, slept] = [join(directory, 'timed.json'), join(directory, 'slept.json')];
    writeFileSync(timed, 'old');
    writeFileSync(slept, 'old');
    assert.equal(await writeWholeAsync(join(directory, 'free.json'), 'text'), true);
    assert.equal(notesInTurn(), before, 'a write that lands at once leaves no entry');
    await withAHeldNote(timed, 500, async () => {
      const calls = [
        writeWholeAsync(timed, 'first'),
        writeWholeAsync(timed, 'second'),
        removeWholeAsync(timed),
      ];
      assert.equal(notesInTurn(), before + 1, 'three calls on one held note wait under one entry');
      assert.deepEqual(await Promise.all(calls), [true, true, true]);
    });
    assert.equal(notesInTurn(), before, 'the entry goes with the last call answered on a timer');
    await withAHeldNote(slept, 500, async () => {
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
    assert.equal(readFileSync(slept, 'utf8'), 'second');
    assert.equal(existsSync(timed), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * Two updates of the class note made under two spellings of the project, the first waiting on a
 * reader: the second reads what the first wrote, so both stay. An update that makes nothing leaves
 * the note.
 */
export async function testTwoUpdatesOfTheClassNoteUnderTwoSpellingsBothStay(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('respelled class note regression ran on Windows alone: elsewhere no rename is refused');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-Class-Note-'));
  try {
    const note = classNotePath(project);
    mkdirSync(dirname(note), { recursive: true });
    writeFileSync(note, JSON.stringify({ rebuiltWith: ['Old'] }));
    const adding = (name: string) => (held: ReturnType<typeof readClassNote>) => ({
      rebuiltWith: [...(held?.rebuiltWith ?? []), name],
    });
    await withAHeldNote(note, 500, async (pause) => {
      const first = updateClassNote(project, adding('First'));
      await pause();
      const second = updateClassNote(project.toLowerCase().replaceAll('\\', '/'), adding('Second'));
      await Promise.all([first, second, updateClassNote(project, () => null)]);
    });
    assert.deepEqual(readClassNote(project)?.rebuiltWith, ['Old', 'First', 'Second']);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A class note that cannot be read for good, such as a folder at its path, leaves an update
 * answering as if it wrote nothing, and the folder stays.
 */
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

/**
 * A call that sleeps the thread on a note with three async writes waiting finishes them within one
 * wait in all, each by the deadline it had from its own start, and each answers what landed.
 */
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
      await withAHeldNote(note, 3000, async () => {
        const waiting = [writeWholeAsync(note, 'a'), writeWholeAsync(note, 'b'), writeWholeAsync(note, 'c')];
        // A short pause keeps the waiting writes' deadlines near the sync call's own, so a build that
        // restarts the wait after finishing them blocks close to two seconds against one.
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
      });
      assert.equal(readFileSync(note, 'utf8'), 'old');
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** The cut run a reader holds shut is waited on without stopping the process. */
export async function testACutRunHeldShutIsWaitedOnWithoutStoppingTheProcess(): Promise<void> {
  await aNoteHeldShutLeavesTheLoopRunning(
    'the cut run',
    (project) => join(project, '.godot', 'gdharness-reports', 'cut-run.json'),
    async (project) => {
      await keepCutTestRunAsync(project, { cutAt: 't', paths: ['res://t'] });
    },
  );
}

/** The profile mark a reader holds shut is waited on without stopping the process. */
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

/** The extension list a reader holds shut is waited on without stopping the process. */
export async function testAnExtensionListHeldShutIsWaitedOnWithoutStoppingTheProcess(): Promise<void> {
  await aNoteHeldShutLeavesTheLoopRunning(
    'the extension list',
    (project) => join(project, '.godot', 'extension_list.cfg'),
    async (project) => {
      await freeLibraryCopiesAsync(project, 'win32');
    },
  );
}

/** A suite file a reader holds shut is waited on without stopping the process. */
export async function testASuiteRecordHeldShutIsWaitedOnWithoutStoppingTheProcess(): Promise<void> {
  await aNoteHeldShutLeavesTheLoopRunning(
    'a suite record',
    (project) => join(project, 'times.json'),
    async (_project, file) => {
      await writeJsonAsync(file, { peaks: {} });
    },
  );
}

/**
 * A restart between two readings leaves the work done before it out of the new count. The first
 * stretch after it counts by the clock, so a second of work in the old count is not credited to a
 * tenth of a second in the new one.
 */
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
  // The readings after that are compared with each other again.
  spent.counted(sample(12, 2.2 + 10 * 4 * 0.5, 2), pid);
  assert.ok(
    Math.abs(spent.byClock - 0.1) < 1e-9,
    `a stuck engine in a crowded machine gains nothing: ${spent.byClock}`,
  );
  spent.counted(sample(22, 2.2 + 10 * 4 * 0.5 + 10 * 4 * 0.5 + 2.5, 4.5), pid);
  assert.equal(spent.byWork, 2.5, 'and a crowded stretch counts the engine own work');
}
