/** Reloading scripts in the editor and what they are built on. */

import {
  cachedClassesAsync,
  cacheWrittenAt,
  classesNamedIn,
  classesStartedWithout,
  declaredClasses,
  declaredSince,
  failedReloadNote,
  isToolScript,
  type NamingScript,
  type NotReloaded,
  type ReloadedFirst,
  reloadDifference,
  scriptsDeclaring,
  scriptsNaming,
} from '../class-cache.js';
import { cacheFingerprint, scriptsFingerprint } from '../class-fingerprint.js';
import { readClassNote, updateClassNote } from '../class-note.js';
import { errorMessage } from '../errors.js';
import type { LogEntry } from '../game-log.js';
import { codeOf } from '../gdscript-source.js';
import { type HeadlessOutcome, withNotCompiled } from '../headless.js';
import type { GodotServer } from '../server.js';
import { asParams, type OperationParams, readArray, readString } from '../tool-args.js';
import { editorHasOpen } from './editor-connection.js';
import { headlessOperation, REFRESH_CLASS_CACHE } from './headless-ops.js';
import { untilTheEditorsScanIsWritten, withScanWait } from './scan-wait.js';
import { classesAScriptNames, sourceOfClass } from './script-diagnostics.js';

/** The editor reloads them all in the frame it reads the request, so this bounds that frame. */
const RELOADS_PER_REQUEST = 64;

export function unsavedInEditorNote(scripts: readonly string[]): string {
  const listed = scripts.join(', ');
  const one = scripts.length === 1;
  return `${listed} ${one ? 'is' : 'are'} open in the editor's script ${one ? 'tab' : 'tabs'} with unsaved edits, and saving ${one ? 'that tab' : 'them'} there writes ${one ? 'its' : 'their'} text over what was written here: close ${one ? 'it' : 'them'} without saving, or save first and edit again.`;
}

export interface ScriptReload {
  methods?: string[];
  heldBefore?: string[];
  constants?: string[];
  heldConstantsBefore?: string[];
  problem?: string;
  as?: string;
  unsaved?: string;
}

export async function reloadAnswer(
  server: GodotServer,
  projectPath: string,
  args: OperationParams,
  reloading: string,
): Promise<{ reloaded: ScriptReload; reloadedFirst: ReloadedFirst[] }> {
  const reloadedFirst: ReloadedFirst[] = [];
  // A @tool script runs inside the editor, and reloading one from inside a call it serves can take it down.
  const reloadingSource = projectPath === '' ? null : sourceOfClass(projectPath, reloading);
  if (reloadingSource !== null && isToolScript(reloadingSource)) {
    return {
      reloaded: {
        problem: `${reloading} is a @tool script, which runs inside the editor, so it is not reloaded from inside a call: editor_launch restart recompiles it.`,
      },
      reloadedFirst,
    };
  }
  try {
    const reloadAsked = async (): Promise<OperationParams> =>
      asParams(await server.godotBridge.invokeTool('reload_script', { ...args, scriptPath: reloading }));
    let answer = await reloadAsked();
    let builtOn: string | undefined;
    let builtOnUnchecked = false;
    // A script compiled against a class held behind its file keeps failing alone, so that class goes first.
    const failedFirst = answer['failed'];
    if (typeof failedFirst === 'number' && failedFirst !== 0 && projectPath !== '') {
      const first = await reloadWhatItIsBuiltOn(
        server,
        projectPath,
        readString(answer, 'script') ?? reloading,
      );
      reloadedFirst.push(...first.reloaded);
      if (first.reloaded.length > 0) {
        answer = await reloadAsked();
      }
      builtOn = first.said;
      builtOnUnchecked = first.unchecked === true;
    }
    return {
      reloaded: scriptReloadOf(answer, { projectPath, reloading, builtOn, builtOnUnchecked }),
      reloadedFirst,
    };
  } catch (error) {
    return {
      reloaded: { problem: `${reloading} could not be reloaded: ${errorMessage(error)}` },
      reloadedFirst,
    };
  }
}

