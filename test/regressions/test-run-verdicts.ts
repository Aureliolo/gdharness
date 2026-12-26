import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { failedVerdict } from '../../src/server/test-endings.js';
import { notRunNote } from '../../src/server/test-report-answer.js';
import { asArray, get } from '../support/json.js';
import { textOf } from '../support/json-rpc.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testATestRunWithNothingToRunNamesTheRunnerToo(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-no-runner-'));
  writeFileSync(join(project, 'project.godot'), '; Engine configuration file.\nconfig_version=5\n');
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(await reservePort()) } });
  try {
    await server.initialize('regression-test');
    const answer = await server.request('tools/call', {
      name: 'project_test',
      arguments: { projectPath: project },
    });
    const said = textOf(answer) ?? '';
    assert.match(
      said,
      /^No tests ran: nothing at res:\/\/tests and res:\/\/test, and gdUnit4 is not installed in this project: no addons\/gdUnit4\/plugin\.cfg\..* Install gdUnit4 under addons\/gdUnit4, from https:\/\/github\.com\/godot-gdunit-labs\/gdUnit4\./,
      said,
    );
    const content = get(answer, 'result', 'content');
    const json: unknown = JSON.parse(String(get(asArray(content, 'content')[1], 'text')));
    assert.deepEqual(
      [get(json, 'passed'), get(json, 'tests'), get(json, 'gdUnit4Installed')],
      [false, 0, false],
      JSON.stringify(json),
    );

    mkdirSync(join(project, 'addons', 'gdUnit4', 'bin'), { recursive: true });
    writeFileSync(
      join(project, 'addons', 'gdUnit4', 'plugin.cfg'),
      '[plugin]\nname="gdUnit4"\nversion="5.1.0"\n',
    );
    writeFileSync(join(project, 'addons', 'gdUnit4', 'bin', 'GdUnitCmdTool.gd'), 'extends SceneTree\n');
    const older =
      /gdUnit4 in this project is older than 6\.0, which the shipped runner needs: no addons\/gdUnit4\/src\/core\/runners\/GdUnitTestCIRunner\.gd\./;
    const nothingAndOld = await server.request('tools/call', {
      name: 'project_test',
      arguments: { projectPath: project },
    });
    const saidOld = textOf(nothingAndOld) ?? '';
    assert.match(saidOld, /^No tests ran: nothing at res:\/\/tests and res:\/\/test, and /, saidOld);
    assert.match(saidOld, older, saidOld);
    const oldJson: unknown = JSON.parse(
      String(get(asArray(get(nothingAndOld, 'result', 'content'), 'content')[1], 'text')),
    );
    assert.equal(
      get(oldJson, 'gdUnit4Installed'),
      undefined,
      `installed, though too old: ${JSON.stringify(oldJson)}`,
    );

    mkdirSync(join(project, 'test'));
    writeFileSync(join(project, 'test', 'a_test.gd'), 'extends GdUnitTestSuite\n');
    const old = await server.request('tools/call', {
      name: 'project_test',
      arguments: { projectPath: project },
    });
    const refused = textOf(old) ?? '';
    assert.match(refused, older, refused);
    assert.match(refused, /Update gdUnit4 under addons\/gdUnit4/, refused);
  } finally {
    await server.stop();
    sweep(project);
  }
}

