import assert from 'node:assert/strict';
// biome-ignore lint/performance/noNamespaceImport: fast-check 5 has no default export and the properties read as fc.x
import * as fc from 'fast-check';
import { answersTo, GameLog, type LogEntry, type Severity } from '../../src/game-log.js';
import { chunked, cuts } from './framing.js';

export function hasControlCharacter(text: string, allowed: readonly number[] = []): boolean {
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 && !allowed.includes(code)) {
      return true;
    }
  }
  return false;
}

const logLine = fc.oneof(
  fc.string({ unit: 'grapheme', maxLength: 40 }).filter((line) => !hasControlCharacter(line, [0x09])),
  fc.constantFrom('ERROR: x', 'SCRIPT ERROR: y', 'WARNING: z', 'USER ERROR: w', 'USER WARNING: v'),
  fc.constantFrom('   at: here (res://a.gd:1)', '\tGDScript backtrace', '       [0] _init'),
  fc.constant(''),
);
const logText = fc
  .tuple(fc.array(logLine, { maxLength: 24 }), fc.constantFrom('\n', '\r\n'))
  .map(([lines, ending]) => ({ text: lines.map((line) => `${line}${ending}`).join(''), ending }));

export async function logsReadTheSameInAnyPieces(): Promise<void> {
  await fc.assert(
    fc.property(logText, cuts, ({ text, ending }, points) => {
      const whole = new GameLog();
      whole.append('stderr', text);
      whole.finish();

      const pieces = new GameLog();
      for (const piece of chunked(Buffer.from(text, 'utf8'), points)) {
        pieces.append('stderr', piece);
      }
      pieces.finish();

      assert.deepEqual(pieces.all, whole.all);
      const said = text.split(ending).filter((line) => line.trim() !== '').length;
      const kept = whole.all.reduce((sum, entry) => sum + 1 + entry.detail.length, 0);
      assert.equal(kept, said, 'every non-blank line is in exactly one entry');
      assert.equal(whole.count('error') + whole.count('warning') + whole.count('info'), whole.all.length);
    }),
  );
}

type LogStep =
  | { readonly kind: 'write'; readonly source: 'stdout' | 'stderr' | 'transcript'; readonly cut: number }
  | { readonly kind: 'record'; readonly severity: Severity; readonly text: string }
  | { readonly kind: 'read'; readonly mode: 'since' | 'all' | 'contains'; readonly limit: number };

const streamText = fc
  .tuple(
    fc.array(logLine, { maxLength: 14 }),
    fc.constantFrom('\n', '\r\n'),
    fc.constantFrom('', 'ERROR: tail', 'WARNING: tail\r', 'plain tail', '\r', '   at: tail'),
  )
  .map(([lines, ending, tail]) => ({
    ending,
    text: `${lines.map((line) => `${line}${ending}`).join('')}${tail}`,
  }));

function readsAsShown(
  log: GameLog,
  floor: Severity,
  step: { readonly mode: 'since' | 'all' | 'contains'; readonly limit: number },
  covered: Set<LogEntry>,
): void {
  const tail = (entries: readonly LogEntry[]): { entries: LogEntry[]; omitted: number } => {
    const omitted = Math.max(0, entries.length - step.limit);
    return { entries: entries.slice(omitted), omitted };
  };
  if (step.mode === 'contains') {
    const found = log.select({ severity: floor, sinceLastCall: false, contains: 'error', limit: step.limit });
    assert.deepEqual(found, tail(log.all.filter((entry) => answersTo(entry, floor, 'error'))));
    return;
  }
  const since = step.mode === 'since';
  const found = log.select({ severity: floor, sinceLastCall: since, limit: step.limit });
  const shown = log.all.filter(
    (entry) => !(since && covered.has(entry)) && answersTo(entry, floor, undefined),
  );
  assert.deepEqual(found, tail(shown));
  for (const entry of log.all) {
    covered.add(entry);
  }
}