function scriptReloadOf(
  answer: OperationParams,
  ask: {
    projectPath: string;
    reloading: string;
    builtOn: string | undefined;
    builtOnUnchecked: boolean;
  },
): ScriptReload {
  const methods = readArray(answer, 'methods');
  // The addon reloads by the spelling on disk, and on a case-insensitive filesystem another one opens a fresh copy.
  const asResource = (path: string): string =>
    path.startsWith('res://') ? path : `res://${path.replace(/^\/+/, '')}`;
  const script = asResource(readString(answer, 'script') ?? ask.reloading);
  const spelling = script === asResource(ask.reloading) ? {} : { as: script };
  const failed = answer['failed'];
  if (typeof failed === 'number' && failed !== 0) {
    return {
      ...spelling,
      ...heldBeforeOf(answer),
      problem: failedReloadProblem(answer, script, failed, ask),
    };
  }
  if (!methods) {
    return { problem: `the editor would not say what ${script} has after reloading it` };
  }
  return {
    ...spelling,
    methods: methods.map(String),
    ...listedField(answer, 'heldBefore'),
    ...listedField(answer, 'constants'),
    ...listedField(answer, 'heldConstantsBefore'),
    ...(answer['unsavedInEditor'] === true ? { unsaved: unsavedInEditorNote([script]) } : {}),
  };
}

function heldBeforeOf(answer: OperationParams): ScriptReload {
  return { ...listedField(answer, 'heldBefore'), ...listedField(answer, 'heldConstantsBefore') };
}

function failedReloadProblem(
  answer: OperationParams,
  script: string,
  code: number,
  ask: { projectPath: string; builtOn: string | undefined; builtOnUnchecked: boolean },
): string {
  const { projectPath, builtOn, builtOnUnchecked } = ask;
  return failedReloadNote({
    script,
    code,
    codeName: readString(answer, 'failedAs') ?? '',
    heldBefore: listedField(answer, 'heldBefore')['heldBefore'] ?? [],
    heldAfter: readArray(answer, 'methods')?.map(String) ?? [],
    constantsBefore: listedField(answer, 'heldConstantsBefore')['heldConstantsBefore'] ?? [],
    constantsAfter: listedField(answer, 'constants')['constants'] ?? [],
    names: projectPath === '' ? [] : classesAScriptNames(projectPath, script),
    restored: answer['restored'] === true,
    restoredAs: readString(answer, 'restoredAs') ?? '',
    ...(builtOn === undefined ? {} : { builtOn }),
    ...(builtOnUnchecked ? { builtOnUnchecked } : {}),
  });
}

/**
 * Reloads every script naming one of [param classes] after a scan. The scan updates what the editor
 * knows of files, not what it compiled, so declaring scripts go first and a failing one is named.
 */
export async function reloadDependents(
  server: GodotServer,
  projectPath: string,
  classes: readonly string[],
): Promise<{ reloaded: string[]; notReloaded: NotReloaded[]; reloadedFirst: ReloadedFirst[] }> {
  const declaring = scriptsDeclaring(projectPath, classes).filter(({ tool }) => !tool);
  await reloadInBatches(
    server,
    declaring.map(({ script }) => script),
  );
  return await reloadInEditor(server, scriptsNaming(projectPath, classes), projectPath);
}

/**
 * Reloads each of [param scripts] in order, [constant RELOADS_PER_REQUEST] to a request, since each
 * request costs a frame (401 scripts one by one took 2.9 s of a 3.6 s rescan). Answers are not
 * read, and each script keeps its own answer wait so a heavy list does not queue later requests.
 */
async function reloadInBatches(server: GodotServer, scripts: readonly string[]): Promise<void> {
  for (let from = 0; from < scripts.length; from += RELOADS_PER_REQUEST) {
    const batch = scripts.slice(from, from + RELOADS_PER_REQUEST);
    try {
      await server.godotBridge.invokeTool('reload_script', { scriptPaths: batch }, { calls: batch.length });
    } catch {
      // Left unread: a script that did not reload is named by the scripts that fail on it.
    }
  }
}

