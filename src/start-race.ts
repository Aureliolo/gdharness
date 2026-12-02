/**
 * Which engine deaths are a start that a second start would not repeat. Kept apart from
 * `engine-run.ts` so every start path reads one rule and it loads little else.
 */

import { CONTROL_SEQUENCE } from './game-log.js';

export const ENGINE_STARTS = 3;
export const START_RETRY_MS = 500;

/** Windows can take seconds to report a crash on a loaded machine. An engine that ran longer reached its project. */
export const START_WINDOW_MS = 30_000;

/** The Windows status of a console closed or sent Ctrl+C, which ends a process without a fault. */
export const CONSOLE_CLOSED = 0xc000013a;

/** Statuses a second start would meet again: console closed or Ctrl+C, and a missing library. */
const NOT_A_START_RACE = new Set([CONSOLE_CLOSED, 0xc0000135]);

/**
 * Raised by Godot's input library hook while a worker thread calls through its null procedure
 * address. The race is in the engine's constructor, before the project is read.
 */
const START_RACE = 0xc06d007f;

/** The line Godot prints first, as `Main::print_header` writes it. Colour codes are stripped before matching. */
export const ENGINE_BANNER =
  /^Godot Engine v\d+\.\d+(?:\.\d+)?\.[a-z]+\d*(?:\.[\w-]+)* (?:\(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC\) )?- https:\/\/godotengine\.org$/;

/**
 * The one reading of "printed nothing" and "the banner alone". Colour codes and empty lines are
 * dropped, but a file of blank lines alone answers one line, since only a file with no byte is silent.
 */
export function linesAsPrinted(text: string): string[] {
  const lines = text
    .replace(CONTROL_SEQUENCE, '')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '');
  return text === '' || lines.length > 0 ? lines : [text];
}

/**
 * A Windows exception status before any line counts. For the race's status the banner alone
 * counts too, since other threads run on while Windows reports. Any other status after the banner
 * may be a fault in the project's own start, which a second start meets again.
 */
export function diedAsItStarted(code: number | null, printed: readonly string[]): boolean {
  if (code === null || code >>> 0 < 0xc0000000 || NOT_A_START_RACE.has(code >>> 0)) {
    return false;
  }
  return (
    printed.length === 0 ||
    (code >>> 0 === START_RACE && printed.length === 1 && ENGINE_BANNER.test(printed[0] ?? ''))
  );
}
