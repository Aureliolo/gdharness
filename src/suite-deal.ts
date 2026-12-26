import { availableParallelism } from 'node:os';
import process from 'node:process';
import { roomFor } from './engine-lanes.js';
import type { EngineSlots } from './engine-slots.js';
import type { DeclaredSuite } from './project-scripts.js';
import { named } from './run-printed.js';
import {
  dealt,
  type EnginePlan,
  headlessInAWindow,
  inEngines,
  lanesOf,
  windowedEnginesFor,
  windowedSaid,
} from './suite-engine-plans.js';
import type { RunOrder, TestOptions } from './suite-options.js';
import { readStart, readTimes, type SuiteTimes } from './suite-times.js';
import {
  byCodeUnit,
  type CasesBySuite,
  SPLIT_PAST_SECONDS,
  splitPastFor,
  type Unit,
  unitsOf,
} from './suite-units.js';
import { plural } from './words.js';

interface DealContext {
  readonly options: TestOptions;
  readonly declared: CasesBySuite;
  readonly timesFile: string;
}

export function racingSaid(engineArgs: readonly string[], plans: readonly EnginePlan[]): readonly string[] {
  if (!engineArgs.includes('--fixed-fps') || plans.every((plan) => plan.windowed)) {
    return [];
  }
  return [
    '--fixed-fps stops a headless engine holding its frames to the clock, and it has no window refresh to wait on, so its game time races ahead of the wall clock: gdUnit4 case timeouts and every wait on game time, such as a timer or wait_until, run out early, and a case waiting on a thread or a file can time out at once. --max-fps does not hold it back. Leave --fixed-fps out for suites that wait on real work.',
  ];
}

export function ordered(units: readonly Unit[], order: RunOrder, selected: readonly string[]): Unit[] {
  const sorted = [...units].toSorted((a, b) => byCodeUnit(a.suite, b.suite));
  if (order === 'reversed') {
    return sorted.toReversed();
  }
  if (order === 'named') {
    const rank = (suite: string): number =>
      selected.findIndex((entry) => {
        const path = /^(.+\.gd):[^/]*$/.exec(entry)?.[1] ?? entry;
        return path === suite || suite.startsWith(path.endsWith('/') ? path : `${path}/`);
      });
    return sorted.toSorted((a, b) => rank(a.suite) - rank(b.suite));
  }
  let state = order >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  for (let at = sorted.length - 1; at > 0; at -= 1) {
    const other = Math.floor(next() * (at + 1));
    const here = sorted[at];
    const there = sorted[other];
    if (here !== undefined && there !== undefined) {
      sorted[at] = there;
      sorted[other] = here;
    }
  }
  return sorted;
}

type Room = ReturnType<typeof roomFor>;

export interface Deal {
  readonly times: SuiteTimes;
  readonly room: Room;
  readonly units: readonly Unit[];
  readonly splitPast: number;
  readonly plans: readonly EnginePlan[];
}

function roomOf(options: TestOptions): Room {
  return options.cores === null
    ? roomFor(options.engines, availableParallelism())
    : roomFor(options.engines, options.cores, `--cores holds it to ${plural(options.cores, 'processor')}`);
}

export function dealtRun(context: DealContext, suites: readonly DeclaredSuite[]): Deal {
  const { options, declared } = context;
  const times = readTimes(context.timesFile);
  const start = readStart(context.timesFile) ?? undefined;
  const room = roomOf(options);
  if (options.cores !== null && process.platform === 'darwin') {
    console.log(
      'macOS offers no way to hold a process to some processors, so --cores holds only the number of engines here.',
    );
  }
  const splitPast = splitPastFor(suites, times, room.engines);
  const units = unitsOf(suites, times, splitPast, windowedEnginesFor());
  const plans =
    options.order === null
      ? dealt(units, declared, room.engines, windowedEnginesFor(), start)
      : inEngines(ordered(units, options.order, options.selected), declared);
  return { times, room, units, splitPast, plans };
}

function dealSaid(context: DealContext, suites: readonly DeclaredSuite[], deal: Deal): string {
  const { options, declared } = context;
  const { times, room, plans } = deal;
  const asked = unitsOf(suites, times, splitPastFor(suites, times, options.engines), windowedEnginesFor());
  const held = roomSaid(
    plans.length,
    lanesOf(plans),
    lanesOf(
      dealt(
        asked,
        declared,
        options.engines,
        windowedEnginesFor(),
        readStart(context.timesFile) ?? undefined,
      ),
    ),
    room.held,
    options.engines,
  );
  const how =
    options.order === null
      ? `${held === '' ? atOnceSaid(plans.length, lanesOf(plans)) : ''}${windowedSaid(plans)}${held}`
      : options.order === 'reversed'
        ? `, in reverse order of path${windowedSaid(plans)}`
        : options.order === 'named'
          ? `, in the order named${windowedSaid(plans)}`
          : `, shuffled by ${String(options.order)}${windowedSaid(plans)}`;
  const functions = suites.reduce((sum, suite) => sum + suite.cases.length, 0);
  return `${plural(functions, 'test function')} in ${plural(suites.length, 'suite')} over ${plural(plans.length, 'engine')}${how}.`;
}

