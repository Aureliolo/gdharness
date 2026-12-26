import { Script } from './class-graph.js';
import { type CallSite, callSitesOf } from './gdscript-calls.js';
import type { Lines } from './gdscript-regions.js';
import type { ClassBody, ScriptShape } from './gdscript-shape.js';
import { dispatchOf } from './profile-dispatch.js';
import { type ProfiledFunction, perCallCostOf, rowsOf, withOverhead } from './profile-rows.js';
import { bareName, propertyOf } from './profile-signatures.js';
import type { ProfileTotals } from './profile-totals.js';

interface ProfiledCallSite extends CallSite {
  readonly script: string;
  readonly withinCalls?: number;
  readonly withinSelfMs?: number;
  readonly withinTotalMs?: number;
  readonly withinSelfIncludesSuper?: true;
}

function classNamesOf(shape: ScriptShape): string[] {
  const inner = (body: ClassBody): string[] =>
    body.inner.flatMap((one) => [...(one.name === null ? [] : [one.name]), ...inner(one)]);
  return [...(shape.className === null ? [] : [shape.className.name]), ...inner(shape.body)];
}

function sameScript(a: string, b: string): boolean {
  return a === b || a.toLowerCase() === b.toLowerCase();
}

function rowOfSite(
  rows: readonly ProfiledFunction[],
  script: string,
  read: { readonly shape: ScriptShape; readonly lines: Lines },
  line: number,
  within: string,
): ProfiledFunction | undefined {
  const { shape } = read;
  const offset = read.lines.offsetOf({ line: line - 1, character: 0 }) ?? 0;
  let body = shape.body;
  for (
    let inner = body.inner.find((one) => one.start <= offset && offset < one.end);
    inner !== undefined;
    inner = body.inner.find((one) => one.start <= offset && offset < one.end)
  ) {
    body = inner;
  }
  const innerNames = classNamesOf(shape).filter((name) => name !== shape.className?.name);
  const endsWith = (owner: string, name: string): boolean => owner === name || owner.endsWith(`.${name}`);
  return rows.find((row) => {
    if (!sameScript(row.script, script) || bareName(row.function) !== within) {
      return false;
    }
    const owner = row.function.includes('.') ? row.function.slice(0, row.function.lastIndexOf('.')) : '';
    return body.name === null
      ? !innerNames.some((name) => endsWith(owner, name))
      : endsWith(owner, body.name);
  });
}

function withinNumbersOf(
  within: ProfiledFunction | undefined,
): Pick<ProfiledCallSite, 'withinCalls' | 'withinSelfMs' | 'withinTotalMs' | 'withinSelfIncludesSuper'> {
  if (within === undefined) {
    return {};
  }
  return {
    withinCalls: within.calls,
    withinSelfMs: within.selfMs,
    withinTotalMs: within.totalMs,
    ...(within.selfIncludesSuper === true ? { withinSelfIncludesSuper: true as const } : {}),
  };
}

const CALL_SITES = 40;

export function callersOf(
  totals: ProfileTotals,
  name: string,
  scripts: Iterable<readonly [script: string, source: string]>,
): {
  target: readonly ProfiledFunction[];
  sites: readonly ProfiledCallSite[];
  omitted: number;
  property: boolean;
} {
  const listed = [...scripts];
  const sources = new Map(listed);
  const perCallUs = perCallCostOf(totals);
  const folded = new Map(listed.map(([script, source]) => [script.toLowerCase(), source] as const));
  const rows = rowsOf(
    totals,
    (script) => sources.get(script) ?? folded.get(script.toLowerCase()) ?? null,
  ).map((row) => withOverhead(row, perCallUs));
  const asked = name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : null;
  const bare = propertyOf(name) ?? bareName(name);
  const ownerOf = (fn: string): string | null => (fn.includes('.') ? fn.slice(0, fn.lastIndexOf('.')) : null);
  const target = rows.filter(
    (row) =>
      (bareName(row.function) === bare || row.property === bare) &&
      (asked === null || ownerOf(row.function) === asked),
  );
  const reads =
    asked === null
      ? new Map<string, Script>()
      : new Map(listed.map(([script, source]) => [script, new Script(script, source)]));
  const { property, forScript } = dispatchOf(
    reads,
    asked,
    bare,
    propertyOf(name) !== null || target.some((row) => row.property === bare),
  );
  const sites = listed.flatMap(([script, source]) => {
    if (!source.includes(bare)) {
      return [];
    }
    const known = reads.get(script);
    const read = known?.text === source ? known : new Script(script, source);
    return callSitesOf(source, bare, property, forScript(script), read).map((site) => {
      const within = site.within === null ? undefined : rowOfSite(rows, script, read, site.line, site.within);
      return { script, ...site, ...withinNumbersOf(within) };
    });
  });
  sites.sort(
    (a, b) =>
      (b.withinTotalMs ?? -1) - (a.withinTotalMs ?? -1) ||
      a.script.localeCompare(b.script) ||
      a.line - b.line,
  );
  return {
    target,
    sites: sites.slice(0, CALL_SITES),
    omitted: Math.max(0, sites.length - CALL_SITES),
    property,
  };
}
