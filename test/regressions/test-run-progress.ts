import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answerJson } from '../../src/answer-json.js';
import { type CutTestRun, cutTestRunNote, keepCutTestRun, takeCutTestRun } from '../../src/cut-test-run.js';
import { finishedBeforeTheEnd } from '../../src/server/test-endings.js';
import { withoutUidUnder, withPreviousCut, withUidsMissing } from '../../src/server/test-run.js';
import { get, text } from '../support/json.js';
import { contentOf, isRecord, type JsonRpcMessage } from '../support/json-rpc.js';
import { jsonOf } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testATestRunSaysHowFarItHasGot(): Promise<void> {
  assert.equal(finishedBeforeTheEnd(0, 0, null), '');
  assert.equal(
    finishedBeforeTheEnd(0, 0, 'res://test/c_test.gd'),
    ' Before it ended, no suite had finished and res://test/c_test.gd was running.',
  );
  assert.equal(
    finishedBeforeTheEnd(1, 1, 'res://test/c_test.gd'),
    ' Before it ended, one suite finished, with failures, and res://test/c_test.gd was running. It is under suitesFinished, with the failing cases under suitesFailing, so a run of the rest need not repeat it.',
  );
  assert.equal(
    finishedBeforeTheEnd(3, 2, null),
    ' Before it ended, 3 suites finished, 2 of them with failures. They are under suitesFinished, with the failing cases under suitesFailing, so a run of the rest need not repeat them.',
  );
  const cut: CutTestRun = {
    cutAt: '2026-10-07T01:00:00.000Z',
    paths: ['res://test'],
    suitesFinished: ['res://test/a_test.gd', 'res://test/b_test.gd'],
    suitesFailing: [{ path: 'res://test/b_test.gd', errors: 0, failures: 1, failed: ['test_fails'] }],
    suiteRunning: 'res://test/c_test.gd',
  };
  assert.equal(
    cutTestRunNote(cut),
    'The test run before this one in this project, of res://test, was cut off by its client at 2026-10-07T01:00:00.000Z after 2 suites had finished, 1 of them with failures, while res://test/c_test.gd was running. What it finished is under previousRunCut.',
  );
  assert.equal(
    cutTestRunNote({ cutAt: cut.cutAt, paths: ['res://a_test.gd', 'res://b_test.gd'] }),
    'The test run before this one in this project, of res://a_test.gd, res://b_test.gd, was cut off by its client at 2026-10-07T01:00:00.000Z before any suite had finished. What it finished is under previousRunCut.',
  );
  const carried = withPreviousCut(
    {
      content: [
        { type: 'text', text: 'All 3 tests passed.' },
        { type: 'text', text: '{"passed": true}' },
      ],
    },
    cut,
  );
  assert.equal(carried.content[0]?.text, `All 3 tests passed. ${cutTestRunNote(cut)}`);
  assert.deepEqual(JSON.parse(carried.content[1]?.text ?? ''), { passed: true, previousRunCut: cut });
  const alone = withPreviousCut({ content: [{ type: 'text', text: '{"passed": true}' }] }, cut);
  assert.deepEqual(
    alone.content.map((part) => part.text),
    [cutTestRunNote(cut), answerJson({ passed: true, previousRunCut: cut })],
  );
  assert.deepEqual(
    withoutUidUnder(
      [
        'test/new_test.gd',
        'test/deep/helper.gd',
        'tests/other_test.gd',
        'core/game.gd',
        'suites/one_test.gd',
      ],
      ['res://test', 'res://suites/one_test.gd'],
    ),
    ['res://test/new_test.gd', 'res://test/deep/helper.gd', 'res://suites/one_test.gd'],
  );
  const flagged = withUidsMissing({ content: [{ type: 'text', text: '{"passed": true}' }] }, [
    'res://test/a_test.gd',
  ]);
  assert.deepEqual(JSON.parse(flagged.content[0]?.text ?? ''), {
    passed: true,
    uidsMissing: ['res://test/a_test.gd'],
    uidsNote:
      'This script has no .uid sidecar yet: the engine writes one when it imports the project, and this run had nothing to import, so a check that tracks the sidecars fails on it. project_import refresh_uids writes them.',
  });
  assert.match(
    String(
      get(
        JSON.parse(
          withUidsMissing({ content: [{ type: 'text', text: '{}' }] }, ['res://a.gd', 'res://b.gd'])
            .content[0]?.text ?? '',
        ),
        'uidsNote',
      ),
    ),
    /^These scripts have no \.uid sidecar yet: .* fails on them\./,
  );

  const kept = mkdtempSync(join(tmpdir(), 'gdharness-cut-run-'));
  try {
    assert.equal(takeCutTestRun(kept), null, 'nothing kept in a project no run was cut in');
    keepCutTestRun(kept, cut);
    assert.deepEqual(takeCutTestRun(kept), cut);
    assert.equal(takeCutTestRun(kept), null, 'handed back once');
    mkdirSync(join(kept, '.godot', 'gdharness-reports'), { recursive: true });
    writeFileSync(join(kept, '.godot', 'gdharness-reports', 'cut-run.json'), '{"cutAt": 5, "paths": "x"}');
    assert.equal(takeCutTestRun(kept), null, 'a record of the wrong shape is not handed back');
    assert.equal(existsSync(join(kept, '.godot', 'gdharness-reports', 'cut-run.json')), false, 'and goes');
  } finally {
    rmSync(kept, { recursive: true, force: true });
  }

  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('test run progress regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-test-progress-'));
  const server = new ServerProcess({ env: { GODOT_PATH: godotPath, GDHARNESS_HEARTBEAT_MS: '2000' } });
  const answerOf = (response: JsonRpcMessage): { note: string; json: unknown } => {
    const content = contentOf(response) ?? [];
    const json = content.findLast((part) => part.text?.startsWith('{') === true)?.text;
    return {
      note: content[0]?.text ?? '',
      json:
        json === undefined
          ? assert.fail(`no JSON in ${JSON.stringify(content)}`)
          : jsonOf(json, 'project_test'),
    };
  };
  const progressFor = (token: string): { progress: number; message: string }[] =>
    server.notifications
      .filter((message) => message.method === 'notifications/progress')
      .map((message) => (isRecord(message.params) ? message.params : {}))
      .filter((params) => params['progressToken'] === token)
      .map((params) => ({ progress: Number(params['progress']), message: text(params['message']) }));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="TestProgress"\n',
    );
    cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(projectDir, 'test'));
    const suite = (name: string, seconds: number, passes: boolean): void => {
      writeFileSync(
        join(projectDir, 'test', `${name}_test.gd`),
        [
          'extends GdUnitTestSuite',
          '',
          '',
          `func test_${passes ? 'holds' : 'fails'}() -> void:`,
          `\tawait get_tree().create_timer(${seconds.toFixed(1)}).timeout`,
          `\tassert_int(1).is_equal(${passes ? 1 : 2})`,
          '',
        ].join('\n'),
      );
    };
    suite('a', 0.1, true);
    suite('b', 2, false);
    suite('c', 120, true);
    const a = 'res://test/a_test.gd';
    const b = 'res://test/b_test.gd';
    const c = 'res://test/c_test.gd';
    await server.initialize('regression-test');

    const asked = await server.request(
      'tools/call',
      {
        name: 'project_test',
        arguments: { projectPath: projectDir, path: [a, b] },
        _meta: { progressToken: 'two' },
      },
      ENGINE_CALL_TIMEOUT_MS * 3,
    );
    assert.equal(get(answerOf(asked).json, 'verdict'), 'failures', JSON.stringify(asked));
    const told = progressFor('two');
    assert.ok(told.length > 0, JSON.stringify(server.notifications));
    for (const [at, each] of told.entries()) {
      assert.ok(
        at === 0 || each.progress > (told[at - 1]?.progress ?? 0),
        `progress only goes up: ${JSON.stringify(told)}`,
      );
    }
    assert.ok(
      told.some((each) => /^(One suite has|2 suites have) finished/.test(each.message)),
      `a finished suite is counted: ${JSON.stringify(told)}`,
    );
    const before = server.notifications.length;
    const timed = answerOf(
      await server.request(
        'tools/call',
        { name: 'project_test', arguments: { projectPath: projectDir, path: [a, c], timeoutMs: 15_000 } },
        ENGINE_CALL_TIMEOUT_MS * 3,
      ),
    );
    assert.deepEqual(
      { finished: get(timed.json, 'suitesFinished'), running: get(timed.json, 'suiteRunning') },
      { finished: [a], running: c },
      timed.note,
    );
    assert.match(
      timed.note,
      /Before it ended, one suite finished, and res:\/\/test\/c_test\.gd was running\. It is under suitesFinished/,
    );
    assert.equal(
      server.notifications.slice(before).filter((message) => message.method === 'notifications/progress')
        .length,
      0,
      'a call with no progress token is sent no progress',
    );

    await aRunCutOffByItsClientKeepsWhatItFinished({ server, projectDir, answerOf, progressFor, a, b, c });
  } finally {
    await server.stop();
    sweep(projectDir);
  }
}

