/**
 * Runs a command and ends it, with everything it started, after its minutes. Exits 124 on the limit,
 * as `timeout` does. CI ends the run first, since a step the runner ends keeps no log on Windows. Not
 * a shell's `timeout`, which under Git Bash starts programs from the msys runtime and fails the tests.
 */
import { spawnHidden, spawnSyncHidden } from '../src/spawn.js';

const [minutes, command, ...args] = process.argv.slice(2);
const limitMs = Number(minutes) * 60_000;
if (!(limitMs > 0) || command === undefined) {
  console.error('Usage: bun scripts/run-limited.ts <minutes> <command> [args...]');
  process.exit(2);
}

const KILL_AFTER_MS = 30_000;
const child = spawnHidden(command, args, {
  stdio: 'inherit',
  detached: process.platform !== 'win32',
});
let limited = false;

function endTree(): void {
  if (child.pid === undefined) {
    return;
  }
  if (process.platform === 'win32') {
    spawnSyncHidden('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

const limit = setTimeout(() => {
  limited = true;
  console.error(`run-limited: ${command} still running after ${minutes} minutes, ending it`);
  if (process.platform === 'win32') {
    endTree();
  } else {
    try {
      process.kill(-(child.pid ?? 0), 'SIGTERM');
    } catch {
      // Already gone.
    }
    setTimeout(endTree, KILL_AFTER_MS);
  }
}, limitMs);

child.on('error', (error) => {
  clearTimeout(limit);
  console.error(`run-limited: ${command} did not start: ${error.message}`);
  process.exit(127);
});
child.on('exit', (code, signal) => {
  clearTimeout(limit);
  process.exit(limited ? 124 : (code ?? (signal === null ? 1 : 128)));
});
