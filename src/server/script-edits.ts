import { existsSync } from 'node:fs';
import { protectedRefusal } from '../access.js';
import type { ToolResponse } from '../answer-json.js';
import { cachedClassesAsync } from '../class-cache.js';
import { isToolScript } from '../class-declarations.js';
import { renameCsharp } from '../csharp-rename.js';
import { errorMessage } from '../errors.js';
import type { GodotLSPClient } from '../lsp_client.js';
import { LSPTimeout, normalizeLSPError } from '../lsp-errors.js';
import { resolveWithinProject } from '../paths.js';
import type { NameTaken, RenameOutcome, RenameRequest } from '../rename-context.js';
import { writeLeftAloneDetail } from '../rename-report.js';
import { renameSymbol } from '../rename-symbol.js';
import { applyRewrites } from '../rewrites.js';
import type { GodotServer } from '../server.js';
import {
  asParams,
  type OperationParams,
  readBoolean,
  readNonEmptyString,
  readString,
  readStringArray,
} from '../tool-args.js';
import { csharpLsp } from './csharp-language-server.js';
import { isCsharp } from './csharp-scripts.js';
import { editorHasOpen, settingKeysOf } from './editor-connection.js';
import { compileScripts } from './engine-diagnostics.js';
import { headlessOperation, headlessOutcomeAnswer, runHeadless } from './headless-ops.js';
import { lsp, waitForTheEditorOpenedHere } from './language-servers.js';
import {
  alsoSayWhatTheEditorCannotSee,
  asksForAPreview,
  classesAMemberRenameCannotType,
  editorTakesSettingsWritten,
  noteOfASettling,
  settleRenameInEditor,
  settleRenameOnDisk,
  whereItFailed,
} from './move-file.js';
import { checkedProject, containProjectFiles } from './project-checks.js';
import { withRemedyBehindALink } from './refusals.js';
import { rebuildClassCache, reloadInEditor, unsavedInEditorNote } from './reload.js';
import { handleRescanFilesystem } from './rescan.js';
import { writtenOutThroughALink } from './scene-writes.js';
import { editorWritesAShortList, sourceOfClass } from './script-classes.js';
import { missingScript } from './script-targets.js';

export function staleCopyNote(problem: string): string {
  return `The editor serving the project still holds the copy of the script it compiled before, since reloading it failed: ${problem.replace(/\.$/, '')}.`;
}

export async function handleCreateScript(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  const contained = containProjectFiles(server, args);
  if (!contained.ok) {
    return contained.response;
  }
  const behindALink = writtenOutThroughALink(server, project.value.path, contained.value, ['scriptPath']);
  if (behindALink !== null) {
    return behindALink;
  }
  const { op: _op, projectPath: _projectPath, ...params } = contained.value;
  const created = await headlessOperation(server, 'create_script', params, project.value.path);
  const declared = created.ok ? (readString(created.payload, 'class_name') ?? '') : '';
  if (!created.ok || declared === '') {
    return headlessOutcomeAnswer(server, created);
  }
  // The engine resolves class_name from the class list, not the file, so rebuild the list first.
  const rebuilt = await rebuildClassCache(server, project.value.path);
  const fullPath = readString(created.payload, 'full_path');
  const registered = (await cachedClassesAsync(project.value.path))?.get(declared) === fullPath;
  // The engine that wrote the script compiled it against the old list.
  const parsesOnTheList =
    registered &&
    created.payload['parses'] === false &&
    (await parsesOnTheRebuiltList(server, project.value.path, fullPath));
  const answered = headlessOutcomeAnswer(server, {
    ...created,
    payload: {
      ...created.payload,
      ...(parsesOnTheList
        ? {
            parses: true,
            parsesNote: `The engine that wrote it compiled it against the class list from before, which did not hold ${declared}, so the errors it printed naming ${declared} are its own and not the script's. An engine started on the rebuilt list compiles it.`,
          }
        : {}),
      registered,
      ...registrationNoteOf(registered, declared, rebuilt),
    },
  });
  if (!server.godotBridge.isConnected()) {
    return answered;
  }
  const scanned =
    answered.isError === true ||
    !editorHasOpen(server, project.value.path) ||
    editorWritesAShortList(server, project.value.path)
      ? null
      : await handleRescanFilesystem(server, { projectPath: project.value.path });
  return await alsoSayWhatTheEditorCannotSee(
    server,
    scanned === null ? answered : withEditorScan(server, answered, scanned),
    args,
  );
}