export async function testASuiteFilesOnlyServerRefusesADirectory(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-files-only-'));
  writeFileSync(join(project, 'project.godot'), '; Engine configuration file.\nconfig_version=5\n');
  const suite = 'extends GdUnitTestSuite\n\n\nfunc test_one() -> void:\n\tpass\n';
  mkdirSync(join(project, 'tests', 'unit'), { recursive: true });
  writeFileSync(join(project, 'tests', 'a_test.gd'), suite);
  writeFileSync(join(project, 'tests', 'unit', 'b_test.gd'), suite);
  writeFileSync(
    join(project, 'tests', 'helper.gd'),
    'extends RefCounted\n\n\nfunc one() -> int:\n\treturn 1\n',
  );
  mkdirSync(join(project, 'tools'));
  writeFileSync(join(project, 'tools', 'helper.gd'), 'extends RefCounted\n');
  mkdirSync(join(project, 'many'));
  for (let index = 10; index < 32; index += 1) {
    writeFileSync(join(project, 'many', `s${index}_test.gd`), suite);
  }
  const filesOnly = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(await reservePort()), GDHARNESS_SUITE_FILES_ONLY: '1' },
  });
  const plain = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(await reservePort()) } });
  try {
    await filesOnly.initialize('regression-test');
    await plain.initialize('regression-test');
    const said = async (server: ServerProcess, path?: unknown): Promise<string> =>
      textOf(
        await server.request('tools/call', {
          name: 'project_test',
          arguments: { projectPath: project, ...(path === undefined ? {} : { path }) },
        }),
      ) ?? '';
    const refusal =
      /^Refused a run of res:\/\/tests: GDHARNESS_SUITE_FILES_ONLY is set, so only named suite files run\. Name one of the suite files there: res:\/\/tests\/a_test\.gd, res:\/\/tests\/unit\/b_test\.gd\.$/;
    const many = Array.from({ length: 20 }, (_, at) => `res://many/s${at + 10}_test.gd`).join(', ');
    for (const [path, expected] of [
      [
        'res://tools',
        'Refused a run of res://tools: GDHARNESS_SUITE_FILES_ONLY is set, so only named suite files run. It holds no suite file.',
      ],
      [
        ['res://tools', 'res://many'],
        `Refused a run of res://tools and res://many: GDHARNESS_SUITE_FILES_ONLY is set, so only named suite files run. Name one of the suite files there: ${many} and 2 more.`,
      ],
    ] as const) {
      assert.equal(await said(filesOnly, path), expected);
    }
    const noRunner = /^gdUnit4 is not installed in this project/;
    for (const path of [undefined, 'res://tests', 'tests/', ['res://tests/a_test.gd', 'res://tests']]) {
      const refused = await said(filesOnly, path);
      assert.match(refused, refusal, `${JSON.stringify(path)}: ${refused}`);
      const ran = await said(plain, path);
      assert.match(ran, noRunner, `unset, ${JSON.stringify(path)}: ${ran}`);
    }
    for (const path of ['res://tests/a_test.gd', 'res://tests/a_test.gd:test_one']) {
      const answer = await said(filesOnly, path);
      assert.match(answer, noRunner, `${path}: ${answer}`);
    }
  } finally {
    await filesOnly.stop();
    await plain.stop();
    sweep(project);
  }
}

export function testNotRunIsPutDownToFailFastOnlyWhenSet(): void {
  assert.equal(notRunNote(0, true), undefined);
  assert.match(
    notRunNote(3, true) ?? '',
    /stopped at the first failure.*3 cases never ran.*Leave failFast out/,
  );
  const without = notRunNote(1, false) ?? '';
  assert.match(
    without,
    /^1 case counted in its suite never ran.*failFast was not set, so it was not that/,
    without,
  );
  assert.doesNotMatch(without, /Leave failFast out/, without);
}

export function testAFailedRunIsNamedForWhatFailed(): void {
  const counts = (failures: number, errors: number, hookFailures = 0, hookErrors = 0) => ({
    failures,
    errors,
    hookFailures,
    hookErrors,
  });
  assert.deepEqual(
    [
      failedVerdict(counts(2, 0)),
      failedVerdict(counts(0, 1)),
      failedVerdict(counts(1, 1)),
      failedVerdict(counts(0, 0, 1, 0)),
      failedVerdict(counts(0, 0, 0, 1)),
      failedVerdict(counts(0, 1, 1, 0)),
      failedVerdict(counts(1, 1, 0, 1)),
      failedVerdict(null),
    ],
    [
      'failures',
      'errors',
      'failures and errors',
      'failed hooks',
      'failed hooks',
      'errors and failed hooks',
      'failures, errors and failed hooks',
      'failures',
    ],
  );
}
