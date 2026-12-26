import type { DeclaredSuite } from './project-scripts.js';
import { isRecord, isStringList } from './records.js';
import { EVERY_FILE } from './suite-input-names.js';
import type { PassedSuite } from './suite-inputs.js';
import type { HandedSuite } from './suite-rows.js';

interface KeptRows {
  readonly rows: readonly number[];
  readonly rest: boolean;
}

export interface PassedShare extends PassedSuite {
  readonly cases: readonly string[];
  readonly rows?: Readonly<Record<string, KeptRows>>;
}

export const KEPT_PASSES = 4;

export const PASSED_FILE = 'suite-passed-2.json';

export const HALFWAY_FILE = 'suite-halfway.json';

export interface KeptEntry {
  readonly passes: readonly PassedSuite[];
  readonly shares: readonly PassedShare[];
}

function passedOf(entry: Record<string, unknown>, paths: readonly string[]): PassedSuite | undefined {
  const { print, inputs: held } = entry;
  if (typeof print !== 'string' || !Array.isArray(held)) {
    return undefined;
  }
  const inputs: string[] = [];
  for (const at of held as unknown[]) {
    const path = typeof at === 'number' ? paths[at] : undefined;
    if (path === undefined) {
      return undefined;
    }
    inputs.push(path);
  }
  return { print, inputs };
}

function rowsOf(value: unknown): Record<string, KeptRows> | null {
  if (value === undefined) {
    return {};
  }
  if (!isRecord(value)) {
    return null;
  }
  const rows: Record<string, KeptRows> = {};
  for (const [func, held] of Object.entries(value)) {
    if (!isRecord(held) || typeof held['rest'] !== 'boolean') {
      return null;
    }
    const list: unknown = held['rows'];
    if (!Array.isArray(list) || !list.every((row) => typeof row === 'number')) {
      return null;
    }
    rows[func] = { rows: list.filter((row): row is number => typeof row === 'number'), rest: held['rest'] };
  }
  return rows;
}

function shareOf(value: unknown, paths: readonly string[]): PassedShare[] {
  if (!isRecord(value)) {
    return [];
  }
  const passed = passedOf(value, paths);
  const rows = rowsOf(value['rows']);
  const cases = value['cases'];
  if (passed === undefined || rows === null || !isStringList(cases)) {
    return [];
  }
  return [{ ...passed, cases, ...(Object.keys(rows).length > 0 ? { rows } : {}) }];
}

export function parseKept(parsed: unknown): Record<string, KeptEntry> {
  const kept: Record<string, KeptEntry> = {};
  if (!isRecord(parsed) || !isStringList(parsed['paths']) || !isRecord(parsed['suites'])) {
    return kept;
  }
  const paths = parsed['paths'];
  for (const [path, entry] of Object.entries(parsed['suites'])) {
    if (!isRecord(entry)) {
      continue;
    }
    const held = entry['passes'];
    const list = entry['shares'];
    const passes = Array.isArray(held)
      ? held.flatMap((one) => (isRecord(one) ? (passedOf(one, paths) ?? []) : [])).slice(0, KEPT_PASSES)
      : [];
    const shares = Array.isArray(list) ? list.flatMap((one) => shareOf(one, paths)) : [];
    if (passes.length > 0 || shares.length > 0) {
      kept[path] = { passes, shares };
    }
  }
  return kept;
}

export function keptJson(kept: Readonly<Record<string, KeptEntry>>): Record<string, unknown> {
  const numbers = new Map<string, number>();
  const numbered = <Pass extends PassedSuite>(pass: Pass): Omit<Pass, 'inputs'> & { inputs: number[] } => ({
    ...pass,
    inputs: pass.inputs.map((path) => {
      const known = numbers.get(path);
      if (known !== undefined) {
        return known;
      }
      numbers.set(path, numbers.size);
      return numbers.size - 1;
    }),
  });
  const suites = Object.fromEntries(
    Object.entries(kept).map(([path, { passes, shares }]) => [
      path,
      {
        ...(passes.length > 0 ? { passes: passes.map(numbered) } : {}),
        ...(shares.length > 0 ? { shares: shares.map(numbered) } : {}),
      },
    ]),
  );
  return { paths: [...numbers.keys()], suites };
}