/** Reloads each of [param scripts] from its file and says which have unsaved edits in a tab. */
export async function reloadInEditor(
  server: GodotServer,
  scripts: readonly NamingScript[],
  projectPath: string,
): Promise<{
  reloaded: string[];
  notReloaded: NotReloaded[];
  unsavedInEditor: string[];
  reloadedFirst: ReloadedFirst[];
}> {
  const reloaded: string[] = [];
  const notReloaded: NotReloaded[] = [];
  const unsavedInEditor: string[] = [];
  const reloadedFirst: ReloadedFirst[] = [];
  for (const { script: scriptPath, tool } of scripts) {
    // A @tool script runs in the editor, and reloading one from inside a call it serves can take it down.
    if (tool) {
      notReloaded.push({
        scriptPath,
        problem:
          'a @tool script, which runs inside the editor, so it is not reloaded from here. editor_launch restart recompiles it',
        tool: true,
      });
      continue;
    }
    const attempt = await reloadOneWithWhatItIsBuiltOn(server, scriptPath, projectPath, reloadedFirst);
    if (attempt.unsaved) {
      unsavedInEditor.push(scriptPath);
    }
    if (attempt.problem === undefined) {
      reloaded.push(scriptPath);
    } else {
      notReloaded.push({ scriptPath, problem: attempt.problem });
    }
  }
  return { reloaded, notReloaded, unsavedInEditor, reloadedFirst };
}

async function reloadOneWithWhatItIsBuiltOn(
  server: GodotServer,
  scriptPath: string,
  projectPath: string,
  reloadedFirst: ReloadedFirst[],
): Promise<{ answer: OperationParams; problem?: string; failedToCompile: boolean; unsaved: boolean }> {
  let attempt = await reloadOnce(server, scriptPath);
  if (attempt.failedToCompile && projectPath !== '') {
    const first = await reloadWhatItIsBuiltOn(server, projectPath, scriptPath);
    reloadedFirst.push(...first.reloaded);
    if (first.reloaded.length > 0) {
      attempt = await reloadOnce(server, scriptPath);
    }
    if (attempt.problem !== undefined && first.said !== undefined) {
      attempt = { ...attempt, problem: `${attempt.problem}. ${first.said}` };
    }
  }
  return attempt;
}

async function reloadOnce(
  server: GodotServer,
  scriptPath: string,
): Promise<{
  answer: OperationParams;
  problem?: string;
  failedToCompile: boolean;
  unsaved: boolean;
}> {
  try {
    const answer = asParams(await server.godotBridge.invokeTool('reload_script', { scriptPath }));
    const unsaved = answer['unsavedInEditor'] === true;
    const failed = answer['failed'];
    if (typeof failed === 'number' && failed !== 0) {
      const left =
        answer['restored'] === true
          ? ''
          : '. Compiling it again from the text it was built from failed too, so the editor holds it unusable until it compiles';
      return {
        answer,
        problem: `it did not compile: Godot answered error ${failed}${readString(answer, 'failedAs') ? `, ${readString(answer, 'failedAs')}` : ''}${left}`,
        failedToCompile: true,
        unsaved,
      };
    }
    if (readArray(answer, 'methods') === undefined) {
      return {
        answer,
        problem: 'the editor would not say what it has after reloading it',
        failedToCompile: false,
        unsaved,
      };
    }
    return { answer, failedToCompile: false, unsaved };
  } catch (error) {
    return { answer: {}, problem: errorMessage(error), failedToCompile: false, unsaved: false };
  }
}

async function scriptsCompiledAgainst(projectPath: string, scriptPath: string): Promise<string[]> {
  const resourcePath = scriptPath.startsWith('res://')
    ? scriptPath
    : `res://${scriptPath.replace(/^\/+/, '')}`;
  const source = sourceOfClass(projectPath, resourcePath);
  if (source === null) {
    return [];
  }
  const known = (await cachedClassesAsync(projectPath)) ?? declaredClasses(projectPath);
  const declaring = classesNamedIn(codeOf(source), known).map((name) => known.get(name) ?? '');
  const loaded = [...source.matchAll(/\b(?:pre)?load\(\s*"(res:\/\/[^"]+\.gd)"\s*\)/g)].map(
    (found) => found[1] ?? '',
  );
  return [...new Set([...declaring, ...loaded])]
    .filter((path) => path !== '' && path !== resourcePath)
    .toSorted();
}

