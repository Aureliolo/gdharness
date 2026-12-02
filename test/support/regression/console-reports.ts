import { CONTROL_SEQUENCE, caseLineOf } from '../../../src/game-log.js';
import type { TestReport } from '../../../src/junit.js';
import { parseJUnit } from '../../../src/junit.js';
import { readRun as readRunOf, secondsOf } from '../../../src/suite-judge.js';

/** A suite as the console shows it, its cases already as report elements. */
interface ConsoleSuite {
  readonly path: string;
  readonly cases: string[];
  failed: number;
  hook: boolean;
  closed: boolean;
  time: number;
}

const xmlText = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

/** A case's report element: passed, or failed, or skipped with [param reason]. */
function caseElement(
  suite: string,
  printed: { readonly name: string; readonly verdict: string; readonly time: string },
  reason?: string,
): string {
  const head = `<testcase name="${xmlText(printed.name)}" time="${String(secondsOf(printed.time))}">`;
  if (reason !== undefined) {
    return `${head}<skipped message="SKIPPED: ${suite}:1"><![CDATA[\nThis test is skipped!\n  Reason: '${reason}'\n]]></skipped></testcase>`;
  }
  if (/^(?:FAILED|ERROR|ABORTED)/.test(printed.verdict)) {
    return `${head}<failure message="FAILED: ${suite}:1" type="FAILURE"><![CDATA[Failed]]></failure></testcase>`;
  }
  return `${head}</testcase>`;
}

/** The console's lines read into suites, the skip a case's reason lines say it is included. */
class ConsoleReport {
  readonly suites: ConsoleSuite[] = [];
  private skipping = false;
  private gathering: string[] | null = null;
  private last: { name: string; verdict: string; time: string } | null = null;

  take(line: string): void {
    const opened = /^Run Test Suite: (\S+)/.exec(line);
    if (opened) {
      this.suites.push({
        path: opened[1] ?? '',
        cases: [],
        failed: 0,
        hook: false,
        closed: false,
        time: 0.04,
      });
      this.last = null;
      return;
    }
    const current = this.suites.at(-1);
    if (current === undefined) {
      return;
    }
    if (!this.takeStatistics(current, line)) {
      this.takeCase(current, line);
    }
  }

  private takeStatistics(current: ConsoleSuite, line: string): boolean {
    const stats = /^Statistics: .*\| (PASSED|FAILED|ERROR)\b(.*)$/.exec(line);
    if (!stats) {
      return false;
    }
    current.closed = true;
    current.time = secondsOf(stats[2] ?? '');
    current.hook = stats[1] !== 'PASSED' && current.failed === 0;
    return true;
  }

  private takeCase(current: ConsoleSuite, line: string): void {
    const printed = caseLineOf(line);
    if (printed !== null && printed.verdict !== 'STARTED') {
      this.skipping = false;
      this.last = printed;
      current.failed += /^(?:FAILED|ERROR|ABORTED)/.test(printed.verdict) ? 1 : 0;
      current.cases.push(
        caseElement(current.path, printed, printed.verdict.startsWith('SKIPPED') ? '' : undefined),
      );
      return;
    }
    if (/^\s*This test is skipped!/.test(line)) {
      this.skipping = true;
    }
    this.takeReason(current, line);
  }

  private takeReason(current: ConsoleSuite, line: string): void {
    if (this.gathering !== null) {
      if (line === "'") {
        this.skipLast(current, this.gathering.join('\n').replace(/^\n/, ''));
        this.gathering = null;
      } else {
        this.gathering.push(line);
      }
      return;
    }
    if (!this.skipping) {
      return;
    }
    if (/^\s*Reason: '$/.test(line)) {
      this.gathering = [];
      return;
    }
    const said = /^\s*Reason: '(.*)'?$/.exec(line);
    if (said) {
      this.skipLast(current, (said[1] ?? '').replace(/'$/, ''));
    }
  }

  private skipLast(current: ConsoleSuite, reason: string): void {
    if (this.last !== null && current.cases.length > 0) {
      current.cases[current.cases.length - 1] = caseElement(current.path, this.last, reason);
    }
    this.skipping = false;
  }
}

/**
 * The report a run of [param console] would have written, as far as the console shows it: a case per
 * verdict line, a suite closed by its statistics line, and a skip's reason from the lines after it.
 * No statistics line anywhere is a run that wrote no report.
 */
export function reportsFromConsole(console: string): TestReport[] | undefined {
  const read = new ConsoleReport();
  for (const source of console.split(/\r?\n/)) {
    read.take(source.replaceAll(CONTROL_SEQUENCE, ''));
  }
  const closed = read.suites.filter((one) => one.closed);
  if (closed.length === 0) {
    return undefined;
  }
  const element = (one: ConsoleSuite): string => {
    const inside = one.path.replace(/^res:\/\//, '');
    const folder = inside.includes('/') ? inside.replace(/\/[^/]*$/, '') : '';
    const name = one.path.replace(/^.*\//, '').replace(/\.gd$/, '');
    const failures = String(one.failed + (one.hook ? 1 : 0));
    return `<testsuite name="${xmlText(name)}" package="${xmlText(folder)}" tests="${String(one.cases.length)}" failures="${failures}" errors="0" time="${String(one.time)}">${one.cases.join('')}</testsuite>`;
  };
  return [parseJUnit(`<testsuites>${closed.map(element).join('')}</testsuites>`)];
}

/** {@link readRunOf} over the report [param console] implies, unless one is handed. */
export function readRun(console: string, reports?: readonly TestReport[]): ReturnType<typeof readRunOf> {
  return readRunOf(console, reports ?? reportsFromConsole(console));
}

export const S_TEST = 'res://tests/s_test.gd';

/** One case line as gdUnit4's console prints it, coloured the way it colours the path. */
export function caseLine(suite: string, name: string, verdict: string, time = ''): string {
  return `  \u001b[38;2;250;235;215m${suite}\u001b[0m\u001b[38;2;128;128;128m > \u001b[0m${name}\u001b[38;2;34;139;34m ${verdict}\u001b[0m${time === '' ? '' : `\u001b[38;2;100;149;237m ${time}\u001b[0m`}`;
}

/** A whole run's console around [param body], one suite's lines, closed with the given verdict. */
export function cannedRun(body: readonly string[], verdict = 'PASSED', executed = 4): string {
  return [
    'Godot Engine v4.7.2.stable.official - https://godotengine.org',
    `\u001b[38;2;0;206;209mRun Test Suite: \u001b[0m\u001b[38;2;250;235;215m${S_TEST}\u001b[0m`,
    ...body,
    `\u001b[38;2;30;144;255mStatistics:\u001b[0m 4 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | ${verdict} 1min 2s 30ms`,
    '',
    'Overall Summary: 4 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans |',
    'Executed test suites: (1/1)',
    `Executed test cases : (${String(executed)}/${String(executed)})`,
    'Total execution time: 1min 2s 30ms',
    ' Exit code: 0',
  ].join('\r\n');
}
