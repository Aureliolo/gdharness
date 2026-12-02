/** Rescanning the filesystem and the cache repairs and reloads that follow. */

import type { ToolResponse } from '../answer-json.js';
import {
  cachedAtMissingPaths,
  cachedClassesAsync,
  cacheWrittenAt,
  declaredClasses,
  type NotReloaded,
  notReloadedNote,
  type ReloadedFirst,
  reloadDifference,
  type UnseenClass,
} from '../class-cache.js';
import { BridgeTimeout } from '../godot-bridge.js';
import type { GodotServer } from '../server.js';
import { asParams, type OperationParams, readArray, readNumber, readPositiveNumber } from '../tool-args.js';
import { askViaBridge } from './bridge-calls.js';
import { editorIsScanningOrImporting } from './capture.js';
import { classesTheEditorCannotSee } from './language-servers.js';
import { orNothing } from './notes.js';
import { rebuildCacheAfterLoss, reloadAnswer, reloadDependents, type ScriptReload } from './reload.js';
import { CACHE_WRITE_MS } from './scan-wait.js';
import {
  noteAShortListEditor,
  noteUnseenBeforeAnUnfinishedScan,
  unseenBeforeAnUnfinishedScan,
} from './script-diagnostics.js';

/**
 * How long the editor has to stay idle after a rescan before the rescan answers.
 *
 * What a scan finds is imported after the scan stops reporting itself, and an editor just told of
 * files can begin its own scan a moment later. A rescan answered on the first idle look said it had
 * finished while a changed file was still on its old import. Half a second is many frames and a
 * small part of any scan worth waiting for.
 */
const SCAN_SETTLED_MS = 500;

/**
 * How long an idle editor may take to say so before the time counts as the editor being held up
 * rather than as a question asked. An idle editor answers in milliseconds, and one past a second
 * was working through an earlier request on the thread that answers.
 */
const SLOW_ANSWER_MS = 1000;

export async function handleRescanFilesystem(
  server: GodotServer,
  args: OperationParams,
): Promise<ToolResponse> {
  const timeoutMs = readPositiveNumber(args, 'timeoutMs') ?? 30000;
  const started = Date.now();
  const projectPath = typeof args['projectPath'] === 'string' ? args['projectPath'] : '';
  return await startTheRescan(server, args, { started, timeoutMs, projectPath });
}

