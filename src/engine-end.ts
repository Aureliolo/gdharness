import { CRASH_HEADER } from './game-log.js';
import type { RunPrinted } from './run-printed.js';

export interface EngineEnd {
  readonly code: number | null;
  readonly signal: string | null;
  readonly ended: string | null;
  readonly silent?: true;
  readonly freeBytes?: number;
  readonly crashedStarts?: number;
  readonly priority?: string;
  readonly peak?: EnginePeak;
}

export interface EnginePeak {
  readonly bytes: number;
  readonly suite: string | null;
}

const WINDOWS_STATUSES: ReadonlyMap<number, { name: string; meaning: string }> = new Map([
  [0xc0000005, { name: 'STATUS_ACCESS_VIOLATION', meaning: 'a crash on an access violation' }],
  [0xc0000017, { name: 'STATUS_NO_MEMORY', meaning: 'a crash with no memory left' }],
  [0xc000001d, { name: 'STATUS_ILLEGAL_INSTRUCTION', meaning: 'a crash on an illegal instruction' }],
  [0xc0000094, { name: 'STATUS_INTEGER_DIVIDE_BY_ZERO', meaning: 'a crash on an integer division by zero' }],
  [0xc00000fd, { name: 'STATUS_STACK_OVERFLOW', meaning: 'a crash on a stack overflow' }],
  [0xc000012d, { name: 'STATUS_COMMITMENT_LIMIT', meaning: 'a crash at the commit limit' }],
  [0xc0000135, { name: 'STATUS_DLL_NOT_FOUND', meaning: 'a start that failed on a missing library' }],
  [0xc000013a, { name: 'STATUS_CONTROL_C_EXIT', meaning: 'its console was closed or sent Ctrl+C' }],
  [0xc0000142, { name: 'STATUS_DLL_INIT_FAILED', meaning: 'a start that failed in a library it needs' }],
  [0xc0000374, { name: 'STATUS_HEAP_CORRUPTION', meaning: 'a crash on a corrupted heap' }],
  [
    0xc0000409,
    { name: 'STATUS_STACK_BUFFER_OVERRUN', meaning: 'a crash on a stack buffer overrun or a fast fail' },
  ],
  [
    0xc06d007e,
    {
      name: 'a module that could not be found (VcppException)',
      meaning: 'a start that failed on a missing module',
    },
  ],
  [
    0xc06d007f,
    {
      name: 'a procedure that could not be found (VcppException)',
      meaning: 'a start that failed on a missing procedure',
    },
  ],
]);

export function windowsStatusOf(code: number): { name: string; meaning: string } | undefined {
  return WINDOWS_STATUSES.get(code >>> 0);
}

const MEMORY_EXITS = new Set([0xc0000017, 0xc000012d]);

export const GDUNIT_FAILED = 100;

export const GDUNIT_ORPHANS = 101;

export const GDUNIT_EXITS: ReadonlyMap<number, string> = new Map([
  [GDUNIT_FAILED, "gdUnit4's code for a case that failed or errored"],
  [GDUNIT_ORPHANS, "gdUnit4's code for orphan nodes left behind"],
  [103, "gdUnit4's code for a suite that cannot run headless"],
  [104, "gdUnit4's code for a Godot version it does not support"],
  [105, "gdUnit4's code for scripts that did not compile"],
]);

const GODOT_EXITS = new Set([1, 255]);

export function exitNamed(code: number): string {
  const unsigned = code >>> 0;
  const status = windowsStatusOf(code)?.name;
  if (status !== undefined) {
    return `0x${unsigned.toString(16).toUpperCase()} (${status})`;
  }
  const gdunit = GDUNIT_EXITS.get(code);
  if (gdunit !== undefined) {
    return `${String(code)} (${gdunit})`;
  }
  if (code > 0 && code < 256 && !GODOT_EXITS.has(code)) {
    return `${String(code)} (a code neither Godot nor gdUnit4 ends with, so most likely a quit(${String(code)}) in the project's code the engine ran)`;
  }
  return String(code);
}

const CRASH_BUILD = /^Engine version: .*\(([0-9a-f]{40})\)$/;

const QUEUE_OVERFLOW_LINE = 'Object was deleted while awaiting a callback.';

const QUEUE_OVERFLOW_FRAMES: ReadonlyMap<string, readonly string[]> = new Map([
  ['ed1daf0bf001b61586d9930840f2f1394092c079', ['main+3e1082a', 'main+3e0f4aa']],
]);

interface CrashReported {
  readonly reported: boolean;
  readonly signal: string | undefined;
  readonly overflowed: boolean;
}

export function crashIn(lines: readonly string[]): CrashReported | null {
  const trimmed = lines.map((line) => line.trim());
  const at = trimmed.findIndex((line) => CRASH_HEADER.test(line));
  const said = trimmed.some((line) => line.includes(QUEUE_OVERFLOW_LINE));
  if (at === -1) {
    return said ? { reported: false, signal: undefined, overflowed: true } : null;
  }
  const report = trimmed.slice(at);
  const build = report.map((line) => CRASH_BUILD.exec(line)?.[1]).find((commit) => commit !== undefined);
  const frames = build === undefined ? undefined : QUEUE_OVERFLOW_FRAMES.get(build);
  const framed = frames?.every((frame) => report.some((line) => line.includes(`(${frame})`))) === true;
  return { reported: true, signal: CRASH_HEADER.exec(trimmed[at] ?? '')?.[1], overflowed: said || framed };
}

function crashSaid(crashed: CrashReported, during: string): string {
  const signal = crashed.signal === undefined ? '' : `, its crash handler reporting signal ${crashed.signal}`;
  return `the engine crashed${during}${signal}`;
}

export function whileRunning(running: RunPrinted['running']): string {
  if (running === null) {
    return '';
  }
  return running.during === null ? ` in ${running.suite}` : ` while ${running.suite} > ${running.during} ran`;
}

export function freeMemorySaid(end: EngineEnd): string {
  return end.freeBytes === undefined
    ? ''
    : `, with ${(end.freeBytes / 1024 ** 3).toFixed(1)} GB of memory free as it ended`;
}

export function endedOutOfMemory(end: EngineEnd): boolean {
  return end.code !== null && MEMORY_EXITS.has(end.code >>> 0);
}

export function endFault(
  crashed: CrashReported | null,
  end: EngineEnd,
  explained: boolean,
  during: string,
  free: string,
): string | undefined {
  if (end.ended !== null) {
    return end.ended;
  }
  if (crashed?.reported === true) {
    return `${crashSaid(crashed, during)}${free}`;
  }
  if (end.code === 0 || explained) {
    return undefined;
  }
  return end.code === null
    ? `the engine was ended by ${end.signal ?? 'a signal'}${free}`
    : `the engine exited ${exitNamed(end.code)}${free}`;
}
