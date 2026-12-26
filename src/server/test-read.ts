import { existsSync, readdirSync, readFileSync, rmdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { readExpected } from '../declared-errors.js';
import { errorMessage } from '../errors.js';
import { parseJUnit, type TestReport } from '../junit.js';
import { type LogRead, readEngineLog } from '../run-read.js';
import { discard } from '../scratch.js';
import type { GodotServer } from '../server.js';
import { testJudged, withoutPassedLog } from './test-answer.js';
import type { TestRan } from './test-stages.js';

export async function testRead(server: GodotServer, ran: TestRan): Promise<ToolResponse> {
  const { project, began, rebuiltAt, importedAt, tally, stopped, ours, userData, engineLog, expectedFile } =
    ran;
  const endedAt = Date.now();
  const tookMs = endedAt - began;
  const declaredErrors = readExpected(expectedFile);
  const notCompiled = stopped.for ?? tally.notCompiled;

  const reportsDir = join(project.value.path, '.godot', ...ours.split('/'));
  let report: TestReport | null = null;
  let reportProblem: string | null = null;
  let casePrinted: LogRead;
  try {
    try {
      const written =
        existsSync(reportsDir) && notCompiled === null
          ? readdirSync(reportsDir)
              .filter((name) => name.startsWith('report_'))
              .toSorted((a, b) => Number(a.slice('report_'.length)) - Number(b.slice('report_'.length)))
          : [];
      const newest = written.at(-1);
      if (newest !== undefined) {
        report = parseJUnit(readFileSync(join(reportsDir, newest, 'results.xml'), 'utf8'));
      }
    } catch (error) {
      reportProblem = errorMessage(error);
    }
    casePrinted = readEngineLog(
      engineLog,
      tally.nested,
      declaredErrors,
      undefined,
      report === null ? undefined : [report],
    );
  } finally {
    discard(reportsDir);
    try {
      rmdirSync(dirname(reportsDir));
    } catch {
      // Not this run's to take.
    }
  }

  const { started } = casePrinted;
  const tookMsBy = {
    classes: rebuiltAt - began,
    import: importedAt - rebuiltAt,
    engine: endedAt - importedAt,
    ...(started === null
      ? {}
      : {
          engineStart: Math.round(started.seconds * 1000),
          engineCompile: Math.round(started.compiledSeconds * 1000),
        }),
  };

  const answered = await testJudged(server, {
    ...ran,
    tookMs,
    tookMsBy,
    casePrinted,
    notCompiled,
    report,
    reportProblem,
  });
  return withoutPassedLog(answered, userData, engineLog);
}
