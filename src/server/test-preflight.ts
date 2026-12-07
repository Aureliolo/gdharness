/** Compiles the scripts gdUnit4 would load before a test run asks for its engine slot. */

import { existsSync } from 'node:fs';
import { answerJson, type ToolResponse } from '../answer-json.js';
import { callSignal } from '../call-signal.js';
import { scriptsFingerprint } from '../class-fingerprint.js';
import { readClassNote, updateClassNote } from '../class-note.js';
import { withoutASlot } from '../engine-slots.js';
import type { ScriptError } from '../junit.js';
import { resolveWithinProject } from '../paths.js';
import { unresolvedClassIn } from '../script-origins.js';
import type { GodotServer } from '../server.js';
import { asParams, readArray, readString } from '../tool-args.js';
import { nonEmpty } from './notes.js';
import { compileScripts, scriptsToDiagnose } from './script-diagnostics.js';
import { foldedScriptErrors, scriptErrorsNote } from './test-answer.js';

/** The load errors of [param payload]'s scripts, with the scripts they failed through that are not themselves among [param checked]. */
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

/**
 * The answer of a test run that never started because a script under [param paths] does not load,
 * or null when every one does or the engine could not say. A check that found them all loading is
 * not repeated until a script or project.godot changes.
 */
export async function scriptsThatDoNotLoad(
  server: GodotServer,
  projectPath: string,
  paths: readonly string[],
): Promise<ToolResponse | null> {
  // A path that is not there is the run's to name among those it could not find, not a script that failed to load.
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
  // Without a slot, as the class rebuild runs, so the run's own slot is asked for only once the scripts are known to load.
  const compiled = await withoutASlot(async () => await compileScripts(server, projectPath, scripts));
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
  // The run finds the script declaring a class that did not resolve, which a check of the suite cannot name.
  if (errors.some((error) => unresolvedClassIn(error.message) !== null)) {
    return null;
  }
  // A script that failed only through a dependency is named with that dependency's own error when it is checked too.
  const causes = dependencies.filter((path) => !scripts.includes(path));
  const through =
    causes.length === 0
      ? null
      : await withoutASlot(async () => await compileScripts(server, projectPath, causes));
  const all = [...errors, ...(through?.ok === true ? errorsIn(through.payload).errors : [])];
  const folded = foldedScriptErrors(all);
  const broken = new Set(all.map((error) => error.path)).size;
  return {
    content: [
      {
        type: 'text',
        text: `${scriptErrorsNote(all)} The run was never started: a headless engine compiled ${scripts.length === 1 ? 'the script' : `the ${scripts.length} scripts`} first, and no engine slot was asked for.`,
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
