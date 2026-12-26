import { caseLineOf, suiteOpenedBy } from './game-log.js';
import { owned } from './log-read.js';

interface LineFold<Result> {
  take(line: string): void;
  result(): Result;
}

function foldedOver<Result>(fold: LineFold<Result>, lines: Iterable<string>): Result {
  for (const line of lines) {
    fold.take(line);
  }
  return fold.result();
}

export class RowsIgnoredRead implements LineFold<Set<string>> {
  private readonly rows = new Set<string>();

  take(line: string): void {
    const row = IGNORED_ROW_LINE.exec(line)?.[1];
    if (row !== undefined) {
      this.rows.add(row);
    }
  }

  result(): Set<string> {
    return new Set(this.rows);
  }
}

const IGNORED_ROW_LINE = /^gdharness ignored (res:\/\/.+?\.gd > [^:\s]+:\d+)\s*$/;

export function rowsIgnoredIn(printed: Iterable<string>): Set<string> {
  return foldedOver(new RowsIgnoredRead(), printed);
}

interface HookFailure {
  readonly hook: string;
  readonly path: string;
  readonly line: number;
  readonly message: string;
}

const HOOK_LOCATION = "\tat '";
const HOOK_FAILURE = /^at '(before|after)' in (res:\/\/.+?):(\d+)\s*$/;
const REPORT_HEADING = /\bfinalize\(\)\s+Report:\s*$/;
const REPORT_END = /^\s*Statistics:/;

export function hookFailuresPrinted(printed: Iterable<string>): HookFailure[] {
  return foldedOver(new HookFailuresRead(), printed);
}

export class HookFailuresRead implements LineFold<HookFailure[]> {
  private readonly found: HookFailure[] = [];
  private above: string[] | null = null;

  take(line: string): void {
    if (REPORT_HEADING.test(line)) {
      this.above = [];
      return;
    }
    if (REPORT_END.test(line)) {
      this.above = null;
      return;
    }
    const tab = line.lastIndexOf(HOOK_LOCATION);
    const found = tab === -1 ? null : HOOK_FAILURE.exec(line.slice(tab + 1));
    if (found === null) {
      this.above?.push(owned(line.trim()));
      return;
    }
    const message = [...(this.above ?? []), line.slice(0, tab).trim()]
      .filter((part) => part !== '')
      .join(' ');
    this.above = [];
    this.found.push({ hook: found[1] ?? '', path: found[2] ?? '', line: Number(found[3]), message });
  }

  result(): HookFailure[] {
    return [...this.found];
  }
}

const NOTHING_RAN = /no test cases found/i;
const NO_SUCH_PATH = /given directory or file does not exists:\s*(.+?)\s*$/i;

export function whyNoReport(printed: Iterable<string>, asked: string): string | null {
  return foldedOver(new NoReportRead(), printed)(asked);
}

export class NoReportRead implements LineFold<(asked: string) => string | null> {
  private missing: string | null | undefined;
  private nothingRan = false;

  take(line: string): void {
    if (this.missing === undefined) {
      const found = NO_SUCH_PATH.exec(line);
      if (found !== null) {
        this.missing = found[1] === undefined ? null : owned(found[1]);
      }
    }
    this.nothingRan ||= NOTHING_RAN.test(line);
  }

  result(): (asked: string) => string | null {
    const { missing, nothingRan } = this;
    return (asked) => {
      if (missing !== undefined) {
        return `nothing at ${missing ?? asked}`;
      }
      return nothingRan ? `no test cases found at ${asked}` : null;
    };
  }
}

export interface ScriptError {
  readonly path: string;
  readonly line: number | null;
  readonly message: string;
}

const DISCOVERY_FAILED = 'Script errors were detected during test discovery!';

export function scriptErrorsPrinted(printed: Iterable<string>): ScriptError[] {
  return discoveryListing(printed)?.errors ?? [];
}

export interface DiscoveryListing {
  readonly errors: ScriptError[];
  readonly from: number;
  readonly to: number;
}

