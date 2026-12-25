import type { LogEntry } from '../game-log.js';
import type { TestReport } from '../junit.js';
import { type RepeatedError, ScriptErrorRepeats } from '../test-tally.js';

const STALLED_AFTER_MS = 30_000;

export function finishedBeforeTheEnd(finished: number, failing: number, running: string | null): string {
  if (finished === 0 && running === null) {
    return '';
  }
  const got = suitesFinishedSaid(finished, failing);
  const listed = suitesListedSaid(finished, failing);
  return ` Before it ended, ${got}${running === null ? '' : `${finished === 0 ? ' and' : ', and'} ${running} was running`}${listed}.`;
}

function suitesFinishedSaid(finished: number, failing: number): string {
  return finished === 0
    ? 'no suite had finished'
    : `${finished === 1 ? 'one suite' : `${finished} suites`} finished${failing === 0 ? '' : finished === 1 ? ', with failures' : `, ${failing} of them with failures`}`;
}

function suitesListedSaid(finished: number, failing: number): string {
  return finished === 0
    ? ''
    : `. ${finished === 1 ? 'It is' : 'They are'} under suitesFinished${failing === 0 ? '' : ', with the failing cases under suitesFailing'}, so a run of the rest need not repeat ${finished === 1 ? 'it' : 'them'}`;
}

const LOOPING_AFTER = 100;

export function repeatingScriptError(
  entries: readonly LogEntry[] | ScriptErrorRepeats,
  byScript: (entry: LogEntry) => boolean = () => false,
): RepeatedError | null {
  let repeats: ScriptErrorRepeats;
  if (entries instanceof ScriptErrorRepeats) {
    repeats = entries;
  } else {
    repeats = new ScriptErrorRepeats();
    for (const entry of entries) {
      repeats.take(entry, byScript(entry));
    }
  }
  const repeated = repeats.result();
  return repeated !== null && repeated.times >= LOOPING_AFTER
    ? { ...repeated, where: repeated.where?.replace(/^at: /, '') ?? null }
    : null;
}

// gdUnit4 exits 100 alike for a failed assertion and a case a script error ended.
export function failedVerdict(
  report: Pick<TestReport, 'failures' | 'errors' | 'hookFailures' | 'hookErrors'> | null,
): string {
  if (report === null) {
    return 'failures';
  }
  const parts = [
    report.failures > 0 ? 'failures' : undefined,
    report.errors > 0 ? 'errors' : undefined,
    report.hookFailures + report.hookErrors > 0 ? 'failed hooks' : undefined,
  ].filter((part) => part !== undefined);
  const last = parts.pop();
  return last === undefined ? 'failures' : parts.length === 0 ? last : `${parts.join(', ')} and ${last}`;
}

export function timedOutVerdict(
  timeoutMs: number,
  silentForMs: number,
  repeating: RepeatedError | null = null,
  printedAnything = true,
): { verdict: string; hung: boolean } {
  const quiet = Math.round(silentForMs);
  if (repeating !== null) {
    return {
      verdict: `timed out after ${timeoutMs} ms repeating one script error, printed ${repeating.times} times: ${repeating.text}${repeating.where === null ? '' : ` (${repeating.where})`}. A line that fails on every pass of a loop does this, and a longer timeoutMs would not end it`,
      hung: false,
    };
  }
  if (!printedAnything && timeoutMs < STALLED_AFTER_MS) {
    return {
      verdict: `timed out after ${timeoutMs} ms before the engine printed anything, so it may still have been starting: timeoutMs counts milliseconds, and the default is ${TEST_TIMEOUT_MS}`,
      hung: false,
    };
  }
  return quiet >= Math.min(STALLED_AFTER_MS, timeoutMs / 2)
    ? {
        verdict: `hung: killed after ${timeoutMs} ms, having printed nothing for the last ${quiet} ms`,
        hung: true,
      }
    : {
        verdict: `timed out after ${timeoutMs} ms while still running: it last printed ${quiet} ms before it was killed, so pass a longer timeoutMs or a narrower path`,
        hung: false,
      };
}

export const TEST_TIMEOUT_MS = 600_000;
