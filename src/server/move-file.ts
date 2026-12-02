/** Moving files and settling the move in the editor. */

import { readFileSync } from 'node:fs';
import type { ToolResponse } from '../answer-json.js';
import {
  cacheChangesBetween,
  cachedClassesAsync,
  cachedEntriesAsync,
  heldButGone,
  isToolScript,
  type NamingScript,
  type NotReloaded,
  type UnseenClass,
  unseenByEditor,
} from '../class-cache.js';
import { errorMessage } from '../errors.js';
import { applyFileMove, type MoveOutcome, planFileMove } from '../file-move.js';
import { runImport } from '../headless.js';
import { isSameDirectory, resolveWithinProject } from '../paths.js';
import { projectFiles } from '../project-scan.js';
import type { GodotServer } from '../server.js';
import { asParams, type OperationParams, readArray, readNonEmptyString, readString } from '../tool-args.js';
import { orNothing } from './answers.js';
import { settingKeysOf } from './editor-status.js';
import { waitForTheEditorOpenedHere } from './language-servers.js';
import { checkedProject, chosenEngine, containProjectFiles } from './project-checks.js';
import { withRemedyBehindALink } from './refusals.js';
import { rebuildClassCache, reloadInEditor, scriptsHeldBehind, unsavedInEditorNote } from './reload.js';
import { handleRescanFilesystem } from './rescan.js';
import { compileScripts, editorWritesAShortList, sourceOfClass } from './script-diagnostics.js';
import { asksForAPreview, foldTheMoveDetail } from './script-edits.js';
import { changedSettings, editorHasOpen, editorTakes } from './settings-write.js';

/**
 * resource_edit move: a file with its .import and .uid, or a directory with everything in it, and
 * every path in the project naming one of them rewritten to name where it went. Made from the
 * files, so it needs no editor. An editor serving the project is then brought up to it the way its
 * own FileSystem dock brings itself up after a move, since it holds the old paths in its open
 * scenes, its cached resources and the project settings it would save back over the file.
 */
export async function handleMoveFile(server: GodotServer, given: OperationParams): Promise<ToolResponse> {
  const project = checkedProject(server, given);
  if (!project.ok) {
    return project.response;
  }
  const contained = containProjectFiles(server, given);
  if (!contained.ok) {
    return contained.response;
  }
  const args = contained.value;
  const projectPath = project.value.path;
  const from = resolveWithinProject(projectPath, readNonEmptyString(args, 'resourcePath') ?? '');
  if (!from.ok) {
    return server.createErrorResponse(withRemedyBehindALink(from, 'Move it in the folder it lives in.'));
  }
  const to = resolveWithinProject(projectPath, readNonEmptyString(args, 'newPath') ?? '');
  if (!to.ok) {
    return server.createErrorResponse(to.reason);
  }
  const waited = await waitForTheEditorOpenedHere(server, args, []);
  if (waited !== null) {
    return waited;
  }
  const outcome = planFileMove(projectPath, from.absolutePath, to.absolutePath);
  if (!outcome.ok) {
    return server.createErrorResponse(outcome.reason, outcome.advice ?? []);
  }
  foldTheMoveDetail(projectPath, outcome);
  if (asksForAPreview(args)) {
    return server.jsonTextResponse({ preview: true, ...outcome.report });
  }

  const served = editorHasOpen(server, projectPath);
  const settingsBefore = served ? settingKeysOf(projectPath) : null;
  try {
    applyFileMove(outcome);
  } catch (error) {
    return server.createErrorResponse(`Nothing was moved: ${errorMessage(error)}`);
  }
  // With no editor, the import pass rebuilding the UID table writes the class cache as well, so a
  // moved global class needs no rebuild of its own.
  const settled = served
    ? await settleMoveInEditor(server, projectPath, outcome, settingsBefore)
    : await settleRenameOnDisk(server, projectPath, [...outcome.scriptsInOrder], {
        rebuildCache: false,
        moved: true,
      });
  const note = noteOfASettling(
    settled,
    'The move was made: every file under moved and changed is where and as shown there and is left that way. ok is false for what came after the move, said under editor or compiled.',
  );
  return server.jsonTextResponse({
    ok: settled.ok,
    written: true,
    ...outcome.report,
    ...settled.report,
    ...(note === undefined ? {} : { note }),
  });
}