/** Asks the editor to scan, waiting out a scan or import it is already at, and starts the settling. */
async function startTheRescan(
  server: GodotServer,
  args: OperationParams,
  call: RescanCall,
): Promise<ToolResponse> {
  const { started, timeoutMs, projectPath } = call;
  // What the cache holds before the editor is asked to scan, because the editor writes that file
  // at the end of a scan from the list it is holding rather than from the file. An editor blind
  // to a class writes a cache without it, over the correct one, and the loss surfaces in the next
  // engine to read it as an unknown identifier in a file nobody touched. Read once the editor's
  // own scan is over, below, and not before: an editor still opening reads its files in as it
  // scans, so a reading taken then named every class in the project as unseen, the scan as
  // bringing all of them in, and every @tool script naming one as needing a restart.
  let before: Map<string, string> | null = null;
  let writtenBefore: number | null = null;
  let blind: Awaited<ReturnType<typeof classesTheEditorCannotSee>> = { unseen: [] };

  // The editor's own scan or import waited out rather than scanned over. An editor that has noticed
  // new files is already importing them, and a scan asked for then starts a second reimport over
  // the first: the editor logs "Task 'reimport' already exists" and two conditions from its
  // progress dialog. The addon declines to start one while the editor is busy, so a scan it
  // declined is asked for again: because the editor began between the two questions, or because
  // the editor's previous scan is still to be joined, which makes `scan()` return having done
  // nothing for a frame or more after that scan stops reporting itself.
  let waitedForEditorMs = 0;
  // The time an idle editor took to say so, busy on its main thread with an earlier request, which
  // is not time any scan took. Counted against the wait, a scan_status that came back idle after
  // thirty seconds, behind a request the server had already given up on, spent the whole budget:
  // the scan this call then started was never looked at, and the answer said it was still going.
  let answerStalledMs = 0;
  const deadline = (): number => started + timeoutMs + answerStalledMs;
  // Whether the editor took the request that starts the scan in and did not answer it in time. A
  // hidden editor imports what a scan finds on the thread that answers requests, so a large import
  // holds the answer until it is over. The editor is at work rather than gone, and is waited for.
  let startUnanswered = false;
  // How many scans the editor had completed before the one asked for: the scan asked for is over
  // once the count has moved past it.
  let completedBefore: number | undefined;
  // Files whose `.uid` the editor had not taken in and was told to read again, and files on disk
  // naming one UID between them, from the call that started the scan.
  const uidsReread: string[] = [];
  let uidsDuplicatedOnDisk: string[][] = [];
  for (;;) {
    const idle = await waitOutTheEditorsOwnScan(server, () => deadline());
    waitedForEditorMs += idle.waitedMs;
    answerStalledMs += idle.stalledMs;
    ({ before, writtenBefore } = await cacheBeforeTheScan(projectPath));
    blind = await classesTheEditorCannotSee(server, args);
    const first = await askViaBridge(server, 'rescan_filesystem', args);
    if (first instanceof BridgeTimeout) {
      startUnanswered = true;
      break;
    }
    if (first.isError) {
      return first;
    }
    const firstAnswer = asParams(JSON.parse(first.content[0]?.text ?? '{}'));
    completedBefore = readNumber(firstAnswer, 'scansCompletedBefore');
    uidsReread.push(...(readArray(firstAnswer, 'uidsReread') ?? []).map(String));
    const duplicated = readArray(firstAnswer, 'uidsDuplicatedOnDisk');
    if (duplicated !== undefined) {
      uidsDuplicatedOnDisk = duplicated.map((group) => (Array.isArray(group) ? group.map(String) : []));
    }
    if (firstAnswer['started'] !== false || Date.now() >= deadline()) {
      break;
    }
    await new Promise((settle) => {
      setTimeout(settle, 100);
    });
  }
  return await settleTheRescan(server, args, call, {
    before,
    writtenBefore,
    blind,
    waitedForEditorMs,
    answerStalledMs,
    startUnanswered,
    completedBefore,
    uidsReread,
    uidsDuplicatedOnDisk,
  });
}

/** The classes the cache of [param projectPath] holds and when it was written, or none for no project. */
async function cacheBeforeTheScan(projectPath: string): Promise<{
  before: Map<string, string> | null;
  writtenBefore: number | null;
}> {
  return projectPath === ''
    ? { before: null, writtenBefore: null }
    : { before: await cachedClassesAsync(projectPath), writtenBefore: cacheWrittenAt(projectPath) };
}

/**
 * Waits out the editor's own scan or import, until [param deadline] passes. [param waitedMs] is
 * how long it was busy and [param stalledMs] how long an idle editor took to say so.
 */
async function waitOutTheEditorsOwnScan(
  server: GodotServer,
  deadline: () => number,
): Promise<{ waitedMs: number; stalledMs: number }> {
  const busySince = Date.now();
  let wasBusy = false;
  let stalledMs = 0;
  while (Date.now() < deadline()) {
    const asked = Date.now();
    if (!(await editorIsScanningOrImporting(server))) {
      const took = Date.now() - asked;
      if (took >= SLOW_ANSWER_MS) {
        stalledMs += took;
      }
      break;
    }
    wasBusy = true;
    await new Promise((settle) => {
      setTimeout(settle, 100);
    });
  }
  return { waitedMs: wasBusy ? Date.now() - busySince : 0, stalledMs };
}

