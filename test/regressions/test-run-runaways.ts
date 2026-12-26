import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asArray, asNumber, get, text } from '../support/json.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { sweep } from '../support/sweep.js';

export async function testARunawayTestRunAnswersASizeTheClientTakes(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('runaway test run regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-test-runaway-'));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Runaway"\n',
    );
    cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(projectDir, 'runaway'));
    writeFileSync(
      join(projectDir, 'runaway', 'loop_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_loop() -> void:',
        '\tfor _pass: int in 2000:',
        '\t\tassert_int(1).is_equal(2)',
        '',
      ].join('\n'),
    );
    const cases = Array.from({ length: 120 }, (_, index) =>
      [
        '',
        '',
        `func test_many_${index}() -> void:`,
        ...Array.from(
          { length: 20 },
          (_unused, line) => `\tassert_str("${`case ${index} line ${line} `.repeat(30)}").is_equal("other")`,
        ),
      ].join('\n'),
    );
    writeFileSync(
      join(projectDir, 'runaway', 'many_test.gd'),
      `extends GdUnitTestSuite\n${cases.join('\n')}\n`,
    );
    await withStdioServer(async (_call, request) => {
      const response = await request(
        'tools/call',
        { name: 'project_test', arguments: { projectPath: projectDir, path: 'res://runaway' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
      const sent = JSON.stringify(response).length;
      const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
      const answer: unknown = JSON.parse(blocks.find((one) => one.trimStart().startsWith('{')) ?? '{}');
      const failed = asArray(get(answer, 'failed'));
      const said = `${sent} characters: ${JSON.stringify(answer).slice(0, 2_000)}`;
      assert.equal(get(answer, 'answerTooLarge'), undefined, `the run bounds its own answer: ${said}`);
      assert.equal(failed.length, 121, `every failing case is named: ${said}`);

      const loop = failed.find((entry) => get(entry, 'name') === 'test_loop');
      const listed = get(loop, 'reports');
      const reports = Array.isArray(listed) ? listed : [];
      assert.deepEqual(
        [reports.length, get(reports[0], 'times'), get(loop, 'reportCount')],
        [1, 2000, 2000],
        `the loop's one error is answered once, with how many times: ${JSON.stringify(loop).slice(0, 2_000)}`,
      );

      const briefed = asNumber(get(answer, 'failedWithoutDetail'), said);
      assert.ok(briefed > 0 && briefed < 121, said);
      const withoutDetail = failed.filter(
        (entry) => get(entry, 'detail') === null && get(entry, 'reports') === undefined,
      );
      assert.equal(withoutDetail.length, briefed, `the cases past the budget are named alone: ${said}`);
      assert.match(
        text(get(answer, 'note')),
        new RegExp(`${briefed} of the 121 failing cases, those with the largest reports, are named`),
        said,
      );
      assert.ok(sent < 2_000_000, `the answer is well inside what the client takes: ${sent} characters`);
    });
  } finally {
    sweep(projectDir);
  }
}

export async function testAStackOverflowIsNotAPass(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('stack overflow regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-overflow-'));
  const settings =
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="OverflowRun"\n';
  try {
    writeFileSync(join(projectDir, 'project.godot'), settings);
    cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(projectDir, 'overflow'));
    writeFileSync(
      join(projectDir, 'overflow', 'overflow_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        '',
        'func ping(n: int) -> int:',
        '\treturn pong(n + 1)',
        '',
        '',
        'func pong(n: int) -> int:',
        '\treturn ping(n + 1)',
        '',
        '',
        'func test_runs_away() -> void:',
        '\tvar got: Variant = ping(0)',
        '\tassert_bool(got == null or got is int).is_true()',
        '',
      ].join('\n'),
    );
    mkdirSync(join(projectDir, 'asked'));
    writeFileSync(
      join(projectDir, 'asked', 'asked_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        'const GDHARNESS_EXPECTED_ERRORS: Dictionary = {',
        '\t"test_expects_a_runtime_error": ["Out of bounds get index \'3\' (on base: \'Array\')"],',
        '\t"test_pushes_an_error": ["an error this case means to print"],',
        '}',
        '',
        '',
        'func test_expects_a_runtime_error() -> void:',
        '\tawait assert_error(func() -> void:',
        '\t\tvar items: Array = []',
        '\t\tprint(items[3])',
        '\t).is_runtime_error(any_string())',
        '',
        '',
        'func test_pushes_an_error() -> void:',
        '\tpush_error("an error this case means to print")',
        '\tassert_bool(true).is_true()',
        '',
      ].join('\n'),
    );
    await withStdioServer(async (_call, request) => {
      const run = async (path: string): Promise<unknown> => {
        const response = await request(
          'tools/call',
          { name: 'project_test', arguments: { projectPath: projectDir, path } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        return JSON.parse(blocks.find((block) => block.trimStart().startsWith('{')) ?? '{}') as unknown;
      };

      const overflow = await run('res://overflow');
      const shown = JSON.stringify(overflow).slice(0, 4000);
      assert.equal(get(overflow, 'tests'), 1, shown);
      assert.equal(get(overflow, 'failures'), 0, `gdUnit4 failed nothing: ${shown}`);
      assert.equal(get(overflow, 'exitCode'), 0, `and exited 0: ${shown}`);
      assert.equal(get(overflow, 'passed'), false, `a stack overflow is not a pass: ${shown}`);
      assert.match(
        String(get(overflow, 'verdict')),
        /^(one script error|\d+ script errors) that failed no case; \d+ engine errors no suite declared$/,
        shown,
      );
      assert.deepEqual(
        asArray(get(overflow, 'undeclaredErrors')).map((entry) => [
          get(entry, 'text'),
          Number(get(entry, 'times')) > 100,
        ]),
        [['Stack underflow! (Engine Bug)', true]],
        shown,
      );
      const uncaught = asArray(get(overflow, 'uncaughtScriptErrors'));
      assert.ok(uncaught.length > 0, shown);
      for (const entry of uncaught) {
        assert.equal(
          get(entry, 'text'),
          'Stack overflow. Check for infinite recursion in your script.',
          shown,
        );
      }
      assert.match(String(get(overflow, 'note')), /no case failed on, the first "Stack overflow\./, shown);

      const entries = asArray(get(overflow, 'engineEntries'));
      const underflows = entries.filter((entry) => get(entry, 'text') === 'Stack underflow! (Engine Bug)');
      assert.equal(underflows.length, 1, `the underflows fold into one entry: ${shown}`);
      assert.ok(Number(get(underflows[0], 'times')) > 100, `counted: ${shown}`);
      assert.ok(entries.length < 10, `a handful of distinct entries rather than hundreds: ${shown}`);
      assert.equal(get(overflow, 'engineEntriesOmitted'), undefined, shown);
      const printedErrors = entries
        .filter((entry) => get(entry, 'severity') === 'error')
        .reduce((sum: number, entry) => sum + Number(get(entry, 'times') ?? 1), 0);
      assert.equal(get(overflow, 'engineErrors'), printedErrors, `every error is counted once: ${shown}`);

      const cycled = uncaught.find((entry) =>
        asArray(get(entry, 'detail')).some((line) => /these 2 frames, \d+ times over:$/.test(String(line))),
      );
      assert.ok(cycled !== undefined, `the cycle is written once with how many times: ${shown}`);
      for (const entry of uncaught) {
        const twin = entries.find((one) => get(one, 'index') === get(entry, 'index'));
        assert.deepEqual(
          [get(twin, 'detailUnder'), get(twin, 'detail')],
          ['uncaughtScriptErrors', undefined],
          `an uncaught error is named under engineEntries without its detail again: ${shown}`,
        );
      }
      assert.ok(
        JSON.stringify(overflow).length < 20_000,
        `small enough to be read inline: ${JSON.stringify(overflow).length}`,
      );

      const asked = await run('res://asked');
      const askedShown = JSON.stringify(asked).slice(0, 4000);
      assert.equal(get(asked, 'tests'), 2, askedShown);
      assert.equal(get(asked, 'passed'), true, `errors a test asked for are not uncaught: ${askedShown}`);
      assert.equal(get(asked, 'verdict'), 'passed', askedShown);
      assert.equal(get(asked, 'uncaughtScriptErrors'), undefined, askedShown);
      assert.equal(get(asked, 'engineErrors'), 0, `both were declared: ${askedShown}`);
      assert.ok(
        asArray(get(asked, 'engineEntries')).filter((entry) => get(entry, 'severity') === 'error').length >=
          2,
        `and the engine printed both of them: ${askedShown}`,
      );

      writeFileSync(
        join(projectDir, 'project.godot'),
        `${settings}\n[gdunit4]\n\nreport/godot/script_error=false\n`,
      );
      const allowed = await run('res://overflow');
      const allowedShown = JSON.stringify(allowed).slice(0, 4000);
      assert.equal(get(allowed, 'uncaughtScriptErrors'), undefined, allowedShown);
      assert.deepEqual(
        [
          get(allowed, 'passed'),
          asArray(get(allowed, 'undeclaredErrors')).some(
            (entry) => get(entry, 'text') === 'Stack overflow. Check for infinite recursion in your script.',
          ),
        ],
        [false, true],
        `the overflow is an engine error no suite declared: ${allowedShown}`,
      );
    });
  } finally {
    sweep(projectDir);
  }
}