/**
 * The note of a settled write: what the settling said, and for a settling that is not ok first
 * [param writtenNote], so a false ok beside a list of changed files does not read as nothing done.
 */
export function noteOfASettling(
  settled: { ok: boolean; report: Record<string, unknown> },
  writtenNote: string,
): string | undefined {
  const said = readString(settled.report, 'note');
  return settled.ok ? said : [writtenNote, ...(said === undefined ? [] : [said])].join(' ');
}

/**
 * After a move with the editor open, what its own FileSystem dock does after one: the cached
 * resources and the open scenes named for where they now are, the scenes rewritten on disk read
 * again, and the project settings the move rewrote taken from the file. Then the scan and the
 * script reloads a rename ends with.
 */
async function settleMoveInEditor(
  server: GodotServer,
  projectPath: string,
  outcome: Extract<MoveOutcome, { ok: true }>,
  settingsBefore: ReadonlyMap<string, unknown> | null,
): Promise<{ ok: boolean; report: Record<string, unknown> }> {
  const moved = outcome.moved.map(({ from, to }) => ({ from, to }));
  const told: OperationParams = {};
  const refused = await editorTakes(server, 'files_moved', { moved, changed: outcome.scenesChanged }, told);
  const settings = await editorTakesSettingsWritten(server, projectPath, settingsBefore);
  const settled = await settleRenameInEditor(server, projectPath, outcome.scriptsInOrder, {
    gone: moved.map((one) => one.from),
    oldClass: null,
    newClass: null,
  });
  const unsavedScenes = (readArray(told, 'unsavedScenes') ?? []).map(String);
  const editorNote = readString(refused, 'editorNote');
  const settledNote = readString(settled.report, 'note');
  const notes = [
    ...(editorNote === undefined ? [] : [editorNote]),
    ...(unsavedScenes.length > 0
      ? [
          `${unsavedScenes.join(', ')} ${unsavedScenes.length === 1 ? 'is' : 'are'} open in the editor with unsaved edits, so ${unsavedScenes.length === 1 ? 'it was' : 'they were'} not read again from the file: the editor names the moved files there by their new paths, and saving keeps them.`,
        ]
      : []),
    ...(typeof settings.report['settingsNote'] === 'string' ? [settings.report['settingsNote']] : []),
    ...(settledNote === undefined ? [] : [settledNote]),
  ];
  const { settingsNote: _said, ...adopted } = settings.report;
  return {
    ok: editorNote === undefined && settings.ok && settled.ok,
    report: {
      editor: {
        ...asParams(settled.report['editor']),
        retargetedTabs: (readArray(told, 'retargetedTabs') ?? []).map(String),
        reloadedScenes: (readArray(told, 'reloadedScenes') ?? []).map(String),
        ...(unsavedScenes.length > 0 ? { unsavedScenes } : {}),
        ...adopted,
      },
      ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
    },
  };
}

/**
 * The settings a write to project.godot changed, handed to the editor serving the project to
 * take from the file, as a project_settings write hands them. Left out, the editor goes on holding
 * the old values and writes them back over the file the next time it saves the project settings,
 * which for a moved main scene or autoload undoes the move in the file that starts the game.
 */
