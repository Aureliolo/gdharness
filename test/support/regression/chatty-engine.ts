import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSyncHidden } from '../../../src/spawn.js';
import { asArray, get } from '../json.js';
import { sweep } from '../sweep.js';
import { ENGINE_CALL_TIMEOUT_MS } from './played-games.js';
import { writeTree } from './scene-trees.js';
import { withStdioServer } from './stdio-server.js';

export const CHATTY_LIMIT = 300_000;

let chattyEngineBuilt: string | null = null;

export function chattyEngine(): string {
  if (chattyEngineBuilt !== null) {
    return chattyEngineBuilt;
  }
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-chatty-engine-'));
  const source = join(directory, 'chatty.ts');
  const program = join(directory, process.platform === 'win32' ? 'godot-chatty.exe' : 'godot-chatty');
  writeFileSync(
    source,
    [
      "import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      'const args = process.argv.slice(2);',
      "const given = (name: string): string => Buffer.from(process.env[name] ?? '', 'base64').toString('utf8');",
      "if (args.includes('--version')) {",
      "  process.stdout.write('4.7.2.stable.official.ed1daf0bf\\n');",
      '  process.exit(0);',
      '}',
      "const fileAt = args.findIndex((one) => one.startsWith('@file:'));",
      'if (fileAt >= 0) {',
      '  writeFileSync(args[fileAt + 1] ?? \'\', \'{"added":[],"removed":[],"changed":[]}\');',
      '  process.exit(0);',
      '}',
      "const logAt = args.indexOf('--log-file');",
      'const log = logAt >= 0 ? args[logAt + 1] : undefined;',
      "const to = process.env['GDH_PRINT_TO'] ?? 'both';",
      "const burst = process.env['GDH_BURST'] === '1';",
      'const say = (text: string, body = false): void => {',
      "  if (to === 'split') {",
      '    (body ? process.stderr : process.stdout).write(text);',
      '    return;',
      '  }',
      "  if (to !== 'log') {",
      '    process.stdout.write(text);',
      '  }',
      "  if (to !== 'stdout' && log !== undefined) {",
      '    appendFileSync(log, text);',
      '  }',
      '};',
      'setTimeout(() => process.exit(3), 15_000).unref();',
      "const line = 'x'.repeat(1023) + '\\n';",
      'const block = line.repeat(16);',
      "say('Godot Engine v4.7.2.stable.official - https://godotengine.org\\n');",
      "const inSuite = JSON.parse(given('GDH_IN_SUITE') || '{}') as Record<string, string>;",
      "for (const one of (process.env['GDH_SUITES'] ?? '').split(',')) {",
      "  const at = one.lastIndexOf(':');",
      "  say('Run Test Suite: ' + one.slice(0, at) + '\\n');",
      "  process.stdout.write(inSuite[one.slice(0, at)] ?? '');",
      '  const bytes = Number(one.slice(at + 1));',
      '  if (burst) {',
      '    say(line.repeat(Math.ceil(bytes / line.length)), true);',
      '  }',
      '  for (let left = burst ? 0 : bytes; left > 0; left -= block.length) {',
      '    say(left >= block.length ? block : line.repeat(Math.ceil(left / line.length)), true);',
      '    await new Promise((settle) => setTimeout(settle, 5));',
      '  }',
      "  say('Statistics: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED 1s 30ms\\n');",
      '}',
      'if (burst) {',
      '  await new Promise((settle) => setTimeout(settle, 3000));',
      '}',
      "process.stderr.write(given('GDH_STDERR'));",
      "const report = given('GDH_REPORT');",
      "if (report !== '') {",
      "  const into = join(args[args.indexOf('--path') + 1] ?? '', (args[args.indexOf('-rd') + 1] ?? '').slice('res://'.length), 'report_1');",
      '  mkdirSync(into, { recursive: true });',
      "  writeFileSync(join(into, 'results.xml'), report);",
      '}',
      "process.exit(Number(process.env['GDH_EXIT'] ?? '0'));",
      '',
    ].join('\n'),
  );
  const built = spawnSyncHidden(process.execPath, ['build', '--compile', source, '--outfile', program], {
    encoding: 'utf8',
  });
  assert.equal(built.status, 0, `the chatty engine is compiled: ${built.stdout}${built.stderr}`);
  process.once('exit', () => {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      // Left for the temp sweep.
    }
  });
  chattyEngineBuilt = program;
  return program;
}