/**
 * Which of [param scriptPaths] the editor holds compiled from a text that is not the file's, and
 * which have unsaved edits, or why the editor did not say. The why is passed on, so a timeout does
 * not read as a project with nothing wrong.
 */
export async function scriptsHeldBehind(
  server: GodotServer,
  scriptPaths: readonly string[],
): Promise<{ behind: string[]; unsaved: string[] } | { unchecked: string }> {
  if (scriptPaths.length === 0) {
    return { behind: [], unsaved: [] };
  }
  try {
    const answer = asParams(await server.godotBridge.invokeTool('scripts_behind', { scriptPaths }));
    const behind = readArray(answer, 'behind');
    return behind === undefined
      ? { unchecked: 'the editor answered without a list of them' }
      : { behind: behind.map(String), unsaved: (readArray(answer, 'unsavedInEditor') ?? []).map(String) };
  } catch (error) {
    return { unchecked: `the editor would not say: ${errorMessage(error)}` };
  }
}

async function reloadWhatTheScriptIsBehindOn(
  server: GodotServer,
  projectPath: string,
  path: string,
  reloadedFor: string,
): Promise<{ reloaded: ReloadedFirst } | { left: string }> {
  const source = sourceOfClass(projectPath, path);
  if (source !== null && isToolScript(source)) {
    return {
      left: `It is compiled against ${path}, which the editor holds behind its file and which is a @tool script, so it is not reloaded from here: editor_launch restart recompiles both.`,
    };
  }
  const attempt = await reloadOnce(server, path);
  if (attempt.problem !== undefined) {
    return {
      left: `It is compiled against ${path}, which the editor holds behind its file and which did not reload either: ${attempt.problem}.`,
    };
  }
  const lists: Record<string, string[]> = {};
  for (const field of ['methods', 'heldBefore', 'constants', 'heldConstantsBefore']) {
    const found = readArray(attempt.answer, field);
    if (found !== undefined) {
      lists[field] = found.map(String);
    }
  }
  const difference = reloadDifference(lists);
  const added = (field: string): readonly string[] | undefined => {
    const names = difference[field];
    return Array.isArray(names) && names.length > 0 ? names.map(String) : undefined;
  };
  const methodsAdded = added('methodsAdded');
  const constantsAdded = added('constantsAdded');
  return {
    reloaded: {
      scriptPath: path,
      reloadedFor,
      ...(methodsAdded === undefined ? {} : { methodsAdded }),
      ...(constantsAdded === undefined ? {} : { constantsAdded }),
    },
  };
}

/**
 * Reloads, ahead of [param scriptPath], the scripts it is compiled against that the editor holds
 * behind their files. Reloading the script alone fails the same way on what the file has added.
 */
async function reloadWhatItIsBuiltOn(
  server: GodotServer,
  projectPath: string,
  scriptPath: string,
): Promise<{ reloaded: ReloadedFirst[]; said?: string; unchecked?: true }> {
  const against = await scriptsCompiledAgainst(projectPath, scriptPath);
  const held = await scriptsHeldBehind(server, against);
  if ('unchecked' in held) {
    return {
      reloaded: [],
      said: `Whether the editor holds the scripts it is compiled against behind their files could not be checked: ${held.unchecked}.`,
      unchecked: true,
    };
  }
  const reloadedFor = scriptPath.startsWith('res://')
    ? scriptPath
    : `res://${scriptPath.replace(/^\/+/, '')}`;
  const reloaded: ReloadedFirst[] = [];
  const left: string[] = [];
  for (const path of held.behind) {
    const done = await reloadWhatTheScriptIsBehindOn(server, projectPath, path, reloadedFor);
    if ('left' in done) {
      left.push(done.left);
    } else {
      reloaded.push(done.reloaded);
    }
  }
  left.push(
    ...held.unsaved.map(
      (path) =>
        `It is compiled against ${path}, which is open in the script editor with unsaved edits, so the editor compiles it from those rather than from the file.`,
    ),
  );
  if (left.length > 0) {
    return { reloaded, said: left.join(' ') };
  }
  if (reloaded.length > 0) {
    return {
      reloaded,
      said: `It failed again after ${reloaded.map((one) => one.scriptPath).join(', ')} ${reloaded.length === 1 ? 'was' : 'were'} reloaded from ${reloaded.length === 1 ? 'its file' : 'their files'}, so what it compiles against is current and the errors are its own.`,
    };
  }
  return { reloaded, said: await nothingBehindNote(projectPath, against) };
}

