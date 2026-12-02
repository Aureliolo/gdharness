/** Moving files and settling the move in the editor. */

import { readFileSync } from 'node:fs';
import type { ToolResponse } from '../answer-json.js';
import {
  cacheChangesBetween,
  cachedClassesAsync,
  cachedEntriesAsync,
  isToolScript,
  type NamingScript,
  type NotReloaded,
  type UnseenClass,
} from '../class-cache.js';
import { errorMessage } from '../errors.js';
import { applyFileMove, type MoveOutcome, planFileMove } from '../file-move.js';
import { runImport } from '../headless.js';
import { resolveWithinProject } from '../paths.js';
import { projectFiles } from '../project-scan.js';
import { writeLeftAloneDetail } from '../rename-symbol.js';
import type { GodotServer } from '../server.js';
import {
  asParams,
  type OperationParams,
  readArray,
  readBoolean,
  readNonEmptyString,
  readString,
} from '../tool-args.js';
import { editorHasOpen, settingKeysOf } from './editor-connection.js';
import { classesTheEditorCannotSee, waitForTheEditorOpenedHere } from './language-servers.js';
import { orNothing } from './notes.js';
import { checkedProject, chosenEngine, containProjectFiles } from './project-checks.js';
import { withRemedyBehindALink } from './refusals.js';
import { rebuildClassCache, reloadInEditor, scriptsHeldBehind, unsavedInEditorNote } from './reload.js';
import { handleRescanFilesystem } from './rescan.js';
import { compileScripts, editorWritesAShortList, sourceOfClass } from './script-diagnostics.js';
import { changedSettings, editorTakes } from './settings-write.js';

/**
 * Made from the files, so it needs no editor. An editor serving the project is then brought up to it as its own
 * FileSystem dock would be, since it holds the old paths in open scenes, cached resources and project settings.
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
  // With no editor, the import pass rebuilding the UID table writes the class cache too.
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

/** For a settling that is not ok, [param writtenNote] comes first, so a false ok beside changed files does not read as nothing done. */
export function noteOfASettling(
  settled: { ok: boolean; report: Record<string, unknown> },
  writtenNote: string,
): string | undefined {
  const said = readString(settled.report, 'note');
  return settled.ok ? said : [writtenNote, ...(said === undefined ? [] : [said])].join(' ');
}

/** What the editor's own FileSystem dock does after a move, then the scan and script reloads a rename ends with. */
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

/** Left out, the editor writes the old values back over the file on its next save, undoing a moved main scene or autoload. */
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

/** The editor keeps what it compiled from a file until it is reloaded, so a reload is also the compile check. */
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
    // The refusal is plain text. The files are written whatever the editor did.
    return rescanRefusedSettling(rescan.content[0]?.text ?? 'The editor gave no reason.');
  }
  const scanned = asParams(JSON.parse(rescan.content[0]?.text ?? '{}'));
  // The scan reloads scripts in the order it finds them, so one reloaded before its base failed and is retried in order.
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

  // From the scan's cache reading as well as the editor's list: the list drops a moved script's class with the file,
  // while the class registry behind it can still hold it.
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

function namingScriptsOf(projectPath: string, scripts: readonly string[]): NamingScript[] {
  return scripts.map((script): NamingScript => {
    const source = sourceOfClass(projectPath, script);
    return { script, tool: source !== null && isToolScript(source) };
  });
}

function stillHoldsNote(oldClass: string | null): string {
  return `The editor still holds ${oldClass} after the scan, so it resolves the old name until it is restarted with editor_launch restart, and writes it back into the class cache on every scan until then.`;
}

function doesNotHoldNote(newClass: string | null): string {
  return `The editor does not hold ${newClass} after the scan, so every use of it reads as an unknown identifier there: editor_rescan on its own, or editor_launch restart.`;
}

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

function rescanRefusedSettling(why: string): { ok: boolean; report: Record<string, unknown> } {
  return {
    ok: false,
    report: {
      editor: { rescanRefused: why },
      note: `The editor did not take the written files, so they were not scanned, reloaded or compiled there: ${why}`,
    },
  };
}

