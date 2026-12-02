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

/**
 * How many scripts one reload request to the editor names. The editor reloads them all in the frame
 * it reads the request, so this bounds how long that frame takes.
 */
const RELOADS_PER_REQUEST = 64;

/** What a script tab holding unsaved edits to each of [param scripts] does to what was written. */
export function unsavedInEditorNote(scripts: readonly string[]): string {
  const listed = scripts.join(', ');
  const one = scripts.length === 1;
  return `${listed} ${one ? 'is' : 'are'} open in the editor's script ${one ? 'tab' : 'tabs'} with unsaved edits, and saving ${one ? 'that tab' : 'them'} there writes ${one ? 'its' : 'their'} text over what was written here: close ${one ? 'it' : 'them'} without saving, or save first and edit again.`;
}

/** What reloading one script named in reloadScript came to. */
export interface ScriptReload {
  methods?: string[];
  heldBefore?: string[];
  constants?: string[];
  heldConstantsBefore?: string[];
  problem?: string;
  as?: string;
  unsaved?: string;
}

/**
 * Reloads [param reloading] in the editor from its file, as reloadScript asks, first reloading
 * what it is built on when it fails against a class the editor holds behind its file.
 */
export async function reloadAnswer(
  server: GodotServer,
  projectPath: string,
  args: OperationParams,
  reloading: string,
): Promise<{ reloaded: ScriptReload; reloadedFirst: ReloadedFirst[] }> {
  const reloadedFirst: ReloadedFirst[] = [];
  // A @tool script is refused for the reason reloadDependents gives: it runs inside the editor, and
  // reloading one from inside a call the editor is serving can take the editor down.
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
    // A script compiled against a class the editor holds behind its file fails on what the file
    // has gained, and keeps failing however often it alone is reloaded, so that class goes first.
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

/** What the editor's reload_script [param answer] says of the script [param ask.reloading]. */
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
  // The script as the files on disk spell it, which the addon reloads by: the editor holds its
  // copy under that spelling, and on a filesystem ignoring case another one opens the same file
  // and reaches a fresh copy instead. Said when it differs from what was asked.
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

/** The held-before lists of a reload [param answer] that failed to compile. */
function heldBeforeOf(answer: OperationParams): ScriptReload {
  return { ...listedField(answer, 'heldBefore'), ...listedField(answer, 'heldConstantsBefore') };
}

/** The note saying why [param script] did not compile, with what it held before and what it has now. */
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
 * Reloads in the editor every script naming one of [param classes], which a scan has just brought
 * into the list the editor resolves against.
 *
 * The scan updates what the editor knows about files, not what it has already compiled from them.
 * A script extending a new base class, compiled while the editor could not see the class, went on
 * reporting "Could not find base class" to the language server after the rescan had answered
 * clean, until it was reloaded by hand. Each is reloaded as `reloadScript` reloads one: from the
 * file, with the state of what uses it kept.
 *
 * The scripts declaring the classes go first, since the others are compiled against them. One
 * that does not compile is named by the scripts that fail on it, which try it again.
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
 * Reloads each of [param scripts] in the editor, in order, [constant RELOADS_PER_REQUEST] to a
 * request.
 *
 * A request for each script costs a frame each, since the editor reads its requests once a frame
 * and a headless editor sleeps about 7 ms between frames. Each also lists its script's folder to
 * find the spelling on disk, which a list request does once. On Linux, 401 scripts reloaded one
 * at a time took 2.9 s of a 3.6 s rescan.
 *
 * The answers are not read: a script that did not reload is named by the scripts that fail on it.
 * Each script keeps the answer wait it has alone, so a list of heavy scripts is waited out rather
 * than given up on with the editor still at it, which queued every later request behind it.
 */
async function reloadInBatches(server: GodotServer, scripts: readonly string[]): Promise<void> {
  for (let from = 0; from < scripts.length; from += RELOADS_PER_REQUEST) {
    const batch = scripts.slice(from, from + RELOADS_PER_REQUEST);
    try {
      await server.godotBridge.invokeTool('reload_script', { scriptPaths: batch }, { calls: batch.length });
    } catch {
      // A request that failed is left unread for the reason above.
    }
  }
}

/**
 * Reloads each of [param scripts] in the editor from its file, as reloadScript reloads one, and
 * says which are open in a script tab with unsaved edits, which saving there writes over the file.
 */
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
    // A @tool script is running in the editor, and reloading one from inside a call the editor is
    // serving can take the editor down. It did on Linux, when it reloaded the addon's own tool
    // executor.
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

/**
 * Reloads [param scriptPath], first reloading what it is built on when it fails to compile, which
 * [param reloadedFirst] collects. The problem it still has says what was left of that.
 */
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

/** One reload_script in the editor, as what went wrong when it did not reload, and its answer. */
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
      // What the failed compile left, for the reason failedReloadNote gives.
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

/**
 * The project's scripts [param scriptPath] is compiled against: the global classes its file names,
 * at the paths the class list records, and the scripts it preloads or loads by path.
 */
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
 * which of those are open with unsaved edits, or why the editor did not say. The why is passed
 * on rather than logged: answered as nothing held behind, a check that timed out read the same as
 * a project with nothing wrong.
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

/**
 * Reloads [param path], a script the editor holds behind its file, ahead of [param reloadedFor].
 * It answers what that gained, or what is left to say when it was not reloaded.
 */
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
 * Reloads, ahead of [param scriptPath], whichever scripts it is compiled against that the editor
 * holds behind their files, with what each gained, and what is left to say when that does not
 * clear it.
 *
 * A script that names a class the editor holds in an older shape fails to compile on what the file
 * has added, and a reload of the script alone fails the same way. Downstream, a rescan reloading a
 * loader that took a constant and a method from such a class answered that the loader named the
 * new classes the scan brought in, which were fine. Reloading the class and then the loader
 * cleared it, four calls later.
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

/** What to say when none of the scripts [param against] is held behind its file by the editor. */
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
 * Rebuilds the class cache from the files after a scan wrote a shorter one, and answers with
 * which of [param lost] came back.
 *
 * The same rebuild `project_import refresh_classes` runs, which reads the scripts rather than
 * asking any editor, so it restores a class that is still declared and leaves out one that is
 * not. A rebuild that will not run leaves the answer saying so rather than claiming a repair.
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
 * The class cache rebuilt from the files, with what the rebuild shows about the editor.
 *
 * Every rebuild goes through here so a class the files gained can be told from one the cache
 * had and lost: what the last rebuild left is remembered per project, and a class in it that
 * the cache no longer held when this rebuild began was written out in between by whatever
 * writes the cache, which is the editor on every save and scan. Downstream, an editor holding
 * a list six classes short of the files put the same six into `classes.added` on every test
 * run of an afternoon, and nothing said whose doing that was. An editor seen doing it is
 * remembered as one whose scan would lose them again, so the notes that send a caller to the
 * rescan send them to the restart instead.
 */
export async function rebuildClassCache(server: GodotServer, projectPath: string): Promise<HeadlessOutcome> {
  // Before the cache is read for comparison, so a list the editor writes at the end of a scan is
  // the one compared against rather than one that lands between the reading and the rebuild.
  const scanned = await untilTheEditorsScanIsWritten(server, projectPath);
  return withScanWait(await rebuildClassCacheFromDisk(server, projectPath), scanned);
}

async function rebuildClassCacheFromDisk(server: GodotServer, projectPath: string): Promise<HeadlessOutcome> {
  const before = await cachedClassesAsync(projectPath);
  const writtenBefore = cacheWrittenAt(projectPath);
  const noted = readClassNote(projectPath);
  // Read before the engine starts, so a script written during the rebuild differs next time.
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
  // The note as it stands now, not as it was read before the rebuild: a call that wrote it
  // meanwhile keeps its change.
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

/**
 * The answer of a rebuild that found nothing new, for files and a cache the last rebuild already
 * read. It starts no engine, and says so, so that a caller can tell it from one that ran.
 */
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

/** [param rebuilt] with what a second engine says of the autoloads, when classes [param startedWithout] were added. */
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

/** The note for classes the editor dropped from the cache between two rebuilds. */
function shortListNote(dropped: readonly string[]): string {
  const them = dropped.length === 1 ? 'it' : 'them';
  return `The cache held ${dropped.join(', ')} after the last rebuild and not when this one began, so the editor holding this project wrote it without ${them} in between: it holds a list shorter than the files and writes that list on every save and scan, and each rebuild puts ${them} back. editor_launch restart is what ends it.`;
}

/** The note for classes that left the cache while their scripts were gone. */
function cameBackNote(cameBack: readonly string[]): string {
  const one = cameBack.length === 1;
  return `${cameBack.join(', ')} left the cache while ${one ? 'its script was' : 'their scripts were'} gone: the script${one ? ' is' : 's are'} newer than the cache the editor last wrote, so it listed what was on disk then. editor_rescan picks ${one ? 'it' : 'them'} up.`;
}

/**
 * What the project's autoloads report when compiled against the rebuilt class list, read from a
 * second engine, with the note on what the rebuild's own engine printed about [param names].
 *
 * The rebuild's engine loaded the old list when it started and compiles the autoloads against it
 * after answering, so [param names], which the rebuild added, are unknown to them there. Taking
 * those errors for the scripts' told a caller a correct autoload would be left out of every run
 * until it was fixed. Whether it compiles is a question for an engine that starts on the new list.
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

/** The list [param field] of an editor answer as strings, or nothing when the answer has none. */
function listedField(answer: OperationParams, field: string): Record<string, string[]> {
  const found = readArray(answer, field);
  return found ? { [field]: found.map(String) } : {};
}
