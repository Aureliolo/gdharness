import { rmSync } from 'node:fs';
import { spawnSyncHidden } from '../src/spawn.js';

const ATTEMPTS = 3;
const LIMIT_MS = 180_000;

let status = 1;
for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
  if (attempt > 1) {
    rmSync('node_modules', { recursive: true, force: true });
  }
  const run = spawnSyncHidden(process.execPath, ['install', '--frozen-lockfile'], {
    stdio: 'inherit',
    timeout: LIMIT_MS,
    killSignal: 'SIGKILL',
  });
  if (run.status === 0) {
    process.exit(0);
  }
  status = run.status ?? 1;
  const outcome =
    run.error && 'code' in run.error && run.error.code === 'ETIMEDOUT'
      ? `was still running after ${LIMIT_MS / 1000} seconds and was stopped`
      : `exited with ${run.status ?? run.signal}`;
  console.error(`bun install, attempt ${attempt} of ${ATTEMPTS}, ${outcome}.`);
}
process.exit(status);