export function holdsAny(
  passes: readonly PassedSuite[],
  printOf: (inputs: readonly string[]) => string,
): boolean {
  const wide = (pass: PassedSuite): boolean => pass.inputs.includes(EVERY_FILE);
  return [...passes.filter((pass) => !wide(pass)), ...passes.filter(wide)].some((pass) =>
    holdsNow(pass, printOf),
  );
}

export function holdsNow(pass: PassedSuite, printOf: (inputs: readonly string[]) => string): boolean {
  return printOf(pass.inputs) === pass.print;
}

export function keptInputs(loaded: Iterable<string>): string[] {
  const all = new Set(loaded);
  return all.has(EVERY_FILE) ? [EVERY_FILE] : [...all].toSorted();
}

interface Cover {
  whole: boolean;
  readonly rows: Set<number>;
  rest: boolean;
}

function coverOf(shares: readonly PassedShare[]): Map<string, Cover> {
  const cover = new Map<string, Cover>();
  const of = (func: string): Cover => {
    const held = cover.get(func) ?? { whole: false, rows: new Set<number>(), rest: false };
    cover.set(func, held);
    return held;
  };
  for (const share of shares) {
    for (const func of share.cases) {
      of(func).whole = true;
    }
    for (const [func, held] of Object.entries(share.rows ?? {})) {
      const into = of(func);
      for (const row of held.rows) {
        into.rows.add(row);
      }
      into.rest ||= held.rest;
    }
  }
  return cover;
}

function complete(cover: Cover | undefined): boolean {
  if (cover === undefined) {
    return false;
  }
  return (
    cover.whole || (cover.rest && (cover.rows.size === 0 || Math.max(...cover.rows) + 1 === cover.rows.size))
  );
}

export function leftOf(suite: DeclaredSuite, shares: readonly PassedShare[]): DeclaredSuite | null {
  const cover = coverOf(shares);
  const cases = suite.cases.filter((func) => !complete(cover.get(func)));
  if (cases.length === 0) {
    return null;
  }
  const keptRows: Record<string, number[]> = {};
  for (const func of cases) {
    const rows = [...(cover.get(func)?.rows ?? [])].toSorted((a, b) => a - b);
    if (rows.length > 0) {
      keptRows[func] = rows;
    }
  }
  return { ...suite, cases, ...(Object.keys(keptRows).length > 0 ? { keptRows } : {}) };
}

interface Claim {
  readonly whole: ReadonlySet<string>;
  readonly rows: ReadonlyMap<string, { readonly has: (row: number) => boolean; readonly rest: boolean }>;
}

function claimOf(share: PassedShare): Claim {
  return {
    whole: new Set(share.cases),
    rows: new Map(
      Object.entries(share.rows ?? {}).map(([func, held]) => [
        func,
        { has: (row: number) => held.rows.includes(row), rest: held.rest },
      ]),
    ),
  };
}

function handedClaim(handed: HandedSuite): Claim {
  const whole = new Set<string>();
  const rows = new Map<string, { readonly has: (row: number) => boolean; readonly rest: boolean }>();
  for (const func of handed.cases) {
    const dealt = handed.rows?.[func];
    if (dealt === undefined) {
      whole.add(func);
    } else if ('only' in dealt) {
      rows.set(func, { has: (row) => dealt.only.includes(row), rest: false });
    } else {
      rows.set(func, { has: (row) => !dealt.besides.includes(row), rest: true });
    }
  }
  return { whole, rows };
}