/**
 * Whether the editor is still scanning or importing when [param deadline] passes, after looking
 * at it until it has been idle for `SCAN_SETTLED_MS`. [param completedBefore] is how many scans it
 * had completed before the one asked for, which must have been passed.
 *
 * Idle for a while rather than idle once: what a scan finds is imported after it stops
 * reporting itself, and an editor that has just been told of files starts its own scan a moment
 * later. Answered on the first idle look, a rescan after a large write said it had finished
 * with a changed file still on its old import, and the editor's scan of it began straight after.
 * Looked at once however late it is, since a scan never looked at is not known to be running.
 */
async function untilTheScanSettles(
  server: GodotServer,
  args: OperationParams,
  deadline: () => number,
  completedBefore: number | undefined,
): Promise<boolean> {
  let busy = true;
  let idleSince: number | null = null;
  let looked = false;
  while (!looked || Date.now() < deadline()) {
    looked = true;
    await new Promise((settle) => {
      setTimeout(settle, 100);
    });
    const status = await rescanStatus(server, args);
    if (status === null) {
      busy = true;
      idleSince = null;
      continue;
    }
    // The scan's own end, which neither flag gives: a threaded scan stops reporting itself when its
    // thread finishes, and what it found is imported when the thread is joined, a frame or more
    // later and longer in an editor left in the background. Idle flags in between read as done,
    // and a rescan after 211 changed scenes answered before any of them was imported.
    const completed = readNumber(status, 'scansCompleted');
    const notYetOver =
      completedBefore !== undefined && completed !== undefined && completed <= completedBefore;
    busy = Boolean(status['scanning']) || Boolean(status['importing']) || notYetOver;
    if (busy) {
      idleSince = null;
    } else {
      idleSince ??= Date.now();
      if (Date.now() - idleSince >= SCAN_SETTLED_MS) {
        break;
      }
    }
  }
  return busy;
}

/** What the editor says of its scan, or null when it took the question and did not answer in time. */
async function rescanStatus(server: GodotServer, args: OperationParams): Promise<OperationParams | null> {
  try {
    return asParams(await server.godotBridge.invokeTool('rescan_filesystem', { ...args, statusOnly: true }));
  } catch (error) {
    if (!(error instanceof BridgeTimeout)) {
      throw error;
    }
    return null;
  }
}

/**
 * Waits for the scan this rescan started to settle, then has the cache and the classes the editor
 * holds put right and the answer built.
 */
async function settleTheRescan(
  server: GodotServer,
  args: OperationParams,
  call: RescanCall,
  from: RescanStart,
): Promise<ToolResponse> {
  const { started, timeoutMs, projectPath } = call;
  const { before, writtenBefore, blind, answerStalledMs, completedBefore } = from;
  const deadline = (): number => started + timeoutMs + answerStalledMs;
  const held = before;
  const atRisk = held === null ? [] : blind.unseen.filter((one) => held.has(one.className));
  // The other direction, and the more damaging one: a class the editor still holds for a script
  // that is gone. The scan writes the editor's list, so this comes back into the cache at a path
  // that is not there, and the next engine to read it fails on a correct script. Known before
  // the scan, from the editor's own list, so the write can be waited for and then undone.
  const ghosts = blind.stillHeld ?? [];

  // Idle for a while rather than idle once: what a scan finds is imported after it stops
  // reporting itself, and an editor that has just been told of files starts its own scan a moment
  // later. Answered on the first idle look, a rescan after a large write said it had finished
  // with a changed file still on its old import, and the editor's scan of it began straight after.
  // Looked at once however late it is, since a scan never looked at is not known to be running.
  const busy = await untilTheScanSettles(server, args, deadline, completedBefore);

  // The write lands after the scan says it has finished, so reading the file the moment the
  // editor goes idle reads the one that is about to be replaced. Waited for only where a class
  // is known to be at risk, because an editor holding every class the cache holds writes the
  // same list back and the old file and the new one then say the same thing.
  if (
    !busy &&
    projectPath !== '' &&
    (atRisk.length > 0 || ghosts.length > 0 || blind.unchecked !== undefined)
  ) {
    const until = Date.now() + CACHE_WRITE_MS;
    while (Date.now() < until && cacheWrittenAt(projectPath) === writtenBefore) {
      await new Promise((settle) => {
        setTimeout(settle, 100);
      });
    }
  }

  return await repairTheClassCache(server, args, { ...call, ...from, busy });
}