async function parsesOnTheRebuiltList(
  server: GodotServer,
  projectPath: string,
  fullPath: string | undefined,
): Promise<boolean> {
  if (fullPath === undefined) {
    return false;
  }
  const recompiled = await compileScripts(server, projectPath, [fullPath]);
  return recompiled.ok && recompiled.payload.failed.length === 0;
}

function registrationNoteOf(
  registered: boolean,
  declared: string,
  rebuilt: { ok: true } | { ok: false; message: string },
): { registrationNote?: string } {
  if (registered) {
    return {};
  }
  return {
    registrationNote: rebuilt.ok
      ? `The class list was rebuilt and does not hold ${declared} at this script, so nothing started next resolves it by name. project_import refresh_classes says what the list holds and why.`
      : `The class list could not be rebuilt, so nothing started next resolves ${declared} by name: ${rebuilt.message}`,
  };
}

function withEditorScan(server: GodotServer, answered: ToolResponse, scanned: ToolResponse): ToolResponse {
  const payload = asParams(JSON.parse(answered.content[0]?.text ?? '{}'));
  const scan = scanned.isError === true ? null : asParams(JSON.parse(scanned.content[0]?.text ?? '{}'));
  const broughtIn = scan === null ? undefined : readStringArray(scan, 'broughtIn');
  return server.jsonTextResponse({
    ...payload,
    editorRescanned: scan !== null && readBoolean(scan, 'ok') === true,
    ...(broughtIn === undefined ? {} : { broughtIn }),
    ...(scan === null
      ? {
          editorRescanNote: `The editor was asked to scan for the new class and answered: ${scanned.content[0]?.text ?? 'nothing'}`,
        }
      : readBoolean(scan, 'ok') === true
        ? {}
        : { editorRescanNote: readString(scan, 'note') ?? JSON.stringify(scan) }),
  });
}

// Godot rereads a script only when the editor window takes focus.
export async function handleModifyScript(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  if (project.ok) {
    const contained = containProjectFiles(server, args);
    if (!contained.ok) {
      return contained.response;
    }
    const behindALink = writtenOutThroughALink(server, project.value.path, contained.value, ['scriptPath']);
    if (behindALink !== null) {
      return behindALink;
    }
  }
  const written = await runHeadless(server, 'modify_script', args);
  const scriptPath = readNonEmptyString(args, 'scriptPath');
  if (written.isError === true || !project.ok || scriptPath === undefined) {
    return written;
  }
  const reloaded = await reloadWritten(server, project.value.path, scriptPath);
  if (reloaded === null) {
    return written;
  }
  const answer = asParams(JSON.parse(written.content[0]?.text ?? '{}'));
  return server.jsonTextResponse({ ...answer, ...reloaded });
}

// What an open editor made of a script written under it, or null with no editor serving the project.
export async function reloadWritten(
  server: GodotServer,
  projectPath: string,
  scriptPath: string,
): Promise<OperationParams | null> {
  if (!editorHasOpen(server, projectPath)) {
    return null;
  }
  const source = sourceOfClass(projectPath, scriptPath);
  const done = await reloadInEditor(
    server,
    [{ script: scriptPath, tool: source !== null && isToolScript(source) }],
    projectPath,
  );
  const problem = done.notReloaded[0]?.problem;
  const notes = [
    ...(problem === undefined ? [] : [staleCopyNote(problem)]),
    ...(done.unsavedInEditor.length > 0 ? [unsavedInEditorNote(done.unsavedInEditor)] : []),
  ];
  return {
    editorReloaded: done.reloaded.length > 0,
    ...(done.reloadedFirst.length > 0 ? { reloadedFirst: done.reloadedFirst } : {}),
    ...(done.unsavedInEditor.length > 0 ? { unsavedInEditor: true } : {}),
    ...(notes.length > 0 ? { editorNote: notes.join(' ') } : {}),
  };
}