export async function editorTakesSettingsWritten(
  server: GodotServer,
  projectPath: string,
  before: ReadonlyMap<string, unknown> | null,
): Promise<{ ok: boolean; report: Record<string, unknown> }> {
  const changed = changedSettings(before, settingKeysOf(projectPath));
  if (changed === null) {
    return {
      ok: false,
      report: {
        settingsNote:
          'project.godot could not be read on both sides of the write, so what it changed is unknown and the open editor was not told: it may still hold the old values and write them back the next time it saves. editor_launch restart loads the file.',
      },
    };
  }
  if (changed.length === 0) {
    return { ok: true, report: {} };
  }
  const adopting: OperationParams = {};
  const taken = await editorTakes(server, 'adopt_project_settings', { settings: changed }, adopting);
  if (taken['editorNote'] !== undefined) {
    return { ok: false, report: { settingsNote: taken['editorNote'] } };
  }
  const adopted = Array.isArray(adopting['adopted']) ? adopting['adopted'].map(String) : [];
  const passedOver = changed.filter((name) => !adopted.includes(name));
  return {
    ok: passedOver.length === 0,
    report: {
      settingsAdopted: adopted,
      ...(passedOver.length > 0 ? { settingsPassedOver: passedOver } : {}),
    },
  };
}

/**
 * After a rename with the editor open: each changed file read again and a scan, so the editor
 * holds the new names, then every changed script reloaded, since the editor keeps what it
 * compiled from a file until that file is reloaded. A reload is also the compile check, under the
 * project's own settings.
 */
export async function settleRenameInEditor(
  server: GodotServer,
  projectPath: string,
  changed: readonly string[],
  names: { gone: readonly string[]; oldClass: string | null; newClass: string | null },
): Promise<{ ok: boolean; report: Record<string, unknown> }> {
  const { gone, oldClass, newClass } = names;
  const rescan = await handleRescanFilesystem(server, {
    projectPath,
    timeoutMs: 60000,
    updateFiles: [...gone, ...changed],
  });
  if (rescan.isError === true) {
    // The refusal is plain text. The files are written whatever the editor did with them.
    return rescanRefusedSettling(rescan.content[0]?.text ?? 'The editor gave no reason.');
  }
  const scanned = asParams(JSON.parse(rescan.content[0]?.text ?? '{}'));
  // The scan reloads the scripts naming a class it brought in, in the order it finds them, so one
  // it reloaded before the script it inherits from failed and is tried again here in order.
  const reloadedByTheScan = new Set((readArray(scanned, 'dependentsReloaded') ?? []).map(String));
  const done = await reloadInEditor(
    server,
    namingScriptsOf(
      projectPath,
      changed.filter((script) => !reloadedByTheScan.has(script)),
    ),
    projectPath,
  );
  const notReloaded = done.notReloaded;
  const reloaded = [...reloadedByTheScan, ...done.reloaded].toSorted();

  // From the scan's own reading of the cache as well as from the editor's list: the list is read
  // off the editor's file tree, which drops a moved script's class with the file, while the class
  // registry behind it, which is what writes the cache and resolves names, can still hold it.
  const checked = oldClass === null ? null : await classesTheEditorCannotSee(server, { projectPath });
  const stillHeld = oldClass !== null && editorStillHolds(oldClass, checked?.stillHeld, scanned);
  const unseen = newClass !== null && checked?.unseen.some((one) => one.className === newClass) === true;
  const notes = [
    ...(stillHeld ? [stillHoldsNote(oldClass)] : []),
    ...(unseen ? [doesNotHoldNote(newClass)] : []),
    ...(scanned['stillWorking'] === true
      ? ['The editor was still scanning when the wait ran out, so it may not hold the new names yet.']
      : []),
    ...(done.unsavedInEditor.length > 0 ? [unsavedInEditorNote(done.unsavedInEditor)] : []),
  ];
  return renameSettling({ scanned, done, notReloaded, reloaded, stillHeld, unseen, oldClass, notes });
}

