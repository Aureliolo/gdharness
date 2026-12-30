import { existsSync } from 'node:fs';
import type { ToolResponse } from '../answer-json.js';
import { callProgress, callSignal } from '../call-signal.js';
import { resolveWithinProject } from '../paths.js';
import type { GodotServer } from '../server.js';
import { asParams, type OperationParams, readArray, readString } from '../tool-args.js';
import { type CsharpCheck, csharpDiagnostics, elsewhereNote, isCsharp } from './csharp-scripts.js';
import { editorHasOpen } from './editor-connection.js';
import { engineChecked, engineDiagnostics, type Unanswered } from './engine-diagnostics.js';
import {
  handleLSP,
  languageServerRefusal,
  languageServerSolutions,
  waitForTheEditorOpenedHere,
} from './language-servers.js';
import { nonEmpty } from './notes.js';
import { type Checked, checkedProject } from './project-checks.js';
import { PATH_SOLUTIONS } from './refusals.js';
import {
  missingScript,
  scriptsTheEngineNeverLoads,
  scriptsToDiagnose,
  unreadableScript,
} from './script-targets.js';
import { whereTheFileDisagrees } from './stale-analysis.js';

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

function tallyUnreadableScript(tally: DiagnosticsTally, projectPath: string, scriptPath: string): boolean {
  const unreadable = unreadableScript(projectPath, scriptPath);
  if (unreadable === null) {
    return false;
  }
  tally.unread += 1;
  tally.reported.push({ scriptPath, error: unreadable });
  return true;
}

export async function handleScriptDiagnostics(
  server: GodotServer,
  args: OperationParams,
): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  const content = args['content'];
  if (typeof content === 'string') {
    return project.ok
      ? await diagnoseText(server, project.value.path, args['scriptPath'], content)
      : project.response;
  }
  const scripts = project.ok ? scriptsToDiagnose(project.value.path, args['scriptPath']) : null;
  if (scripts !== null && !scripts.ok) {
    return server.createErrorResponse(scripts.reason);
  }
  const asked = scripts?.value ?? [readString(args, 'scriptPath') ?? ''];
  if (project.ok && asked.some(isCsharp)) {
    return await diagnoseWithCsharp(server, args, project.value, asked, scripts?.value == null);
  }
  if (scripts?.value == null) {
    return await diagnoseOneScript(server, args, project);
  }
  return await diagnoseSeveralScripts(server, args, project, scripts.value);
}

async function diagnoseText(
  server: GodotServer,
  projectPath: string,
  scriptPath: unknown,
  content: string,
): Promise<ToolResponse> {
  const location = typeof scriptPath === 'string' ? resolveWithinProject(projectPath, scriptPath) : null;
  if (location !== null && !location.ok) {
    return server.createErrorResponse(location.reason, PATH_SOLUTIONS);
  }
  if (location === null || !/\.(?:gd|gdshader)$/.test(location.relativePath)) {
    return server.createErrorResponse(
      'content is checked as one script: give scriptPath as the .gd or .gdshader file it is meant for. A .cs file is checked once written.',
    );
  }
  const checked = await engineDiagnostics(
    server,
    projectPath,
    [location.relativePath],
    { reason: 'Unwritten text is compiled by a headless engine', solutions: [] },
    { content },
  );
  return 'refusal' in checked
    ? checked.refusal
    : server.jsonTextResponse({
        ...checked.answers[0],
        checkedBy: 'engine',
        note: 'The text given was compiled and nothing was written. Errors and warnings have lines and no columns.',
        ...nonEmpty({ classesRebuiltFirst: checked.classesRebuiltFirst }),
      });
}

async function diagnoseWithCsharp(
  server: GodotServer,
  args: OperationParams,
  project: { path: string; file: string },
  scripts: readonly string[],
  one: boolean,
): Promise<ToolResponse> {
  const unread = new Map<string, string>();
  for (const script of scripts.filter(isCsharp)) {
    const why = unreadableScript(project.path, script);
    if (why !== null) {
      unread.set(script, why);
    }
  }
  const [firstUnread] = unread.values();
  if (one && firstUnread !== undefined) {
    return server.createErrorResponse(firstUnread, PATH_SOLUTIONS);
  }
  const built = await csharpDiagnostics(
    server,
    project.path,
    scripts.filter((script) => isCsharp(script) && !unread.has(script)),
  );
  if ('refusal' in built) {
    return built.refusal;
  }
  if (one) {
    return server.jsonTextResponse({
      ...built.answers[0],
      clean: built.answers[0]?.['errors'] === 0 && built.errorsElsewhere.length === 0,
      ...nonEmpty({ errorsElsewhere: built.errorsElsewhere }),
      ...(built.answers[0]?.['errors'] === 0 && built.errorsElsewhere.length > 0
        ? { note: elsewhereNote(built.errorsElsewhere) }
        : {}),
      checkedBy: 'dotnet build',
    });
  }
  const gdscript = scripts.filter((script) => !isCsharp(script));
  const answered =
    gdscript.length === 0
      ? null
      : await diagnoseSeveralScripts(server, args, { ok: true, value: project }, gdscript);
  if (answered?.isError === true) {
    return answered;
  }
  const before = asParams(JSON.parse(answered?.content[0]?.text ?? '{}'));
  return server.jsonTextResponse(withCsharp(before, built, unread, scripts.length));
}

function withCsharp(
  before: OperationParams,
  built: CsharpCheck,
  unread: ReadonlyMap<string, string>,
  checked: number,
): OperationParams {
  const sum = (key: string): number =>
    built.answers.reduce((total, answer) => total + Number(answer[key]), Number(before[key] ?? 0));
  const reported = built.answers.filter((answer) => readArray(answer, 'diagnostics')?.length !== 0);
  const clean = built.answers.filter((answer) => !reported.includes(answer));
  const notRead = Number(before['scriptsNotRead'] ?? 0) + unread.size;
  return {
    ...before,
    clean: sum('errors') === 0 && built.errorsElsewhere.length === 0 && notRead === 0,
    scriptsChecked: checked,
    errors: sum('errors'),
    warnings: before['warnings'] === null ? null : sum('warnings'),
    ...(notRead > 0 ? { scriptsNotRead: notRead } : {}),
    scripts: [
      ...(readArray(before, 'scripts') ?? []),
      ...reported,
      ...[...unread].map(([scriptPath, error]) => ({ scriptPath, error })),
    ],
    nothingReported: [
      ...(readArray(before, 'nothingReported') ?? []),
      ...clean.map((answer) => answer['scriptPath']),
    ],
    ...nonEmpty({ errorsElsewhere: built.errorsElsewhere }),
    checkedBy:
      typeof before['checkedBy'] === 'string' ? `${before['checkedBy']}, then dotnet build` : 'dotnet build',
  };
}

async function diagnoseOneScript(
  server: GodotServer,
  args: OperationParams,
  project: Checked<{ path: string; file: string }>,
): Promise<ToolResponse> {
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
