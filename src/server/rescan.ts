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

/** What a scan finds is imported after the scan stops reporting itself, so one idle look is not the end. */
const SCAN_SETTLED_MS = 500;

/** Past this an idle editor is held up by an earlier request, which is not time a scan took. */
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

async function startTheRescan(
  server: GodotServer,
  args: OperationParams,
  call: RescanCall,
): Promise<ToolResponse> {
  const { started, timeoutMs, projectPath } = call;
  // The cache before the scan, read once the editor's own scan is over: the editor writes the cache
  // from its own list, so one blind to a class drops it. Read while it still opens, every class
  // in the project would read as newly seen.
  let before: Map<string, string> | null = null;
  let writtenBefore: number | null = null;
  let blind: Awaited<ReturnType<typeof classesTheEditorCannotSee>> = { unseen: [] };

  // The editor's own scan or import is waited out, since a scan asked for then starts a second
  // reimport. The addon declines while the editor is busy or still joining its previous scan, so a
  // declined scan is asked for again.
  let waitedForEditorMs = 0;
  // Time an idle editor took to say so, busy on its main thread. Counted against the wait it would
  // spend the budget and leave the scan this call started never looked at.
  let answerStalledMs = 0;
  const deadline = (): number => started + timeoutMs + answerStalledMs;
  // Set when the editor took the start request and did not answer in time. A hidden editor imports on
  // the thread that answers, so it is at work rather than gone, and is waited for.
  let startUnanswered = false;
  let completedBefore: number | undefined;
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

async function cacheBeforeTheScan(projectPath: string): Promise<{
  before: Map<string, string> | null;
  writtenBefore: number | null;
}> {
  return projectPath === ''
    ? { before: null, writtenBefore: null }
    : { before: await cachedClassesAsync(projectPath), writtenBefore: cacheWrittenAt(projectPath) };
}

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
 * Whether the editor is still scanning or importing at [param deadline], after looking until it has
 * been idle for `SCAN_SETTLED_MS`. [param completedBefore] is the scan count that must be passed.
 * It is looked at once however late, since a scan never looked at is not known to be running.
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
    // The scan's own end, which neither flag gives: what a threaded scan found is imported when its
    // thread is joined, a frame or more after the flags go idle.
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
  // A class the editor still holds for a script that is gone comes back into the cache at a missing
  // path. Known from the editor's list before the scan, so the write can be waited for and undone.
  const ghosts = blind.stillHeld ?? [];

  const busy = await untilTheScanSettles(server, args, deadline, completedBefore);

  // The write lands after the scan says it finished. Waited for only where a class is at risk, since
  // an editor holding every cached class writes the same list back.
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

async function repairTheClassCache(
  server: GodotServer,
  args: OperationParams,
  settled: RescanSettled,
): Promise<ToolResponse> {
  const { projectPath, before, busy } = settled;
  const after = projectPath === '' || busy ? null : await cachedClassesAsync(projectPath);
  // Only what the files still declare: a class renamed or removed leaves the cache rightly.
  const declaredNow = before === null || after === null ? null : declaredClasses(projectPath);
  const lost =
    before === null || after === null || declaredNow === null
      ? []
      : [...before.keys()].filter((name) => !after.has(name) && declaredNow.has(name));
  if (lost.length > 0) {
    await noteAShortListEditor(server, projectPath);
  }
  // Read off the cache itself, since an entry naming a path that does not exist is wrong whoever wrote it.
  const atMissingPaths = after === null ? [] : cachedAtMissingPaths(after, projectPath);

  // Put back rather than reported, since refusing on a class the editor has not walked yet refuses the
  // call that fixes it. The rebuild reads the files, so a deleted class stays deleted.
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

async function reloadAfterTheRescan(
  server: GodotServer,
  args: OperationParams,
  repaired: RescanRepaired,
): Promise<ToolResponse> {
  const { projectPath, busy, blind, lost, restored } = repaired;
  // After the scan: building from a file the scan has not read yet would recompile the old source.
  const asked = args['reloadScript'];
  const reloads: { scriptPath: string; reloaded: ScriptReload }[] = [];
  const reloadedFirst: ReloadedFirst[] = [];
  for (const scriptPath of scriptsToReload(asked)) {
    const one = await reloadAnswer(server, projectPath, args, scriptPath);
    reloads.push({ scriptPath, reloaded: one.reloaded });
    reloadedFirst.push(...one.reloadedFirst);
  }
  const reloaded: ScriptReload = Array.isArray(asked) ? {} : (reloads[0]?.reloaded ?? {});

  const checked = busy ? { unseen: [] } : await classesTheEditorCannotSee(server, args);
  const unseen = checked.unseen;
  const carried = projectPath === '' ? [] : unseenBeforeAnUnfinishedScan(server, projectPath);
  const unseenBefore = [...new Set([...blind.unseen.map((one) => one.className), ...carried])];
  // The classes this scan brought in and the scripts naming them, which the editor holds compiled
  // without them until reloaded. Nothing while the scan is still going, since nothing was checked.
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

function scriptsToReload(asked: unknown): string[] {
  if (Array.isArray(asked)) {
    return asked.map(String);
  }
  return typeof asked === 'string' ? [asked] : [];
}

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

function cacheFieldsOf(rescan: RescanChecked): Record<string, string[] | undefined> {
  const { lost, restored, dropped, stillAtMissingPaths } = rescan;
  return {
    cacheLost: lost.length > 0 ? lost : undefined,
    cacheRestored: restored.length > 0 ? restored : undefined,
    cacheDropped: dropped.length > 0 ? dropped : undefined,
    cacheAtMissingPaths: stillAtMissingPaths.length > 0 ? stillAtMissingPaths : undefined,
  };
}

/** The whole member lists of a reload when [param listed] asks, since a large script drowns its change. */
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

function rescanWentThrough(rescan: RescanChecked): boolean {
  const { busy, unseen, stillGone, stillAtMissingPaths, dependents, reloads, checked } = rescan;
  return (
    !busy &&
    unseen.length === 0 &&
    stillGone.length === 0 &&
    stillAtMissingPaths.length === 0 &&
    (dependents === null || dependents.notReloaded.length === 0) &&
    reloads.every((one) => one.reloaded.problem === undefined) &&
    checked.unchecked === undefined
  );
}

interface RescanCall {
  readonly started: number;
  readonly timeoutMs: number;
  readonly projectPath: string;
}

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

interface RescanSettled extends RescanCall, RescanStart {
  readonly busy: boolean;
}

interface RescanRepaired extends RescanSettled {
  readonly lost: string[];
  readonly restored: string[];
  readonly dropped: string[];
  readonly stillAtMissingPaths: string[];
}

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
