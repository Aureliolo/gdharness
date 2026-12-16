/**
 * What a suite passed on, kept per share of it: the cases and rows one engine ran. A suite dealt over several
 * engines is kept whole once its shares cover every case, so a run cut before its last engine ends still keeps the rest.
 */

import { isRecord, isStringList } from './records.js';
import { EVERY_FILE, type PassedSuite } from './suite-inputs.js';
import type { HandedSuite } from './suite-judge.js';
import type { DeclaredSuite } from './suite-plan.js';

/** The rows of one case an engine printed. `rest` marks the engine that took every row no other was dealt. */
interface KeptRows {
  readonly rows: readonly number[];
  readonly rest: boolean;
}

/** The whole cases one engine ran and passed, and the rows of each case dealt by rows. */
export interface PassedShare extends PassedSuite {
  readonly cases: readonly string[];
  readonly rows?: Readonly<Record<string, KeptRows>>;
}

export interface KeptEntry {
  readonly whole?: PassedSuite;
  readonly shares: readonly PassedShare[];
}

function passedOf(entry: Record<string, unknown>): PassedSuite | undefined {
  const { print, inputs } = entry;
  return typeof print === 'string' && isStringList(inputs) ? { print, inputs } : undefined;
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

function shareOf(value: unknown): PassedShare[] {
  if (!isRecord(value)) {
    return [];
  }
  const passed = passedOf(value);
  const rows = rowsOf(value['rows']);
  const cases = value['cases'];
  if (passed === undefined || rows === null || !isStringList(cases)) {
    return [];
  }
  return [{ ...passed, cases, ...(Object.keys(rows).length > 0 ? { rows } : {}) }];
}

/** Each suite's entry from suite-passed.json. An entry with only `print` and `inputs` is a suite kept whole. */
export function parseKept(parsed: unknown): Record<string, KeptEntry> {
  const kept: Record<string, KeptEntry> = {};
  for (const [path, entry] of Object.entries(isRecord(parsed) ? parsed : {})) {
    if (!isRecord(entry)) {
      continue;
    }
    const whole = passedOf(entry);
    const list = entry['shares'];
    const shares = Array.isArray(list) ? list.flatMap(shareOf) : [];
    if (whole !== undefined || shares.length > 0) {
      kept[path] = { ...(whole === undefined ? {} : { whole }), shares };
    }
  }
  return kept;
}

export function keptJson(entry: KeptEntry): Record<string, unknown> {
  return { ...entry.whole, ...(entry.shares.length > 0 ? { shares: entry.shares } : {}) };
}

/** The inputs of several loads as one list, which is every file as soon as any load was. */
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

/** The engine taking the rows dealt nowhere else ran the rest, so the rows held then run from 0 up without a gap. */
function complete(cover: Cover | undefined): boolean {
  if (cover === undefined) {
    return false;
  }
  return (
    cover.whole || (cover.rest && (cover.rows.size === 0 || Math.max(...cover.rows) + 1 === cover.rows.size))
  );
}

/**
 * [param suite] as what [param shares] leave to run: the cases not kept whole, and the rows kept of those dealt by rows.
 * Null when they keep every case.
 */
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

/** What a share holds again, case by case: whole cases, and for the rest which rows and whether it takes the rest. */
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

/** What an engine was handed. One taking the rest holds every row but the ones left to others. */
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

/** The rows of [param held] a share holding [param claim] takes: its rows, and the rest when both hold it. */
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

/** [param old] without what [param claim] holds again: a whole case takes the case, rows take those rows. */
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

/**
 * What one engine ran and passed of [param handed]: [param ran] is what it printed, which for a case dealt by rows
 * decides the rows kept, since the engine taking the rest is dealt no list of its own.
 */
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

/**
 * [param entry] after [param share] passed: a share of an older run forgotten when its inputs changed, or
 * where [param share] holds the same again, and the whole suite kept once the shares cover [param declared].
 */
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
    return { whole: { print: printOf(inputs), inputs }, shares: [] };
  }
  return { ...(entry?.whole === undefined ? {} : { whole: entry.whole }), shares };
}

/** [param entry] after the share [param handed] failed or went unrecorded: no whole keeping, and nothing kept of what it held. */
export function withoutShare(entry: KeptEntry | undefined, handed: HandedSuite): KeptEntry | undefined {
  const claim = handedClaim(handed);
  const shares = (entry?.shares ?? []).flatMap((one) => without(one, claim) ?? []);
  return shares.length > 0 ? { shares } : undefined;
}
