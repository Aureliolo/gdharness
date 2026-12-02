/**
 * What a test run's piped streams said, read an entry at a time so a run of any length is judged
 * without holding every line. Lists keep at most {@link DISTINCT_KEPT} distinct entries, exact below
 * that. Past it, `capped` names each list cut and how many entries it left out.
 */

import { autoloadNotCompiled } from './autoload-failure.js';
import { EXIT_LEAK, HeldAtExitRead, WalkRead } from './engine-leaks.js';
import { answersTo, type FoldedEntry, FoldedRepeats, type GameLog, type LogEntry } from './game-log.js';
import {
  DiscoveryRead,
  finishesASuite,
  HookFailuresRead,
  NoReportRead,
  OrphansRead,
  RowsIgnoredRead,
  type ScriptError,
  type SuitesPrinted,
  SuitesRead,
} from './junit.js';
import { owned } from './log-read.js';
import { compileErrorsIn, type ListedMarks, listedMarks, listedUnder } from './script-origins.js';
import { nestedError } from './suite-judge.js';

export const DISTINCT_KEPT = 4096;

const ECHOED_MOST = 200;

export interface RepeatedError {
  readonly text: string;
  readonly where: string | null;
  readonly times: number;
}

export interface Capped {
  readonly list: string;
  readonly leftOut: number;
}

/**
 * The script error the last entry is, with how many earlier entries were the same error at the same
 * place. Each map holds at most [param most] texts, the least recently printed let go first.
 */
export class ScriptErrorRepeats {
  private last: { entry: LogEntry; byScript: boolean } | null = null;
  private readonly whole = new Map<string, LogEntry>();
  private readonly times = new Map<string, number>();
  leftOut = 0;
  private readonly most: number;

  constructor(most = Number.POSITIVE_INFINITY) {
    this.most = most;
  }

  take(entry: LogEntry, byScript: boolean): void {
    this.last = { entry, byScript };
    if (!byScript) {
      return;
    }
    if (entry.detail.length > 0) {
      this.newest(this.whole, owned(entry.text), entryOwned(entry), () => 1);
    }
    const key = JSON.stringify([entry.text, entry.detail[0] ?? null]);
    this.newest(this.times, key, (this.times.get(key) ?? 0) + 1, (times) => times);
  }

  result(): RepeatedError | null {
    const last = this.last;
    if (last === null || !last.byScript) {
      return null;
    }
    const whole = last.entry.detail.length > 0 ? last.entry : (this.whole.get(last.entry.text) ?? last.entry);
    const where = whole.detail[0] ?? null;
    const times = this.times.get(JSON.stringify([last.entry.text, where])) ?? 0;
    return { text: last.entry.text, where, times };
  }

  private newest<Value>(
    map: Map<string, Value>,
    key: string,
    value: Value,
    entries: (value: Value) => number,
  ): void {
    map.delete(key);
    map.set(key, value);
    if (map.size > this.most) {
      const oldest = map.entries().next();
      if (oldest.done !== true) {
        map.delete(oldest.value[0]);
        this.leftOut += entries(oldest.value[1]);
      }
    }
  }
}

class Echoed {
  private readonly entries: LogEntry[] = [];
  private matched = 0;
  private readonly phrase: string;

  constructor(phrase: string) {
    this.phrase = phrase;
  }

  take(entry: LogEntry): void {
    if (!answersTo(entry, 'info', this.phrase)) {
      return;
    }
    this.matched += 1;
    this.entries.push(entryOwned(entry));
    if (this.entries.length > ECHOED_MOST) {
      this.entries.shift();
    }
  }

  result(): { entries: LogEntry[]; omitted: number } {
    return { entries: [...this.entries], omitted: this.matched - this.entries.length };
  }
}

function entryOwned(entry: LogEntry): LogEntry {
  return { ...entry, text: owned(entry.text), detail: entry.detail.map(owned) };
}

/**
 * The entries outside gdUnit4's list of unloadable scripts, folded as the answer folds them. Which
 * errors that list covers is known only at the end, so each entry is held with what ties it to one.
 * The oldest {@link DISTINCT_KEPT} are held.
 */
class UnlistedEntries {
  private readonly held = new Map<string, { entry: LogEntry; marks: ListedMarks; times: number }>();
  leftOut = 0;

  take(shown: LogEntry, entry: LogEntry): void {
    const marks = listedMarks(entry);
    const key = JSON.stringify([
      shown.severity,
      shown.source,
      shown.text,
      shown.detail,
      marks.reloaded,
      marks.failedToLoad,
    ]);
    const seen = this.held.get(key);
    if (seen !== undefined) {
      seen.times += 1;
    } else if (this.held.size < DISTINCT_KEPT) {
      this.held.set(key, { entry: entryOwned(shown), marks, times: 1 });
    } else {
      this.leftOut += 1;
    }
  }

  without(errors: readonly ScriptError[]): FoldedRepeats {
    const folded = new FoldedRepeats();
    for (const { entry, marks, times } of this.held.values()) {
      if (!listedUnder(marks, errors)) {
        folded.take(entry, times);
      }
    }
    return folded;
  }
}

export interface TallyAsked {
  readonly autoloaded: ReadonlyMap<string, string>;
  readonly verbose: boolean;
  readonly echo: string | undefined;
  readonly shown: (entry: LogEntry) => LogEntry;
  readonly uncaught: (entry: LogEntry, byScript: boolean) => boolean;
}