/** Has the class cache put right after the scan, from the files where the editor's list lost classes. */
async function repairTheClassCache(
  server: GodotServer,
  args: OperationParams,
  settled: RescanSettled,
): Promise<ToolResponse> {
  const { projectPath, before, busy } = settled;
  const after = projectPath === '' || busy ? null : await cachedClassesAsync(projectPath);
  // Only what the files still declare. A class the caller renamed or removed leaves the cache on
  // the scan, which is the scan being right, and counting it failed the call, told the caller
  // every engine would report it unknown, and marked the editor as one whose scans lose classes.
  const declaredNow = before === null || after === null ? null : declaredClasses(projectPath);
  const lost =
    before === null || after === null || declaredNow === null
      ? []
      : [...before.keys()].filter((name) => !after.has(name) && declaredNow.has(name));
  if (lost.length > 0) {
    await noteAShortListEditor(server, projectPath);
  }
  // What the scan wrote for a file that is not there, read off the cache itself rather than off
  // the editor's list: the invariant is the file, and an entry naming a path that does not exist
  // is wrong whoever put it there.
  const atMissingPaths = after === null ? [] : cachedAtMissingPaths(after, projectPath);

  // Put back rather than reported. The scan is worth running even when it costs the cache: on a
  // class the editor has simply not walked yet, scanning is the cure, and refusing on that
  // evidence refuses the call that fixes it. What is not worth leaving is the file, so the
  // rebuild that the note used to tell the caller to run is run here instead. It reads the files
  // rather than the editor, so a class genuinely deleted stays deleted, which is also what takes
  // an entry at a missing path out.
  const restored =
    lost.length > 0 || atMissingPaths.length > 0
      ? await rebuildCacheAfterLoss(server, projectPath, lost)
      : [];
  const rebuilt = atMissingPaths.length > 0 ? await cachedClassesAsync(projectPath) : null;
  const dropped =
    rebuilt === null
      ? []
      : atMissingPaths.filter((name) => !cachedAtMissingPaths(rebuilt, projectPath).includes(name));
  const stillAtMissingPaths = atMissingPaths.filter((name) => !dropped.includes(name));

  return await reloadAfterTheRescan(server, args, {
    ...settled,
    lost,
    restored,
    dropped,
    stillAtMissingPaths,
  });
}

