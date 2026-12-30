import type { ToolResponse } from '../answer-json.js';
import type { GodotServer } from '../server.js';
import {
  type OperationParams,
  readBoolean,
  readNonEmptyString,
  readPositiveNumber,
  readString,
} from '../tool-args.js';
import { clipStartRefused } from './clip.js';
import { handleRuntimeCommand } from './runtime-calls.js';
import { patienceForFrames, runtimeTimeoutMs } from './runtime-waits.js';

const CLIP_PATIENCE_MS = 35_000;

export async function handleFindRuntimeNodes(
  server: GodotServer,
  args: OperationParams,
  patience: number,
): Promise<ToolResponse> {
  const filters: Record<string, unknown> = {};
  const className = readNonEmptyString(args, 'className');
  const script = readNonEmptyString(args, 'script');
  const namePattern = readNonEmptyString(args, 'namePattern');
  const group = readNonEmptyString(args, 'group');
  const says = readNonEmptyString(args, 'says');
  if (className !== undefined) filters['class'] = className;
  if (script !== undefined) filters['script'] = script;
  if (namePattern !== undefined) filters['name'] = namePattern;
  if (group !== undefined) filters['group'] = group;
  if (says !== undefined) filters['says'] = says;
  if (Object.keys(filters).length === 0) {
    return server.createErrorResponse(
      'runtime_inspect find needs at least one of className, script, namePattern, group, says.',
    );
  }
  const property = readNonEmptyString(args, 'property');
  const includeHidden = readBoolean(args, 'includeHidden');
  return await handleRuntimeCommand(
    server,
    'find_nodes',
    {
      ...filters,
      ...whichGame(args),
      root: readNonEmptyString(args, 'nodePath') ?? '/root',
      limit: readPositiveNumber(args, 'limit') ?? 100,
      ...(property === undefined ? {} : { property }),
      ...(includeHidden === undefined ? {} : { include_hidden: includeHidden }),
    },
    { tool: 'runtime_inspect', op: 'find', patience },
  );
}

export async function handleRuntimeClock(
  server: GodotServer,
  op: 'freeze' | 'step' | 'resume',
  args: OperationParams,
): Promise<ToolResponse> {
  const stepped = {
    ...(args['frames'] === undefined ? {} : { frames: args['frames'] }),
    ...(args['seconds'] === undefined ? {} : { seconds: args['seconds'] }),
    ...(args['frameKind'] === undefined ? {} : { frame_kind: args['frameKind'] }),
  };
  return await handleRuntimeCommand(
    server,
    `${op}_time`,
    { ...whichGame(args), ...stepped },
    { tool: 'runtime_invoke', op, patience: 120_000 + runtimeTimeoutMs() },
  );
}

export async function handleFrameRecord(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  if (args['metrics'] !== undefined) {
    return server.createErrorResponse(
      'runtime_inspect metrics with frames or seconds answers the recording: leave metrics out.',
    );
  }
  return await handleRuntimeCommand(
    server,
    'record_frames',
    {
      ...whichGame(args),
      ...(args['frames'] === undefined ? {} : { frames: args['frames'] }),
      ...(args['seconds'] === undefined ? {} : { seconds: args['seconds'] }),
    },
    {
      tool: 'runtime_inspect',
      op: 'metrics',
      patience: readPositiveNumber(args, 'timeoutMs') ?? 120_000 + runtimeTimeoutMs(),
    },
  );
}