export function discoveryListing(printed: Iterable<string>): DiscoveryListing | null {
  return foldedOver(new DiscoveryRead(), printed);
}

export class DiscoveryRead implements LineFold<DiscoveryListing | null> {
  private readonly found: ScriptError[] = [];
  private message: string | null = null;
  private at = 0;
  private from = -1;
  private to = -1;
  private done = false;

  get listed(): boolean {
    return this.from >= 0 && this.at - 1 < this.to;
  }

  take(line: string): void {
    const at = this.at;
    this.at += 1;
    if (this.done) {
      return;
    }
    if (this.from < 0) {
      if (line.includes(DISCOVERY_FAILED)) {
        this.from = at;
        this.to = at + 1;
      }
      return;
    }
    const located = /^\s*at (res:\/\/.+):(\d+)\s*$/.exec(line);
    if (located !== null && this.message !== null) {
      this.found.push({
        path: owned(located[1] ?? ''),
        line: Number(located[2]) === 0 ? null : Number(located[2]),
        message: this.message,
      });
      this.message = null;
    } else if (located === null && this.message === null && /^ {2}\S/.test(line)) {
      this.message = owned(line.trim());
    } else {
      this.done = true;
      return;
    }
    this.to += 1;
  }

  result(): DiscoveryListing | null {
    if (this.from < 0) {
      return null;
    }
    const errors = this.found.toSorted((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : (a.line ?? 0) - (b.line ?? 0),
    );
    return { errors, from: this.from, to: this.to };
  }
}

export interface OrphansLeft {
  readonly suite: string;
  readonly during: string;
  readonly count: number;
  readonly nodes: string;
}

const ORPHANS_LEFT = /^gdharness orphans: (res:\/\/.+?\.(?:gd|cs)) > (.+?) left (\d+): (.+?)\s*$/;

export function orphansLeftOn(line: string): OrphansLeft | null {
  const named = ORPHANS_LEFT.exec(line);
  if (named === null) {
    return null;
  }
  return { suite: named[1] ?? '', during: named[2] ?? '', count: Number(named[3]), nodes: named[4] ?? '' };
}

const HOOKS_LEFT = new Map([
  ['before', 'before()'],
  ['after', 'after()'],
  ['before or after', 'before() or after()'],
]);

export function orphansLeftSaid(left: OrphansLeft): string {
  const nodes = left.count === 1 ? '1 node' : `${String(left.count)} nodes`;
  const hook = HOOKS_LEFT.get(left.during);
  const where = hook === undefined ? `${left.suite} > ${left.during}` : `${left.suite}'s ${hook}`;
  return `${where} left ${nodes} neither freed nor in the tree, which gdUnit4 counts as orphans: ${left.nodes}. Free each one, or make it with auto_free(), which frees it once the ${hook === undefined ? 'case' : 'suite'} is over.`;
}

export function orphansCountedSaid(counted: SuiteOrphans): string {
  const nodes = counted.orphans === 1 ? '1 node' : `${String(counted.orphans)} nodes`;
  return `${counted.path} left ${nodes} neither freed nor in the tree, which gdUnit4 counts as orphans, and none was still there to be named. Free each one, or make it with auto_free(), which frees it once the case is over.`;
}

interface SuiteOrphans {
  readonly path: string;
  readonly orphans: number;
  readonly left: readonly OrphansLeft[];
}

interface OrphanReport {
  readonly total: number;
  readonly suites: readonly SuiteOrphans[];
}

const ORPHANS = /\|\s*(\d+)\s+orphans/;
const OVERALL = 'Overall Summary';

export function orphansPrinted(printed: Iterable<string>): OrphanReport {
  return foldedOver(new OrphansRead(), printed);
}

export class OrphansRead implements LineFold<OrphanReport> {
  private readonly suites: SuiteOrphans[] = [];
  private total: number | null = null;
  private running: string | null = null;
  private readonly named = new Map<string, OrphansLeft[]>();

