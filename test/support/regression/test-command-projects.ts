import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SLOT_COUNT_VARIABLE } from '../../../src/engine-slots.js';
import { spawnHidden, spawnSyncHidden } from '../../../src/spawn.js';
import { slotCountForEngines } from '../slots.js';
import { ENGINE_CALL_TIMEOUT_MS } from './played-games.js';
import { writeTree } from './scene-trees.js';
import { cameTrue, isHeld, sayingOf } from './stand-in-engines.js';
import { delay } from './waiting.js';

/**
 * `gdharness test` runs a real project's suites and judges them, keeps the times and what passed,
 * and leaves out what passed unchanged only when asked to.
 */
export const EMBED_REFUSED =
  'Can\'t change "gui_embed_subwindows" while a child window is displayed. Consider hiding all child windows before changing this value.';

/** A suite whose one case shows a window and then changes the root's embedding, which is refused. */
function windowSuite(declared: string): string {
  return [
    'extends GdUnitTestSuite',
    '',
    declared,
    '',
    'func test_window() -> void:',
    '\tvar shown: Window = auto_free(Window.new())',
    '\tget_tree().root.add_child(shown)',
    '\tshown.show()',
    '\tget_tree().root.gui_embed_subwindows = not get_tree().root.gui_embed_subwindows',
    '\tassert_bool(shown.visible).is_true()',
    '',
  ].join('\n');
}

/** The module a process of its own takes locks through, as the server does. */
export const OS_LOCK_URL = pathToFileURL(resolve('src', 'os-lock.ts')).href;

/**
 * Has a process of its own hold the slot at [param lock] for [param ms], as another run on the
 * machine would, and answers once it holds it. Killing the process gives the slot back, since the
 * operating system frees a lock when its holder ends. Hold it for some seconds past the two a command
 * waits before saying so.
 */
export async function slotHeldElsewhere(lock: string, ms: number): Promise<ReturnType<typeof spawnHidden>> {
  const holder = spawnHidden(
    process.execPath,
    [
      '-e',
      `import(${JSON.stringify(OS_LOCK_URL)}).then(({ tryOsLock }) => {
  const held = tryOsLock(${JSON.stringify(lock)});
  if (held === null) process.exit(3);
  setTimeout(() => { held.release(); process.exit(0); }, ${String(ms)});
}).catch((error) => { console.log(String(error)); process.exit(4); });`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const printed = sayingOf(holder);
  assert.ok(await cameTrue(() => isHeld(lock), 30_000), `the holder takes the lock: ${printed.text()}`);
  return holder;
}

/**
 * The project the test command's two regressions run in, with gdUnit4 copied in, the folders beside
 * it, and the command run on it.
 */
export function commandTestProject(
  godotPath: string,
  gdunit: string,
): {
  project: string;
  slots: string;
  checkouts: string;
  env: NodeJS.ProcessEnv;
  test: (...args: string[]) => { said: string; status: number | null };
} {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-command-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-slots-'));
  const checkouts = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-checkouts-'));
  // The Compatibility renderer, since the windowed cases are about where suites run and not about
  // rendering: on a GitHub macOS runner, whose GPU is virtual, Godot's Metal driver under Forward+
  // printed "timeout waiting for fence" in eight of ten windowed runs drawing thirty frames, and
  // Mobile, Compatibility and Vulkan in none of ten each. That error fails a run, as it should.
  writeTree(project, commandTestTree());
  cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
  const env = { ...process.env, GODOT_PATH: godotPath };
  return { project, slots, checkouts, env, test: dealingTestCommand(project, slots, env) };
}

/**
 * The test command run on [param project] with the slot directory [param slots], for a regression
 * of how a run deals its work out over two engines at once: it gets two slots whatever the suite's
 * own count.
 */
export function dealingTestCommand(
  project: string,
  slots: string,
  env: NodeJS.ProcessEnv,
): (...args: string[]) => { said: string; status: number | null } {
  const twoSlotEnv = { ...env, [SLOT_COUNT_VARIABLE]: slotCountForEngines(2) };
  return (...args) => {
    const ran = spawnSyncHidden(
      process.execPath,
      ['build/cli.js', 'test', project, '--slots', slots, ...args],
      { encoding: 'utf8', env: twoSlotEnv, timeout: 4 * ENGINE_CALL_TIMEOUT_MS },
    );
    return { said: `${ran.stdout}${ran.stderr}`, status: ran.status };
  };
}

function commandTestTree(): Record<string, string> {
  return {
    'project.godot':
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="TestCommand"\n\n' +
      '[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
    'tests/ok_test.gd':
      'extends GdUnitTestSuite\n\nfunc test_one() -> void:\n\tassert_int(1).is_equal(1)\n\n\nfunc test_two() -> void:\n\tawait get_tree().process_frame\n\tassert_int(2).is_equal(2)\n',
    'tests/declared_test.gd': [
      'extends GdUnitTestSuite',
      '',
      'const GDHARNESS_EXPECTED_ERRORS: Dictionary = {"before": ["said in before"], "test_rows": ["row said"]}',
      'const GDHARNESS_EXPECTED_WARNINGS: Dictionary = {"test_rows": ["row warned"]}',
      '',
      'func before() -> void:',
      '\tpush_error("said in before")',
      '',
      '',
      '@warning_ignore("unused_parameter")',
      'func test_rows(value: int, test_parameters := [[1], [2]]) -> void:',
      '\tpush_error("row said")',
      '\tpush_warning("row warned")',
      '\tassert_int(value).is_greater(0)',
      '',
    ].join('\n'),
    'tests/noisy_test.gd':
      'extends GdUnitTestSuite\n\nfunc test_noisy() -> void:\n\tpush_error("nobody said this")\n\tassert_bool(true).is_true()\n',
    'tests/hang_test.gd':
      'extends GdUnitTestSuite\n\nfunc test_hangs() -> void:\n\tawait get_tree().create_timer(60.0).timeout\n',
    // The root refuses a change of embedding while a window is up, and says so only in a warning.
    'tests/window_test.gd': windowSuite(''),
    'tests/window_declared_test.gd': windowSuite(
      `const GDHARNESS_EXPECTED_WARNINGS: Dictionary = {"test_window": [${JSON.stringify(EMBED_REFUSED)}]}\n`,
    ),
  };
}

/**
 * The user data directories a test run of the project named [param project] made since [param since]
 * and left in the system temporary directory, once the server has had time to try them again.
 *
 * Found by the project inside rather than by the prefix, because other servers on the machine run
 * tests of their own into directories named the same way.
 */
export async function userDataLeftBy(project: string, since: number): Promise<string[]> {
  const left = (): string[] =>
    readdirSync(tmpdir())
      .filter((name) => name.startsWith('gdharness-tests-'))
      .map((name) => join(tmpdir(), name))
      .filter((path) =>
        ['Godot', 'godot'].some((engine) => existsSync(join(path, engine, 'app_userdata', project))),
      )
      .filter((path) => {
        try {
          return statSync(path).mtimeMs >= since - 1000;
        } catch {
          return false;
        }
      });
  for (let waited = 0; waited < 5_000 && left().length > 0; waited += 250) {
    await delay(250);
  }
  return left();
}