export class TestRunTally {
  notCompiled: { name: string; path: string } | null = null;
  readonly engine: FoldedRepeats;
  readonly printedFolded = new FoldedRepeats(DISTINCT_KEPT, 'oldest');
  private readonly unlisted = new UnlistedEntries();
  readonly uncaught = {
    count: 0,
    first: null as LogEntry | null,
    texts: new Set<string>(),
    folded: new FoldedRepeats(DISTINCT_KEPT, 'oldest'),
  };
  readonly noReport = new NoReportRead();
  readonly discovery = new DiscoveryRead();
  readonly suites = new SuitesRead();
  readonly orphans = new OrphansRead();
  readonly hooks = new HookFailuresRead();
  readonly rowsIgnored = new RowsIgnoredRead();
  readonly repeats = new ScriptErrorRepeats(DISTINCT_KEPT);
  readonly compileErrors: ScriptError[] = [];
  readonly nested: string[] = [];
  readonly leaked = new Set<string>();
  readonly walk = new WalkRead();
  readonly held = new HeldAtExitRead();
  readonly echoed: Echoed | null;
  private previous: LogEntry | null = null;
  private readonly cut = new Map<string, number>();
  private readonly asked: TallyAsked;

  constructor(asked: TallyAsked) {
    this.asked = asked;
    this.engine = new FoldedRepeats(DISTINCT_KEPT, 'newest');
    this.echoed = asked.echo === undefined ? null : new Echoed(asked.echo);
  }

  take(entry: LogEntry, byScript: boolean): void {
    const { asked } = this;
    this.notCompiled ??= autoloadNotCompiled(entry, asked.autoloaded);
    const nested = this.previous === null ? null : nestedError(this.previous, entry);
    if (nested !== null) {
      this.keep(this.nested, owned(nested), 'nested errors');
    }
    this.previous = entry;
    const shown = asked.shown(entry);
    if (answersTo(entry, asked.verbose ? 'info' : 'warning', undefined)) {
      this.engine.take(shown);
    }
    this.printedFolded.take(shown);
    if (asked.uncaught(entry, byScript)) {
      this.takeUncaught(entry, shown);
    }
    const { text } = entry;
    for (const fold of [this.noReport, this.suites, this.orphans, this.hooks, this.rowsIgnored]) {
      fold.take(text);
    }
    this.discovery.take(text);
    if (!this.discovery.listed) {
      this.unlisted.take(shown, entry);
    }
    this.repeats.take(entry, byScript);
    for (const error of entry.severity === 'error' ? compileErrorsIn([entry]) : []) {
      this.keep(this.compileErrors, error, 'compile errors');
    }
    if (EXIT_LEAK.test(text)) {
      this.distinct(this.leaked, text, 'leaks at exit');
    }
    this.walk.take(text);
    this.held.take(text);
    this.echoed?.take(entry);
  }

  private takeUncaught(entry: LogEntry, shown: LogEntry): void {
    const { uncaught } = this;
    uncaught.count += 1;
    uncaught.first ??= entryOwned(entry);
    this.distinct(uncaught.texts, entry.text, null);
    uncaught.folded.take(shown);
  }

  private distinct(set: Set<string>, text: string, what: string | null): void {
    if (set.has(text)) {
      return;
    }
    if (set.size < DISTINCT_KEPT) {
      set.add(owned(text));
    } else if (what !== null) {
      this.leftOut(what);
    }
  }

  private keep<Item>(list: Item[], item: Item, what: string): void {
    if (list.length < DISTINCT_KEPT) {
      list.push(item);
    } else {
      this.leftOut(what);
    }
  }

  private leftOut(what: string): void {
    this.cut.set(what, (this.cut.get(what) ?? 0) + 1);
  }

  /**
   * The first [param most] distinct entries, folded, less what the answer lists under [param errors]:
   * gdUnit4's unloadable-scripts list, each listed error and the load failure after each.
   */
  entriesWithout(errors: readonly ScriptError[], most: number): FoldedEntry[] {
    const folded = errors.length === 0 ? this.printedFolded : this.unlisted.without(errors);
    const leftOut = errors.length === 0 ? this.printedFolded.leftOut : this.unlisted.leftOut;
    if (leftOut > 0) {
      this.cut.set('entries', leftOut);
    }
    return folded.result().slice(0, most);
  }

  capped(): Capped[] {
    const folds: [{ readonly leftOut: number }, string][] = [
      [this.engine, 'engine entries'],
      [this.uncaught.folded, 'uncaught script errors'],
      [this.repeats, 'repeated script errors'],
    ];
    const cut = new Map(this.cut);
    for (const [fold, list] of folds) {
      if (fold.leftOut > 0) {
        cut.set(list, fold.leftOut);
      }
    }
    return [...cut]
      .map(([list, leftOut]) => ({ list, leftOut }))
      .toSorted((a, b) => (a.list < b.list ? -1 : a.list > b.list ? 1 : 0));
  }
}

/** What a run's progress reads off [param log] while it fills. The `read` returned is the next look's. */
export function progressRead(
  log: GameLog,
  tally: TestRunTally,
  read: number,
): { suites: SuitesPrinted; finishedOne: boolean; read: number } {
  const suites = tally.suites.copy();
  for (const entry of log.all) {
    suites.take(entry.text);
  }
  const fresh = log.heldFrom(read);
  return {
    suites: suites.result(),
    finishedOne: fresh.entries.some((entry) => finishesASuite(entry.text)),
    read: fresh.next,
  };
}