/** The UID table is rebuilt when a script moved, since a scene loading it by UID would look at the old path. */
export async function settleRenameOnDisk(
  server: GodotServer,
  projectPath: string,
  changed: readonly string[],
  asked: { rebuildCache: boolean; moved: boolean },
): Promise<{ ok: boolean; report: Record<string, unknown> }> {
  const report: Record<string, unknown> = {};
  let ok = true;
  // The import pass writes the cache too, so a rebuild after it would compare against a cache holding the rename.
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

async function rebuildTheUidTable(
  server: GodotServer,
  projectPath: string,
  report: Record<string, unknown>,
): Promise<boolean> {
  const engine = await chosenEngine(server, projectPath);
  if (engine.ok && engine.note !== null) {
    report['engineNote'] = engine.note;
  }
  // The pass gives a uid file to every script that had none, which are files nothing asked for by name.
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
 * Rebuilding the cache writes a file nothing rereads, so a blind editor stays blind and `added: []` reads as
 * "nothing was wrong". A refusal is left alone.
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
  // What the rebuild said comes first: a class the editor wrote out since is why it cannot see it.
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

/** A class whose file changed is no change to the list, so the editor keeps compiling users against its old copy. Only asked of an editor that answered for its classes. */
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

/** On an editor whose scan writes a shorter list than the file, the rescan loses classes rather than loads them. */
function stillNotResolvingNote(server: GodotServer, projectPath: string): string {
  return projectPath !== '' && editorWritesAShortList(server, projectPath)
    ? 'The cache on disk is right now, and the editor holding this project is still not resolving these: rewriting the file does not reach the list it already loaded. editor_rescan will not reach it either on this editor, whose last scan wrote the cache from a list shorter than the file and would again. editor_launch restart is what loads them.'
    : 'The cache on disk is right now, and the editor holding this project is still not resolving these: rewriting the file does not reach the list it already loaded. editor_rescan does, on its own and with no change to the declaring script. editor_launch restart also does, and costs more.';
}

function stillHeldNote(stillHeld: readonly string[]): string {
  return `The editor is still holding ${stillHeld.join(', ')}, which this project no longer declares, and it will write that list back over the cache this call just corrected. The entry returns pointing at a script that is gone, and the next engine to walk get_global_class_list() dies on "File not found". A rescan does not clear this one: it picks up a class that has appeared and does not drop one that has gone. editor_launch restart does.`;
}

function heldBehindNote(behind: readonly { className: string; scriptPath: string }[]): string {
  const one = behind.length === 1;
  const scripts = behind.map((entry) => entry.scriptPath);
  return `The editor holds ${behind.map((entry) => entry.className).join(', ')} compiled from ${one ? 'a text its file no longer has' : 'texts their files no longer have'}, so a script it compiles against ${one ? 'that class' : 'them'} fails on whatever the file has gained, as a member not found or an identifier not declared, while the files are right and a new engine compiles them. editor_rescan with reloadScript set to ${one ? scripts[0] : JSON.stringify(scripts)} reloads ${one ? 'it' : 'each'}, and a rescan reloads such a class before a dependent compiled against it.`;
}

/**
 * The language server types a value only by classes the editor holds, so a use through an unloaded class is not
 * reported (measured on 4.7.2: the rename answered ok and the file no longer compiled). A class rename reads the files.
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

export function asksForAPreview(args: OperationParams): boolean {
  return readBoolean(args, 'preview') === true;
}

function foldTheMoveDetail(projectPath: string, outcome: Extract<MoveOutcome, { ok: true }>): void {
  if (outcome.detail === null) {
    return;
  }
  const file = writeLeftAloneDetail(projectPath, 'move', outcome.detail);
  outcome.report['leftAloneDetail'] = {
    file,
    note: `Too many lines were left alone to list here: every comment, documentation line, string and text file line naming the moved path that is not a path the engine reads is in ${file} with its text. The newest ten of these files are kept and older ones removed as new ones are written.`,
    ...asParams(outcome.report['leftAloneDetail']),
  };
}
