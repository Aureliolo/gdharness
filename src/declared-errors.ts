import { readFileSync } from 'node:fs';
import { isRecord, isStringList } from './records.js';
import { funcOf, named, type PrintedError, type RunPrinted } from './run-printed.js';

type Declared = Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;

export interface Expected {
  readonly errors: Declared;
  readonly warnings: Declared;
}

export function readExpected(file: string): Expected {
  const entriesOf = (value: unknown): [string, unknown][] => Object.entries(isRecord(value) ? value : {});
  const lists = (value: unknown): Readonly<Record<string, readonly string[]>> =>
    Object.fromEntries(
      entriesOf(value).flatMap(([name, listed]): [string, string[]][] =>
        isStringList(listed) ? [[name, listed]] : [],
      ),
    );
  const declared = (value: unknown): Declared =>
    Object.fromEntries(entriesOf(value).map(([suite, byFunction]) => [suite, lists(byFunction)]));
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const read: Record<string, unknown> = isRecord(parsed) ? parsed : {};
    return { errors: declared(read['errors']), warnings: declared(read['warnings']) };
  } catch {
    return { errors: {}, warnings: {} };
  }
}

export function declaringAdvice(during: string, warning = false): string {
  return `If the suite prints it on purpose, list its text under "${funcOf(during)}" in the suite's ${warning ? 'GDHARNESS_EXPECTED_WARNINGS' : 'GDHARNESS_EXPECTED_ERRORS'}`;
}

export function failedOnPushErrors(printed: Pick<RunPrinted, 'suites' | 'errors'>): string[] {
  const failed = new Set<string>();
  for (const suite of printed.suites.values()) {
    for (const ran of suite.cases) {
      if (ran.verdict === 'FAILED') {
        failed.add(`${suite.path} > ${ran.name}`);
      }
    }
  }
  return [
    ...new Set(
      printed.errors
        .filter((error) => error.script !== true && error.suite !== null && error.during !== null)
        .map((error) => `${error.suite ?? ''} > ${error.during ?? ''}`)
        .filter((ran) => failed.has(ran)),
    ),
  ];
}

export function pushErrorsFailedSentence(cases: readonly string[]): string | undefined {
  if (cases.length === 0) {
    return undefined;
  }
  return (
    "The project turns on gdUnit4's report/godot/push_error, so gdUnit4 fails a case on every error " +
    `and warning the engine prints while it runs, declared or not, which failed ` +
    `${cases.length === 1 ? 'this case' : 'these cases'}: ${named(cases)}. A case that prints one on purpose ` +
    'does it inside assert_error(...).is_push_error(...) or is_push_warning(...), which gdUnit4 passes, ' +
    'and declares it for gdharness all the same.'
  );
}

interface MissingError {
  readonly suite: string;
  readonly during: string;
  readonly text: string;
  readonly warning: boolean;
}

export function unexpectedErrors(
  printed: Pick<RunPrinted, 'suites' | 'errors'>,
  expected: Expected,
  paths: readonly string[],
): ErrorsJudged {
  const judged = new Set(paths.filter((path) => printed.suites.has(path)));
  const declared = new DeclaredErrors(expected, judged);
  return {
    printed: printed.errors.filter((error) => !declared.settles(error)),
    neverPrinted: declared.neverPrinted(printed.suites, judged),
  };
}

export interface ErrorsJudged {
  readonly printed: PrintedError[];
  readonly neverPrinted: MissingError[];
}

function owedKey(path: string, during: string, warning: boolean): string {
  return `${path}\n${during}\n${String(warning)}`;
}

function declaredTexts(expected: Expected, path: string, during: string, warning: boolean): string[] {
  const texts: unknown = (warning ? expected.warnings : expected.errors)[path]?.[funcOf(during)];
  return Array.isArray(texts) ? texts.map(String) : [];
}

export class DeclaredErrors {
  private readonly owed = new Map<string, string[]>();
  private readonly anyCase = new Map<string, ReadonlySet<string>>();
  private readonly expected: Expected;
  private readonly judged: ReadonlySet<string> | null;

  constructor(expected: Expected, judged: ReadonlySet<string> | null) {
    this.expected = expected;
    this.judged = judged;
  }

  settles(error: Pick<PrintedError, 'suite' | 'during' | 'warning' | 'text'>): boolean {
    const { suite, during, warning, text } = error;
    if (suite === null || during === null || (this.judged !== null && !this.judged.has(suite))) {
      return false;
    }
    const key = owedKey(suite, during, warning);
    let texts = this.owed.get(key);
    if (texts === undefined) {
      texts = declaredTexts(this.expected, suite, during, warning);
      this.owed.set(key, texts);
    }
    const index = texts.indexOf(text);
    if (index < 0) {
      return false;
    }
    texts.splice(index, 1);
    return true;
  }

  mayDeclare(path: string, warning: boolean, text: string): boolean {
    const key = `${path}\n${String(warning)}`;
    let texts = this.anyCase.get(key);
    if (texts === undefined) {
      const declared = (warning ? this.expected.warnings : this.expected.errors)[path] ?? {};
      texts = new Set(
        Object.values(declared).flatMap((one: unknown) => (Array.isArray(one) ? one.map(String) : [])),
      );
      this.anyCase.set(key, texts);
    }
    return texts.has(text);
  }

  neverPrinted(suites: RunPrinted['suites'], paths: Iterable<string>): MissingError[] {
    const missing: MissingError[] = [];
    for (const path of new Set(paths)) {
      const suite = suites.get(path);
      if (suite === undefined) {
        continue;
      }
      const ranHooks = suite.closed === null ? ['before'] : ['before', 'after'];
      const finished = new Set([...ranHooks, ...suite.cases.map((ran) => ran.name)]);
      for (const warning of [false, true]) {
        for (const during of finished) {
          const texts =
            this.owed.get(owedKey(path, during, warning)) ??
            declaredTexts(this.expected, path, during, warning);
          missing.push(...texts.map((text) => ({ suite: path, during, text, warning })));
        }
      }
    }
    return missing;
  }
}