export const CHATTY_A = 'res://tests/a_test.gd';

export const CHATTY_B = 'res://tests/b_test.gd';

export const CHATTY_C = 'res://tests/c_test.gd';

interface ChattyRun {
  readonly inSuite?: Readonly<Record<string, string>>;
  readonly stderr?: string;
  readonly report?: string;
  readonly exit?: number;
}

export async function aRunOfTheChattyEngine(
  suites: string,
  to: 'log' | 'stdout' | 'both' | 'split',
  burst = false,
  also: ChattyRun = {},
): Promise<unknown> {
  const base64 = (plain: string): string => Buffer.from(plain).toString('base64');
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-chatty-'));
  try {
    writeTree(project, {
      'project.godot': '; Engine configuration file.\nconfig_version=5\n',
      'addons/gdUnit4/plugin.cfg': '[plugin]\nname="gdUnit4"\nversion="6.0.0"\n',
      'addons/gdUnit4/src/core/runners/GdUnitTestCIRunner.gd': 'extends SceneTree\n',
      ...Object.fromEntries(
        [CHATTY_A, CHATTY_B, CHATTY_C].map((path) => [
          path.slice('res://'.length),
          'extends GdUnitTestSuite\n\n\nfunc test_one() -> void:\n\tpass\n',
        ]),
      ),
    });
    let answer: unknown;
    await withStdioServer(
      async (_call, request) => {
        const response = await request(
          'tools/call',
          { name: 'project_test', arguments: { projectPath: project } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        answer = JSON.parse(blocks.find((one) => one.trimStart().startsWith('{')) ?? '{}') as unknown;
      },
      {
        GODOT_PATH: chattyEngine(),
        GDHARNESS_LOG_LIMIT_BYTES: String(CHATTY_LIMIT),
        GDH_SUITES: suites,
        GDH_PRINT_TO: to,
        GDH_BURST: burst ? '1' : '0',
        GDH_IN_SUITE: base64(JSON.stringify(also.inSuite ?? {})),
        GDH_STDERR: base64(also.stderr ?? ''),
        GDH_REPORT: base64(also.report ?? ''),
        GDH_EXIT: String(also.exit ?? 0),
      },
    );
    return answer;
  } finally {
    sweep(project);
  }
}

export function chattyReport(failing: Readonly<Record<string, string>> = {}): string {
  const suites = [CHATTY_A, CHATTY_B, CHATTY_C].map((path, id) => {
    const name = path.slice('res://tests/'.length, -'.gd'.length);
    const detail = failing[path];
    const failure =
      detail === undefined
        ? ''
        : `\n\t\t\t<failure message="FAILED: ${path}:5" type="FAILURE"><![CDATA[${detail}]]></failure>\n\t\t`;
    return `\t<testsuite id="${String(id)}" name="${name}" package="tests" tests="1" failures="${detail === undefined ? 0 : 1}" errors="0" skipped="0" flaky="0" time="0.010">\n\t\t<testcase name="test_one" classname="${name}" time="0.001">${failure}</testcase>\n\t</testsuite>`;
  });
  const failures = Object.keys(failing).length;
  return `<?xml version="1.0" encoding="UTF-8" ?>\n<testsuites id="2026-11-22" name="report_1" tests="3" failures="${String(failures)}" skipped="0" flaky="0" time="0.030">\n${suites.join('\n')}\n</testsuites>\n`;
}
