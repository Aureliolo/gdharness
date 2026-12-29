import { isAbsolute, join, resolve } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { type PlayPlan, PlayTestError, playPlanFile, playPlanOf } from '../playtest.js';
import type { GodotServer } from '../server.js';
import { type OperationParams, readNonEmptyString } from '../tool-args.js';
import { writtenFileRefusal } from './refusals.js';
import { handleRuntimeCommand } from './runtime-calls.js';
import { whichGame } from './runtime-tools.js';
import { runtimeTimeoutMs } from './runtime-waits.js';

const SEQUENCE_PATIENCE_MS = 300_000;

export async function handleRuntimeSequence(
  server: GodotServer,
  args: OperationParams,
): Promise<ToolResponse> {
  const project = readNonEmptyString(args, 'projectPath') ?? server.ownProject;
  let plan: PlayPlan;
  try {
    plan = askedPlan(args, project);
  } catch (error) {
    if (error instanceof PlayTestError) {
      return server.createErrorResponse(error.message);
    }
    throw error;
  }
  const refused = captureRefusal(plan, project);
  if (refused !== null) {
    return server.createErrorResponse(refused);
  }
  return await handleRuntimeCommand(
    server,
    'inject_sequence',
    { ...whichGame(args), steps: plan.steps, watch: plan.watch },
    { tool: 'runtime_input', op: 'sequence', patience: SEQUENCE_PATIENCE_MS + runtimeTimeoutMs() },
  );
}

function askedPlan(args: OperationParams, project: string | null): PlayPlan {
  const file = readNonEmptyString(args, 'file');
  if (file === undefined) {
    return playPlanOf({ steps: args['steps'], watch: args['watch'] }, project);
  }
  if (file.startsWith('res://') && project !== null) {
    return playPlanFile(join(project, file.slice('res://'.length)));
  }
  if (!isAbsolute(file)) {
    throw new PlayTestError(`file ${file} is not absolute. Name the whole path, or one under res://.`);
  }
  return playPlanFile(resolve(file));
}

function captureRefusal(plan: PlayPlan, project: string | null): string | null {
  for (const step of plan.steps) {
    const path = step.command === 'capture_screenshot' ? String(step.params['output_path']) : null;
    const refused =
      path === null
        ? null
        : writtenFileRefusal(path, {
            named: 'capture',
            what: 'a picture',
            extensions: ['.png'],
            projects: project === null ? [] : [project],
            writes: (where) => [where],
          });
    if (refused !== null) {
      return refused;
    }
  }
  return null;
}