export async function handleRenameSymbol(server: GodotServer, given: OperationParams): Promise<ToolResponse> {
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
  const scriptPath = resolveWithinProject(projectPath, readNonEmptyString(args, 'scriptPath') ?? '');
  if (!scriptPath.ok) {
    return server.createErrorResponse(
      withRemedyBehindALink(scriptPath, 'Rename it in the project that holds the script.'),
    );
  }
  if (!existsSync(scriptPath.absolutePath)) {
    return missingScript(server, projectPath, scriptPath.relativePath);
  }
  const asked = readNonEmptyString(args, 'newScriptPath');
  const moveTo = asked === undefined ? null : resolveWithinProject(projectPath, asked);
  if (moveTo !== null && !moveTo.ok) {
    return server.createErrorResponse(moveTo.reason);
  }
  const symbol = readNonEmptyString(args, 'symbol') ?? '';
  const newName = readNonEmptyString(args, 'newName') ?? '';
  if (isCsharp(scriptPath.relativePath)) {
    return await renameCsharpInTheProject(server, args, {
      projectPath,
      scriptPath: scriptPath.absolutePath,
      symbol,
      newName,
      newScriptPath: moveTo === null ? null : moveTo.absolutePath,
    });
  }
  return await renameGdscriptInTheProject(server, args, {
    projectPath,
    scriptAbsolute: scriptPath.absolutePath,
    newScriptAbsolute: moveTo === null ? null : moveTo.absolutePath,
    symbol,
    newName,
  });
}

async function renameGdscriptInTheProject(
  server: GodotServer,
  args: OperationParams,
  rename: Parameters<typeof renameInTheProject>[2],
): Promise<ToolResponse> {
  const waited = await waitForTheEditorOpenedHere(server, args, []);
  if (waited !== null) {
    return waited;
  }
  const unseen = await classesAMemberRenameCannotType(server, args, rename.scriptAbsolute, rename.symbol);
  return unseen ?? (await renameInTheProject(server, args, rename));
}

async function renameCsharpInTheProject(
  server: GodotServer,
  args: OperationParams,
  request: RenameRequest,
): Promise<ToolResponse> {
  const found = await csharpLsp(server, request.projectPath);
  if (!found.ok) {
    return found.response;
  }
  const outcome = await renameCsharp(request, found.client).catch(
    (error: unknown): RenameOutcome => ({
      ok: false,
      reason: found.client.explain(error),
    }),
  );
  return await writeTheRename(server, args, request, outcome, null);
}

async function renameInTheProject(
  server: GodotServer,
  args: OperationParams,
  rename: {
    projectPath: string;
    scriptAbsolute: string;
    newScriptAbsolute: string | null;
    symbol: string;
    newName: string;
  },
): Promise<ToolResponse> {
  const { projectPath, scriptAbsolute, newScriptAbsolute, symbol, newName } = rename;
  // An object, so TypeScript does not narrow a let to never.
  const languageServer: { problem: string | null; initialized: boolean } = {
    problem: null,
    initialized: false,
  };
  const askTheLanguageServer = async <T>(question: (client: GodotLSPClient) => Promise<T>): Promise<T> => {
    const client = await lsp(server);
    try {
      if (!languageServer.initialized) {
        await client.initialize(projectPath);
        languageServer.initialized = true;
      }
      return await question(client);
    } catch (error) {
      if (!(error instanceof LSPTimeout)) {
        languageServer.problem = normalizeLSPError(error, client.port);
      }
      throw error;
    }
  };
  const outcome = await renameSymbol(
    {
      projectPath,
      scriptPath: scriptAbsolute,
      symbol,
      newName,
      newScriptPath: newScriptAbsolute,
    },
    {
      namesTaken: async (names, base) => {
        const answer = await headlessOperation(
          server,
          'names_taken',
          { names: [...names], base: base ?? '' },
          projectPath,
        );
        if (!answer.ok) {
          throw new Error(
            `the engine could not be asked whether ${names.join(' or ')} is taken: ${answer.message}`,
          );
        }
        return Object.fromEntries(
          Object.entries(asParams(answer.payload['taken'])).map(([name, entry]): [string, NameTaken] => {
            const read = asParams(entry);
            return [
              name,
              { as: readStringArray(read, 'as') ?? [], declaredBy: readString(read, 'declaredBy') ?? null },
            ];
          }),
        );
      },
      references: async (absolute, text, at) =>
        await askTheLanguageServer((client) => client.getReferences(absolute, text, at.line, at.character)),
      definitions: async (absolute, text, at) =>
        await askTheLanguageServer((client) => client.getDefinitions(absolute, text, at.line, at.character)),
    },
  ).catch((error: unknown): RenameOutcome => ({ ok: false, reason: errorMessage(error) }));
  return await writeTheRename(server, args, rename, outcome, languageServer.problem);
}