/** The settling of a rename in the editor: whether it is whole, and what it reloaded and left to say. */
function renameSettling(what: {
  scanned: OperationParams;
  done: { unsavedInEditor: string[] };
  notReloaded: NotReloaded[];
  reloaded: string[];
  stillHeld: boolean;
  unseen: boolean;
  oldClass: string | null;
  notes: string[];
}): { ok: boolean; report: Record<string, unknown> } {
  const { scanned, done, notReloaded, reloaded, stillHeld, unseen, oldClass, notes } = what;
  return {
    ok: scanned['stillWorking'] !== true && notReloaded.length === 0 && !stillHeld && !unseen,
    report: {
      editor: {
        reloaded,
        ...(notReloaded.length > 0 ? { notReloaded } : {}),
        ...(done.unsavedInEditor.length > 0 ? { unsavedInEditor: done.unsavedInEditor } : {}),
        ...(stillHeld ? { stillHolds: oldClass } : {}),
        ...(typeof scanned['note'] === 'string' ? { scanNote: scanned['note'] } : {}),
      },
      ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
    },
  };
}

/** The scripts of [param scripts] with whether each is a @tool script, which is not reloaded from a call. */
function namingScriptsOf(projectPath: string, scripts: readonly string[]): NamingScript[] {
  return scripts.map((script): NamingScript => {
    const source = sourceOfClass(projectPath, script);
    return { script, tool: source !== null && isToolScript(source) };
  });
}

/** The note for the class [param oldClass] a rename removed that the editor still holds. */
function stillHoldsNote(oldClass: string | null): string {
  return `The editor still holds ${oldClass} after the scan, so it resolves the old name until it is restarted with editor_launch restart, and writes it back into the class cache on every scan until then.`;
}

/** The note for the class [param newClass] a rename made that the editor does not hold. */
function doesNotHoldNote(newClass: string | null): string {
  return `The editor does not hold ${newClass} after the scan, so every use of it reads as an unknown identifier there: editor_rescan on its own, or editor_launch restart.`;
}

/** Whether the editor still holds [param oldClass], by its own list or by what the scan found in the cache. */
function editorStillHolds(
  oldClass: string,
  stillHeld: readonly string[] | undefined,
  scanned: OperationParams,
): boolean {
  return (
    stillHeld?.includes(oldClass) === true ||
    ['cacheDropped', 'cacheAtMissingPaths'].some((field) =>
      (readArray(scanned, field) ?? []).map(String).includes(oldClass),
    )
  );
}

/** The settling of a rename whose files the editor refused to scan, for the reason [param why]. */
function rescanRefusedSettling(why: string): { ok: boolean; report: Record<string, unknown> } {
  return {
    ok: false,
    report: {
      editor: { rescanRefused: why },
      note: `The editor did not take the written files, so they were not scanned, reloaded or compiled there: ${why}`,
    },
  };
}

/**
 * After a move with no editor: the class cache rebuilt when a class moved or changed name, the
 * engine's UID table rebuilt when a script moved, since it names the old path and a scene
 * loading the script by its UID would look there, and then every changed script compiled in a
 * fresh engine.
 */
export async function settleRenameOnDisk(
  server: GodotServer,
  projectPath: string,
  changed: readonly string[],
  asked: { rebuildCache: boolean; moved: boolean },
): Promise<{ ok: boolean; report: Record<string, unknown> }> {
  const report: Record<string, unknown> = {};
  let ok = true;
  // The import pass below writes the cache too, so the rebuild after it compares against a cache
  // already holding the rename and answers that nothing changed.
  const cacheBefore = asked.rebuildCache ? await cachedEntriesAsync(projectPath) : null;
  if (asked.moved) {
    ok &&= await rebuildTheUidTable(server, projectPath, report);
  }
  if (asked.rebuildCache) {
    const rebuilt = await rebuildClassCache(server, projectPath);
    report['classCache'] = rebuilt.ok
      ? { ...rebuilt.payload, ...cacheChangesBetween(cacheBefore, await cachedEntriesAsync(projectPath)) }
      : { rebuilt: false, problem: rebuilt.message };
    ok &&= rebuilt.ok;
  }
  if (changed.length > 0) {
    const compiled = await compileScripts(server, projectPath, [...changed]);
    report['compiled'] = compiled.ok
      ? { ...compiled.payload, ...compiled.extras }
      : { problem: compiled.message };
    ok &&= compiled.ok && compiled.payload.failed.length === 0;
  }
  return { ok, report };
}