export async function aGameLogReadsTheSameWhenInterleavedAndRead(): Promise<void> {
  const streams = ['stdout', 'stderr', 'transcript'] as const;
  const steps = fc.array(
    fc.oneof(
      fc.record({
        kind: fc.constant('write' as const),
        source: fc.constantFrom(...streams),
        cut: fc.nat({ max: 60 }),
      }),
      fc.record({
        kind: fc.constant('record' as const),
        severity: fc.constantFrom<Severity>('error', 'warning', 'info'),
        text: fc.constantFrom('stopped at a breakpoint', 'Invalid call', ''),
      }),
      fc.record({
        kind: fc.constant('read' as const),
        mode: fc.constantFrom('since' as const, 'all' as const, 'contains' as const),
        limit: fc.constantFrom(1, 3, Number.POSITIVE_INFINITY),
      }),
    ),
    { maxLength: 30 },
  );
  await fc.assert(
    fc.property(
      fc.tuple(streamText, streamText, streamText),
      steps,
      fc.constantFrom<Severity>('error', 'warning', 'info'),
      (texts, program: LogStep[], floor) => {
        const log = new GameLog();
        const left = texts.map((entry) => Buffer.from(entry.text, 'utf8'));
        const covered = new Set<LogEntry>();
        for (const step of program) {
          if (step.kind === 'write') {
            const index = streams.indexOf(step.source);
            const bytes = left[index] ?? Buffer.alloc(0);
            const take = Math.min(bytes.length, step.cut);
            log.append(step.source, bytes.subarray(0, take));
            left[index] = bytes.subarray(take);
          } else if (step.kind === 'record') {
            log.record(step.severity, step.text);
          } else {
            readsAsShown(log, floor, step, covered);
          }
        }
        for (const [index, bytes] of left.entries()) {
          log.append(streams[index] ?? 'stdout', bytes);
        }
        log.finish();

        const whole = new GameLog();
        for (const [index, entry] of texts.entries()) {
          whole.append(streams[index] ?? 'stdout', entry.text);
        }
        whole.finish();
        for (const source of streams) {
          const foldedOf = (reader: GameLog) =>
            reader.all
              .filter((entry) => entry.source === source)
              .map(({ severity, text, detail }) => ({ severity, text, detail }));
          const scriptsOf = (reader: GameLog): boolean[] =>
            reader.all
              .filter((entry) => entry.source === source)
              .map((entry) => reader.raisedByScript(entry));
          assert.deepEqual(foldedOf(log), foldedOf(whole), `${source} folds as if it had arrived whole`);
          assert.deepEqual(scriptsOf(log), scriptsOf(whole), `${source} keeps its script errors`);
        }
        assert.deepEqual(
          log.all.map((entry) => entry.index),
          log.all.map((_, position) => position),
          'every entry is numbered by its position',
        );
        const said = texts.reduce(
          (sum, entry) =>
            sum + entry.text.split('\n').filter((line) => line.replace(/\r$/, '').trim() !== '').length,
          0,
        );
        const kept = whole.all.reduce((sum, entry) => sum + 1 + entry.detail.length, 0);
        assert.equal(kept, said, 'every non-blank line is in exactly one entry, the unfinished last one too');
      },
    ),
    { numRuns: 200 },
  );
}

export function aFoldedErrorCostsTheSameAtEveryFrame(): void {
  const frames = 20_000;
  const bound = 4000;
  const log = new GameLog();
  const began = performance.now();
  for (let tick = 0; tick < frames; tick += 1) {
    log.append('stdout', `frame ${String(tick)}\n`);
    log.append(
      'stderr',
      `ERROR: bad value\nsecond line ${String(tick)}\n   at: push_error (core/variant/variant_utility.cpp:1024)\n`,
    );
    if (tick % 1000 === 999) {
      assert.ok(
        performance.now() - began < bound,
        `${String(tick + 1)} frames took over ${String(bound)} ms`,
      );
    }
  }
  assert.equal(log.all.length, 2 * frames);
  assert.deepEqual(log.all.at(-1)?.detail, [
    `second line ${String(frames - 1)}`,
    'at: push_error (core/variant/variant_utility.cpp:1024)',
  ]);
}

export function aWideFoldSpreadsNoList(): void {
  const count = 20_000;
  const limit = 1000;
  const push = Array.prototype.push;
  const min = Math.min;
  const refuseMany = (given: readonly unknown[]): void => {
    if (given.length > limit) {
      throw new RangeError(`a call was given ${String(given.length)} arguments`);
    }
  };
  const log = new GameLog();
  const lines = Array.from({ length: count }, (_, at) => `line ${String(at)}\n`).join('');
  Array.prototype.push = function refusingMany(this: unknown[], ...given: unknown[]): number {
    refuseMany(given);
    return push.apply(this, given);
  };
  Math.min = (...given: number[]): number => {
    refuseMany(given);
    return min(...given);
  };
  try {
    log.append('transcript', `WARNING: the game's own warning\n${lines}  indented\n`);
    log.finish();
  } finally {
    Array.prototype.push = push;
    Math.min = min;
  }
  assert.equal(log.all.length, 1, JSON.stringify(log.all.slice(0, 3)));
  assert.equal(log.all[0]?.detail.length, count + 1);
}
