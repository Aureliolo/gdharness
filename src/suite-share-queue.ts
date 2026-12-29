import { byAccessibility, type EnginePlan, planOf } from './suite-engine-plans.js';
import { ENGINE_START_SECONDS, lowerMiddle } from './suite-times.js';
import { type CasesBySuite, cheapestFirst, slowestFirst, type Unit } from './suite-units.js';

const SHARE_FLOOR_STARTS = 6;

const LEAST_FLOOR_STARTS = 2;

export class Shares {
  private windowed: readonly Unit[];
  private headless: readonly Unit[];
  private readonly declared: CasesBySuite;
  private all: readonly Unit[];
  private lanes: number;
  private readonly windowedMost: number;
  private windowedRunning = 0;
  private readonly starts: number[] = [];
  private readonly start: number;
  private readonly longestHeadless: number;
  private headlessHanded = 0;
  private readonly caseSplit: boolean;
  private readonly dealtTo = new Map<EnginePlan, readonly Unit[]>();
  private readonly returned = new Set<Unit>();

  constructor(
    units: readonly Unit[],
    declared: CasesBySuite,
    lanes: number,
    windowedMost = 1,
    start = ENGINE_START_SECONDS,
  ) {
    this.start = start;
    this.windowed = units.filter((unit) => unit.windowed);
    this.headless = units.filter((unit) => !unit.windowed).toSorted(slowestFirst);
    this.declared = declared;
    this.all = units;
    this.lanes = Math.max(1, lanes);
    this.windowedMost = Math.max(1, windowedMost);
    this.longestHeadless = this.headless[0]?.cost ?? 0;
    this.caseSplit = this.headless.some((unit) => unit.around !== undefined);
  }

  widen(lanes: number): void {
    this.lanes = Math.max(this.lanes, lanes);
  }

  noteStart(seconds: number): void {
    if (Number.isFinite(seconds) && seconds > 0) {
      this.starts.push(seconds);
    }
  }

  startSeconds(): number {
    if (this.starts.length < 2) {
      return this.start;
    }
    return lowerMiddle([this.start, ...this.starts]) ?? this.start;
  }

  get empty(): boolean {
    return this.windowed.length === 0 && this.headless.length === 0;
  }

  rowsFound(suite: string, func: string, count: number): void {
    const kept = (unit: Unit): boolean =>
      unit.suite !== suite || unit.cases[0] !== func || unit.row === undefined || unit.row.index < count;
    this.headless = this.headless.filter(kept);
    this.all = this.all.filter(kept);
  }

  ended(plan: EnginePlan): void {
    if (plan.windowed) {
      this.windowedRunning = Math.max(0, this.windowedRunning - 1);
    }
  }

  next(lane: number, reuse?: 'headless' | { readonly accessible: boolean }): EnginePlan | null {
    if (typeof reuse === 'object') {
      return this.windowedShare(lane, reuse.accessible);
    }
    if (reuse === undefined && this.windowedFree()) {
      const plan = this.windowedShare(lane);
      this.windowedRunning += 1;
      return plan;
    }
    if (this.headless.length === 0) {
      return null;
    }
    const { share, rest } = this.headlessSplit();
    this.headless = rest;
    this.headlessHanded += 1;
    return this.dealt(
      planOf(cheapestFirst(share, this.declared), this.declared, false, lane, this.all),
      share,
    );
  }

  headlessNext(): boolean {
    return !this.windowedFree() && this.headless.length > 0;
  }

  headlessWaiting(): number {
    return this.headless.reduce((sum, unit) => sum + unit.cost, 0);
  }

  peek(): readonly string[] {
    const units = this.windowedFree() ? this.windowedSplit().share : this.headlessSplit().share;
    return [...new Set(units.map((unit) => unit.suite))];
  }

  private windowedShare(lane: number, accessible?: boolean): EnginePlan | null {
    if (accessible !== undefined && !this.windowed.some((unit) => unit.accessible === accessible)) {
      return null;
    }
    const { share, rest } = this.windowedSplit(accessible);
    this.windowed = rest;
    return this.dealt(
      planOf(cheapestFirst(share, this.declared), this.declared, true, lane, this.all),
      share,
    );
  }

  expected(plan: EnginePlan): number | null {
    const share = this.dealtTo.get(plan) ?? [];
    return share.length === 0 || share.some((unit) => !unit.timed)
      ? null
      : share.reduce((sum, unit) => sum + unit.cost, 0);
  }

  private dealt(plan: EnginePlan, share: readonly Unit[]): EnginePlan {
    this.dealtTo.set(plan, share);
    return plan;
  }