/** Reloads the scripts the rescan was asked to, and checks which classes the editor now sees. */
async function reloadAfterTheRescan(
  server: GodotServer,
  args: OperationParams,
  repaired: RescanRepaired,
): Promise<ToolResponse> {
  const { projectPath, busy, blind, lost, restored } = repaired;
  // After the scan rather than before it. The scan settles what the editor knows about the files.
  // This settles what it has already built from one of them, and building from a file the scan
  // has not read yet would be recompiling the old source.
  const asked = args['reloadScript'];
  const reloads: { scriptPath: string; reloaded: ScriptReload }[] = [];
  const reloadedFirst: ReloadedFirst[] = [];
  for (const scriptPath of scriptsToReload(asked)) {
    const one = await reloadAnswer(server, projectPath, args, scriptPath);
    reloads.push({ scriptPath, reloaded: one.reloaded });
    reloadedFirst.push(...one.reloadedFirst);
  }
  // A list is answered under reloads, each in the shape one script is answered in.
  const reloaded: ScriptReload = Array.isArray(asked) ? {} : (reloads[0]?.reloaded ?? {});

  const checked = busy ? { unseen: [] } : await classesTheEditorCannotSee(server, args);
  const unseen = checked.unseen;
  // What this editor could not see before a scan an earlier rescan stopped waiting for, which
  // that scan may have brought in after nobody was looking.
  const carried = projectPath === '' ? [] : unseenBeforeAnUnfinishedScan(server, projectPath);
  const unseenBefore = [...new Set([...blind.unseen.map((one) => one.className), ...carried])];
  // The classes this scan brought in, and the scripts naming them, which the editor compiled
  // while it could not resolve them and holds that way until each is reloaded.
  // Nothing while the scan is still going, since nothing was checked after it: every class unseen
  // before was named here, as if it now resolved.
  const broughtIn = busy
    ? []
    : unseenBefore.filter((name) => !unseen.some((still) => still.className === name));
  if (projectPath !== '') {
    await noteUnseenBeforeAnUnfinishedScan(server, projectPath, busy ? unseenBefore : []);
  }
  const dependents =
    busy || projectPath === '' || broughtIn.length === 0
      ? null
      : await reloadDependents(server, projectPath, broughtIn);
  const stillGone = lost.filter((name) => !restored.includes(name));
  return noteTheRescan(server, args, {
    ...repaired,
    asked,
    reloads,
    reloadedFirst,
    reloaded,
    checked,
    unseen,
    unseenBefore,
    broughtIn,
    dependents,
    stillGone,
  });
}

/** The scripts [param asked] names for reloading: one path, a list of them, or none. */
function scriptsToReload(asked: unknown): string[] {
  if (Array.isArray(asked)) {
    return asked.map(String);
  }
  return typeof asked === 'string' ? [asked] : [];
}

/** The notes of a rescan about the editor's scan and the classes it still cannot see. */
function noteTheRescan(server: GodotServer, args: OperationParams, rescan: RescanChecked): ToolResponse {
  const { answerStalledMs, busy, startUnanswered, unseenBefore, stillGone, lost, unseen } = rescan;
  const notes: string[] = [];
  if (answerStalledMs > 0) {
    notes.push(
      `The editor took ${(answerStalledMs / 1000).toFixed(1)} seconds to say it was idle, busy on the thread that answers with an earlier request, and that time was added to the wait rather than taken from it.`,
    );
  }
  if (busy) {
    notes.push(
      startUnanswered
        ? 'The editor took the rescan in and did not answer it before the wait ran out, which is an editor importing: a hidden editor imports on the thread that answers, and answers nothing until it is done. It carries the scan out once it is free, so new files may not be visible yet.'
        : 'The editor was still scanning or importing when the wait ran out, so new files may not be visible yet.',
    );
    if (unseenBefore.length > 0) {
      notes.push(
        `Scripts naming ${unseenBefore.join(', ')}, which the editor could not see before this scan, were compiled without them and stay that way until reloaded. editor_rescan again once the editor is idle reloads them, for any server on this project, until this editor is restarted.`,
      );
    }
  } else if (stillGone.length > 0) {
    notes.push(
      'The scan wrote the class cache from the list this editor is holding, that list is shorter than the file was, and rebuilding the cache from the files did not bring these back. Every engine that reads the cache next, including a test run, will report them as unknown identifiers. Restart the editor with editor_launch restart before scanning again.',
    );
  } else if (lost.length > 0) {
    notes.push(
      'The scan wrote the class cache from the list this editor is holding, which is shorter than the file was, so the cache was rebuilt from the files and these classes are back in it. Nothing was lost, but this editor is still holding the short list: do not rescan again until it has been restarted with editor_launch restart, because it will write the same list over the file each time.',
    );
  } else if (unseen.length > 0) {
    notes.push(
      'The scan finished and these classes are still not in the list the editor resolves against, so every use of them reads as an unknown identifier. Its walk skips a file another engine has already imported. Call editor_rescan again on its own, which is the measured cure and needs no change to the declaring script, or restart the editor with editor_launch restart.',
    );
  }
  return noteTheRescanFiles(server, args, rescan, notes);
}