/**
 * Rebuilds the engine's UID table by an import pass and notes what it did in [param report].
 * Whether it was rebuilt.
 */
async function rebuildTheUidTable(
  server: GodotServer,
  projectPath: string,
  report: Record<string, unknown>,
): Promise<boolean> {
  const engine = await chosenEngine(server, projectPath);
  if (engine.ok && engine.note !== null) {
    report['engineNote'] = engine.note;
  }
  // The pass gives a uid file to every script that had none, anywhere in the project, and
  // those are files in the caller's tree that nothing asked for by name.
  const sidecarsBefore = new Set(projectFiles(projectPath, ['.uid', '.import']));
  const imported = engine.ok ? await runImport(engine.value, projectPath) : null;
  if (imported?.extensionsListed !== undefined) {
    report['extensionsListed'] = imported.extensionsListed;
  }
  const writtenByImport = projectFiles(projectPath, ['.uid', '.import']).filter(
    (file) => !sidecarsBefore.has(file),
  );
  if (writtenByImport.length > 0) {
    report['writtenByImport'] = writtenByImport.map((file) => `res://${file}`);
  }
  const problem =
    imported === null
      ? engine.ok
        ? ''
        : engine.response.content.map((block) => block.text).join(' ')
      : imported.ok
        ? null
        : imported.message;
  report['uidTable'] = problem === null ? 'rebuilt by an import pass' : `not rebuilt: ${problem}`;
  return problem === null;
}

/**
 * A rebuilt class cache, with what the editor holding the project still cannot resolve.
 *
 * Rebuilding the cache writes a file and nothing rereads it, so an editor that had gone blind
 * to a class is exactly as blind afterwards and the answer says `added: []`. That sentence is
 * true and reads as "nothing was wrong", which is how two projects were sent away from the one
 * call that could have told them. A refusal is left alone: it has its own thing to say.
 */
export async function alsoSayWhatTheEditorCannotSee(
  server: GodotServer,
  answered: ToolResponse,
  args: OperationParams,
): Promise<ToolResponse> {
  const first = answered.content[0];
  if (answered.isError || first?.type !== 'text' || typeof first.text !== 'string') {
    return answered;
  }
  const checked = await classesTheEditorCannotSee(server, args);
  const stillHeld = checked.stillHeld ?? [];
  const projectPath = typeof args['projectPath'] === 'string' ? args['projectPath'] : '';
  const { behind, behindUnchecked } = await classesTheEditorHoldsBehind(server, projectPath, checked);
  const allClear = [checked.unseen, stillHeld, behind].every((list) => list.length === 0);
  if (allClear && checked.unchecked === undefined && behindUnchecked === undefined) {
    return answered;
  }
  const payload = asParams(JSON.parse(first.text));
  // What the rebuild itself said comes first: a class the editor wrote out since the last
  // rebuild is the reason it cannot see it now.
  const notes = cannotSeeNotes(server, readString(payload, 'note'), projectPath, {
    unseen: checked.unseen,
    stillHeld,
    behind,
  });
  return server.jsonTextResponse({
    ...payload,
    unseenByEditor: orNothing(checked.unseen),
    stillHeldByEditor: orNothing(stillHeld),
    heldBehindInEditor: orNothing(behind),
    classesUnchecked: checked.unchecked,
    heldBehindUnchecked: behindUnchecked,
    note: notes.length > 0 ? notes.join(' ') : undefined,
  });
}

/** The notes for what the editor cannot see, after [param said], which the rebuild itself gave, if it did. */
function cannotSeeNotes(
  server: GodotServer,
  said: string | undefined,
  projectPath: string,
  found: {
    unseen: readonly UnseenClass[];
    stillHeld: readonly string[];
    behind: readonly { className: string; scriptPath: string }[];
  },
): string[] {
  return [
    ...(said === undefined ? [] : [said]),
    ...(found.unseen.length > 0 ? [stillNotResolvingNote(server, projectPath)] : []),
    ...(found.stillHeld.length > 0 ? [stillHeldNote(found.stillHeld)] : []),
    ...(found.behind.length > 0 ? [heldBehindNote(found.behind)] : []),
  ];
}

