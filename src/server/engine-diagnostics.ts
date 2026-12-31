import type { ToolResponse } from '../answer-json.js';
import { uncachedFor } from '../class-cache.js';
import { engineExtras } from '../headless.js';
import { resolveWithinProject } from '../paths.js';
import type { GodotServer } from '../server.js';
import { uncachedForTheEngineNote } from '../stale-class-notes.js';
import { asParams, type OperationParams, readArray, readStringArray } from '../tool-args.js';
import { headlessOperation } from './headless-ops.js';
import { chosenEngine } from './project-checks.js';

export interface Unanswered {
  readonly reason: string;
  readonly solutions: string[];
}

export function engineChecked(why: string): OperationParams {
  return {
    checkedBy: 'engine',
    languageServer: why,
    note: "No editor of this project is open to ask, so a headless engine compiled the scripts the way loading them does. It reports every error that stops a script compiling, at its line and without a column, but stops reading a script at its first syntax error, so an error after one shows once it is fixed, and so do its warnings, since a script that does not parse is not checked for any. A second engine reports the warnings, at the levels the project sets, by raising each warning set to warn as an error for that run only, since the engine tells a warning as one only to an editor. Each comes at its line without a column, and warnings is null when that engine could not answer. editor_launch with hidden: true opens this project's editor without a window, and its language server reports both with their columns.",
  };
}

const RAISED_WARNING = ' (Warning treated as error.)';

const PARSE_ERROR = 'Parse Error: ';

function asWarning(raised: string): string {
  const bare = raised.endsWith(RAISED_WARNING) ? raised.slice(0, -RAISED_WARNING.length) : raised;
  return bare.startsWith(PARSE_ERROR) ? bare.slice(PARSE_ERROR.length) : bare;
}

export async function compileScripts(
  server: GodotServer,
  projectPath: string,
  paths: readonly string[],
  unwritten: { content?: string } = {},
): Promise<
  | {
      ok: true;
      payload: { checked: string[]; failed: string[]; scripts: unknown[] };
      extras: OperationParams;
      classesRebuiltFirst: string[];
    }
  | { ok: false; message: string }
> {
  if (paths.length === 0) {
    return {
      ok: true,
      payload: { checked: [], failed: [], scripts: [] },
      extras: {},
      classesRebuiltFirst: [],
    };
  }
  const ran = await headlessOperation(
    server,
    'check_scripts',
    { paths: [...paths], ...unwritten },
    projectPath,
  );
  if (!ran.ok) {
    return { ok: false, message: ran.message };
  }
  const checked = (readArray(ran.payload, 'checked') ?? []).map(String);
  if (checked.length !== paths.length) {
    return { ok: false, message: `check_scripts read ${checked.length} of ${paths.length} script(s)` };
  }
  return {
    ok: true,
    payload: {
      checked,
      failed: (readArray(ran.payload, 'failed') ?? []).map(String),
      scripts: readArray(ran.payload, 'scripts') ?? [],
    },
    extras: engineExtras({ messages: ran.messages }),
    classesRebuiltFirst: readStringArray(ran.payload, 'classesRebuiltFirst') ?? [],
  };
}

async function engineWarnings(
  server: GodotServer,
  projectPath: string,
  paths: readonly string[],
  unwritten: { content?: string },
): Promise<Map<string, { line: number; message: string }[]> | null> {
  if (paths.every((path) => path.endsWith('.gdshader'))) {
    return new Map();
  }
  const ran = await headlessOperation(
    server,
    'check_warnings',
    { paths: [...paths], ...unwritten },
    projectPath,
  );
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

export async function engineDiagnostics(
  server: GodotServer,
  projectPath: string,
  scripts: readonly string[],
  why: Unanswered,
  unwritten: { content?: string } = {},
): Promise<{ answers: OperationParams[]; classesRebuiltFirst: string[] } | { refusal: ToolResponse }> {
  const resPaths = scripts.map((script) => {
    const contained = resolveWithinProject(projectPath, script);
    return contained.ok ? `res://${contained.relativePath}` : script;
  });
  const unavailable = `Diagnostics unavailable: ${why.reason.replace(/\.?$/, '.')} No headless engine could compile the scripts instead: `;
  const engine = await chosenEngine(server, projectPath);
  if (!engine.ok) {
    const [said, next] = engine.response.content;
    return {
      refusal: {
        ...engine.response,
        content: [
          { type: 'text', text: unavailable + said?.text },
          { type: 'text', text: [next?.text ?? 'Next:', ...why.solutions].join('\n- ') },
        ],
      },
    };
  }
  const checked = await compileScripts(server, projectPath, resPaths, unwritten);
  if (!checked.ok) {
    return { refusal: server.createErrorResponse(unavailable + checked.message, why.solutions) };
  }
  const failures = new Map(
    (readArray(checked.payload, 'scripts') ?? []).map((entry) => [
      String(asParams(entry)['path']),
      asParams(entry),
    ]),
  );
  const errorsOf = scripts.map((_, at) => readArray(failures.get(resPaths[at] ?? '') ?? {}, 'errors') ?? []);
  const warned = await engineWarnings(server, projectPath, resPaths, unwritten);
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