  take(line: string): void {
    const left = orphansLeftOn(line);
    if (left !== null) {
      const known = this.named.get(left.suite);
      if (known === undefined) {
        this.named.set(left.suite, [left]);
      } else {
        known.push(left);
      }
      return;
    }
    const started = suiteOpenedBy(line);
    if (started !== null) {
      this.running = owned(started);
      return;
    }
    const counted = ORPHANS.exec(line);
    if (counted?.[1] === undefined) {
      return;
    }
    const orphans = Number(counted[1]);
    if (line.includes(OVERALL)) {
      this.total = orphans;
      this.running = null;
      return;
    }
    if (this.running !== null && orphans > 0) {
      this.suites.push({ path: this.running, orphans, left: [] });
    }
    this.running = null;
  }

  result(): OrphanReport {
    const { suites, named } = this;
    return {
      total: this.total ?? suites.reduce((sum, suite) => sum + suite.orphans, 0),
      suites: suites.map((suite) => ({ ...suite, left: named.get(suite.path) ?? [] })),
    };
  }
}

interface SuiteFinished {
  readonly path: string;
  readonly cases: number;
  readonly errors: number;
  readonly failures: number;
  readonly failed: readonly string[];
  readonly ran: readonly { readonly name: string; readonly verdict: string }[];
}

const SUITE_COUNTS = /(?<!\d)(\d+)\s+test cases\s*\|\s*(\d+)\s+errors\s*\|\s*(\d+)\s+failures/;

export function finishesASuite(line: string): boolean {
  return SUITE_COUNTS.test(line) && !line.includes(OVERALL);
}

export function suitesPrinted(printed: Iterable<string>): SuitesPrinted {
  return foldedOver(new SuitesRead(), printed);
}

export interface SuitesPrinted {
  finished: SuiteFinished[];
  running: string | null;
}

export class SuitesRead implements LineFold<SuitesPrinted> {
  private finished: SuiteFinished[] = [];
  private running: string | null = null;
  private failed: string[] = [];
  private ran: { name: string; verdict: string }[] = [];

  take(line: string): void {
    const started = suiteOpenedBy(line);
    if (started !== null) {
      this.running = owned(started);
      this.failed = [];
      this.ran = [];
      return;
    }
    if (this.running === null) {
      return;
    }
    const ended = caseLineOf(line);
    if (ended !== null && ended.verdict !== 'STARTED') {
      this.ran.push({ name: owned(ended.name), verdict: ended.verdict });
    }
    if (ended?.verdict === 'FAILED') {
      this.failed.push(owned(ended.name));
      return;
    }
    const counted = finishesASuite(line) ? SUITE_COUNTS.exec(line) : null;
    if (counted !== null) {
      this.finished.push({
        path: this.running,
        cases: Number(counted[1]),
        errors: Number(counted[2]),
        failures: Number(counted[3]),
        failed: this.failed,
        ran: this.ran,
      });
      this.running = null;
    }
  }

  get runningRan(): readonly { readonly name: string; readonly verdict: string }[] {
    return this.running === null ? [] : this.ran;
  }

  result(): SuitesPrinted {
    return { finished: [...this.finished], running: this.running };
  }

  copy(): SuitesRead {
    const copy = new SuitesRead();
    copy.finished = [...this.finished];
    copy.running = this.running;
    copy.failed = [...this.failed];
    copy.ran = [...this.ran];
    return copy;
  }
}

export function testProgressMessage(printed: Iterable<string> | SuitesPrinted, elapsedMs: number): string {
  const { finished, running } = Symbol.iterator in printed ? suitesPrinted(printed) : printed;
  const failing = finished.filter((suite) => suite.errors + suite.failures > 0).length;
  const seconds = Math.floor(elapsedMs / 1000);
  const took = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  const done =
    finished.length === 0
      ? 'No suite has finished'
      : `${finished.length === 1 ? 'One suite has' : `${finished.length} suites have`} finished${failing === 0 ? '' : `, ${failing} with failures`}`;
  return `${done}${running === null ? '' : `, running ${running}`}, ${took} in.`;
}