/**
 * The classes the editor holds compiled from a text their file no longer has, or why that could
 * not be checked.
 *
 * A class whose file changed is no change to the list, so the rebuild answers it nowhere, and
 * the editor goes on compiling everything naming it against the copy it held before.
 * Asked only of an editor that answered for its classes: one that did not is said under
 * classesUnchecked, and would refuse this the same way.
 */
async function classesTheEditorHoldsBehind(
  server: GodotServer,
  projectPath: string,
  checked: { unchecked?: string },
): Promise<{ behind: { className: string; scriptPath: string }[]; behindUnchecked: string | undefined }> {
  const listed =
    projectPath === '' || checked.unchecked !== undefined ? null : await cachedClassesAsync(projectPath);
  const held = listed === null ? null : await scriptsHeldBehind(server, [...new Set(listed.values())]);
  return {
    behind: classesHeldBehind(listed, held),
    behindUnchecked: held !== null && 'unchecked' in held ? held.unchecked : undefined,
  };
}

/** The classes of [param listed] whose script the editor holds [param held] behind its file. */
function classesHeldBehind(
  listed: ReadonlyMap<string, string> | null,
  held: { behind: string[]; unsaved: string[] } | { unchecked: string } | null,
): { className: string; scriptPath: string }[] {
  if (listed === null || held === null || 'unchecked' in held) {
    return [];
  }
  return [...listed]
    .filter(([, path]) => held.behind.includes(path))
    .map(([className, scriptPath]) => ({ className, scriptPath }));
}

/**
 * The note for classes the editor does not resolve although the cache is right.
 *
 * The same fork as the diagnostics' remedy: on an editor whose scan writes a shorter list than
 * the file, the rescan is the call that loses classes rather than the one that loads.
 */
function stillNotResolvingNote(server: GodotServer, projectPath: string): string {
  return projectPath !== '' && editorWritesAShortList(server, projectPath)
    ? 'The cache on disk is right now, and the editor holding this project is still not resolving these: rewriting the file does not reach the list it already loaded. editor_rescan will not reach it either on this editor, whose last scan wrote the cache from a list shorter than the file and would again. editor_launch restart is what loads them.'
    : 'The cache on disk is right now, and the editor holding this project is still not resolving these: rewriting the file does not reach the list it already loaded. editor_rescan does, on its own and with no change to the declaring script. editor_launch restart also does, and costs more.';
}

/** The note for classes the editor holds that the project no longer declares. */
function stillHeldNote(stillHeld: readonly string[]): string {
  return `The editor is still holding ${stillHeld.join(', ')}, which this project no longer declares, and it will write that list back over the cache this call just corrected. The entry returns pointing at a script that is gone, and the next engine to walk get_global_class_list() dies on "File not found". A rescan does not clear this one: it picks up a class that has appeared and does not drop one that has gone. editor_launch restart does.`;
}

/** The note for classes the editor holds compiled from a text their file no longer has. */
function heldBehindNote(behind: readonly { className: string; scriptPath: string }[]): string {
  const one = behind.length === 1;
  const scripts = behind.map((entry) => entry.scriptPath);
  return `The editor holds ${behind.map((entry) => entry.className).join(', ')} compiled from ${one ? 'a text its file no longer has' : 'texts their files no longer have'}, so a script it compiles against ${one ? 'that class' : 'them'} fails on whatever the file has gained, as a member not found or an identifier not declared, while the files are right and a new engine compiles them. editor_rescan with reloadScript set to ${one ? scripts[0] : JSON.stringify(scripts)} reloads ${one ? 'it' : 'each'}, and a rescan reloads such a class before a dependent compiled against it.`;
}