async function nothingBehindNote(projectPath: string, against: readonly string[]): Promise<string> {
  if (against.length === 0) {
    return 'It names no other script of the project.';
  }
  const known = (await cachedClassesAsync(projectPath)) ?? declaredClasses(projectPath);
  const classOf = new Map([...known].map(([name, path]) => [path, name]));
  const checked = against.map((path) => {
    const name = classOf.get(path);
    return name === undefined ? path : `${name} (${path})`;
  });
  return `The editor holds none of what it is compiled against, ${checked.join(', ')}, behind ${against.length === 1 ? 'its file' : 'their files'}, so no stale copy is what it fails on.`;
}

/**
 * Rebuilds the class cache from the files after a scan wrote a shorter one, and answers which of
 * [param lost] came back. A rebuild that will not run says so rather than claiming a repair.
 */
export async function rebuildCacheAfterLoss(
  server: GodotServer,
  projectPath: string,
  lost: string[],
): Promise<string[]> {
  if (projectPath === '') {
    return [];
  }
  const rebuilt = await rebuildClassCache(server, projectPath);
  if (!rebuilt.ok) {
    server.logDebug(`Could not rebuild the class cache after a scan: ${rebuilt.message}`);
    return [];
  }
  const now = await cachedClassesAsync(projectPath);
  return now === null ? [] : lost.filter((name) => now.has(name));
}

/**
 * The class cache rebuilt from the files. The last rebuild's classes are remembered per project, so
 * one the cache lost in between is told from one the files gained. An editor seen doing that is
 * remembered, and the notes then send a caller to the restart instead of the rescan.
 */
export async function rebuildClassCache(server: GodotServer, projectPath: string): Promise<HeadlessOutcome> {
  // Before the cache is read for comparison, so a list written at the end of a scan is the one compared.
  const scanned = await untilTheEditorsScanIsWritten(server, projectPath);
  return withScanWait(await rebuildClassCacheFromDisk(server, projectPath), scanned);
}

async function rebuildClassCacheFromDisk(server: GodotServer, projectPath: string): Promise<HeadlessOutcome> {
  const before = await cachedClassesAsync(projectPath);
  const writtenBefore = cacheWrittenAt(projectPath);
  const noted = readClassNote(projectPath);
  const scripts = await scriptsFingerprint(projectPath);
  if (
    before !== null &&
    noted?.rebuiltFrom?.scripts === scripts &&
    noted.rebuiltFrom.cache === (await cacheFingerprint(projectPath))
  ) {
    return unchangedRebuild(before);
  }
  const rebuilt = await headlessOperation(server, REFRESH_CLASS_CACHE, {}, projectPath);
  if (!rebuilt.ok) {
    return rebuilt;
  }
  const after = await cachedClassesAsync(projectPath);
  if (after === null) {
    return rebuilt;
  }
  const startedWithout = classesStartedWithout(rebuilt.afterAnswerMessages ?? [], before, after);
  const answered = await withAutoloadsRechecked(server, projectPath, rebuilt, startedWithout);
  const lost =
    noted === null || before === null
      ? []
      : noted.rebuiltWith.filter((name) => !before.has(name) && after.has(name)).toSorted();
  const cameBack = writtenBefore === null ? [] : declaredSince(projectPath, after, lost, writtenBefore);
  const droppedByTheEditor = lost.filter((name) => !cameBack.includes(name));
  const seenLosing = droppedByTheEditor.length > 0 && editorHasOpen(server, projectPath);
  const editorPid = server.godotBridge.getStatus().editorPid ?? null;
  const rebuiltFrom = { scripts, cache: await cacheFingerprint(projectPath) };
  await updateClassNote(projectPath, (current) => ({
    ...current,
    rebuiltWith: [...after.keys()].toSorted(),
    rebuiltFrom,
    ...(seenLosing ? { shortListEditorPid: editorPid } : {}),
  }));
  const notes = [
    ...(seenLosing ? [shortListNote(droppedByTheEditor)] : []),
    ...(cameBack.length > 0 ? [cameBackNote(cameBack)] : []),
  ];
  if (notes.length === 0) {
    return answered;
  }
  return {
    ...answered,
    payload: {
      ...answered.payload,
      lostSinceLastRebuild: lost,
      note: notes.join(' '),
    },
  };
}