  giveBack(plan: EnginePlan, paths: readonly string[]): string[] {
    const share = this.dealtTo.get(plan) ?? [];
    const taken: string[] = [];
    const units: Unit[] = [];
    for (const path of paths) {
      const own = share.filter((unit) => unit.suite === path);
      if (own.length > 0 && !own.some((unit) => this.returned.has(unit))) {
        taken.push(path);
        units.push(...own);
      }
    }
    for (const unit of units) {
      this.returned.add(unit);
    }
    this.windowed = [...this.windowed, ...units.filter((unit) => unit.windowed)];
    this.headless = [...this.headless, ...units.filter((unit) => !unit.windowed)].toSorted(slowestFirst);
    return taken;
  }

  private windowedFree(): boolean {
    return this.windowed.length > 0 && this.windowedRunning < Math.min(this.windowedMost, this.lanes);
  }

  private windowedSplit(accessible?: boolean): { share: Unit[]; rest: Unit[] } {
    const kinds = byAccessibility(this.windowed).map((kind) => kind.toSorted(slowestFirst));
    const slowest = (kind: readonly Unit[]): number => kind[0]?.cost ?? 0;
    const kind =
      accessible === undefined
        ? (kinds.toSorted((a, b) => slowest(b) - slowest(a))[0] ?? [])
        : (kinds.find((one) => one[0]?.accessible === accessible) ?? []);
    const start = this.startSeconds();
    const even = Shares.work(this.windowed) / Math.min(this.windowedMost, this.lanes);
    const floor = Math.min(SHARE_FLOOR_STARTS * start, Math.max(LEAST_FLOOR_STARTS * start, even));
    const { share, rest } = Shares.cut(
      kind,
      Math.max(floor, slowest(kind)),
      this.untimedMost(kind, Math.min(this.windowedMost, this.lanes)),
    );
    return { share, rest: [...rest, ...kinds.filter((one) => one !== kind).flat()] };
  }

  private headlessSplit(): { share: Unit[]; rest: Unit[] } {
    const longest = this.headless[0]?.cost ?? 0;
    const split = this.caseSplit;
    const even = split ? Shares.work(this.headless) / Math.max(1, this.lanes - this.headlessHanded) : 0;
    const most = Math.max(this.longestHeadless, this.startSeconds(), even);
    const floor = LEAST_FLOOR_STARTS * this.startSeconds();
    if (split && this.headlessHanded + 1 >= this.lanes) {
      return Shares.cut(
        this.headless,
        Shares.work(this.headless) / this.lanes,
        this.untimedMost(this.headless, this.lanes),
        (unit) => unit.around !== undefined,
      );
    }
    return Shares.cut(
      this.headless,
      Math.min(most, Math.max(longest, this.startSeconds(), floor, even)),
      this.untimedMost(this.headless, this.lanes),
    );
  }

  private untimedMost(units: readonly Unit[], lanes: number): number {
    const mixed = this.all.some((unit) => unit.timed) && this.all.some((unit) => !unit.timed);
    return mixed
      ? Math.ceil(units.filter((unit) => !unit.timed).length / (2 * lanes))
      : Number.POSITIVE_INFINITY;
  }

  private static work(units: readonly Unit[]): number {
    const suites = new Set<string>();
    let cost = 0;
    for (const unit of units) {
      cost += suites.has(unit.suite) ? unit.cost - (unit.around ?? 0) : unit.cost;
      suites.add(unit.suite);
    }
    return cost;
  }

  private static cut(
    units: readonly Unit[],
    target: number,
    untimedMost: number,
    whole: (unit: Unit) => boolean = () => false,
  ): { share: Unit[]; rest: Unit[] } {
    const share: Unit[] = [];
    const rest: Unit[] = [];
    const suites = new Set<string>();
    let cost = 0;
    const first = units[0]?.suite;
    const ordered = [...units.filter((u) => u.suite === first), ...units.filter((u) => u.suite !== first)];
    const taken = new Set<Unit>();
    const timed = ordered[0]?.timed;
    for (const unit of ordered) {
      const own = suites.has(unit.suite) ? unit.cost - (unit.around ?? 0) : unit.cost;
      const joins = unit.timed === timed && (unit.timed || taken.size < untimedMost);
      if (taken.size === 0 || (joins && (whole(unit) || cost + own <= target))) {
        taken.add(unit);
        suites.add(unit.suite);
        cost += own;
      }
    }
    for (const unit of units) {
      (taken.has(unit) ? share : rest).push(unit);
    }
    return { share, rest };
  }
}