interface TestRunProgressFixture {
  server: ServerProcess;
  projectDir: string;
  answerOf: (response: JsonRpcMessage) => { note: string; json: unknown };
  progressFor: (token: string) => { progress: number; message: string }[];
  a: string;
  b: string;
  c: string;
}

async function aRunCutOffByItsClientKeepsWhatItFinished(fixture: TestRunProgressFixture): Promise<void> {
  const { server, projectDir, answerOf, progressFor, a, b, c } = fixture;
  const id = server.nextRequestId;
  void server
    .request(
      'tools/call',
      {
        name: 'project_test',
        arguments: { projectPath: projectDir, path: [a, b, c] },
        _meta: { progressToken: 'cut' },
      },
      ENGINE_CALL_TIMEOUT_MS * 4,
    )
    .catch(() => {
      // Cancelled, not answered
    });
  const inTheLongOne = (each: { message: string }): boolean =>
    each.message.startsWith('2 suites have finished, 1 with failures, running res://test/c_test.gd');
  for (let waited = 0; waited < 90_000 && progressFor('cut').filter(inTheLongOne).length < 2; waited += 500) {
    await delay(500);
  }
  assert.ok(
    progressFor('cut').filter(inTheLongOne).length >= 2,
    `told again through a suite that takes long, with nothing finishing: ${JSON.stringify(progressFor('cut'))}`,
  );
  server.notify('notifications/cancelled', { requestId: id, reason: 'the caller stopped waiting' });
  const keptAt = join(projectDir, '.godot', 'gdharness-reports', 'cut-run.json');
  for (let waited = 0; waited < 20_000 && !existsSync(keptAt); waited += 250) {
    await delay(250);
  }
  assert.ok(existsSync(keptAt), 'a cancelled run keeps what it finished in the project');
  const next = answerOf(
    await server.request(
      'tools/call',
      { name: 'project_test', arguments: { projectPath: projectDir, path: a } },
      ENGINE_CALL_TIMEOUT_MS * 3,
    ),
  );
  const previous = get(next.json, 'previousRunCut');
  assert.deepEqual(
    {
      paths: get(previous, 'paths'),
      finished: get(previous, 'suitesFinished'),
      failing: get(previous, 'suitesFailing'),
      running: get(previous, 'suiteRunning'),
    },
    {
      paths: [a, b, c],
      finished: [a, b],
      failing: [{ path: b, errors: 0, failures: 1, failed: ['test_fails'] }],
      running: c,
    },
    next.note,
  );
  assert.match(
    next.note,
    /The test run before this one in this project, of res:\/\/test\/a_test\.gd, res:\/\/test\/b_test\.gd, res:\/\/test\/c_test\.gd, was cut off by its client at \S+ after 2 suites had finished, 1 of them with failures, while res:\/\/test\/c_test\.gd was running\. What it finished is under previousRunCut\.$/,
  );
  rmSync(join(projectDir, 'test', 'a_test.gd.uid'), { force: true });
  const after = answerOf(
    await server.request(
      'tools/call',
      { name: 'project_test', arguments: { projectPath: projectDir, path: a } },
      ENGINE_CALL_TIMEOUT_MS * 3,
    ),
  );
  assert.equal(get(after.json, 'verdict'), 'passed', after.note);
  assert.equal(get(after.json, 'previousRunCut'), undefined, 'handed back once');
  assert.equal(get(after.json, 'importedFirst'), undefined, after.note);
  assert.deepEqual(get(after.json, 'uidsMissing'), [a], after.note);
  writeFileSync(join(projectDir, 'test', 'a_test.gd.uid'), 'uid://b1gdharnesstest\n');
  const minted = answerOf(
    await server.request(
      'tools/call',
      { name: 'project_test', arguments: { projectPath: projectDir, path: a } },
      ENGINE_CALL_TIMEOUT_MS * 3,
    ),
  );
  assert.equal(get(minted.json, 'verdict'), 'passed', minted.note);
  assert.equal(get(minted.json, 'uidsMissing'), undefined, `and with the sidecar, nothing: ${minted.note}`);
}
