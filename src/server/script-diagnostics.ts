/** Script diagnostics through the language server and the engine. */

import { type Dirent, existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { callProgress, callSignal } from '../call-signal.js';
import {
  cachedClasses,
  cachedClassesAsync,
  classesNamedIn,
  contradictedDiagnostics,
  declaredClasses,
  EXTERNAL_MEMBER,
  externalMemberIn,
  type MissingMember,
  missingMemberIn,
  staleAnalysisNote,
  uncachedClassNote,
  uncachedFor,
  uncachedForTheEngineNote,
  unknownTypeIn,
  unloadedTypes,
} from '../class-cache.js';
import { readClassNote, updateClassNote } from '../class-note.js';
import type { LogEntry } from '../game-log.js';
import { engineExtras } from '../headless.js';
import { notAScript } from '../lsp_client.js';
import { withNearestFiles } from '../nearest.js';
import { resolveWithinProject } from '../paths.js';
import { folderFiles, projectFiles, steppedOverIn } from '../project-scan.js';
import { type LeftOut, leftOutAt } from '../project-walk.js';
import type { GodotServer } from '../server.js';
import { asParams, type OperationParams, readArray, readString, readStringArray } from '../tool-args.js';
import { editorHasOpen } from './editor-connection.js';
import { headlessOperation } from './headless-ops.js';
import {
  handleLSP,
  languageServerRefusal,
  languageServerSolutions,
  waitForTheEditorOpenedHere,
} from './language-servers.js';
import { nonEmpty } from './notes.js';
import { type Checked, checkedProject } from './project-checks.js';
import { isDirectory, PATH_SOLUTIONS } from './refusals.js';
import { describeValue } from './validation.js';

/**
 * The scripts a script_diagnostics call names as res:// paths, or null for one file named alone.
 * A folder is its `.gd` files at any depth, without directories the engine skips or links out.
 * No count is refused, since a script is one round trip and the call reports progress.
 */
export function scriptsToDiagnose(
  projectPath: string,
  given: unknown,
): { ok: true; value: string[] | null } | { ok: false; reason: string } {
  const listed = Array.isArray(given);
  if (!listed) {
    const one = typeof given === 'string' ? resolveWithinProject(projectPath, given, { root: true }) : null;
    if (one === null || !one.ok || !isDirectory(one.absolutePath)) {
      return { ok: true, value: null };
    }
  }
  const entries: unknown[] = listed ? given : [given];
  if (entries.length === 0) {
    return {
      ok: false,
      reason: 'scriptPath is an empty list: name a script, a folder, or a list of either.',
    };
  }
  const found: string[] = [];
  const empty: string[] = [];
  for (const [index, entry] of entries.entries()) {
    const entryScripts = scriptsNamedBy(projectPath, entry, listed ? `[${index}]` : '');
    if (!entryScripts.ok) {
      return entryScripts;
    }
    found.push(...entryScripts.scripts);
    empty.push(...entryScripts.empty);
  }
  const unique = [...new Set(found)];
  if (unique.length === 0) {
    return { ok: false, reason: empty.join(' ') };
  }
  return { ok: true, value: unique };
}

function scriptsNamedBy(
  projectPath: string,
  entry: unknown,
  at: string,
): { ok: true; scripts: string[]; empty: string[] } | { ok: false; reason: string } {
  if (typeof entry !== 'string' || entry.trim() === '') {
    return {
      ok: false,
      reason: `scriptPath${at} is ${typeof entry === 'string' ? 'empty' : describeValue(entry)}, not a script or a folder in the project.`,
    };
  }
  const location = resolveWithinProject(projectPath, entry, { root: true });
  if (!location.ok) {
    return { ok: false, reason: location.reason };
  }
  const fromRoot = location.relativePath.replace(/\/+$/, '');
  if (!isDirectory(location.absolutePath)) {
    return { ok: true, scripts: [`res://${fromRoot}`], empty: [] };
  }
  const inside = folderFiles(projectPath, location.absolutePath, ['.gd']).map((script) =>
    fromRoot === '' ? `res://${script}` : `res://${fromRoot}/${script}`,
  );
  return {
    ok: true,
    scripts: inside,
    empty: inside.length === 0 ? [noScriptUnder(projectPath, entry, location.absolutePath, fromRoot)] : [],
  };
}

function unreadableScript(projectPath: string, scriptPath: string): string | null {
  const location = resolveWithinProject(projectPath, scriptPath);
  if (!location.ok) {
    return location.reason;
  }
  if (!existsSync(location.absolutePath)) {
    return missingScriptReason(
      projectPath,
      location.relativePath,
      `Script file does not exist: res://${location.relativePath}`,
    );
  }
  return notAScript(location.relativePath);
}

function missingScriptReason(projectPath: string, relativePath: string, said: string): string {
  const scripts = projectFiles(projectPath, ['.gd']).map((script) => `res://${script}`);
  const folder = dirname(relativePath.replaceAll('\\', '/'));
  const inFolder = join(projectPath, folder);
  let listed: Dirent[];
  try {
    listed = readdirSync(inFolder, { withFileTypes: true });
  } catch {
    listed = [];
  }
  const beside = listed
    .filter((entry) => entry.isFile())
    .map((entry) => `res://${folder === '.' ? '' : `${folder}/`}${entry.name}`);
  return withNearestFiles(said, `res://${relativePath}`, scripts, beside);
}

/**
 * The scripts of [param scripts] under a `.gdignore` or in a nested project. Named on purpose they
 * are checked, but the engine never loads them, so an error in one would read as the project's.
 */
function scriptsTheEngineNeverLoads(
  projectPath: string,
  scripts: readonly string[],
): Record<string, unknown> {
  const ignored: string[] = [];
  const nested: string[] = [];
  for (const script of scripts.map((one) => one.replace(/^res:\/\//, ''))) {
    const why = leftOutAt(projectPath, script.split('/').slice(0, -1).join('/'))?.why;
    if (why === 'gdignore') {
      ignored.push(`res://${script}`);
    } else if (why === 'project') {
      nested.push(`res://${script}`);
    }
  }
  return {
    ...(ignored.length === 0
      ? {}
      : {
          underGdignore: ignored,
          underGdignoreNote:
            'The engine never loads a script under a folder holding a .gdignore, so what is reported for these does not stop the project from compiling or running.',
        }),
    ...(nested.length === 0
      ? {}
      : {
          inNestedProject: nested,
          inNestedProjectNote:
            'The engine never loads a script in a folder holding a project.godot of its own as part of this project, so what is reported for these does not stop the project from compiling or running.',
        }),
  };
}

function noScriptUnder(projectPath: string, entry: string, absolute: string, fromRoot: string): string {
  const said = (stepped: LeftOut): string => {
    const folder = [fromRoot, stepped.folder].filter((step) => step !== '').join('/') || entry;
    const checkedWhenNamed = 'and a script there is checked when the script is named';
    const reasons: Record<LeftOut['why'], string> = {
      gdharness: `is an addon gdharness installed, whose scripts are checked when it is named`,
      project: `holds a project.godot of its own, so the engine never loads what is under it as part of this project, ${checkedWhenNamed}`,
      link: 'is a link back up the tree or to nothing, so nothing behind it is read',
      outside: 'is a link that leads out of the project, so nothing behind it is read',
      gdignore: `holds a .gdignore, so the engine never loads what is under it, ${checkedWhenNamed}`,
    };
    return `${folder} ${reasons[stepped.why]}`;
  };
  const stepped = steppedOverIn(projectPath, absolute);
  return stepped.length === 0
    ? `No .gd script is under ${entry}.`
    : `No .gd script is under ${entry} that a folder walk takes in: ${stepped.map(said).join('; ')}.`;
}

interface Unanswered {
  readonly reason: string;
  readonly solutions: string[];
}

/** Says why no language server answered and what the engine's check leaves out, so null warnings are not read as none. */
function engineChecked(why: string): OperationParams {
  return {
    checkedBy: 'engine',
    languageServer: why,
    note: "No editor of this project is open to ask, so a headless engine compiled the scripts the way loading them does. It reports every error that stops a script compiling, at its line and without a column, but stops reading a script at its first syntax error, so an error after one shows once it is fixed, and so do its warnings, since a script that does not parse is not checked for any. A second engine reports the warnings, at the levels the project sets, by raising each warning set to warn as an error for that run only, since the engine tells a warning as one only to an editor. Each comes at its line without a column, and warnings is null when that engine could not answer. editor_launch with hidden: true opens this project's editor without a window, and its language server reports both with their columns.",
  };
}

/** Kept in step with `RAISED` in src/godot/operations/script_check.gd. */
const RAISED_WARNING = ' (Warning treated as error.)';

const PARSE_ERROR = 'Parse Error: ';

function asWarning(raised: string): string {
  const bare = raised.endsWith(RAISED_WARNING) ? raised.slice(0, -RAISED_WARNING.length) : raised;
  return bare.startsWith(PARSE_ERROR) ? bare.slice(PARSE_ERROR.length) : bare;
}

interface DiagnosticsTally {
  readonly reported: OperationParams[];
  readonly nothingReported: string[];
  errors: number;
  warnings: number;
  engineWarned: number | null;
  unread: number;
  byEngine: string | null;
  rebuilt: string[];
  byServer: number;
}

function diagnosticsSummary(tally: DiagnosticsTally, checked: number): Record<string, unknown> {
  return {
    clean: tally.errors === 0 && tally.unread === 0,
    scriptsChecked: checked,
    errors: tally.errors,
    warnings: tally.engineWarned === null ? null : tally.warnings + tally.engineWarned,
    ...(tally.unread > 0 ? { scriptsNotRead: tally.unread } : {}),
    scripts: tally.reported,
    nothingReported: tally.nothingReported,
    ...(tally.byEngine === null ? { checkedBy: 'language server' } : engineChecked(tally.byEngine)),
    ...nonEmpty({ classesRebuiltFirst: tally.rebuilt }),
    ...(tally.byEngine !== null && tally.byServer > 0
      ? { checkedBy: 'language server, then engine', checkedByLanguageServer: tally.byServer }
      : {}),
  };
}

function tallyRefusedScript(
  tally: DiagnosticsTally,
  scriptPath: string,
  one: { readonly refusal: ToolResponse; readonly perScript: boolean },
): ToolResponse | null {
  if (!one.perScript) {
    return one.refusal;
  }
  tally.unread += 1;
  tally.reported.push({ scriptPath, error: one.refusal.content[0]?.text ?? 'not read' });
  return null;
}

function tallyLanguageServerAnswer(
  tally: DiagnosticsTally,
  scriptPath: string,
  answer: OperationParams,
): void {
  tally.byServer += 1;
  tally.errors += Number(answer['errors']);
  tally.warnings += Number(answer['warnings']);
  if (readArray(answer, 'diagnostics')?.length === 0) {
    tally.nothingReported.push(scriptPath);
  } else {
    tally.reported.push(answer);
  }
}

function tallyEngineAnswer(tally: DiagnosticsTally, answer: OperationParams): void {
  tally.errors += Number(answer['errors']);
  tally.engineWarned =
    answer['warnings'] === null || tally.engineWarned === null
      ? null
      : tally.engineWarned + Number(answer['warnings']);
  if (readArray(answer, 'diagnostics')?.length === 0) {
    tally.nothingReported.push(String(answer['scriptPath']));
  } else {
    tally.reported.push(answer);
  }
}

function deniedExternalMembers(
  diagnostics: readonly unknown[],
  scriptPath: string,
  cached: ReturnType<typeof cachedClasses>,
  sourceOf: (resourcePath: string) => string | null,
): MissingMember[] {
  const external = diagnostics.filter((entry) =>
    String(asParams(entry)['message']).includes(EXTERNAL_MEMBER),
  );
  if (cached === null) {
    return [];
  }
  const diagnosed = external.length === 0 ? null : sourceOf(scriptPath);
  const lines = diagnosed?.split('\n') ?? [];
  return external
    .map((entry) => {
      const { message, line } = asParams(entry);
      return externalMemberIn(
        String(message),
        typeof line === 'number' ? lines[line - 1] : undefined,
        cached,
      );
    })
    .filter((missing): missing is MissingMember => missing !== null);
}

function tallyUnreadableScript(tally: DiagnosticsTally, projectPath: string, scriptPath: string): boolean {
  const unreadable = unreadableScript(projectPath, scriptPath);
  if (unreadable === null) {
    return false;
  }
  tally.unread += 1;
  tally.reported.push({ scriptPath, error: unreadable });
  return true;
}

/**
 * script_diagnostics: what the language server reports, for one script or several. Of several, a
 * clean script is named under `nothingReported` and the others answered under `scripts`. The server
 * being out of reach is the same for every script, so it ends the call on the first.
 */
export async function handleScriptDiagnostics(
  server: GodotServer,
  args: OperationParams,
): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  const scripts = project.ok ? scriptsToDiagnose(project.value.path, args['scriptPath']) : null;
  if (scripts !== null && !scripts.ok) {
    return server.createErrorResponse(scripts.reason);
  }
  if (scripts?.value == null) {
    return await diagnoseOneScript(server, args, project);
  }
  return await diagnoseSeveralScripts(server, args, project, scripts.value);
}

async function diagnoseOneScript(
  server: GodotServer,
  args: OperationParams,
  project: Checked<{ path: string; file: string }>,
): Promise<ToolResponse> {
  // Judged here so a missing script or a path outside the project gets the res:// path and the remedies.
  const asked = readString(args, 'scriptPath');
  let ignored: Record<string, unknown> = {};
  if (project.ok && asked !== undefined) {
    const location = resolveWithinProject(project.value.path, asked);
    if (!location.ok) {
      return server.createErrorResponse(location.reason, PATH_SOLUTIONS);
    }
    if (!existsSync(location.absolutePath)) {
      return missingScript(server, project.value.path, location.relativePath);
    }
    ignored = scriptsTheEngineNeverLoads(project.value.path, [location.relativePath]);
  }
  const one = await diagnosticsOf(server, args);
  if ('noLanguageServer' in one) {
    const checked = project.ok
      ? await engineDiagnostics(
          server,
          project.value.path,
          [readString(args, 'scriptPath') ?? ''],
          one.noLanguageServer,
        )
      : { refusal: project.response };
    return 'refusal' in checked
      ? checked.refusal
      : server.jsonTextResponse({
          ...checked.answers[0],
          ...engineChecked(one.noLanguageServer.reason),
          ...nonEmpty({ classesRebuiltFirst: checked.classesRebuiltFirst }),
          ...ignored,
        });
  }
  return 'refusal' in one
    ? one.refusal
    : server.jsonTextResponse({
        ...one.answer,
        checkedBy: 'language server',
        ...ignored,
      });
}

async function diagnoseSeveralScripts(
  server: GodotServer,
  args: OperationParams,
  project: Checked<{ path: string; file: string }>,
  scripts: readonly string[],
): Promise<ToolResponse> {
  const progress = callProgress();
  const cancelled = callSignal();
  const tally: DiagnosticsTally = {
    reported: [],
    nothingReported: [],
    errors: 0,
    warnings: 0,
    engineWarned: 0,
    unread: 0,
    byEngine: null,
    rebuilt: [],
    // How many the language server answered before it stopped, so the engine's are not all called its own.
    byServer: 0,
  };
  for (const [at, scriptPath] of scripts.entries()) {
    if (cancelled?.aborted === true) {
      return server.createErrorResponse(`Cancelled after ${at} of ${scripts.length} scripts.`);
    }
    progress?.(at + 1, `${at + 1} of ${scripts.length}: ${scriptPath}`);
    if (project.ok && tallyUnreadableScript(tally, project.value.path, scriptPath)) {
      continue;
    }
    const one = await diagnosticsOf(server, { ...args, scriptPath });
    if ('noLanguageServer' in one) {
      const refusal = await diagnoseTheRestByEngine(
        server,
        project,
        scripts.slice(at),
        one.noLanguageServer,
        tally,
        at + 1,
      );
      return refusal ?? severalScriptsAnswer(server, project, scripts, tally);
    }
    if ('refusal' in one) {
      const stop = tallyRefusedScript(tally, scriptPath, one);
      if (stop !== null) {
        return stop;
      }
      continue;
    }
    tallyLanguageServerAnswer(tally, scriptPath, one.answer);
  }
  return severalScriptsAnswer(server, project, scripts, tally);
}

function severalScriptsAnswer(
  server: GodotServer,
  project: Checked<{ path: string; file: string }>,
  scripts: readonly string[],
  tally: DiagnosticsTally,
): ToolResponse {
  return server.jsonTextResponse({
    ...diagnosticsSummary(tally, scripts.length),
    ...(project.ok ? scriptsTheEngineNeverLoads(project.value.path, scripts) : {}),
  });
}

async function diagnoseTheRestByEngine(
  server: GodotServer,
  project: Checked<{ path: string; file: string }>,
  left: readonly string[],
  noLanguageServer: Parameters<typeof engineDiagnostics>[3],
  tally: DiagnosticsTally,
  position: number,
): Promise<ToolResponse | null> {
  // The engine answers a missing file as one it could not load, which reads as broken, so name it as the server does.
  const rest: string[] = [];
  const refusedHere = new Map<string, string>();
  for (const script of left) {
    const refused = project.ok ? unreadableScript(project.value.path, script) : null;
    if (refused === null) {
      rest.push(script);
    } else {
      refusedHere.set(script, refused);
    }
  }
  callProgress()?.(position, `${rest.length} script(s) left, compiled by a headless engine`);
  const checked = await engineDiagnostics(
    server,
    project.ok ? project.value.path : '',
    rest,
    noLanguageServer,
  );
  if ('refusal' in checked) {
    return checked.refusal;
  }
  tally.rebuilt = checked.classesRebuiltFirst;
  for (const [script, error] of refusedHere) {
    tally.unread += 1;
    tally.reported.push({ scriptPath: script, error });
  }
  for (const answer of checked.answers) {
    tallyEngineAnswer(tally, answer);
  }
  tally.byEngine = noLanguageServer.reason;
  return null;
}

export function missingScript(server: GodotServer, projectPath: string, relativePath: string): ToolResponse {
  return server.createErrorResponse(
    missingScriptReason(projectPath, relativePath, `Script file does not exist: res://${relativePath}`),
  );
}

/**
 * Whether each of [param paths] compiles, by as many headless engines as it takes: an engine stops
 * at the first erroring script, since scripts depending on it compile in silence there, and the
 * rest go to the next.
 */
export async function compileScripts(
  server: GodotServer,
  projectPath: string,
  paths: readonly string[],
): Promise<
  | {
      ok: true;
      payload: { checked: string[]; failed: string[]; scripts: unknown[] };
      extras: OperationParams;
      classesRebuiltFirst: string[];
    }
  | { ok: false; message: string }
> {
  const payload = { checked: [] as string[], failed: [] as string[], scripts: [] as unknown[] };
  const rebuilt: string[] = [];
  const messages: LogEntry[] = [];
  let left = [...paths];
  while (left.length > 0) {
    const ran = await headlessOperation(server, 'check_scripts', { paths: left }, projectPath);
    if (!ran.ok) {
      return { ok: false, message: ran.message };
    }
    const checked = (readArray(ran.payload, 'checked') ?? []).map(String);
    if (checked.length === 0) {
      return { ok: false, message: `check_scripts read none of ${left.length} script(s)` };
    }
    payload.checked.push(...checked);
    payload.failed.push(...(readArray(ran.payload, 'failed') ?? []).map(String));
    payload.scripts.push(...(readArray(ran.payload, 'scripts') ?? []));
    rebuilt.push(...(readStringArray(ran.payload, 'classesRebuiltFirst') ?? []));
    messages.push(...ran.messages);
    left = left.slice(checked.length);
  }
  return { ok: true, payload, extras: engineExtras({ messages }), classesRebuiltFirst: rebuilt };
}

/** The warnings by an engine raising them as errors. Null when it could not answer, which is unknown, not none. */
async function engineWarnings(
  server: GodotServer,
  projectPath: string,
  paths: readonly string[],
): Promise<Map<string, { line: number; message: string }[]> | null> {
  const ran = await headlessOperation(server, 'check_warnings', { paths: [...paths] }, projectPath);
  if (!ran.ok) {
    server.logDebug(`check_warnings did not answer: ${ran.message}`);
    return null;
  }
  return new Map(
    (readArray(ran.payload, 'scripts') ?? []).map((entry) => [
      String(asParams(entry)['path']),
      (readArray(asParams(entry), 'warnings') ?? []).map((warning) => ({
        line: Number(asParams(warning)['line']),
        message: String(asParams(warning)['message']),
      })),
    ]),
  );
}

/**
 * [param scripts] compiled by headless engines and answered in the language server's shape, for a
 * project whose editor cannot answer. Warnings come from a second engine and are null when it could
 * not answer. [param why] is what the language server answered, given first in a refusal.
 */
async function engineDiagnostics(
  server: GodotServer,
  projectPath: string,
  scripts: readonly string[],
  why: Unanswered,
): Promise<{ answers: OperationParams[]; classesRebuiltFirst: string[] } | { refusal: ToolResponse }> {
  const resPaths = scripts.map((script) => {
    const contained = resolveWithinProject(projectPath, script);
    return contained.ok ? `res://${contained.relativePath}` : script;
  });
  const checked = await compileScripts(server, projectPath, resPaths);
  if (!checked.ok) {
    return {
      refusal: server.createErrorResponse(
        `Diagnostics unavailable: ${why.reason.replace(/\.?$/, '.')} No headless engine could compile the scripts instead: ${checked.message}`,
        why.solutions,
      ),
    };
  }
  const failures = new Map(
    (readArray(checked.payload, 'scripts') ?? []).map((entry) => [
      String(asParams(entry)['path']),
      asParams(entry),
    ]),
  );
  const errorsOf = scripts.map((_, at) => readArray(failures.get(resPaths[at] ?? '') ?? {}, 'errors') ?? []);
  const warned = await engineWarnings(server, projectPath, resPaths);
  const uncachedPer = uncachedFor(
    projectPath,
    errorsOf.map((errors) => errors.map((entry) => String(asParams(entry)['message']))),
  );
  return {
    classesRebuiltFirst: checked.classesRebuiltFirst,
    answers: scripts.map((scriptPath, at) => {
      const failure = failures.get(resPaths[at] ?? '');
      const errors = (errorsOf[at] ?? []).map((entry) => {
        const { line, message } = asParams(entry);
        return { severity: 'error', message, ...(typeof line === 'number' && line > 0 ? { line } : {}) };
      });
      const raised = new Set(errors.map(({ message, line }) => `${line ?? 0}:${String(message)}`));
      const warnings =
        warned === null
          ? []
          : (warned.get(resPaths[at] ?? '') ?? [])
              .filter(({ line, message }) => !raised.has(`${line}:${message}`))
              .map(({ line, message }) => ({ severity: 'warning', message: asWarning(message), line }));
      const diagnostics = [...errors, ...warnings].toSorted((a, b) => (a.line ?? 0) - (b.line ?? 0));
      const dependencies = readArray(failure ?? {}, 'dependencies_with_errors');
      const uncached = uncachedPer[at] ?? [];
      return {
        scriptPath,
        clean: errors.length === 0,
        errors: errors.length,
        warnings: warned === null ? null : warnings.length,
        diagnostics,
        ...(dependencies === undefined ? {} : { dependenciesWithErrors: dependencies }),
        ...(uncached.length === 0
          ? {}
          : {
              typesMissingFromTheClassCache: uncached.map(({ type, declaredIn }) => ({ type, declaredIn })),
              staleAnalysis: uncachedForTheEngineNote(projectPath, uncached),
            }),
      };
    }),
  };
}

/** `perScript` says the refusal is about this script, not the language server, which would refuse every script. */
async function diagnosticsOf(
  server: GodotServer,
  args: OperationParams,
): Promise<
  | { answer: OperationParams }
  | { refusal: ToolResponse; perScript: boolean }
  | { noLanguageServer: Unanswered }
> {
  const waited = await waitForTheEditorOpenedHere(server, args, []);
  if (waited !== null) {
    return { refusal: waited, perScript: false };
  }
  const answer = await handleLSP(server, 'lsp_get_diagnostics', args);
  const payload = asParams(JSON.parse(answer.content[0]?.text ?? '{}'));
  const refused = languageServerRefusal(server, payload, 'Diagnostics');
  // Compiled by an engine only when no editor of this project is on the bridge, since that editor is
  // the authority on its scripts and an engine beside it waits on its next scan.
  const project = checkedProject(server, args);
  const ownEditor = project.ok && editorHasOpen(server, project.value.path);
  if (refused !== null && !refused.perScript && payload['stillReading'] !== true && !ownEditor) {
    return {
      noLanguageServer: {
        reason: typeof payload['error'] === 'string' ? payload['error'] : JSON.stringify(payload['error']),
        solutions: languageServerSolutions(server, payload),
      },
    };
  }
  if (refused !== null) {
    return refused;
  }

  const diagnostics = readArray(payload, 'diagnostics') ?? [];
  const errors = diagnostics.filter((entry) => asParams(entry)['severity'] === 'error').length;
  return {
    answer: {
      scriptPath: readString(args, 'scriptPath'),
      clean: errors === 0,
      errors,
      warnings: diagnostics.length - errors,
      diagnostics,
      ...(await whereTheFileDisagrees(server, diagnostics, args)),
    },
  };
}

/**
 * What the project's own files disagree with in a set of diagnostics, and what clears it. A stale
 * type needs an editor restart and a class missing from the cache needs `refresh_classes`. Nothing
 * is claimed the files do not show, so a member not found says nothing.
 */
async function whereTheFileDisagrees(
  server: GodotServer,
  diagnostics: unknown[],
  args: OperationParams,
): Promise<OperationParams> {
  const messages = diagnostics
    .map((entry) => asParams(entry)['message'])
    .filter((message): message is string => typeof message === 'string');
  // Before the project is resolved, since a clean script is the ordinary answer in a loop over a folder.
  const worthChecking = messages.some(
    (message) =>
      missingMemberIn(message) !== null ||
      unknownTypeIn(message) !== null ||
      message.includes(EXTERNAL_MEMBER),
  );
  const project = worthChecking ? checkedProject(server, args) : null;
  if (project === null || !project.ok) {
    return {};
  }
  const projectPath = project.value.path;
  const cached = await cachedClassesAsync(projectPath);
  const sourceOf = (resourcePath: string): string | null => {
    const contained = resolveWithinProject(projectPath, resourcePath);
    if (!contained.ok || !existsSync(contained.absolutePath)) {
      return null;
    }
    try {
      return readFileSync(contained.absolutePath, 'utf8');
    } catch {
      return null;
    }
  };

  const alsoDenied = deniedExternalMembers(
    diagnostics,
    readString(args, 'scriptPath') ?? '',
    cached,
    sourceOf,
  );

  const contradicted = cached === null ? [] : contradictedDiagnostics(messages, cached, sourceOf, alsoDenied);

  // The project walk is the expensive half, so only for a message that could name a class.
  const unloaded = messages.some((message) => unknownTypeIn(message) !== null)
    ? unloadedTypes(messages, declaredClasses(projectPath), cached)
    : [];

  return staleAnalysisAnswer(server, projectPath, cached, contradicted, unloaded);
}

function staleAnalysisAnswer(
  server: GodotServer,
  projectPath: string,
  cached: ReturnType<typeof cachedClasses>,
  contradicted: ReturnType<typeof contradictedDiagnostics>,
  unloaded: ReturnType<typeof unloadedTypes>,
): OperationParams {
  const notes: string[] = [];
  if (contradicted.length > 0) {
    notes.push(staleAnalysisNote(contradicted, staleDependencies(projectPath, cached, contradicted)));
  }
  const uncached = unloaded.filter((type) => !type.inTheClassCache);
  if (uncached.length > 0) {
    notes.push(uncachedClassNote(uncached.map((type) => type.type)));
  }
  const stale = unloaded.filter((type) => type.inTheClassCache);
  if (stale.length > 0) {
    // The remedy depends on the editor: one whose scan wrote a short list writes it again every scan,
    // so the rescan that clears a healthy editor does nothing on it.
    const remedy = editorWritesAShortList(server, projectPath)
      ? 'editor_rescan will not clear it here: this editor wrote the class cache from a list shorter than the file on its last scan and writes the same list on every scan, so editor_launch restart is what loads it.'
      : 'editor_rescan clears it, measured against a real editor with waiting the same length ruled out. editor_launch restart also does, and costs more.';
    notes.push(
      `${stale.map((type) => type.type).join(', ')} ${stale.length === 1 ? 'is' : 'are'} in the class cache and still unresolved here, which is the editor's loaded list being behind rather than anything on disk. A game launched now reads the cache and resolves ${stale.length === 1 ? 'it' : 'them'}, so the run and the diagnostics disagree. ${remedy}`,
    );
  }

  return {
    ...(contradicted.length === 0 ? {} : { contradictedByTheFile: contradicted }),
    ...(unloaded.length === 0 ? {} : { typesTheEditorHasNotLoaded: unloaded }),
    ...(notes.length === 0 ? {} : { staleAnalysis: notes.join(' ') }),
  };
}

/** A held copy is refreshed when a dependency changes, not itself, so the files worth touching are listed. */
function staleDependencies(
  projectPath: string,
  cached: ReturnType<typeof cachedClasses>,
  contradicted: ReturnType<typeof contradictedDiagnostics>,
): string[] {
  const dependsOn = new Set<string>();
  for (const one of contradicted.filter((entry) => entry.kind === 'method' || entry.kind === 'property')) {
    const source = cached === null ? null : sourceOfClass(projectPath, one.declaredIn);
    if (source === null || cached === null) {
      continue;
    }
    for (const name of classesNamedIn(source, cached)) {
      if (name !== one.type) {
        dependsOn.add(name);
      }
    }
  }
  return [...dependsOn];
}

/**
 * Whether the connected editor wrote a class cache shorter than the file on its last scan or save
 * of [param projectPath]. It holds a list behind the files, so only a restart helps. Read from the
 * project's note and kept by pid, so a restarted editor starts clean.
 */
export function editorWritesAShortList(server: GodotServer, projectPath: string): boolean {
  const recorded = readClassNote(projectPath)?.shortListEditorPid;
  return recorded !== undefined && recorded === (server.godotBridge.getStatus().editorPid ?? null);
}

/** By pid, since a restarted editor compiles every script afresh. */
export function unseenBeforeAnUnfinishedScan(server: GodotServer, projectPath: string): string[] {
  const noted = readClassNote(projectPath)?.unseenBeforeAnUnfinishedScan;
  if (noted === undefined || noted.editorPid !== (server.godotBridge.getStatus().editorPid ?? null)) {
    return [];
  }
  return [...noted.classes];
}

export async function noteUnseenBeforeAnUnfinishedScan(
  server: GodotServer,
  projectPath: string,
  classes: readonly string[],
): Promise<void> {
  const editorPid = server.godotBridge.getStatus().editorPid ?? null;
  await updateClassNote(projectPath, (note) => {
    if (classes.length === 0 && note?.unseenBeforeAnUnfinishedScan === undefined) {
      return null;
    }
    const { unseenBeforeAnUnfinishedScan: _replaced, ...rest } = note ?? { rebuiltWith: [] };
    return {
      ...rest,
      ...(classes.length === 0
        ? {}
        : { unseenBeforeAnUnfinishedScan: { editorPid, classes: [...classes].toSorted() } }),
    };
  });
}

export async function noteAShortListEditor(server: GodotServer, projectPath: string): Promise<void> {
  const editorPid = server.godotBridge.getStatus().editorPid ?? null;
  await updateClassNote(projectPath, (note) => ({
    ...note,
    rebuiltWith: note?.rebuiltWith ?? [],
    shortListEditorPid: editorPid,
  }));
}

/** Compared in the `res://` form the cache writes, since reloadScript also takes `core/rules.gd` and the script's own class would pass. */
export function classesAScriptNames(projectPath: string, scriptPath: string): string[] {
  const resourcePath = scriptPath.startsWith('res://')
    ? scriptPath
    : `res://${scriptPath.replace(/^\/+/, '')}`;
  const source = sourceOfClass(projectPath, resourcePath);
  const known = cachedClasses(projectPath) ?? declaredClasses(projectPath);
  return source === null
    ? []
    : classesNamedIn(source, known).filter((name) => known.get(name) !== resourcePath);
}

export function sourceOfClass(projectPath: string, resourcePath: string): string | null {
  const contained = resolveWithinProject(projectPath, resourcePath);
  if (!contained.ok || !existsSync(contained.absolutePath)) {
    return null;
  }
  try {
    return readFileSync(contained.absolutePath, 'utf8');
  } catch {
    return null;
  }
}