export async function handleRuntimeWait(
  server: GodotServer,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  if (op === 'frames') {
    const frames = readPositiveNumber(args, 'frames') ?? 1;
    const waited = patienceForFrames(frames, runtimeTimeoutMs());
    return await handleRuntimeCommand(
      server,
      'wait_frames',
      { ...whichGame(args), frames },
      { tool: 'runtime_wait', op, patience: waited },
    );
  }
  if (op === 'seconds') {
    const seconds = args['seconds'] ?? 0;
    return await handleRuntimeCommand(
      server,
      'wait_seconds',
      { ...whichGame(args), seconds },
      { tool: 'runtime_wait', op, patience: 120_000 + runtimeTimeoutMs() },
    );
  }

  if (op === 'watch') {
    const property = readNonEmptyString(args, 'property');
    if (property === undefined && readNonEmptyString(args, 'signal') === undefined) {
      return server.createErrorResponse(
        'runtime_wait watch needs signal, to record a signal, or property, to record a property every frame.',
      );
    }
    return await handleRuntimeCommand(
      server,
      'watch_signal',
      {
        ...whichGame(args),
        path: readNonEmptyString(args, 'nodePath') ?? '',
        signal: readString(args, 'signal') ?? '',
        ...(property === undefined ? {} : { property }),
      },
      { tool: 'runtime_wait', op },
    );
  }
  const watch = readPositiveNumber(args, 'watch');
  if (op === 'recorded') {
    if (watch === undefined) {
      return server.createErrorResponse(
        'runtime_wait recorded needs watch, the number runtime_wait watch answered for a property.',
      );
    }
    return await handleRuntimeCommand(
      server,
      'watch_recorded',
      { ...whichGame(args), watch },
      { tool: 'runtime_wait', op },
    );
  }
  return await handleSignalOrUntilWait(server, op, args, watch);
}

async function handleSignalOrUntilWait(
  server: GodotServer,
  op: string,
  args: OperationParams,
  watch: number | undefined,
): Promise<ToolResponse> {
  const timeoutMs = readPositiveNumber(args, 'timeoutMs') ?? 5000;
  const nodePath = readNonEmptyString(args, 'nodePath') ?? '/root';
  const patience = Math.max(runtimeTimeoutMs(), timeoutMs + 5000);
  return op === 'signal'
    ? await handleRuntimeCommand(
        server,
        'wait_signal',
        {
          ...whichGame(args),
          path: nodePath,
          signal: readString(args, 'signal') ?? '',
          timeout_ms: timeoutMs,
          ...(watch === undefined ? {} : { watch }),
        },
        { tool: 'runtime_wait', op, patience },
      )
    : await handleRuntimeCommand(server, 'wait_until', waitUntilArguments(args, nodePath, timeoutMs), {
        tool: 'runtime_wait',
        op,
        patience,
      });
}

function waitUntilArguments(
  args: OperationParams,
  nodePath: string,
  timeoutMs: number,
): Record<string, unknown> {
  return {
    ...whichGame(args),
    path: nodePath,
    property: readString(args, 'property') ?? '',
    value: args['value'],
    ...(readString(args, 'compare') === undefined ? {} : { compare: readString(args, 'compare') }),
    ...(readNonEmptyString(args, 'says') === undefined ? {} : { says: readNonEmptyString(args, 'says') }),
    ...(readBoolean(args, 'includeHidden') === undefined
      ? {}
      : { include_hidden: readBoolean(args, 'includeHidden') }),
    timeout_ms: timeoutMs,
  };
}

export async function handleRuntimeCapture(
  server: GodotServer,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  if (op === 'clip' || op === 'collect') {
    const refused = op === 'clip' ? clipStartRefused(args) : null;
    if (refused !== null) {
      return server.createErrorResponse(refused);
    }
    const collects = op === 'collect' || readBoolean(args, 'onNextCall') !== true;
    return await handleRuntimeCommand(server, op === 'clip' ? 'capture_clip' : 'collect_clip', args, {
      tool: 'runtime_capture',
      op,
      ...(collects ? { patience: CLIP_PATIENCE_MS + runtimeTimeoutMs() } : {}),
    });
  }
  return await handleRuntimeCommand(
    server,
    op === 'screenshot' ? 'capture_screenshot' : 'capture_viewport',
    args,
    { tool: 'runtime_capture', op },
  );
}

export function whichGame(args: OperationParams): { projectPath: unknown; pid: unknown } {
  return { projectPath: args['projectPath'], pid: args['pid'] };
}