function rowsWithout(func: string, held: KeptRows, claim: Claim): KeptRows | null {
  if (claim.whole.has(func)) {
    return null;
  }
  const again = claim.rows.get(func);
  if (again === undefined) {
    return held;
  }
  const left = held.rows.filter((row) => !again.has(row));
  const rest = held.rest && !again.rest;
  return left.length > 0 || rest ? { rows: left, rest } : null;
}

function without(old: PassedShare, claim: Claim): PassedShare | null {
  const cases = old.cases.filter((func) => !claim.whole.has(func) && !claim.rows.has(func));
  const rows = Object.fromEntries(
    Object.entries(old.rows ?? {}).flatMap(([func, held]) => {
      const left = rowsWithout(func, held, claim);
      return left === null ? [] : [[func, left]];
    }),
  );
  if (cases.length === 0 && Object.keys(rows).length === 0) {
    return null;
  }
  return { ...old, cases, ...(Object.keys(rows).length > 0 ? { rows } : {}) };
}

export function shareRan(
  handed: HandedSuite,
  ran: readonly { readonly func: string; readonly row: number | null }[],
  passed: PassedSuite,
): PassedShare {
  const cases: string[] = [];
  const rows: Record<string, KeptRows> = {};
  for (const func of handed.cases) {
    const dealt = handed.rows?.[func];
    const printed = ran.filter((one) => one.func === func).map((one) => one.row);
    if (dealt === undefined || printed.includes(null)) {
      cases.push(func);
      continue;
    }
    const held = [...new Set(printed.filter((row) => row !== null))].toSorted((a, b) => a - b);
    const rest = 'besides' in dealt;
    if (held.length > 0 || rest) {
      rows[func] = { rows: held, rest };
    }
  }
  return { ...passed, cases, ...(Object.keys(rows).length > 0 ? { rows } : {}) };
}

export function withShare(
  entry: KeptEntry | undefined,
  share: PassedShare,
  declared: readonly string[],
  printOf: (inputs: readonly string[]) => string,
): KeptEntry {
  const older = (entry?.shares ?? [])
    .filter((one) => printOf(one.inputs) === one.print)
    .flatMap((one) => without(one, claimOf(share)) ?? []);
  const shares = [...older, share];
  const cover = coverOf(shares);
  if (declared.every((func) => complete(cover.get(func)))) {
    const inputs = keptInputs(shares.flatMap((one) => one.inputs));
    const pass = { print: printOf(inputs), inputs };
    const others = (entry?.passes ?? []).filter((one) => one.print !== pass.print);
    return { passes: [pass, ...others].slice(0, KEPT_PASSES), shares: [] };
  }
  return { passes: entry?.passes ?? [], shares };
}

export function withHalfway(
  entry: KeptEntry | undefined,
  halfway: KeptEntry,
  declared: readonly string[],
  printOf: (inputs: readonly string[]) => string,
): KeptEntry | undefined {
  let merged = entry;
  for (const share of halfway.shares.filter((one) => holdsNow(one, printOf))) {
    const next = withShare(merged, share, declared, printOf);
    if (next.shares.length > 0) {
      merged = next;
    }
  }
  return merged;
}

export function withoutFailedTree(
  entry: KeptEntry,
  sharesFailed: boolean,
  printOf: (inputs: readonly string[]) => string,
): KeptEntry | undefined {
  const passes = entry.passes.filter((one) => !holdsNow(one, printOf));
  const shares = sharesFailed ? [] : entry.shares;
  return passes.length > 0 || shares.length > 0 ? { passes, shares } : undefined;
}

export function withoutShare(
  entry: KeptEntry | undefined,
  handed: HandedSuite | undefined,
  matches: (pass: PassedSuite) => boolean,
): KeptEntry | undefined {
  const claim = handed === undefined ? undefined : handedClaim(handed);
  const shares = claim === undefined ? [] : (entry?.shares ?? []).flatMap((one) => without(one, claim) ?? []);
  const passes = (entry?.passes ?? []).filter((one) => !matches(one));
  return passes.length > 0 || shares.length > 0 ? { passes, shares } : undefined;
}
