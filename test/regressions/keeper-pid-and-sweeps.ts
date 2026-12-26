import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { alive } from '../../src/alive.js';
import { readLaunched } from '../../src/outside.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { get } from '../support/json.js';
import { sweepAKeeperCase } from '../support/regression/waiting.js';

export async function testAKeeperCaseThatFailsLeavesNoRunFolder(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-left-running-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-left-running-rt-'));
  const launcher = join(project, 'launch.mjs');
  const answer = join(project, 'answer.json');
  const spec = {
    command: process.execPath,
    args: ['-e', 'setInterval(() => undefined, 1000)', '--', project],
    run: { transcript: join(project, 'run.log'), startedAt: Date.now(), projectPath: project },
  };
  try {
    writeFileSync(
      launcher,
      [
        `import { writeFileSync } from 'node:fs';`,
        `import { launchOutsideTheTree } from ${JSON.stringify(pathToFileURL(resolve('build', 'outside.js')).href)};`,
        `const launched = await launchOutsideTheTree(${JSON.stringify(spec)}, process.execPath, ${JSON.stringify(resolve('build', 'keeper.js'))});`,
        `writeFileSync(${JSON.stringify(answer)}, JSON.stringify(launched));`,
      ].join('\n'),
    );
    const ran = spawnSyncHidden(process.execPath, [launcher], {
      encoding: 'utf8',
      env: { ...process.env, GDHARNESS_RUNTIME_DIR: runtime },
      timeout: 90_000,
    });
    const launched: unknown = existsSync(answer) ? JSON.parse(readFileSync(answer, 'utf8')) : null;
    assert.equal(typeof get(launched, 'pid'), 'number', `the game starts: ${ran.stdout}${ran.stderr}`);
    assert.ok(alive(Number(get(launched, 'pid'))), 'and is left running, as a failed case leaves it');
  } finally {
    await sweepAKeeperCase(project, runtime);
  }
  assert.equal(
    existsSync(runtime),
    false,
    'the run folder is gone, the keeper having written its note first',
  );
}

export function testALauncherAnswersWithTheKeepersPidToo(): void {
  assert.deepEqual(readLaunched('pid 12 keeper 99\n'), { pid: 12, keeperPid: 99 });
  assert.deepEqual(readLaunched('pid 12\n'), { pid: 12 });
}
