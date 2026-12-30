import { existsSync } from 'node:fs';
import type { ToolResponse } from '../answer-json.js';
import { fixWarnings } from '../fixes.js';
import { resolveWithinProject } from '../paths.js';
import { noteWrite } from '../recording.js';
import type { GodotServer } from '../server.js';
import { asParams, type OperationParams, readArray, readString } from '../tool-args.js';
import { readWhole, writeWhole } from '../whole-file.js';
import { type Checked, checkedProject, containProjectFiles } from './project-checks.js';
import { writtenOutThroughALink } from './scene-writes.js';
import { handleScriptDiagnostics } from './script-diagnostics.js';
import { reloadWritten } from './script-edits.js';
import { missingScript } from './script-targets.js';

function scriptToFix(
  server: GodotServer,
  args: OperationParams,
): Checked<{ projectPath: string; absolutePath: string; relativePath: string }> {
  const refused = (response: ToolResponse): { ok: false; response: ToolResponse } => ({
    ok: false,
    response,
  });
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project;
  }
  const projectPath = project.value.path;
  const contained = containProjectFiles(server, args);
  if (!contained.ok) {
    return contained;
  }
  const behindALink = writtenOutThroughALink(server, projectPath, contained.value, ['scriptPath']);
  if (behindALink !== null) {
    return refused(behindALink);
  }
  const location = resolveWithinProject(projectPath, readString(args, 'scriptPath') ?? '');
  if (!location.ok) {
    return refused(server.createErrorResponse(location.reason));
  }
  const { absolutePath, relativePath } = location;
  if (!relativePath.toLowerCase().endsWith('.gd')) {
    return refused(server.createErrorResponse('fix_warnings takes one .gd file: name it in scriptPath.'));
  }
  if (!existsSync(absolutePath)) {
    return refused(missingScript(server, projectPath, relativePath));
  }
  return { ok: true, value: { projectPath, absolutePath, relativePath } };
}

export async function handleFixWarnings(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const target = scriptToFix(server, args);
  if (!target.ok) {
    return target.response;
  }
  const { projectPath, absolutePath, relativePath } = target.value;
  const check = async (): Promise<{ response: ToolResponse; answer: OperationParams | null }> => {
    const response = await handleScriptDiagnostics(server, { projectPath, scriptPath: relativePath });
    const answer = response.isError === true ? null : asParams(JSON.parse(response.content[0]?.text ?? '{}'));
    return { response, answer };
  };
  const before = await check();
  const source = readWhole(absolutePath);
  if (before.answer === null || source === null) {
    return before.response;
  }
  const { text, fixed, left } = fixWarnings(source, readArray(before.answer, 'diagnostics') ?? []);
  const told = (answer: OperationParams, more: OperationParams): ToolResponse =>
    server.jsonTextResponse({
      scriptPath: relativePath,
      ...more,
      left,
      errors: answer['errors'],
      warnings: answer['warnings'],
      checkedBy: answer['checkedBy'],
    });
  if (fixed.length === 0) {
    return told(before.answer, { written: false, fixed });
  }
  noteWrite(absolutePath);
  if (!writeWhole(absolutePath, text)) {
    return server.createErrorResponse(
      `res://${relativePath} could not be written: close what holds it open.`,
    );
  }
  const after = await check();
  const broken = after.answer === null || newErrors(before.answer, after.answer).length > 0;
  if (broken) {
    writeWhole(absolutePath, source);
    return server.createErrorResponse(
      `Nothing was changed: with the fixes res://${relativePath} no longer compiled, so it was put back. ${
        after.answer === null
          ? (after.response.content[0]?.text ?? '')
          : JSON.stringify(newErrors(before.answer, after.answer))
      }`,
      ['Fix the warnings by editing the script, and check it with script_diagnostics.'],
    );
  }
  const reloaded = await reloadWritten(server, projectPath, relativePath);
  return told(after.answer ?? before.answer, { written: true, fixed, ...reloaded });
}

function newErrors(before: OperationParams, after: OperationParams): unknown[] {
  const errorsOf = (answer: OperationParams): OperationParams[] =>
    (readArray(answer, 'diagnostics') ?? []).map(asParams).filter((one) => one['severity'] === 'error');
  const known = new Set(errorsOf(before).map((one) => `${String(one['line'])}:${String(one['message'])}`));
  return errorsOf(after).filter((one) => !known.has(`${String(one['line'])}:${String(one['message'])}`));
}
