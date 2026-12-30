import { existsSync } from 'node:fs';
import { answerJson, type ToolResponse } from '../answer-json.js';
import { callSignal } from '../call-signal.js';
import { scriptsFingerprint } from '../class-fingerprint.js';
import { readClassNote, updateClassNote } from '../class-note.js';
import type { ScriptError } from '../gdunit-console.js';
import { resolveWithinProject } from '../paths.js';
import type { TestRunner } from '../project-scripts.js';
import { unresolvedClassIn } from '../script-origins.js';
import type { GodotServer } from '../server.js';
import { asParams, readArray, readString } from '../tool-args.js';
import { compileScripts } from './engine-diagnostics.js';
import { nonEmpty } from './notes.js';
import { scriptsToDiagnose } from './script-targets.js';
import { foldedScriptErrors, scriptErrorsNote } from './test-script-errors.js';

function errorsIn(payload: { scripts: unknown[] }): { errors: ScriptError[]; dependencies: string[] } {
  const errors: ScriptError[] = [];
  const dependencies: string[] = [];
  for (const entry of payload.scripts) {
    const script = asParams(entry);
    const path = readString(script, 'path') ?? '';
    for (const one of readArray(script, 'errors') ?? []) {
      const { line, message } = asParams(one);
      errors.push({
        path,
        line: typeof line === 'number' && line > 0 ? line : null,
        message: String(message),
      });
    }
    dependencies.push(...(readArray(script, 'dependencies_with_errors') ?? []).map(String));
  }
  return { errors, dependencies };
}

function gutNotLoadedNote(broken: number): string {
  return `No tests ran: ${broken === 1 ? 'one script' : `${broken} scripts`} did not compile, and GUT would leave ${broken === 1 ? 'it' : 'them'} out and run the rest. scriptErrors has each error.`;
}

export async function scriptsThatDoNotLoad(
  server: GodotServer,
  projectPath: string,
  paths: readonly string[],
  runner: TestRunner,
): Promise<ToolResponse | null> {
  const there = paths.filter((path) => {
    const resolved = resolveWithinProject(projectPath, path, { root: true });
    return resolved.ok && existsSync(resolved.absolutePath);
  });
  if (there.length === 0) {
    return null;
  }
  const listed = scriptsToDiagnose(projectPath, there);
  if (!listed.ok || listed.value === null) {
    return null;
  }
  const scripts = listed.value;
  const fingerprint = await scriptsFingerprint(projectPath);
  const known = readClassNote(projectPath)?.loadedFrom;
  if (known?.scripts === fingerprint && scripts.every((script) => known.checked.includes(script))) {
    return null;
  }
  const compiled = await compileScripts(server, projectPath, scripts);
  if (!compiled.ok || callSignal()?.aborted === true) {
    return null;
  }
  const { errors, dependencies } = errorsIn(compiled.payload);
  if (errors.length === 0) {
    await updateClassNote(projectPath, (note) => ({
      ...note,
      rebuiltWith: note?.rebuiltWith ?? [],
      loadedFrom: {
        scripts: fingerprint,
        checked: [...new Set([...(known?.scripts === fingerprint ? known.checked : []), ...scripts])],
      },
    }));
    return null;
  }
  if (errors.some((error) => unresolvedClassIn(error.message) !== null)) {
    return null;
  }
  const causes = [...new Set(dependencies)].filter((path) => !scripts.includes(path));
  const through = causes.length === 0 ? null : await compileScripts(server, projectPath, causes);
  const all = [...errors, ...(through?.ok === true ? errorsIn(through.payload).errors : [])];
  const folded = foldedScriptErrors(all);
  const broken = new Set(all.map((error) => error.path)).size;
  return {
    content: [
      {
        type: 'text',
        text: `${runner === 'gut' ? gutNotLoadedNote(broken) : scriptErrorsNote(all)} The run was never started: a headless engine compiled ${scripts.length === 1 ? 'the script' : `the ${scripts.length} scripts`} first, and no engine slot was asked for.`,
      },
      {
        type: 'text',
        text: answerJson({
          passed: false,
          verdict: `script errors in ${broken === 1 ? 'one script' : `${broken} scripts`}, so no suite ran`,
          tests: 0,
          runStarted: false,
          ...nonEmpty(folded),
        }),
      },
    ],
  };
}
