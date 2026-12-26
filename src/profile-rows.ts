import { bodyCallsSuper, enclosingFunction } from './gdscript-functions.js';
import { codeOf } from './gdscript-regions.js';
import {
  isCalibration,
  isRuntimeAddon,
  PROFILER_PROBE,
  propertyOf,
  RUNTIME_SCRIPT,
  signatureParts,
} from './profile-signatures.js';
import type { ProfileTotals } from './profile-totals.js';

export interface ProfiledFunction {
  readonly script: string;
  readonly function: string;
  readonly line: number;
  readonly within?: string;
  readonly calls: number;
  readonly selfMs: number;
  readonly totalMs: number;
  readonly engineMs?: number;
  readonly selfIncludesSuper?: true;
  readonly overheadMs?: number;
  readonly property?: string;
}

export type SourceOf = (script: string) => string | null;

const ms = (seconds: number): number => Math.round(seconds * 1_000_000) / 1000;

export function profiledFunctions(
  totals: ProfileTotals,
  limit: number,
  sourceOf: SourceOf = () => null,
): {
  functions: readonly ProfiledFunction[];
  omitted: number;
  scriptMs: number;
  counted: number;
  addonMs: number;
  addonFunctions: number;
  superCallers: number;
  perCallUs: number | null;
  overheadDominated: number;
  overheadNamed: readonly string[];
  overheadReach: number;
} {
  const perCallUs = perCallCostOf(totals);
  const rows = rowsOf(totals, sourceOf).map((row) => withOverhead(row, perCallUs));
  const called = Object.entries(totals.functions).filter(
    ([signature, one]) => one.calls > 0 && !isCalibration(signature),
  );
  const addon = called.filter(([signature]) => isRuntimeAddon(signature));
  const selfOf = (entries: typeof called): number =>
    ms(entries.reduce((sum, [, one]) => sum + one.selfSeconds, 0));
  return {
    functions: rows.slice(0, limit).map((row) => placedLambda(row, sourceOf)),
    omitted: Math.max(0, rows.length - limit),
    scriptMs: selfOf(called.filter(([signature]) => !isRuntimeAddon(signature))),
    counted: rows.length,
    addonMs: selfOf(addon),
    addonFunctions: addon.length,
    superCallers: rows.filter((row) => row.selfIncludesSuper === true).length,
    perCallUs,
    overheadDominated: rows.filter((row) => row.overheadMs !== undefined).length,
    overheadNamed: rows.filter((row) => row.overheadMs !== undefined).map((row) => row.function),
    overheadReach: rows.findLastIndex((row) => row.overheadMs !== undefined) + 1,
  };
}

export function perCallCostOf(totals: ProfileTotals): number | null {
  for (const [signature, sum] of Object.entries(totals.functions)) {
    const parts = signatureParts(signature);
    if (parts.script.endsWith(RUNTIME_SCRIPT) && parts.function === PROFILER_PROBE && sum.calls > 0) {
      return Math.round((sum.selfSeconds / sum.calls) * 1e9) / 1000;
    }
  }
  return null;
}

export function withOverhead(row: ProfiledFunction, perCallUs: number | null): ProfiledFunction {
  if (perCallUs === null || row.selfMs <= 0) {
    return row;
  }
  const overheadMs = Math.round(row.calls * perCallUs) / 1000;
  return overheadMs >= row.selfMs / 2 ? { ...row, overheadMs: Math.min(overheadMs, row.selfMs) } : row;
}

export function rowsOf(totals: ProfileTotals, sourceOf: SourceOf): ProfiledFunction[] {
  const codes = new Map<string, string | null>();
  const codeOfScript = (script: string): string | null => {
    if (!codes.has(script)) {
      const source = sourceOf(script);
      codes.set(script, source === null ? null : codeOf(source));
    }
    return codes.get(script) ?? null;
  };
  return Object.entries(totals.functions)
    .filter(([signature, sum]) => sum.calls > 0 && !isRuntimeAddon(signature) && !isCalibration(signature))
    .map(([signature, sum]): ProfiledFunction => {
      const parts = signatureParts(signature);
      const code = codeOfScript(parts.script);
      const property = propertyOf(parts.function);
      const engineMs = ms(Math.min(sum.engineSeconds ?? 0, Math.max(0, sum.totalSeconds - sum.selfSeconds)));
      return {
        script: parts.script,
        function: parts.function,
        line: parts.line,
        calls: sum.calls,
        selfMs: ms(sum.selfSeconds),
        totalMs: ms(sum.totalSeconds),
        ...(engineMs > 0 ? { engineMs } : {}),
        ...(code !== null && bodyCallsSuper(code, parts.line, parts.function.endsWith('(lambda)'))
          ? { selfIncludesSuper: true as const }
          : {}),
        ...(property === null ? {} : { property }),
      };
    })
    .toSorted((a, b) => b.selfMs - a.selfMs || b.totalMs - a.totalMs || a.function.localeCompare(b.function));
}

function placedLambda(row: ProfiledFunction, sourceOf: SourceOf): ProfiledFunction {
  if (!row.function.endsWith('(lambda)')) {
    return row;
  }
  const source = sourceOf(row.script);
  const within = source === null ? null : enclosingFunction(source, row.line);
  return within === null ? row : { ...row, within };
}