/** The notes of a rescan about the scripts it reloaded and the files the cache and the UIDs name. */
function noteTheRescanFiles(
  server: GodotServer,
  args: OperationParams,
  rescan: RescanChecked,
  notes: string[],
): ToolResponse {
  const { dependents, broughtIn, uidsDuplicatedOnDisk, stillAtMissingPaths, dropped } = rescan;
  if (dependents !== null && dependents.notReloaded.length > 0) {
    notes.push(notReloadedNote(broughtIn, dependents.notReloaded));
  }
  for (const group of uidsDuplicatedOnDisk) {
    notes.push(
      `${group.join(' and ')} name one UID in their .uid files, so Godot keeps one path for it and every engine warns "UID duplicate detected". Delete the .uid of the one that is a copy and rescan: the editor writes it a UID of its own.`,
    );
  }
  if (stillAtMissingPaths.length > 0) {
    notes.push(
      `The scan wrote the class cache with ${stillAtMissingPaths.join(', ')} at a path that is not on disk, and rebuilding the cache from the files did not take it out. The next engine to read the cache fails on "Could not parse global class" in whichever correct script shares the bare name. Restart the editor with editor_launch restart, then run project_import refresh_classes.`,
    );
  } else if (dropped.length > 0) {
    notes.push(
      `The scan wrote the class cache from the list this editor is holding, and that list still has ${dropped.join(', ')} for a script that is gone, so the cache was rebuilt from the files without it. The editor goes on holding it and writes it back on every scan until it is restarted with editor_launch restart. Until then a scan is followed by this same rebuild.`,
    );
  }
  return rescanAnswer(server, args, rescan, notes);
}

/** What the rescan did to the class cache, each list left out when it is empty. */
function cacheFieldsOf(rescan: RescanChecked): Record<string, string[] | undefined> {
  const { lost, restored, dropped, stillAtMissingPaths } = rescan;
  return {
    cacheLost: lost.length > 0 ? lost : undefined,
    cacheRestored: restored.length > 0 ? restored : undefined,
    cacheDropped: dropped.length > 0 ? dropped : undefined,
    cacheAtMissingPaths: stillAtMissingPaths.length > 0 ? stillAtMissingPaths : undefined,
  };
}

/**
 * The whole lists of members a reload held and has, when [param listed] asks for them. Answered
 * always, a reload of a script holding six hundred constants came back as two lists of six
 * hundred around the one member it added.
 */
function memberListsOf(reloaded: ScriptReload, listed: boolean): Record<string, unknown> {
  return listed
    ? {
        heldBeforeReload: reloaded.heldBefore,
        reloadedMethods: reloaded.methods,
        heldConstantsBeforeReload: reloaded.heldConstantsBefore,
        reloadedConstants: reloaded.constants,
      }
    : {};
}