export function announceDeal(
  context: DealContext,
  suites: readonly DeclaredSuite[],
  deal: Deal,
  say: (line: string) => void,
): void {
  const { options } = context;
  const { units, plans, room, splitPast } = deal;
  say(dealSaid(context, suites, deal));
  const windowedAnyway = headlessInAWindow(plans, units);
  if (windowedAnyway.length > 0) {
    const one = windowedAnyway.length === 1;
    say(
      `${named(windowedAnyway)} ${one ? 'says it runs' : 'say they run'} headless and ${one ? 'runs' : 'run'} with a window here, since ${one ? 'it also declares' : 'each also declares'} GDHARNESS_ACCESSIBILITY, which needs one.`,
    );
  }
  sayWhatWasCutUp(deal, say);
  const keptWhole = units.flatMap((unit) =>
    unit.cost > splitPast &&
    (!unit.windowed || windowedEnginesFor() > 1) &&
    suites.some((s) => s.path === unit.suite && s.together)
      ? [unit.suite]
      : [],
  );
  if (options.order === null && room.engines > 1 && keptWhole.length > 0) {
    const one = keptWhole.length === 1;
    say(
      `Kept whole in one engine, since ${one ? 'it declares' : 'each declares'} GDHARNESS_TOGETHER: ${named(keptWhole)}.`,
    );
  }
}

function sayWhatWasCutUp(deal: Deal, say: (line: string) => void): void {
  const { units, plans, splitPast } = deal;
  const past =
    splitPast > SPLIT_PAST_SECONDS
      ? `an engine's share of this run (${String(Math.round(splitPast))} s)`
      : `${String(SPLIT_PAST_SECONDS)} s`;
  const split = [...new Set(units.map((unit) => unit.suite))].filter(
    (path) => units.filter((unit) => unit.suite === path && unit.row === undefined).length > 1,
  );
  if (plans.length > 1 && split.length > 0) {
    say(
      `Dealt out case by case, since ${split.length === 1 ? 'it' : 'each'} took more than ${past} last time: ${named(split)}.`,
    );
  }
  const byRows = [
    ...new Set(
      units.flatMap((unit) => (unit.row === undefined ? [] : [`${unit.suite} > ${unit.cases[0] ?? ''}`])),
    ),
  ];
  if (plans.length > 1 && byRows.length > 0) {
    say(
      `Dealt out row by row, since ${byRows.length === 1 ? 'it' : 'each'} took more than ${past} last time: ${named(byRows)}.`,
    );
  }
}

export interface StartedLanes<P = EnginePlan> {
  readonly lanes: ReadonlyArray<ReadonlyArray<{ readonly plan: P; readonly index: number }>>;
  readonly taken: readonly string[];
  readonly shared: boolean;
}

function slotsFreeNow(slots: Pick<EngineSlots, 'takeFree'>, most: number): string[] {
  const taken: string[] = [];
  while (taken.length < most) {
    const lock = slots.takeFree();
    if (lock === null) {
      break;
    }
    taken.push(lock);
  }
  return taken;
}

export function takenLanes<P extends { readonly lane: number }>(
  run: {
    readonly slots: Pick<EngineSlots, 'takeFree' | 'take' | 'release'>;
    readonly ordered: boolean;
    readonly plans: readonly P[];
  },
  say: (line: string) => void,
): StartedLanes<P> {
  const { plans } = run;
  const lanes = [...new Set(plans.map((plan) => plan.lane))].map((lane) =>
    plans.flatMap((plan, index) => (plan.lane === lane ? [{ plan, index }] : [])),
  );
  const taken = slotsFreeNow(run.slots, lanes.length);
  const shared = !run.ordered && lanes.length > 1;
  if (shared && taken.length < lanes.length) {
    say(sharesSaid(taken.length, lanes.length));
  }
  return { lanes, taken, shared };
}

export function sharesSaid(free: number, lanes: number): string {
  return `${free === 0 ? 'None' : String(free)} of the ${String(lanes)} slots this run uses ${free === 1 ? 'was' : 'were'} free as it began, so its engines are handed the suites a share at a time as each starts, and an engine starts as each slot comes free.`;
}

export function roomSaid(
  engines: number,
  lanes: number,
  unheld: number,
  held: string | undefined,
  asked: number,
): string {
  if (held === undefined || lanes >= unheld) {
    return '';
  }
  return engines > lanes
    ? `${atOnceSaid(engines, lanes)}, since ${held}`
    : `, of the ${String(asked)} asked for, since ${held}`;
}

export function atOnceSaid(engines: number, lanes: number): string {
  return engines > lanes ? `, ${lanes === 1 ? 'one' : String(lanes)} at a time` : '';
}
