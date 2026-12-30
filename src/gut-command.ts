import { EngineUsageError } from './errors.js';
import { isRecord } from './records.js';
import { ownLine } from './server-version.js';
import { testRunnerUnusable } from './setup.js';
import type { TestOptions } from './suite-options.js';

const TAKEN = new Set(['--gut', '--godot', '--deadline', '--tests', '--engine-arg']);

const DEADLINE_SECONDS = 600;

function gutOptionsRefusal(args: readonly string[]): string | null {
  const refused: string[] = [];
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] ?? '';
    if (arg === '--engine-arg') {
      at += 1;
    } else if (arg.startsWith('--') && !TAKEN.has(arg)) {
      refused.push(arg);
    }
  }
  return refused.length === 0
    ? null
    : `${refused.join(' and ')} ${refused.length === 1 ? 'applies' : 'apply'} to gdUnit4 suites only: GUT suites run in one engine, with no split over engines, no kept passes and no result file. Leave ${refused.length === 1 ? 'it' : 'them'} out: ${ownLine('test')} takes suites, --godot, --deadline, --tests and --engine-arg for GUT.`;
}

export async function runGutCommand(
  options: TestOptions,
  args: readonly string[],
  godotPath: string,
): Promise<number> {
  const refusal = testRunnerUnusable(options.projectPath, 'gut')?.reason ?? gutOptionsRefusal(args);
  if (refusal !== null) {
    throw new EngineUsageError(refusal);
  }
  // The server the call runs in takes these: this engine, and no other from a harness config.
  process.env['GODOT_PATH'] = godotPath;
  process.env['GDHARNESS_PROJECT'] = options.projectPath;
  // Ahead of the server's own handler, which would end an interrupted run with 0.
  process.once('SIGINT', () => process.exit(130));
  process.once('SIGTERM', () => process.exit(130));
  const { GodotServer } = await import('./server.js');
  const { handleRunTests } = await import('./server/test-run.js');
  const chosen = options.selected.length > 0 ? options.selected : options.roots;
  const answer = await handleRunTests(new GodotServer(), {
    projectPath: options.projectPath,
    runner: 'gut',
    timeoutMs: (options.deadlineSeconds ?? DEADLINE_SECONDS) * 1000,
    ...(chosen.length === 0 ? {} : { path: [...chosen] }),
    ...(options.engineArgs.length === 0 ? {} : { engineArgs: [...options.engineArgs] }),
  });
  const texts = answer.content.flatMap((part) => (part.type === 'text' ? [part.text] : []));
  const read = answered(texts.at(-1));
  if (read === null) {
    console.log(texts.join('\n'));
    return 1;
  }
  for (const line of gutLines(read)) {
    console.log(line);
  }
  return read['passed'] === true ? 0 : 1;
}

function answered(text: string | undefined): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text ?? '');
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((one) => isRecord(one)) : [];
}

function indented(text: unknown): string[] {
  return typeof text === 'string' ? text.split('\n').map((line) => `    ${line.trim()}`) : [];
}

function gutLines(answer: Record<string, unknown>): string[] {
  const failed = records(answer['failed']).flatMap((one) => {
    const line = /\bat line (\d+)/.exec(String(one['detail']))?.[1];
    const at = line === undefined ? String(one['path']) : `${String(one['path'])}:${line}`;
    return [`FAILED ${at} ${String(one['name'])}`, ...indented(one['detail'] ?? one['message'])];
  });
  const errors = [...records(answer['scriptErrors']), ...records(answer['uncaughtScriptErrors'])].map(
    (one) => `SCRIPT ERROR ${JSON.stringify(one)}`,
  );
  const listed = (key: string): string[] => {
    const value = answer[key];
    return Array.isArray(value) ? value.map((one) => `${key}: ${JSON.stringify(one)}`) : [];
  };
  const note = typeof answer['note'] === 'string' ? [answer['note']] : [];
  const tests = typeof answer['tests'] === 'number' ? String(answer['tests']) : '0';
  return [
    ...failed,
    ...errors,
    ...listed('testsNotRun'),
    ...listed('casesSkipped'),
    ...note,
    `GUT: ${String(answer['verdict'])} (${tests} tests)`,
  ];
}
