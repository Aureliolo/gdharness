/**
 * `bun audit --prod`, retried when the advisory service did not answer.
 *
 * An outage must never pass as a clean audit: it is retried, and if no answer comes the run still
 * fails and says which of the two it was.
 */

import { spawnSyncHidden } from '../src/spawn.js';

const ATTEMPTS = 4;

/**
 * Whether this failure is the service rather than the dependencies.
 *
 * A status code counts only on a line that also says `error`: a package at version 1.502.0 holds a
 * bare `502`, and reading that as an outage would wait out a genuine advisory.
 */
export function serviceDidNotAnswer(output: string): boolean {
  const status = /^.*\berror\b.*?[\s-]\b(?:408|429|5\d\d)\b.*$/im;
  const transport = /ECONNREFUSED|ECONNRESET|EAI_AGAIN|ETIMEDOUT|socket hang up|fetch failed|network error/i;
  return status.test(output) || transport.test(output);
}

type Attempt =
  | { ran: true; ok: boolean; output: string }
  /** The command itself never started, which is neither a finding nor an outage. */
  | { ran: false; why: string };

function auditOnce(): Attempt {
  const run = spawnSyncHidden('bun', ['audit', '--prod'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if (run.error !== undefined || run.status === null) {
    return { ran: false, why: run.error?.message ?? `killed by ${run.signal ?? 'an unknown signal'}` };
  }
  return { ran: true, ok: run.status === 0, output: `${run.stdout}${run.stderr}` };
}

async function main(): Promise<void> {
  let delayMs = 5000;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    const tried = auditOnce();
    if (!tried.ran) {
      console.error(`The audit could not be run: ${tried.why}`);
      process.exitCode = 1;
      return;
    }
    const { ok, output } = tried;
    process.stdout.write(output);
    if (ok) {
      return;
    }
    if (!serviceDidNotAnswer(output)) {
      console.error('\nThe audit reached the advisory service and it reported the above.');
      process.exitCode = 1;
      return;
    }
    if (attempt === ATTEMPTS) {
      console.error(
        `\nThe advisory service did not answer in ${ATTEMPTS} attempts, so nothing has been cleared.`,
      );
      process.exitCode = 1;
      return;
    }
    console.error(`\nThe advisory service did not answer; retrying in ${delayMs / 1000}s.`);
    await new Promise((wait) => {
      setTimeout(wait, delayMs);
    });
    delayMs *= 2;
  }
}

if (import.meta.main) {
  await main();
}
