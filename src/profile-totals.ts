import { emptyRecord } from './dictionary.js';
import { isCalibration } from './profile-signatures.js';
import { isRecord } from './records.js';

export interface FunctionTotals {
  readonly calls: number;
  readonly selfSeconds: number;
  readonly totalSeconds: number;
  readonly engineSeconds?: number;
}

export interface ProfileTotals {
  readonly startedAt: number;
  readonly lastFrameAt: number | null;
  readonly frames: number;
  readonly complete: boolean;
  readonly functions: Readonly<Record<string, FunctionTotals>>;
  readonly unreadable: number;
  readonly frameFunctions?: number;
  readonly cappedFrames?: number;
  readonly totalCapped?: boolean;
  readonly engineCalls?: boolean;
  readonly totalEngineMethods?: number;
  readonly dropped?: number;
  readonly firstFrame?: number;
  readonly lastFrame?: number;
}

function isFunctionTotals(value: unknown): value is FunctionTotals {
  return (
    isRecord(value) &&
    typeof value['calls'] === 'number' &&
    typeof value['selfSeconds'] === 'number' &&
    typeof value['totalSeconds'] === 'number' &&
    (value['engineSeconds'] === undefined || typeof value['engineSeconds'] === 'number')
  );
}

export function profileTotalsOf(value: unknown): ProfileTotals | null {
  if (!isRecord(value)) {
    return null;
  }
  const { startedAt, lastFrameAt, frames, complete, functions, unreadable } = value;
  if (
    typeof startedAt !== 'number' ||
    (typeof lastFrameAt !== 'number' && lastFrameAt !== null) ||
    typeof frames !== 'number' ||
    typeof complete !== 'boolean' ||
    !isRecord(functions) ||
    typeof unreadable !== 'number'
  ) {
    return null;
  }
  const summed = emptyRecord<FunctionTotals>();
  for (const [signature, totals] of Object.entries(functions)) {
    if (!isFunctionTotals(totals)) {
      return null;
    }
    summed[signature] = totals;
  }
  return {
    startedAt,
    lastFrameAt,
    frames,
    complete,
    functions: summed,
    unreadable,
    ...optionalTotalsOf(value),
  };
}

function optionalTotalsOf(
  value: Readonly<Record<string, unknown>>,
): Pick<
  ProfileTotals,
  | 'frameFunctions'
  | 'cappedFrames'
  | 'totalCapped'
  | 'engineCalls'
  | 'totalEngineMethods'
  | 'dropped'
  | 'firstFrame'
  | 'lastFrame'
> {
  const {
    frameFunctions,
    cappedFrames,
    totalCapped,
    engineCalls,
    totalEngineMethods,
    dropped,
    firstFrame,
    lastFrame,
  } = value;
  return {
    ...(typeof frameFunctions === 'number' ? { frameFunctions } : {}),
    ...(typeof cappedFrames === 'number' ? { cappedFrames } : {}),
    ...(typeof totalCapped === 'boolean' ? { totalCapped } : {}),
    ...(typeof engineCalls === 'boolean' ? { engineCalls } : {}),
    ...(typeof totalEngineMethods === 'number' ? { totalEngineMethods } : {}),
    ...(typeof dropped === 'number' ? { dropped } : {}),
    ...(typeof firstFrame === 'number' ? { firstFrame } : {}),
    ...(typeof lastFrame === 'number' ? { lastFrame } : {}),
  };
}

export function totalsSince(
  now: ProfileTotals,
  mark: ProfileTotals,
): { readonly totals: ProfileTotals; readonly shrunk: number } | null {
  if (now.frames < mark.frames || now.startedAt !== mark.startedAt) {
    return null;
  }
  const { functions, shrunk } = functionsSince(now.functions, mark.functions);
  const { dropped: droppedInAll, firstFrame: _first, lastFrame: _last, ...kept } = now;
  const dropped = (droppedInAll ?? 0) - (mark.dropped ?? 0);
  return {
    totals: {
      ...kept,
      frames: now.frames - mark.frames,
      unreadable: Math.max(0, now.unreadable - mark.unreadable),
      ...(now.cappedFrames === undefined
        ? {}
        : { cappedFrames: Math.max(0, now.cappedFrames - (mark.cappedFrames ?? 0)) }),
      ...(dropped > 0 ? { dropped } : {}),
      functions,
    },
    shrunk,
  };
}

function functionsSince(
  now: Readonly<Record<string, FunctionTotals>>,
  before: Readonly<Record<string, FunctionTotals>>,
): { functions: Record<string, FunctionTotals>; shrunk: number } {
  let shrunk = 0;
  const functions: Record<string, FunctionTotals> = {};
  for (const [signature, sum] of Object.entries(now)) {
    const marked = before[signature];
    if (isCalibration(signature) || marked === undefined) {
      functions[signature] = sum;
      continue;
    }
    const added = {
      calls: sum.calls - marked.calls,
      selfSeconds: sum.selfSeconds - marked.selfSeconds,
      totalSeconds: sum.totalSeconds - marked.totalSeconds,
      engineSeconds: (sum.engineSeconds ?? 0) - (marked.engineSeconds ?? 0),
    };
    if (added.calls < 0 || added.selfSeconds < 0 || added.totalSeconds < 0 || added.engineSeconds < 0) {
      shrunk += 1;
    } else if (added.calls > 0) {
      functions[signature] = added;
    }
  }
  shrunk += Object.keys(before).filter(
    (signature) => now[signature] === undefined && (before[signature]?.calls ?? 0) > 0,
  ).length;
  return { functions, shrunk };
}