/**
 * A refusal for a member rename the language server cannot see all of, or null.
 *
 * A member's uses are found through the language server, which types a value only by the classes
 * the editor holds, so a use through a value of a class the editor has not loaded is not one it
 * reports. Measured on 4.7.2: a script created moments before, then a second script with
 * `var counter: Counter` and `print(counter.value)`. Renaming `value` left that line as it was,
 * the rename answered ok and the file no longer compiled. After editor_rescan brought Counter
 * in, the same rename edited it. A class rename reads the files, so it is not held up.
 */
export async function classesAMemberRenameCannotType(
  server: GodotServer,
  args: OperationParams,
  scriptPath: string,
  symbol: string,
): Promise<ToolResponse | null> {
  if (!server.godotBridge.isConnected() || symbol === '') {
    return null;
  }
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const declared = new RegExp(`^\\s*(?:@\\w+(?:\\([^)]*\\))?\\s+)*class_name\\s+${escaped}\\b`, 'm');
  if (declared.test(readFileSync(scriptPath, 'utf8'))) {
    return null;
  }
  const checked = await classesTheEditorCannotSee(server, args);
  if (checked.unseen.length === 0) {
    return null;
  }
  const names = checked.unseen.map((entry) => entry.className);
  const one = names.length === 1;
  return server.createErrorResponse(
    `Nothing was renamed: ${names.join(', ')} ${one ? 'is a class' : 'are classes'} this project declares that the editor has not loaded, so its language server cannot tell the type of a value of ${one ? 'it' : 'them'}, and a use of ${symbol} through one would be left as it was. editor_rescan brings ${one ? 'it' : 'them'} in. Rename after it.`,
    ['editor_rescan loads the classes the editor is missing, without restarting it'],
  );
}

/**
 * The project's own classes a connected editor is not holding, after a scan has finished.
 *
 * Asked of the editor rather than of the cache, because the cache is on disk and the state
 * worth reporting is the one where disk is right and the editor is not.
 *
 * An editor that will not answer says so under `unchecked` rather than answering with nothing.
 * Nothing is what a clean project answers, and a check whose failure is spelled the same as its
 * pass is a check that stops being read: this one exists because two projects were told they
 * were clean by three things in a row that were only silent.
 */
export async function classesTheEditorCannotSee(
  server: GodotServer,
  args: OperationParams,
): Promise<{ unseen: UnseenClass[]; stillHeld?: string[]; unchecked?: string }> {
  const projectPath = typeof args['projectPath'] === 'string' ? args['projectPath'] : '';
  if (projectPath === '') {
    return { unseen: [], unchecked: 'no projectPath, so there was nothing to read the cache from' };
  }
  // An editor open on something else holds a list for that project, and every class here would
  // be missing from it. Comparing them names the whole project as unseen, which is a wrong
  // answer said loudly, and the failure this exists to end was a wrong answer said quietly.
  const open = server.godotBridge.getStatus().projectPath;
  if (open === undefined || !isSameDirectory(open, projectPath)) {
    return {
      unseen: [],
      unchecked: `the connected editor is open on ${open ?? 'a project it did not name'}, not this one`,
    };
  }
  // The list itself is the evidence, rather than an `ok` beside it: the editor plugin erases
  // that key from every result it reports as a success, so a caller waiting to see one waits
  // for ever and calls the project clean while doing it. A refusal arrives as a rejection.
  let held: OperationParams;
  try {
    held = asParams(await server.godotBridge.invokeTool('global_classes', args));
  } catch (error) {
    return {
      unseen: [],
      unchecked: `the editor would not say what classes it is holding: ${errorMessage(error)}`,
    };
  }
  if (!Array.isArray(held['classes'])) {
    return { unseen: [], unchecked: 'the editor answered without a class list in it' };
  }
  const holds = held['classes'].map(String);
  return { unseen: unseenByEditor(projectPath, holds), stillHeld: heldButGone(projectPath, holds) };
}
