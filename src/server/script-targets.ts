import { type Dirent, existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { csprojOf } from '../csharp-build.js';
import { notAScript } from '../lsp-tools.js';
import { withNearestFiles } from '../nearest.js';
import { resolveWithinProject } from '../paths.js';
import { folderFiles, projectFiles, steppedOverIn } from '../project-scan.js';
import { type LeftOut, leftOutAt } from '../project-walk.js';
import type { GodotServer } from '../server.js';
import { isDirectory } from './refusals.js';
import { describeValue } from './validation.js';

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
  const inside = scriptsIn(projectPath, location.absolutePath).map((script) =>
    fromRoot === '' ? `res://${script}` : `res://${fromRoot}/${script}`,
  );
  return {
    ok: true,
    scripts: inside,
    empty: inside.length === 0 ? [noScriptUnder(projectPath, entry, location.absolutePath, fromRoot)] : [],
  };
}

// .cs only where dotnet has a project to build, or where there is nothing else to check.
function scriptsIn(projectPath: string, folder: string): string[] {
  const gdscript = folderFiles(projectPath, folder, ['.gd']);
  return gdscript.length === 0 || csprojOf(projectPath) !== null
    ? folderFiles(projectPath, folder, ['.gd', '.cs'])
    : gdscript;
}

export function unreadableScript(projectPath: string, scriptPath: string): string | null {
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
  return location.relativePath.toLowerCase().endsWith('.cs') ? null : notAScript(location.relativePath);
}

function missingScriptReason(projectPath: string, relativePath: string, said: string): string {
  const language = relativePath.toLowerCase().endsWith('.cs') ? '.cs' : '.gd';
  const scripts = projectFiles(projectPath, [language]).map((script) => `res://${script}`);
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

export function scriptsTheEngineNeverLoads(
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

export function missingScript(server: GodotServer, projectPath: string, relativePath: string): ToolResponse {
  return server.createErrorResponse(
    missingScriptReason(projectPath, relativePath, `Script file does not exist: res://${relativePath}`),
  );
}