async function writeTheRename(
  server: GodotServer,
  args: OperationParams,
  rename: { projectPath: string; symbol: string; newName: string },
  outcome: RenameOutcome,
  languageServerProblem: string | null,
): Promise<ToolResponse> {
  const { projectPath, symbol, newName } = rename;
  if (!outcome.ok) {
    return renameRefused(server, outcome, languageServerProblem);
  }
  foldTheLeftAloneDetail(projectPath, symbol, outcome);
  if (asksForAPreview(args)) {
    return server.jsonTextResponse({ preview: true, ...outcome.report });
  }

  const kept = protectedRefusal(
    projectPath,
    outcome.rewrites.flatMap((rewrite) => [rewrite.absolute, rewrite.writeTo]),
  );
  if (kept !== null) {
    return server.createErrorResponse(kept);
  }
  const settingsBefore = editorHasOpen(server, projectPath) ? settingKeysOf(projectPath) : null;
  try {
    applyRewrites(outcome.rewrites);
  } catch (error) {
    return server.createErrorResponse(`Nothing was renamed: ${errorMessage(error)}`);
  }

  const editorSettled = editorHasOpen(server, projectPath)
    ? await settleRenameInEditor(server, projectPath, outcome.scriptsInOrder, {
        gone: outcome.moved === null ? [] : [outcome.moved.from],
        oldClass: outcome.isClass ? symbol : null,
        newClass: outcome.isClass ? newName : null,
      })
    : await settleRenameOnDisk(server, projectPath, outcome.scriptsInOrder, {
        rebuildCache: outcome.isClass || outcome.moved !== null,
        moved: outcome.moved !== null,
      });
  return await answerTheRename(server, outcome, editorSettled, projectPath, settingsBefore);
}

function foldTheLeftAloneDetail(
  projectPath: string,
  symbol: string,
  outcome: Extract<RenameOutcome, { ok: true }>,
): void {
  if (outcome.detail === null) {
    return;
  }
  const file = writeLeftAloneDetail(projectPath, symbol, outcome.detail);
  const folded = asParams(outcome.report['leftAloneDetail']);
  outcome.report['leftAloneDetail'] = {
    file,
    note: `Too many lines were left alone to list here, and none of them is a use: every comment, documentation line, string and text file line that only shares the word, and every other symbol of the same name, is in ${file} with its text. The newest ten of these files are kept and older ones removed as new ones are written.`,
    ...folded,
  };
}

function renameRefused(
  server: GodotServer,
  outcome: Extract<RenameOutcome, { ok: false }>,
  languageServerProblem: string | null,
): ToolResponse {
  if (languageServerProblem !== null) {
    return server.createErrorResponse(
      `Renaming a member needs the editor's language server, because which uses of the name are this class's depends on the types only the engine's analyser knows. ${languageServerProblem}`,
      [
        'editor_launch opens the editor, whose language server this uses',
        'A class_name is renamed from the files and needs no editor',
      ],
    );
  }
  const said = outcome.conflicts === undefined ? '' : ` ${outcome.conflicts.join('; ')}.`;
  return server.createErrorResponse(`${outcome.reason}${said}`, outcome.advice ?? []);
}

async function answerTheRename(
  server: GodotServer,
  outcome: Extract<RenameOutcome, { ok: true }>,
  editorSettled: { ok: boolean; report: Record<string, unknown> },
  projectPath: string,
  settingsBefore: ReturnType<typeof settingKeysOf> | null,
): Promise<ToolResponse> {
  const settings =
    settingsBefore === null ? null : await editorTakesSettingsWritten(server, projectPath, settingsBefore);
  const settled =
    settings === null
      ? editorSettled
      : {
          ok: editorSettled.ok && settings.ok,
          report: {
            ...editorSettled.report,
            editor: {
              ...asParams(editorSettled.report['editor']),
              ...Object.fromEntries(
                Object.entries(settings.report).filter(([key]) => key !== 'settingsNote'),
              ),
            },
            ...(typeof settings.report['settingsNote'] === 'string'
              ? {
                  note: [readString(editorSettled.report, 'note'), settings.report['settingsNote']]
                    .filter((one) => one !== undefined)
                    .join(' '),
                }
              : {}),
          },
        };
  const leftChanged = noteOfASettling(
    settled,
    `The rename itself is done: every file under changed now reads as shown there and is left that way. ok is false only for a follow-up step, ${whereItFailed(settled.report)}.`,
  );
  return server.jsonTextResponse({
    ok: settled.ok,
    written: true,
    ...outcome.report,
    ...settled.report,
    ...(leftChanged === undefined ? {} : { note: leftChanged }),
  });
}
