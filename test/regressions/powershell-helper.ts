import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { alive } from '../../src/alive.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { isRecord } from '../support/json-rpc.js';
import { delay } from '../support/regression/waiting.js';
import { WINDOWS_ASK_STAND_IN } from '../support/windows-ask-stand-in.js';

export async function testThePowerShellHelperGoesWithItsProcess(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('PowerShell helper regression skipped (only Windows asks PowerShell)');
    return;
  }
  // The built module, since Node cannot follow the source's `.js` imports.
  const helperModule = pathToFileURL(resolve('build', 'windows-ask.js')).href;
  const asking = `import(${JSON.stringify(helperModule)}).then(async ({ askWindows }) => { const [pid] = await Promise.all([askWindows("$PID", 60000), askWindows("$PID", 60000)]); console.log("helper " + pid.trim()); if (process.argv.includes("stay")) setInterval(() => {}, 1000); })`;
  for (const [runtime, command] of [
    ['bun', process.execPath],
    ['node', 'node'],
  ] as const) {
    const helperOf = (child: ChildProcess): Promise<number> =>
      new Promise((resolvePid, reject) => {
        let said = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          said += String(chunk);
          const found = /helper (\d+)/.exec(said);
          if (found?.[1] !== undefined) {
            resolvePid(Number(found[1]));
          }
        });
        child.once('exit', () => {
          reject(new Error(`${runtime} exited before naming its helper: ${said}`));
        });
      });
    const goneWithin = async (pid: number, ms: number): Promise<boolean> => {
      for (let waited = 0; waited < ms && alive(pid); waited += 100) {
        await delay(100);
      }
      return !alive(pid);
    };

    const killed = spawnHidden(command, ['-e', asking, 'stay'], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const killedHelper = await helperOf(killed);
    assert.ok(alive(killedHelper), `${runtime}: the helper is running while its process is`);
    killed.kill();
    assert.ok(
      await goneWithin(killedHelper, 10_000),
      `${runtime}: the helper ${killedHelper} goes when its process is killed`,
    );

    const idle = spawnHidden(command, ['-e', asking], { stdio: ['ignore', 'pipe', 'inherit'] });
    const idleHelper = await helperOf(idle);
    const exited = await Promise.race([
      new Promise<boolean>((resolveExit) => {
        idle.once('exit', () => {
          resolveExit(true);
        });
      }),
      delay(15_000).then(() => false),
    ]);
    if (!exited) {
      idle.kill();
    }
    assert.ok(exited, `${runtime}: a process with nothing left to do exits although its helper is up`);
    assert.ok(await goneWithin(idleHelper, 10_000), `${runtime}: and the helper ${idleHelper} goes with it`);
  }
}

export function testWindowsAskKeepsEachHelpersAnswersApartAndDoesNotChargeAStart(): void {
  const run = spawnSyncHidden(process.execPath, [WINDOWS_ASK_STAND_IN], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(run.status, 0, `the stand-in run ends cleanly: ${run.stderr}`);
  const parsed: unknown = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '{}');
  assert.ok(isRecord(parsed), `the stand-in run printed its result: ${run.stdout}`);
  const out = parsed;
  assert.equal(out['warm'], 'answered warm', 'the first helper answers its first question');
  assert.equal(
    out['tailFirstEnded'],
    true,
    'a question that outlasts its budget ends a helper that has answered',
  );
  assert.equal(out['tailSecondStarted'], true, 'and the question behind it gets a new helper');
  assert.equal(out['tailFirst'], 'PowerShell did not answer within 100ms');
  assert.equal(
    out['tailSecond'],
    'answered right',
    "the ended helper's unfinished answer does not swallow the new helper's",
  );
  assert.deepEqual(
    out['slowStart'],
    ['PowerShell did not answer within 300ms', ...Array.from({ length: 4 }, () => 'answered ready')],
    'a helper still starting answers the questions after the one that outlasted its budget',
  );
  assert.equal(out['slowStartHelpers'], 1, 'and is not ended and replaced for them');
  assert.equal(out['quiet'], 'PowerShell did not answer within 100ms');
  assert.equal(out['quietEnded'], true, 'a helper that has answered and then goes quiet is still ended');
  assert.equal(out['quietNext'], 'answered back', 'and replaced');
  assert.equal(out['quietHelpers'], 2);
  assert.equal(out['idleKeptBetween'], true, 'a helper is kept while questions keep coming');
  assert.equal(out['idleEnded'], true, 'and ended once it has had nothing to answer for a while');
  assert.equal(out['idleNext'], 'answered three', 'the next question is still answered');
  assert.equal(out['idleHelpers'], 2, 'by a new helper');
}
