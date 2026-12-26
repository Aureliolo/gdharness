import type { EngineRun } from '../../../src/engine-run.js';
import { GameLog } from '../../../src/game-log.js';

export function anImportRun(
  printed: string,
  exitCode: number | null = 0,
  failure: string | null = null,
): EngineRun {
  const log = new GameLog();
  log.append('stderr', printed);
  log.finish();
  return { log, exitCode, exitSignal: null, failure };
}
