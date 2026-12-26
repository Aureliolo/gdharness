import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { listingFailure } from '../../src/process-children.js';
import { runHidden } from '../../src/spawn.js';
import { askWindows } from '../../src/windows-ask.js';

export async function testAListingFailureSaysWhichFailureItWas(): Promise<void> {
  const run = runHidden;
  const failureOf = async (args: string[], timeout: number): Promise<unknown> => {
    try {
      await run(process.execPath, args, { timeout });
    } catch (error) {
      return error;
    }
    throw new Error(`the child should have failed: ${args.join(' ')}`);
  };
  const executable = basename(process.execPath);
  const killed = listingFailure(await failureOf(['-e', 'setTimeout(() => {}, 10000)'], 200));
  assert.match(
    killed,
    new RegExp(`^${executable.replace('.', '\\.')} was killed after the \\d+ms budget`),
    `a listing killed at its budget names what was asked and says so: ${killed}`,
  );
  const refused = listingFailure(
    await failureOf(['-e', 'console.error("the query was refused"); process.exit(3)'], 10_000),
  );
  assert.match(
    refused,
    /exited with 3, and stderr held: the query was refused$/,
    `one that failed says how: ${refused}`,
  );
  assert.doesNotMatch(refused, /killed/, `and is not called a timeout: ${refused}`);

  if (process.platform === 'win32') {
    const outOfTime = await askWindows('Start-Sleep -Seconds 5', 300).catch((error: unknown) => error);
    assert.equal(
      listingFailure(outOfTime),
      'PowerShell did not answer within 300ms',
      `a question that outlasts its budget says so: ${String(outOfTime)}`,
    );
    const turnedDown = await askWindows('throw "not this one"', 15_000).catch((error: unknown) => error);
    assert.equal(
      listingFailure(turnedDown),
      'PowerShell refused the question: not this one',
      `one PowerShell refuses says what it said: ${String(turnedDown)}`,
    );
    assert.equal((await askWindows('"still here"', 15_000)).trim(), 'still here');

    const [slow, quick] = await Promise.allSettled([
      askWindows('Start-Sleep -Milliseconds 1500; "slow"', 15_000),
      askWindows('"quick"', 1_000),
    ]);
    assert.deepEqual(
      [slow, quick].map((one) => (one.status === 'fulfilled' ? one.value.trim() : String(one.reason))),
      ['slow', 'quick'],
      'each question has its budget from when it is sent',
    );
  }
}
