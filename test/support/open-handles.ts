import {
  descendantsIn,
  type ProcessTree,
  parseProcessTable,
  processTree,
} from '../../src/process-children.js';
import { runHidden } from '../../src/spawn.js';
import { fixtureNow } from './sweep.js';

interface PendingTimer {
  readonly kind: 'timeout' | 'interval';
  readonly delayMs: number;
  readonly during: string | null;
  readonly timer: NodeJS.Timeout;
}

interface TestWindow {
  readonly name: string;
  readonly began: number;
  ended: number | null;
}

export interface OpenHandle {
  readonly what: string;
  readonly during: string | null;
}

const pending = new Set<PendingTimer>();
const windows: TestWindow[] = [];
let tracking = false;

export function trackTimers(): void {
  if (tracking) {
    return;
  }
  tracking = true;
  const {
    setTimeout: setOnce,
    setInterval: setRepeatedly,
    clearTimeout: clearOnce,
    clearInterval: clearRepeated,
  } = globalThis;
  const entryOf = (timer: unknown): PendingTimer | undefined =>
    [...pending].find((entry) => entry.timer === timer);
  const forget = (timer: unknown): void => {
    const entry = entryOf(timer);
    if (entry !== undefined) {
      pending.delete(entry);
    }
  };
  Reflect.set(
    globalThis,
    'setTimeout',
    (callback: (...args: unknown[]) => void, delayMs?: number, ...args: unknown[]) => {
      const timer = setOnce(
        (...given: unknown[]) => {
          forget(timer);
          callback(...given);
        },
        delayMs,
        ...args,
      );
      pending.add({ kind: 'timeout', delayMs: delayMs ?? 1, during: fixtureNow(), timer });
      return timer;
    },
  );
  Reflect.set(
    globalThis,
    'setInterval',
    (callback: (...args: unknown[]) => void, delayMs?: number, ...args: unknown[]) => {
      const timer = setRepeatedly(callback, delayMs, ...args);
      pending.add({ kind: 'interval', delayMs: delayMs ?? 1, during: fixtureNow(), timer });
      return timer;
    },
  );
  Reflect.set(globalThis, 'clearTimeout', (timer?: NodeJS.Timeout) => {
    forget(timer);
    clearOnce(timer);
  });
  Reflect.set(globalThis, 'clearInterval', (timer?: NodeJS.Timeout) => {
    forget(timer);
    clearRepeated(timer);
  });
}

export function beginWindow(name: string): () => void {
  const window: TestWindow = { name, began: Date.now(), ended: null };
  windows.push(window);
  return () => {
    window.ended = Date.now();
  };
}

export function openTimers(): OpenHandle[] {
  return [...pending]
    .filter((entry) => entry.timer.hasRef())
    .map((entry) => ({
      what: `${entry.kind} of ${entry.delayMs}ms`,
      during: entry.during,
    }));
}

function testAt(startedAt: number | undefined): string | null {
  if (startedAt === undefined) {
    return null;
  }
  // A process dated a little before the test says it began is the test's own, since the clocks
  // behind the two readings differ by up to a second.
  const found = windows.findLast((window) => startedAt >= window.began - 1_000);
  return found?.name ?? null;
}

const LISTING_SKEW_MS = 1_000;

const SHARED_HELPER =
  /^powershell\.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand |gdharness-processes-[0-9a-f]{16}\.exe"?$/i;

async function posixTableWithStarts(): Promise<ProcessTree | undefined> {
  try {
    const { stdout } = await runHidden('ps', ['-e', '-o', 'pid=,ppid=,etime=,args='], {
      maxBuffer: 16 * 1024 * 1024,
    });
    const now = Date.now();
    const lines: string[] = [];
    for (const line of stdout.split('\n')) {
      const fields = /^\s*(\d+)\s+(\d+)\s+(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s+(.*)$/.exec(line);
      if (fields !== null) {
        const [, pid, parent, days, hours, minutes, seconds, command] = fields;
        const elapsed =
          ((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60 + Number(seconds);
        lines.push(`${pid} ${parent} ${now - elapsed * 1000} ${command}`);
      }
    }
    return parseProcessTable(lines.join('\n'), true);
  } catch {
    return undefined;
  }
}

export async function openChildren(): Promise<OpenHandle[]> {
  const asked = Date.now();
  const tree = process.platform === 'win32' ? await processTree() : await posixTableWithStarts();
  if (tree === undefined) {
    return [];
  }
  return descendantsIn(tree, process.pid)
    .filter((pid) => (tree.get(pid)?.startedAt ?? 0) < asked - LISTING_SKEW_MS)
    .filter((pid) => !SHARED_HELPER.test(tree.get(pid)?.command ?? ''))
    .map((pid) => {
      const listed = tree.get(pid);
      return {
        what: `process ${pid} ${(listed?.command ?? '').slice(0, 160)}`,
        during: testAt(listed?.startedAt),
      };
    });
}

export function describeOpenHandles(handles: readonly OpenHandle[]): string[] {
  return handles.map((handle) => `  ${handle.what} (${handle.during ?? 'no test'})`);
}

export function testsThatLeftTimers(timers: readonly OpenHandle[]): string[] {
  return [...new Set(timers.map((timer) => timer.during ?? 'the end of the run'))];
}