/** The answer of editor_rescan, with the [param notes] its settling collected. */
function rescanAnswer(
  server: GodotServer,
  args: OperationParams,
  rescan: RescanChecked,
  notes: string[],
): ToolResponse {
  const {
    busy,
    unseen,
    dependents,
    reloads,
    checked,
    started,
    waitedForEditorMs,
    answerStalledMs,
    reloaded,
    reloadedFirst,
    asked,
    broughtIn,
    uidsReread,
    uidsDuplicatedOnDisk,
  } = rescan;
  return server.jsonTextResponse({
    ok: rescanWentThrough(rescan),
    stillWorking: busy,
    waitedMs: Date.now() - started,
    // How much of that was the editor's own scan or import, finished before this one was asked
    // for, so an answer after a large write says the editor was already at work on it.
    waitedForEditorScanMs: waitedForEditorMs > 0 ? waitedForEditorMs : undefined,
    waitedForEditorAnswerMs: answerStalledMs > 0 ? answerStalledMs : undefined,
    reloadedAs: reloaded.as,
    ...reloadDifference(reloaded),
    ...memberListsOf(reloaded, args['listMembers'] === true),
    reloadProblem: reloaded.problem,
    reloadedFirst: orNothing([...reloadedFirst, ...(dependents?.reloadedFirst ?? [])]),
    unsavedInEditorNote: reloaded.unsaved,
    reloads: Array.isArray(asked)
      ? reloads.map(({ scriptPath, reloaded: one }) => ({
          scriptPath,
          ok: one.problem === undefined,
          reloadedAs: one.as,
          ...reloadDifference(one),
          ...memberListsOf(one, args['listMembers'] === true),
          reloadProblem: one.problem,
          unsavedInEditorNote: one.unsaved,
        }))
      : undefined,
    unseenByEditor: orNothing(unseen),
    broughtIn: orNothing(broughtIn),
    dependentsReloaded: orNothing(dependents?.reloaded ?? []),
    dependentsNotReloaded: orNothing(dependents?.notReloaded ?? []),
    ...cacheFieldsOf(rescan),
    classesUnchecked: checked.unchecked,
    uidsReread: orNothing(uidsReread),
    uidsDuplicatedOnDisk: orNothing(uidsDuplicatedOnDisk),
    note: notes.length > 0 ? notes.join(' ') : undefined,
  });
}

/** Whether every part of a rescan went through: nothing busy, unseen, gone, missing or left unreloaded. */
function rescanWentThrough(rescan: RescanChecked): boolean {
  const { busy, unseen, stillGone, stillAtMissingPaths, dependents, reloads, checked } = rescan;
  return (
    !busy &&
    unseen.length === 0 &&
    stillGone.length === 0 &&
    stillAtMissingPaths.length === 0 &&
    (dependents === null || dependents.notReloaded.length === 0) &&
    // The script asked for by name is the stronger case of a dependent that would not reload.
    reloads.every((one) => one.reloaded.problem === undefined) &&
    checked.unchecked === undefined
  );
}

interface RescanCall {
  readonly started: number;
  readonly timeoutMs: number;
  readonly projectPath: string;
}

/** What a rescan holds once the editor has been asked to scan. */
interface RescanStart {
  readonly before: Map<string, string> | null;
  readonly writtenBefore: number | null;
  readonly blind: { unseen: UnseenClass[]; stillHeld?: string[]; unchecked?: string };
  readonly waitedForEditorMs: number;
  readonly answerStalledMs: number;
  readonly startUnanswered: boolean;
  readonly completedBefore: number | undefined;
  readonly uidsReread: string[];
  readonly uidsDuplicatedOnDisk: string[][];
}

/** A rescan once the editor's scan has settled, or the wait for it ran out. */
interface RescanSettled extends RescanCall, RescanStart {
  readonly busy: boolean;
}

/** A rescan once the class cache has been put right. */
interface RescanRepaired extends RescanSettled {
  readonly lost: string[];
  readonly restored: string[];
  readonly dropped: string[];
  readonly stillAtMissingPaths: string[];
}

/** A rescan once the scripts it was asked to reload were reloaded and the classes checked again. */
interface RescanChecked extends RescanRepaired {
  readonly asked: unknown;
  readonly reloads: { scriptPath: string; reloaded: ScriptReload }[];
  readonly reloadedFirst: ReloadedFirst[];
  readonly reloaded: ScriptReload;
  readonly checked: { unseen: UnseenClass[]; stillHeld?: string[]; unchecked?: string };
  readonly unseen: UnseenClass[];
  readonly unseenBefore: string[];
  readonly broughtIn: string[];
  readonly dependents: {
    reloaded: string[];
    notReloaded: NotReloaded[];
    reloadedFirst: ReloadedFirst[];
  } | null;
  readonly stillGone: string[];
}