/** The answer of a rebuild that found nothing new. It starts no engine and says so. */
function unchangedRebuild(listed: ReadonlyMap<string, string>): HeadlessOutcome {
  return {
    ok: true,
    messages: [],
    payload: {
      path: 'res://.godot/global_script_class_cache.cfg',
      classes: listed.size,
      added: [],
      removed: [],
      changed: [],
      rebuildSkipped: true,
    },
  };
}

async function withAutoloadsRechecked(
  server: GodotServer,
  projectPath: string,
  rebuilt: Extract<HeadlessOutcome, { ok: true }>,
  startedWithout: readonly string[],
): Promise<Extract<HeadlessOutcome, { ok: true }>> {
  if (startedWithout.length === 0) {
    return rebuilt;
  }
  const rechecked = await autoloadsOnTheRebuiltList(server, projectPath, startedWithout);
  return {
    ...rebuilt,
    afterAnswerNote: rechecked.note,
    payload: {
      ...rebuilt.payload,
      staleInThisEngine: startedWithout,
      ...(rechecked.messages === undefined ? {} : { autoloadsOnTheRebuiltList: rechecked.messages }),
    },
  };
}

function shortListNote(dropped: readonly string[]): string {
  const them = dropped.length === 1 ? 'it' : 'them';
  return `The cache held ${dropped.join(', ')} after the last rebuild and not when this one began, so the editor holding this project wrote it without ${them} in between: it holds a list shorter than the files and writes that list on every save and scan, and each rebuild puts ${them} back. editor_launch restart is what ends it.`;
}

function cameBackNote(cameBack: readonly string[]): string {
  const one = cameBack.length === 1;
  return `${cameBack.join(', ')} left the cache while ${one ? 'its script was' : 'their scripts were'} gone: the script${one ? ' is' : 's are'} newer than the cache the editor last wrote, so it listed what was on disk then. editor_rescan picks ${one ? 'it' : 'them'} up.`;
}

/**
 * What the autoloads report against the rebuilt class list, from a second engine. The rebuild's own
 * engine loaded the old list, so the classes it added are unknown to the autoloads there.
 */
async function autoloadsOnTheRebuiltList(
  server: GodotServer,
  projectPath: string,
  names: readonly string[],
): Promise<{ note: string; messages?: readonly LogEntry[] }> {
  const one = names.length === 1;
  const said = `The engine that rebuilt the class list loaded the old one when it started, which did not hold ${names.join(', ')}, and compiled the autoloads against it after answering, so its errors naming ${one ? 'that class' : 'those classes'} are its own and not the scripts'.`;
  const checked = await headlessOperation(server, 'list_autoloads', {}, projectPath);
  if (!checked.ok) {
    return {
      note: `${said} A second engine started on the rebuilt list to compile them did not answer: ${checked.message}`,
    };
  }
  const printed = [...(checked.beforeOperationMessages ?? []), ...(checked.afterAnswerMessages ?? [])];
  if (printed.length === 0) {
    return {
      note: `${said} A second engine started on the rebuilt list ran the autoloads and reported nothing.`,
    };
  }
  const errors = printed.filter((entry) => entry.severity === 'error').length;
  return {
    note: withNotCompiled(
      `${said} A second engine started on the rebuilt list ran the autoloads and reported what is under autoloadsOnTheRebuiltList${errors === 0 ? ', none of it an error' : ''}.`,
      printed,
    ),
    messages: printed,
  };
}

function listedField(answer: OperationParams, field: string): Record<string, string[]> {
  const found = readArray(answer, field);
  return found ? { [field]: found.map(String) } : {};
}
