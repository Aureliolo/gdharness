import assert from 'node:assert/strict';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { serviceDidNotAnswer } from '../../scripts/audit-production.js';
import { counterpart, pullRequestNumbers, shipsToUsers } from '../../scripts/release-notes.js';
import { announcementPath, readAnnouncement } from '../../src/bridge-announce.js';
import { cacheHome, toolHome } from '../../src/cache-home.js';
import type { TomlEntry } from '../../src/config-formats.js';
import {
  parsedYamlHas,
  removeToml,
  removeYaml,
  tomlHas,
  writeToml,
  writeYaml,
} from '../../src/config-formats.js';
import { configDisagrees } from '../../src/config-pin.js';
import { EngineUsageError, Refusal } from '../../src/errors.js';
import { mainCheckoutOf, worktreeCheckoutsOf } from '../../src/harnesses.js';
import { callsInFlight, LIFECYCLE_LOG_LIMIT, writeLifecycle } from '../../src/lifecycle-log.js';
import { DEFAULT_LSP_PORT } from '../../src/lsp_client.js';
import {
  editorRecordsIn,
  LSP_WAIT_SECONDS,
  liveEditorRecords,
  lspOptionsOf,
  lspPortChoices,
  removeLeftRecords,
} from '../../src/lsp-bridge.js';
import { isSameDirectory } from '../../src/paths.js';
import { repositoryNameOf } from '../../src/repository.js';
import { runLine } from '../../src/runner.js';
import { readProfileMark, writeProfileMark } from '../../src/script-profile.js';
import { serverInstructions } from '../../src/server-instructions.js';
import { runtimeAddonUnknown, SERVER_VERSION } from '../../src/server-version.js';
import {
  ADDONS,
  autoloadPaths,
  editorUpgradeNote,
  gdUnit4Unusable,
  inspectProject,
  installAddons,
  installedAddonVersion,
  installedRuntimeVersion,
  loaderState,
  RUNTIME_AUTOLOAD,
  RUNTIME_SCRIPT,
  removeAddons,
  removeLoader,
  SHARE_SCRIPT,
  shippedAddonsDirectory,
  shippedListedRunner,
  shippedLoader,
  shippedOperationsScript,
  worktreeAddonVersion,
  writeLoader,
} from '../../src/setup.js';
import { skillFiles } from '../../src/skill.js';
import type { SpawnSyncReturns } from '../../src/spawn.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { CACHE_MS, cacheFile, isNewer, registryFor, UpdateCheck } from '../../src/update-check.js';
import { withHome } from '../support/cli-home.js';
import { asArray, asObject, get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * Doctor calls an addon current by the same rule the server holds an editor and a game to: the
 * code it was installed with. A version marker left behind by an upgrade that changed no addon code
 * is no fault, and a missing digest marker, as a failed install leaves, is one. An empty version
 * marker reads as no marker in every reader.
 */
export function testDoctorJudgesAddonsByTheirCodeAndNotTheirVersionMarker(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-current-'));
  const addonProblems = (): string[] =>
    inspectProject(project).problems.filter((problem) => problem.startsWith('addons/'));
  const currentFlags = (): boolean[] => inspectProject(project).addons.map((addon) => addon.current);
  try {
    mkdirSync(join(project, '.godot'), { recursive: true });
    writeFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'list=Array[Dictionary]([])\n');
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    installAddons(project);
    assert.deepEqual(currentFlags(), [true, true, true, true], 'a whole install is current');
    assert.deepEqual(addonProblems(), []);

    for (const name of ADDONS) {
      writeFileSync(join(project, 'addons', name, '.gdharness-version'), '0.0.1\n');
    }
    assert.deepEqual(
      currentFlags(),
      [true, true, true, false],
      'an old version marker over the same code is current for every addon the digest covers',
    );
    assert.deepEqual(addonProblems(), [
      `addons/gdharness_tests is 0.0.1, this gdharness is ${SERVER_VERSION}. Run gdharness setup`,
    ]);

    for (const name of ['gdharness_tests', 'gdharness_editor', 'auto_reload']) {
      writeFileSync(join(project, 'addons', name, '.gdharness-version'), `${SERVER_VERSION}\n`);
    }
    rmSync(join(project, 'addons', 'gdharness_editor', '.gdharness-digest'));
    assert.deepEqual(
      currentFlags(),
      [false, true, false, true],
      'a missing digest marker is not current, for the editor plugins it covers',
    );
    assert.deepEqual(addonProblems(), [
      `addons/gdharness_editor is not the ${SERVER_VERSION} code this gdharness ships. Run gdharness setup`,
      `addons/auto_reload is not the ${SERVER_VERSION} code this gdharness ships. Run gdharness setup`,
    ]);

    writeFileSync(join(project, 'addons', 'gdharness_tests', '.gdharness-version'), '\n');
    assert.deepEqual(
      inspectProject(project).addons.map((addon) => addon.version),
      [SERVER_VERSION, '0.0.1', SERVER_VERSION, null],
      'an empty version marker is no version',
    );
    assert.equal(worktreeAddonVersion(project), SERVER_VERSION, 'the editor addon is the one asked');
    rmSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
    assert.equal(worktreeAddonVersion(project), '0.0.1', 'and the next one when it is gone');
    writeFileSync(join(project, 'addons', 'gdharness_runtime', '.gdharness-version'), '\n');
    assert.equal(
      worktreeAddonVersion(project),
      null,
      'an empty marker is an unmarked copy, not an empty version',
    );
  } finally {
    sweep(project);
  }
}

/**
 * The small answers setup, the server's instructions and the profile mark give, asked directly:
 * where the shipped files are, what an install reads back, which gdUnit4 can run the shipped runner,
 * what the instructions tell a client, and a mark kept and read again.
 */
export function testTheSetupAndInstructionHelpersAnswerWhatTheyAreAsked(): void {
  assert.equal(runLine('npx', '1.2.3', 'upgrade'), 'npx -y gdharness@1.2.3 upgrade');
  assert.equal(runLine('bunx', '1.2.3', 'upgrade'), 'bunx gdharness@1.2.3 upgrade');
  const packaged: unknown = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(SERVER_VERSION, get(packaged, 'version'), 'the server runs as the version the package says');
  assert.deepEqual(
    [
      runtimeAddonUnknown({ version: '', digest: '' }),
      runtimeAddonUnknown({ version: '1.0.0', digest: '' }),
      runtimeAddonUnknown({ version: '', digest: 'abc' }),
    ],
    [true, false, false],
  );
  const instructions = serverInstructions();
  for (const named of ['editor_status', 'editor_run start', 'editor_output', 'runtime_*', 'debug_*']) {
    assert.ok(instructions.includes(named), `the instructions name ${named}: ${instructions}`);
  }
  // What each tool of a family would otherwise repeat, said once here.
  for (const said of [
    "`projectPath`, the project folder's absolute path,",
    '"scenes/main.tscn" or "res://scenes/main.tscn"',
    'which needs the runtime addon',
    'whether this server started the game or the editor plays it',
    'writtenBy says which',
    'alsoSaved',
  ]) {
    assert.ok(instructions.includes(said), `the instructions say ${said}: ${instructions}`);
  }
  assert.doesNotMatch(instructions, /\s{2}/, 'and read as plain sentences');

  for (const shipped of [
    join(shippedAddonsDirectory(), 'gdharness_tests', basename(SHARE_SCRIPT)),
    shippedOperationsScript(),
    shippedListedRunner(),
    shippedLoader(),
  ]) {
    assert.ok(existsSync(shipped), `the shipped file is there: ${shipped}`);
  }

  const project = mkdtempSync(join(tmpdir(), 'gdharness-helpers-'));
  try {
    assert.deepEqual([installedAddonVersion(project), installedRuntimeVersion(project)], [null, null]);
    installAddons(project);
    assert.deepEqual(
      [installedAddonVersion(project), installedRuntimeVersion(project)],
      [SERVER_VERSION, SERVER_VERSION],
    );
    assert.equal(removeLoader(project), false, 'no loader to take out');
    writeLoader(project);
    assert.equal(removeLoader(project), true, 'the loader written is taken out');
    assert.equal(existsSync(join(project, 'gdharness')), false, 'with the folder it made');

    assert.deepEqual(gdUnit4Unusable(project), {
      missing: true,
      reason: 'gdUnit4 is not installed in this project: no addons/gdUnit4/plugin.cfg',
    });
    mkdirSync(join(project, 'addons', 'gdUnit4'), { recursive: true });
    writeFileSync(join(project, 'addons', 'gdUnit4', 'plugin.cfg'), '');
    assert.equal(gdUnit4Unusable(project)?.missing, false, 'an older gdUnit4 is installed and unusable');
    mkdirSync(join(project, 'addons', 'gdUnit4', 'src', 'core', 'runners'), { recursive: true });
    writeFileSync(join(project, 'addons', 'gdUnit4', 'src', 'core', 'runners', 'GdUnitTestCIRunner.gd'), '');
    assert.equal(gdUnit4Unusable(project), null, 'and one with the runner is usable');

    assert.deepEqual(
      [
        ...autoloadPaths(
          { autoload: { A: '*res://a.gd', B: 'res://b.gd', C: '*uid://nowhere', D: 3 } },
          project,
        ),
      ],
      [
        ['A', 'a.gd'],
        ['B', 'b.gd'],
      ],
      'the star is dropped, and what is not a path of the project is left out',
    );

    const file = join(project, 'mark.json');
    const mark = {
      takenAt: 5,
      projectPath: null,
      runStartedAt: 4,
      coveredMs: 100,
      totals: {
        startedAt: 1,
        lastFrameAt: 2,
        frames: 1,
        complete: false,
        unreadable: 0,
        functions: { 'res://a.gd::3::A.f': { calls: 1, selfSeconds: 0.5, totalSeconds: 1 } },
      },
    };
    assert.equal(readProfileMark(file), null, 'no mark yet');
    assert.equal(writeProfileMark(file, mark), true);
    assert.deepEqual(
      Object.entries(readProfileMark(file)?.totals.functions ?? {}),
      Object.entries(mark.totals.functions),
    );
    assert.equal(readProfileMark(file)?.coveredMs, 100);
    writeFileSync(file, '{"takenAt":"soon"}');
    assert.equal(readProfileMark(file), null, 'a mark that is not one is no mark');
  } finally {
    sweep(project);
  }
}

/**
 * An uninstall takes out an addon that is a link to a folder that has gone, and the addons folder
 * with it once nothing else is there. Reported as removed rather than as nothing to do.
 */
export function testAnUninstallRemovesALinkWhoseFolderIsGone(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-dead-link-'));
  try {
    mkdirSync(join(project, 'addons'), { recursive: true });
    const elsewhere = join(project, 'elsewhere');
    mkdirSync(elsewhere);
    const link = join(project, 'addons', 'gdharness_runtime');
    symlinkSync(elsewhere, link, 'junction');
    rmSync(elsewhere, { recursive: true });
    assert.equal(existsSync(link), false, 'the link points at nothing');
    assert.deepEqual(removeAddons(project), [link, join(project, 'addons')]);
    assert.equal(existsSync(join(project, 'addons')), false, 'and the folder it sat in is gone with it');
    assert.deepEqual(removeAddons(project), [], 'a second uninstall finds nothing');
  } finally {
    sweep(project);
  }
}

/**
 * Which changelog section a change is listed under, by the files it touched.
 *
 * The split exists because a pull request title says what changed and not how far it reaches. Two
 * projects downstream read one flat list of titles on the same day and both took a release for a
 * fixture that changes nothing they install, while the one that answered their problem sat
 * unmentioned a number below.
 *
 * Asserted in both directions in one place, because the failure that matters is a shipped change
 * filed as repository-only: that is the one nobody upgrades for. The reverse is noise.
 */
export function testChangelogReach(): void {
  const installed: string[][] = [
    ['src/server.ts'],
    ['src/godot/addons/gdharness_runtime/runtime_queries.gd'],
    ['package.json', 'bun.lock'],
    ['README.md'],
    ['LICENSE'],
    ['scripts/build-release.ts'],
    // One shipped file is enough: a fix and the fixture proving it is a change you install.
    ['src/junit.ts', 'test/regressions.ts'],
  ];
  for (const files of installed) {
    assert.equal(shipsToUsers(files), true, `${files.join(', ')} reaches an installed copy`);
  }

  const repositoryOnly: string[][] = [
    ['test/regressions.ts'],
    ['test/support/server.ts'],
    ['AGENTS.md'],
    ['.github/workflows/ci.yml'],
    ['.github/CONTRIBUTING.md'],
    ['docs/architecture.md'],
    ['scripts/install-godot.ts'],
    ['biome.json', 'tsconfig.json'],
  ];
  for (const files of repositoryOnly) {
    assert.equal(shipsToUsers(files), false, `${files.join(', ')} stays in the repository`);
  }

  // The version-bump pull request is not something a release carries, it is the release, and it
  // touches two shipped files. It is dropped by its label before reach is ever asked.
  assert.equal(shipsToUsers(['package.json', 'server.json']), true);

  // Every squash subject carries its number, and a range that landed nothing lists nothing rather
  // than throwing, which is what an empty compare answers with.
  assert.deepEqual(pullRequestNumbers(['A thing that happened (#274)', 'Another (#275)']), [274, 275]);
  assert.deepEqual(pullRequestNumbers(['Body lines mention (#99) but the subject does not\n\n(#98)']), []);
  assert.deepEqual(pullRequestNumbers([]), []);

  // A release tag left on the history from before the rewrite is found again by its subject, the
  // newest match when a subject repeats, and never by a line of some other commit's body.
  const history = [
    { sha: 'c3', message: 'Fix a thing (#1200)' },
    { sha: 'c2', message: 'Release v1.3.6 (#1195)\n\nThe body.' },
    { sha: 'c1', message: 'Release v1.3.6 (#1195)' },
    { sha: 'c0', message: 'Unrelated\n\nRelease v1.3.6 (#1195)' },
  ];
  assert.equal(counterpart('Release v1.3.6 (#1195)', history), 'c2');
  assert.equal(counterpart('Release v1.3.5 (#1190)', history), undefined);
  assert.equal(counterpart('Release v1.3.6 (#1195)', history.slice(3)), undefined);
}

/**
 * The ordering an update notice is decided by.
 *
 * Getting this wrong in either direction is bad in its own way: too eager and every session is
 * told to install something it already has, too shy and a release goes unmentioned forever.
 */
export function testVersionOrdering(): void {
  const newer: [string, string][] = [
    ['0.4.3', '0.4.2'],
    ['0.5.0', '0.4.9'],
    ['1.0.0', '0.99.99'],
    ['0.4.10', '0.4.9'],
    ['1.0.0', '1.0.0-rc.1'],
  ];
  for (const [candidate, current] of newer) {
    assert.ok(isNewer(candidate, current), `${candidate} should count as newer than ${current}`);
  }
  const notNewer: [string, string][] = [
    ['0.4.2', '0.4.2'],
    ['0.4.1', '0.4.2'],
    ['0.4.2-rc.1', '0.4.2'],
    ['0.4.2+build.7', '0.4.2'],
    ['0.9.9', '1.0.0'],
  ];
  for (const [candidate, current] of notNewer) {
    assert.ok(!isNewer(candidate, current), `${candidate} should not count as newer than ${current}`);
  }
}

/**
 * The lifecycle log says when each server started and ended, why it ended, and which one replaced
 * which, and editor_status names where it is.
 *
 * Asked for from game-b, where the client twice restarted a healthy server mid-call and nothing
 * could say why: a client closing its end, a signal, a crash and a reconnect all looked the same.
 * Each way out is taken here and its line read. A kill on Windows is TerminateProcess, which no
 * handler sees, so the signal is taken where there is one to take. There a missing ended line is
 * itself the answer. The ended line's calls in flight and the cap on the file are rendered
 * directly, since no fixture holds a call open across a server's end or writes a megabyte of lines.
 */
export async function testTheLifecycleLogSaysHowAServerEnded(): Promise<void> {
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-lifecycle-'));
  const project = join(runtime, 'project');
  mkdirSync(project);
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  const log = join(runtime, 'servers.log');
  const linesOf = (pid: number | undefined): Record<string, unknown>[] =>
    (existsSync(log) ? readFileSync(log, 'utf8') : '')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => asObject(JSON.parse(line), `the log line ${line}`))
      .filter((line) => line['pid'] === pid);
  const exited = (server: ServerProcess): Promise<void> =>
    server.exited
      ? Promise.resolve()
      : new Promise((done) => {
          server.child.once('exit', () => {
            done();
          });
        });
  const servers: ServerProcess[] = [];
  const start = async (): Promise<ServerProcess> => {
    const server = new ServerProcess({ env: { GDHARNESS_RUNTIME_DIR: runtime, GDHARNESS_PROJECT: project } });
    servers.push(server);
    await server.initialize('regression-test');
    return server;
  };
  try {
    const closed = await start();
    const status = parseTextContent(
      await closed.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    assert.equal(
      get(status, 'server', 'lifecycleLog'),
      log,
      `editor_status names the log: ${JSON.stringify(get(status, 'server'))}`,
    );
    closed.child.stdin?.end();
    await exited(closed);
    // A server that lives past its parent check writes a `parent` line before it ends, whatever
    // the machine's load made the call take. The log promises the other three, in order.
    const told = linesOf(closed.child.pid).filter((line) => line['event'] !== 'parent');
    assert.deepEqual(
      told.map((line) => line['event']),
      ['started', 'client', 'ended'],
      `a server whose client closed its end: ${JSON.stringify(told)}`,
    );
    const [started, client, ended] = told;
    assert.equal(get(started, 'project'), project, JSON.stringify(started));
    assert.equal(get(started, 'ppid'), process.pid, `started by this process: ${JSON.stringify(started)}`);
    assert.equal(get(client, 'client', 'name'), 'gdharness-test', JSON.stringify(client));
    assert.equal(
      get(client, 'version'),
      SERVER_VERSION,
      `the line's version is the server's: ${JSON.stringify(client)}`,
    );
    assert.equal(get(ended, 'cause'), 'stdin:end', JSON.stringify(ended));
    assert.equal(get(ended, 'client'), 'gdharness-test 1.0.0', JSON.stringify(ended));
    assert.deepEqual(get(ended, 'inFlight'), [], JSON.stringify(ended));

    if (process.platform !== 'win32') {
      const signalled = await start();
      signalled.child.kill('SIGTERM');
      await exited(signalled);
      const last = linesOf(signalled.child.pid).at(-1);
      assert.equal(get(last, 'cause'), 'SIGTERM', `a server ended by a signal: ${JSON.stringify(last)}`);
    }

    // The newer of two servers of one project says which it replaced, and the older, once it sees
    // the announcement move, says which replaced it.
    const older = await start();
    for (
      let waited = 0;
      waited < 10_000 && readAnnouncement(announcementPath(project))?.pid !== older.child.pid;
      waited += 100
    ) {
      await delay(100);
    }
    const newer = await start();
    const replaced = linesOf(newer.child.pid).find((line) => line['event'] === 'replaced');
    assert.equal(
      get(replaced, 'predecessor'),
      older.child.pid,
      `the newer names the older: ${JSON.stringify(linesOf(newer.child.pid))}`,
    );
    await Promise.race([exited(older), delay(30_000)]);
    const superseded = linesOf(older.child.pid).at(-1);
    assert.deepEqual(
      [get(superseded, 'cause'), get(superseded, 'successor')],
      ['superseded', newer.child.pid],
      `and the older names the newer: ${JSON.stringify(superseded)}`,
    );

    assert.deepEqual(
      callsInFlight(
        [
          { tool: 'editor_run', op: 'check', startedAt: 1_000 },
          { tool: 'editor_status', op: '', startedAt: 2_500 },
        ],
        4_000,
      ),
      [
        { tool: 'editor_run', op: 'check', runningMs: 3_000 },
        { tool: 'editor_status', runningMs: 1_500 },
      ],
      'calls in flight are named with how long each had run',
    );

    // The cap: a full log moves aside and the next line starts a fresh one.
    const kept = process.env['GDHARNESS_RUNTIME_DIR'];
    process.env['GDHARNESS_RUNTIME_DIR'] = runtime;
    try {
      writeFileSync(log, `${'x'.repeat(LIFECYCLE_LOG_LIMIT)}\n`);
      writeLifecycle('probe');
    } finally {
      if (kept === undefined) {
        delete process.env['GDHARNESS_RUNTIME_DIR'];
      } else {
        process.env['GDHARNESS_RUNTIME_DIR'] = kept;
      }
    }
    assert.equal(statSync(`${log}.1`).size, LIFECYCLE_LOG_LIMIT + 1, 'the full log is moved aside');
    assert.deepEqual(
      linesOf(process.pid).map((line) => line['event']),
      ['probe'],
      'and the next line starts a fresh one',
    );

    // A field may not stand in for the line's own pid, version or event, and an unwritable log
    // never throws out of the server.
    process.env['GDHARNESS_RUNTIME_DIR'] = runtime;
    try {
      writeLifecycle('real', { pid: 1, version: '0.0.0', event: 'forged', project: 'p' });
      const real = linesOf(process.pid).at(-1);
      assert.deepEqual(
        [get(real, 'event'), get(real, 'pid'), get(real, 'version') === '0.0.0', get(real, 'project')],
        ['real', process.pid, false, 'p'],
        `the line's own fields win and a free one is kept: ${JSON.stringify(real)}`,
      );
      const blocker = join(runtime, 'not-a-folder');
      writeFileSync(blocker, '');
      process.env['GDHARNESS_RUNTIME_DIR'] = join(blocker, 'inside');
      assert.doesNotThrow(() => {
        writeLifecycle('unwritable');
      }, 'a log that cannot be written is not thrown');
    } finally {
      if (kept === undefined) {
        delete process.env['GDHARNESS_RUNTIME_DIR'];
      } else {
        process.env['GDHARNESS_RUNTIME_DIR'] = kept;
      }
    }
  } finally {
    for (const server of servers) {
      await server.stop();
    }
    sweep(runtime);
  }
}

/**
 * A version the checker has already judged too old to use is not handed to the caller.
 *
 * The cache outlives the process that wrote it, so a restarted server starts holding an answer
 * obtained hours earlier. On its first tool call `refresh()` runs, sees the window has passed and
 * starts a fetch, and `notice()` used to answer with the stale version anyway, upgrade command and
 * release-notes link included. A project on a machine where four releases went out in a day was
 * told by a freshly started server to install a version and a half behind, and the call after that
 * named the right one.
 *
 * Asserted without the network in either direction: `refresh()` sets `checking` before it awaits
 * anything, so both readings below are taken in the same tick and do not depend on the registry
 * answering, or existing. The registry stands in as a request that never settles, which holds the
 * checker in the one state this is about for as long as the assertions take.
 */
export function testAStaleUpdateAnswerIsNotHandedOut(): void {
  const home = mkdtempSync(join(tmpdir(), 'gdharness-stale-notice-'));
  const environment = {
    HOME: home,
    LOCALAPPDATA: home,
    XDG_CACHE_HOME: home,
    GDHARNESS_NO_UPDATE_CHECK: '',
  };
  const seed = (checkedAt: number): void => {
    writeFileSync(cacheFile(environment), JSON.stringify({ checkedAt, latest: '99.9.9' }), 'utf8');
  };
  // The window itself rather than a second copy of it, so that shortening one does not leave this
  // fixture seeding a timestamp on the other side of a boundary it no longer describes.
  const window = CACHE_MS;
  const pending = (): Promise<string | null> =>
    new Promise<string | null>(() => {
      // Never settles.
    });

  try {
    // The witness first: an answer inside the window is reported, so the silence below is this
    // guard and not the notice having stopped working altogether.
    seed(Date.now());
    const fresh = new UpdateCheck('0.1.0', environment, pending);
    fresh.refresh();
    assert.equal(fresh.notice()?.latest, '99.9.9', 'an answer still inside the window is reported');

    seed(Date.now() - window - 60_000);
    const stale = new UpdateCheck('0.1.0', environment, pending);
    assert.equal(
      stale.notice()?.latest,
      '99.9.9',
      'the cache is read at construction, which is what makes it available to say',
    );
    stale.refresh();
    assert.equal(stale.notice(), null, 'and it is withheld once a refresh for it is in flight');
  } finally {
    sweep(home);
  }
}

/**
 * A server that has just started asks the registry, whatever answer the machine already holds.
 *
 * The cache is one file per user, not per session, so whichever process asked first decides what
 * every server started afterwards believes for the rest of the window. Measured on this machine
 * while the window was four hours: the file named 0.13.34, taken 102 minutes earlier, and 0.13.35
 * and 0.13.36 shipped under it. A session running 0.13.34 was told nothing, because the answer in
 * hand was not newer than the version it was running, and a reconnect, which is the one moment
 * somebody is deliberately finding out whether they are current, started a server that read the
 * same file and asked nobody.
 *
 * The registry is counted rather than reached. Whether a check was started is the whole of what
 * this is about, and a server that asked and one that quoted somebody else's answer are the same
 * object from outside.
 */
export async function testAFreshServerAsksRatherThanInheritingAnAnswer(): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gdharness-fresh-ask-'));
  const environment = {
    HOME: home,
    LOCALAPPDATA: home,
    XDG_CACHE_HOME: home,
    GDHARNESS_NO_UPDATE_CHECK: '',
  };

  try {
    // Written now, so nothing about it is stale and the old rule would have declined to ask.
    writeFileSync(
      cacheFile(environment),
      JSON.stringify({ checkedAt: Date.now(), latest: '0.13.34' }),
      'utf8',
    );

    let asks = 0;
    const registry = (): Promise<string | null> => {
      asks += 1;
      return Promise.resolve('0.13.36');
    };
    const check = new UpdateCheck('0.13.34', environment, registry);

    assert.equal(check.notice(), null, 'the inherited answer is not newer, so there is nothing to say');
    check.refresh();
    assert.equal(asks, 1, 'and the server asks anyway, because it has just started');

    // Settled, so what the registry said is taken up rather than merely requested.
    await new Promise((settle) => {
      setTimeout(settle, 0);
    });
    assert.equal(check.notice()?.latest, '0.13.36', 'the release published since is what it reports');

    check.refresh();
    assert.equal(asks, 1, 'and a second call inside the window asks nothing further');
  } finally {
    sweep(home);
  }
}

/**
 * The window an answer stands for is short enough that a release is worth publishing at all.
 *
 * This is the only automatic path by which a running session learns a newer gdharness exists, and
 * the project publishes several times in a day. Every hour on this number is an hour in which a
 * downstream session goes on working against a version that has been superseded, having been told
 * nothing, and the fix is already on npm. Raising it means saying so here in the same change.
 */
export function testTheUpdateWindowTracksHowOftenThisShips(): void {
  assert.ok(
    CACHE_MS <= 15 * 60 * 1000,
    `an answer stands for ${Math.round(CACHE_MS / 60_000)} minutes, which is longer than the gap ` +
      'between releases here; a session would miss most of them',
  );
  // And not so short that a working session is asking on most of its tool calls.
  assert.ok(CACHE_MS >= 60 * 1000, 'but not so short that it asks on every other call');
}

/**
 * The registry is npm, or somewhere else over https, and never anything but those.
 *
 * Naming a mirror is the operator's own file rather than anything a tool call can reach, but the
 * value still arrives as a string and the property worth keeping is that this module talks over
 * https or not at all. A mistyped one falls back rather than stopping the server, because refusing
 * to start over a misspelt mirror is worse than asking npm.
 */
export function testTheRegistryIsHttpsOrNpm(): void {
  const npm = 'https://registry.npmjs.org/gdharness/latest';
  assert.equal(registryFor({}), npm, 'nothing named is npm');
  assert.equal(registryFor({ GDHARNESS_REGISTRY: '' }), npm, 'and so is an empty one');
  assert.equal(
    registryFor({ GDHARNESS_REGISTRY: 'https://npm.inside.example/' }),
    'https://npm.inside.example/gdharness/latest',
    'an https mirror is asked instead, for the same document',
  );
  for (const wrong of ['http://npm.inside.example', 'file:///etc/passwd', 'npm.inside.example', '::']) {
    assert.equal(registryFor({ GDHARNESS_REGISTRY: wrong }), npm, `${wrong} falls back to npm`);
  }
}

/**
 * A mirror's address keeps its own query and loses its fragment, and the document's path goes on
 * the address's path rather than on the end of its text.
 */
export function testAMirrorWithAQueryOrFragmentStillNamesTheDocument(): void {
  const at = (named: string): string => registryFor({ GDHARNESS_REGISTRY: named });
  assert.equal(
    at('https://npm.inside.example/?token=abc'),
    'https://npm.inside.example/gdharness/latest?token=abc',
  );
  assert.equal(at('https://npm.inside.example/#frag'), 'https://npm.inside.example/gdharness/latest');
  assert.equal(
    at('https://npm.inside.example/npm/?a=1'),
    'https://npm.inside.example/npm/gdharness/latest?a=1',
  );
  assert.equal(at('https://npm.inside.example/npm//'), 'https://npm.inside.example/npm/gdharness/latest');
  assert.equal(at('https://npm.inside.example:8443'), 'https://npm.inside.example:8443/gdharness/latest');
}

/**
 * Versions are ordered as semantic versions are: two prereleases of one version by their
 * identifiers, and a leading `v` is not a major version of 0.
 */
export function testPrereleasesAndALeadingVOrderAsSemanticVersionsDo(): void {
  const newer: [string, string][] = [
    ['1.3.10', '1.3.9'],
    ['v1.3.10', '1.3.9'],
    ['1.3.10', 'v1.3.9'],
    ['v2.0.0', 'v1.9.9'],
    ['1.0.0-rc.2', '1.0.0-rc.1'],
    ['1.0.0-rc.10', '1.0.0-rc.9'],
    ['1.0.0-beta', '1.0.0-alpha'],
    ['1.0.0-rc.1', '1.0.0-rc'],
    ['1.0.0-alpha.beta', '1.0.0-alpha.1'],
    ['1.0.0', '1.0.0-rc.1'],
    ['0.1.0', 'dev'],
    [' 1.3.10', '1.3.9'],
  ];
  for (const [candidate, current] of newer) {
    assert.equal(isNewer(candidate, current), true, `${candidate} is newer than ${current}`);
    assert.equal(isNewer(current, candidate), false, `and ${current} is not newer than ${candidate}`);
  }
  for (const same of [
    ['1.0.0-rc.1', '1.0.0-rc.1'],
    ['1.2.3+b2', '1.2.3+b1'],
    ['v1.2.3', '1.2.3'],
  ] as const) {
    assert.equal(isNewer(same[0], same[1]), false, `${same[0]} is not newer than ${same[1]}`);
  }
}

/**
 * The update check keeps its answer in the folder every other tool keeps its cache in, makes no
 * folder when it is off, and does not trust an answer dated ahead of the clock.
 */
export async function testTheUpdateCheckKeepsItsCacheWithTheOthersAndDistrustsAFutureAnswer(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-update-folder-'));
  try {
    const environment = {
      XDG_CACHE_HOME: join(root, 'xdg'),
      LOCALAPPDATA: join(root, 'local'),
      HOME: join(root, 'home'),
      GDHARNESS_NO_UPDATE_CHECK: '',
    };
    assert.equal(
      cacheFile(environment),
      join(cacheHome(environment), 'update-check.json'),
      'the file is in the folder the cache owner names, with both variables set',
    );
    const off = { ...environment, XDG_CACHE_HOME: join(root, 'off-xdg'), GDHARNESS_NO_UPDATE_CHECK: '1' };
    const quiet = new UpdateCheck('0.1.0', off, () => Promise.resolve(null));
    quiet.refresh();
    assert.equal(existsSync(join(root, 'off-xdg')), false, 'a check that is off makes no cache folder');
    assert.equal(quiet.notice(), null);

    // An answer dated a year ahead is asked about again, and a clock set back does the same.
    let asks = 0;
    const down = (): Promise<string | null> => {
      asks += 1;
      return Promise.resolve(null);
    };
    const settle = (): Promise<void> =>
      new Promise((done) => {
        setTimeout(done, 0);
      });
    const now = Date.now();
    writeFileSync(
      cacheFile(environment),
      JSON.stringify({ checkedAt: now + 365 * 24 * 3600_000, latest: '99.9.9' }),
    );
    const check = new UpdateCheck('0.1.0', environment, down);
    check.refresh(now);
    await settle();
    assert.equal(asks, 1, 'the first ask is made');
    assert.equal(
      check.notice(now)?.latest,
      '99.9.9',
      'and the kept one is still named while the registry is down',
    );
    check.refresh(now + 3 * 3600_000);
    await settle();
    assert.equal(asks, 2, "asked again once the retry window has passed, not only at the answer's date");

    // A good answer taken now, then the clock set back two hours: the next look asks again.
    let lookups = 0;
    const good = new UpdateCheck('0.1.0', environment, () => {
      lookups += 1;
      return Promise.resolve('99.9.9');
    });
    good.refresh(Date.now());
    await settle();
    good.refresh(Date.now() - 2 * 3600_000);
    await settle();
    assert.equal(lookups, 2, 'a clock set back two hours does not hold the asking off until it catches up');

    // The same after a failure, whose retry window is dated by the clock that was set back.
    asks = 0;
    const failing = new UpdateCheck('0.1.0', { ...environment, XDG_CACHE_HOME: join(root, 'other') }, down);
    failing.refresh(now);
    await settle();
    failing.refresh(now - 2 * 3600_000);
    await settle();
    assert.equal(asks, 2, 'a retry window dated by a clock set back is not waited out');
  } finally {
    sweep(root);
  }
}

/**
 * A registry that answers nothing is asked again on a window that doubles, and never inside it.
 * Counted with a registry that answers null, and then one that rejects.
 */
export async function testARegistryThatIsDownIsAskedOnADoublingWindow(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-update-retry-'));
  try {
    const environment = { XDG_CACHE_HOME: root, GDHARNESS_NO_UPDATE_CHECK: '' };
    const settle = (): Promise<void> =>
      new Promise((done) => {
        setTimeout(done, 0);
      });
    for (const failure of [
      (): Promise<string | null> => Promise.resolve(null),
      (): Promise<string | null> => Promise.reject(new Error('the registry is down')),
    ]) {
      let asks = 0;
      const check = new UpdateCheck('0.1.0', environment, () => {
        asks += 1;
        return failure();
      });
      const base = Date.now() + 10 * 24 * 3600_000;
      const at = async (seconds: number): Promise<number> => {
        check.refresh(base + seconds * 1000);
        await settle();
        return asks;
      };
      assert.equal(await at(0), 1, 'the first ask is made');
      assert.equal(await at(29), 1, 'nothing is asked inside the first window of thirty seconds');
      assert.equal(await at(30), 2, 'and the second is asked as it ends');
      assert.equal(await at(89), 2, 'the window then doubles, so nothing is asked inside sixty seconds');
      assert.equal(await at(90), 3, 'and the third is asked as that ends');
      assert.equal(await at(90 + 119), 3, 'and the next window is one hundred and twenty seconds');
      assert.equal(await at(90 + 120), 4);
    }
  } finally {
    sweep(root);
  }
}

/**
 * The update notice reaches the agent, once, and says what to do about it.
 *
 * Driven off a seeded cache rather than the registry: the point is the answer a tool carries, and
 * a fixture that needs the network to make that assertion is one that fails on a train. The server
 * is pointed at a port nothing listens on, because a server that has just started asks whatever the
 * cache holds, and npm answering first would replace the seeded version with the real one and leave
 * nothing to report. So this also holds for a check that failed: an answer already in hand is still
 * worth saying, and offline and behind is the state where it is worth saying most.
 *
 * The dead port on its own proves nothing about whether the variable was read, since npm being slow
 * looks the same from here. That is why this failed on one platform of three and passed on the
 * other two. What the variable maps to is asserted in `testTheRegistryIsHttpsOrNpm`, and that the
 * environment reaches a spawned server's checker at all is what the off-switch fixture below shows.
 */
export async function testUpdateNoticeRidesOnAnAnswer(): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gdharness-update-home-'));
  // The empty string is how a fixture asks for the check that every other server here has turned
  // off: this is the one fixture that is about the notice, so it opts back in explicitly.
  const environment = {
    HOME: home,
    LOCALAPPDATA: home,
    XDG_CACHE_HOME: home,
    GDHARNESS_NO_UPDATE_CHECK: '',
    GDHARNESS_REGISTRY: 'https://127.0.0.1:1',
  };
  try {
    writeFileSync(
      cacheFile(environment),
      JSON.stringify({ checkedAt: Date.now(), latest: '99.9.9' }),
      'utf8',
    );
    await withStdioServer(async (_call, request) => {
      const carrying = await request('tools/call', { name: 'editor_status', arguments: {} });
      const first = textOf(carrying) ?? '';
      assert.match(first, /update_available/, 'the first answer should carry the notice');
      assert.match(first, /99\.9\.9/, 'naming the version that is out');
      assert.match(first, /releases\/tag\/v99\.9\.9/, 'and where the notes for it are');
      // Under the runner that is actually running, and with no path: the reader who installed
      // with bunx may have no Node, and upgrade takes the directory it is run in.
      assert.match(
        first,
        /(?:npx -y|bunx) gdharness@99\.9\.9 upgrade/,
        'and the command that takes it, spelled for this runtime',
      );
      assert.doesNotMatch(first, /upgrade <project>/, 'without a placeholder path to fill in');
      // Agreement first, in either form the user gives it: a project whose own instructions say to
      // upgrade on every release was told to wait for a yes anyway, setting the notice against
      // the user it was written for.
      const block = asArray(get(carrying, 'result', 'content'))
        .map((one) => String(get(one, 'text')))
        .find((one) => one.includes('"update_available"'));
      const told = get(JSON.parse(block ?? '{}'), 'update_available', 'what_to_do');
      assert.match(String(told), /only with their agreement: a yes now, or a standing instruction of theirs/);
      assert.match(String(told), /Without either, offer it and wait/);

      // A notice is a block of its own, so the answer it rides on has to still read as the
      // answer. Anything that takes the blocks as one document gets two JSON documents end to
      // end and reads a tool that answered perfectly well as one that answered nothing.
      const answer = parseTextContent(carrying);
      assert.ok(
        isRecord(answer) && isRecord(answer['editor']) && isRecord(answer['godot']),
        `the answer under the notice should still be readable: ${first}`,
      );

      // The second answer is read as an answer before it is read for the absence of the notice.
      // "Does not mention update_available" is true of a crash and of a refusal, so on its own it
      // would pass against a server that had stopped answering editor_status at all.
      const again = await request('tools/call', { name: 'editor_status', arguments: {} });
      const second = textOf(again) ?? '';
      const payload = parseTextContent(again);
      assert.ok(
        isRecord(payload) && isRecord(payload['editor']) && isRecord(payload['godot']),
        `the second answer should still be an editor_status answer: ${second}`,
      );
      assert.doesNotMatch(second, /update_available/, 'and it should not repeat the notice');
    }, environment);
  } finally {
    sweep(home);
  }
}

/**
 * The check can be turned off, and off means no cache is even read.
 *
 * It is one request to one host and nothing about the project goes with it, but a dev machine
 * that is not supposed to talk to the internet is a real thing, and a switch that only silences
 * the message would not be one.
 */
export async function testUpdateCheckHasAnOffSwitch(): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gdharness-update-off-'));
  const environment = {
    HOME: home,
    LOCALAPPDATA: home,
    XDG_CACHE_HOME: home,
    GDHARNESS_NO_UPDATE_CHECK: '1',
  };
  try {
    writeFileSync(
      cacheFile(environment),
      JSON.stringify({ checkedAt: Date.now(), latest: '99.9.9' }),
      'utf8',
    );
    await withStdioServer(async (_call, request) => {
      // Read as an answer first. A server that refused editor_status outright would carry no
      // notice either, and this fixture is about a switch, not about the tool going quiet.
      const answered = await request('tools/call', { name: 'editor_status', arguments: {} });
      const said = textOf(answered) ?? '';
      const payload = parseTextContent(answered);
      assert.ok(
        isRecord(payload) && isRecord(payload['editor']) && isRecord(payload['godot']),
        `editor_status should still answer with the switch on: ${said}`,
      );
      assert.doesNotMatch(
        said,
        /update_available/,
        'GDHARNESS_NO_UPDATE_CHECK should stop the notice as well as the request',
      );
    }, environment);
  } finally {
    sweep(home);
  }
}

/**
 * Nothing the skill writes escapes a backtick.
 *
 * A generated name went into `SKILL.md` as `\`debug_control\``, rendering the backslashes rather
 * than a code span, while the same generated sentence in `references/tools.md` was clean. The cause
 * is that a `${}` substitution is ordinary JavaScript and owes the template around it no escaping,
 * so a nested template that escapes as if it did emits the backslash it meant to hide.
 *
 * Held over every file rather than that one line, and as an absence with nothing in it to list, so
 * a substitution added later is covered without anybody remembering this.
 */
export function testTheSkillWritesNoEscapedBackticks(): void {
  const written = skillFiles('0.0.0');
  assert.ok(written.size >= 2, `the skill should write the page and its reference: ${written.size}`);
  for (const [name, contents] of written) {
    const offending = contents.split('\n').filter((line) => line.includes('\\`'));
    assert.deepEqual(offending, [], `${name} renders backslashes where it means code spans`);
    // The positive half, on the line that broke rather than as a count: a pair of files with no
    // backticks in them at all satisfies the absence above exactly as well as a pair that renders
    // every one of them, and a count over the whole reference moves whenever a tool does.
    const sentence = contents.split('\n').find((line) => line.includes('Every call takes'));
    assert.ok(sentence, `${name} should carry the generated sentence`);
    assert.match(sentence, /`projectPath`/, `${name} should render its code spans as code spans`);
  }
}

/**
 * An audit that could not reach the advisories is not an audit that passed.
 *
 * `bun audit` exits 1 for two unrelated things: a dependency with a known vulnerability, and
 * registry.npmjs.org not answering. The workflows ran it bare, so a 503 read as a failed audit and
 * stopped a build, on the same afternoon a different third-party outage stopped a release. Retrying
 * the outage is the fix, and it is the retry that has to be got right rather than the command:
 * classify a real finding as an outage and the build retries three times and then fails, which is
 * merely slow, but classify an outage as clean and a release ships having cleared nothing.
 *
 * So both directions are asserted with the real output of each, and the finding is the one that
 * matters. Matching on the transport rather than on "printed no advisories" is what keeps them
 * apart: a clean audit and an unreachable one both name no advisory.
 */
export function testAnAuditThatCouldNotAskIsNotAnAuditThatPassed(): void {
  assert.equal(
    serviceDidNotAnswer('error: POST https://registry.npmjs.org/-/npm/v1/security/advisories/bulk - 503'),
    true,
    'the 503 that stopped a build is an outage',
  );
  for (const transport of [
    'error: POST https://registry.npmjs.org/-/npm/v1/security/advisories/bulk - 429',
    'error: connect ECONNREFUSED 104.16.0.35:443',
    'error: fetch failed',
    'error: socket hang up',
  ]) {
    assert.equal(serviceDidNotAnswer(transport), true, `${transport} is the service, not the tree`);
  }

  // A real finding, which must never be retried and never be taken for an outage. The version is
  // the trap, and it caught this classifier rather than being invented for the fixture: a package
  // at 1.502.0 puts a bare 502 between two word boundaries, so a status code matched anywhere in
  // the output reads a genuine advisory as an outage and waits it out instead of failing.
  const finding = [
    'bun audit v1.4.2 (744846f84)',
    '',
    'some-package  1.502.0',
    'Severity: high - Prototype Pollution in some-package',
    'https://github.com/advisories/GHSA-p6mc-m468-83gg',
    '',
    '1 vulnerability (1 high)',
  ].join('\n');
  assert.equal(
    serviceDidNotAnswer(finding),
    false,
    'a reported vulnerability is the audit working, and retrying it would be waiting out a real finding',
  );
}

/** The names a project in each kind of checkout has: a plain repository, worktrees and none. */
export function testARepositoryIsNamedByTheFolderHoldingItsSharedGitFolder(): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-repository-'));
  try {
    const plain = join(root, 'plain-game');
    mkdirSync(join(plain, '.git'), { recursive: true });
    mkdirSync(join(plain, 'client', 'game', 'scenes'), { recursive: true });
    assert.equal(repositoryNameOf(plain), 'plain-game', 'a plain repository has its folder name');
    assert.equal(
      repositoryNameOf(join(plain, 'client', 'game')),
      'plain-game',
      'a project nested below the root has its repository name',
    );

    const entry = join(root, 'main-game', '.git', 'worktrees', 'branch');
    mkdirSync(entry, { recursive: true });
    writeFileSync(join(entry, 'commondir'), '../..\n');
    const absolute = join(root, 'trees', 'absolute');
    mkdirSync(join(absolute, 'game'), { recursive: true });
    writeFileSync(join(absolute, '.git'), `gitdir: ${entry.replaceAll('\\', '/')}\n`);
    assert.equal(repositoryNameOf(join(absolute, 'game')), 'main-game', 'a worktree with an absolute gitdir');
    const relatively = join(root, 'trees', 'relative');
    mkdirSync(relatively, { recursive: true });
    writeFileSync(join(relatively, '.git'), 'gitdir: ../../main-game/.git/worktrees/branch\n');
    assert.equal(repositoryNameOf(relatively), 'main-game', 'a worktree with a relative gitdir');

    const broken = join(root, 'broken');
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, '.git'), 'not a pointer\n');
    assert.equal(repositoryNameOf(broken), null, 'a .git file that points nowhere names none');

    const loose = join(root, 'loose', 'project');
    mkdirSync(loose, { recursive: true });
    assert.equal(repositoryNameOf(loose), null, 'a project in no repository has none');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The shapes of checkout the repository finder reads, and what each name is. */
export function testARepositoryIsNamedFromItsRealPathAndNeverForABareOne(): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-repository-real-'));
  try {
    const plain = join(root, 'plain-game');
    mkdirSync(join(plain, '.git'), { recursive: true });
    mkdirSync(join(plain, 'game'), { recursive: true });
    const linked = join(root, 'linked');
    symlinkSync(plain, linked, 'junction');
    assert.equal(repositoryNameOf(join(linked, 'game')), 'plain-game', 'a link is followed to the real name');
    if (process.platform === 'win32') {
      assert.equal(
        repositoryNameOf(join(plain, 'game').toUpperCase()),
        'plain-game',
        'and another letter case of the path reaches the same name',
      );
    }

    // A worktree of a bare repository has no checkout of its own to name.
    const bare = join(root, 'bare.git');
    const entry = join(bare, 'worktrees', 'branch');
    mkdirSync(entry, { recursive: true });
    writeFileSync(join(entry, 'commondir'), '../..\n');
    const tree = join(root, 'bare-tree');
    mkdirSync(join(tree, 'game'), { recursive: true });
    writeFileSync(join(tree, '.git'), `gitdir: ${entry.replaceAll('\\', '/')}\n`);
    assert.equal(repositoryNameOf(join(tree, 'game')), null, 'a bare repository names none');
    const layout = join(root, 'layout');
    const hidden = join(layout, '.bare', 'worktrees', 'main');
    mkdirSync(hidden, { recursive: true });
    writeFileSync(join(hidden, 'commondir'), '../..\n');
    mkdirSync(join(layout, 'main', 'game'), { recursive: true });
    writeFileSync(join(layout, 'main', '.git'), 'gitdir: ../.bare/worktrees/main\n');
    assert.equal(repositoryNameOf(join(layout, 'main', 'game')), null, 'nor does the .bare layout');

    // A checkout made with --separate-git-dir: its git folder has no commondir and is its own.
    const separate = join(root, 'Sep', '.git');
    mkdirSync(separate, { recursive: true });
    mkdirSync(join(root, 'sep-checkout', 'game'), { recursive: true });
    writeFileSync(join(root, 'sep-checkout', '.git'), `gitdir: ${separate.replaceAll('\\', '/')}\n`);
    assert.equal(
      repositoryNameOf(join(root, 'sep-checkout', 'game')),
      'Sep',
      'a separate git folder named .git names the folder holding it',
    );
    assert.equal(
      mainCheckoutOf(join(root, 'sep-checkout', 'game')),
      null,
      'and is no worktree of a main checkout',
    );
    const other = join(root, 'Other.git');
    mkdirSync(other, { recursive: true });
    mkdirSync(join(root, 'other-checkout'), { recursive: true });
    writeFileSync(join(root, 'other-checkout', '.git'), `gitdir: ${other.replaceAll('\\', '/')}\n`);
    assert.equal(repositoryNameOf(join(root, 'other-checkout')), null, 'one not named .git names none');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** A linked worktree whose `.git` file cannot be read has no worktrees to list, and no name. */
export function testAnUnreadableWorktreeGitFileListsNoWorktrees(): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-repository-unreadable-'));
  const marker = join(root, 'tree', '.git');
  const denied = process.platform === 'win32' ? [`${process.env['USERNAME'] ?? ''}:(R)`] : [];
  try {
    const entry = join(root, 'main-game', '.git', 'worktrees', 'branch');
    mkdirSync(entry, { recursive: true });
    writeFileSync(join(entry, 'commondir'), '../..\n');
    mkdirSync(join(root, 'tree', 'game'), { recursive: true });
    writeFileSync(marker, `gitdir: ${entry.replaceAll('\\', '/')}\n`);
    if (process.platform === 'win32') {
      spawnSyncHidden('icacls', [marker, '/deny', ...denied]);
    } else {
      chmodSync(marker, 0);
    }
    assert.throws(
      () => readFileSync(marker),
      /EPERM|EACCES/,
      'the file is made unreadable, or this proves nothing',
    );
    assert.deepEqual(worktreeCheckoutsOf(join(root, 'tree', 'game')), [], 'it answers an empty list');
    assert.equal(repositoryNameOf(join(root, 'tree', 'game')), null, 'and names no repository');
  } finally {
    if (process.platform === 'win32') {
      spawnSyncHidden('icacls', [marker, '/remove:d', ...denied.map((one) => one.split(':')[0] ?? '')]);
    } else {
      chmodSync(marker, 0o644);
    }
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * One budget of engines for the whole machine, which every engine gdharness starts waits on.
 *
 * Each game's gate once took four slots of its own checkout's, so a machine running three gates and
 * a session's tools ran twelve engines and every gate ran past its wall clock. The slots are now one
 * directory and one count for the machine, worked out the same way by every tool that starts an
 * engine, and the server's own engines take them too: a headless operation through `runEngine` and a
 * boot check through the engine it holds. Both are held behind a slot this process took, and must
 * still be waiting when it is given back.
 */
// A pinned engine kept in the temporary folder was swept from under every session exporting it.
export function testPinnedToolsInstallOutsideTheTemporaryFolder(): void {
  const cache = join(sep, 'cache');
  const local = join(sep, 'local');
  const runner = join(sep, 'runner');
  const cases: [string, NodeJS.ProcessEnv, string][] = [
    ['the cache home', { XDG_CACHE_HOME: cache, LOCALAPPDATA: local, TEMP: runner }, cache],
    ["the runner's own folder on CI", { RUNNER_TEMP: runner, XDG_CACHE_HOME: cache }, runner],
    ['an empty runner folder counted unset', { RUNNER_TEMP: '', XDG_CACHE_HOME: cache }, cache],
  ];
  for (const [said, env, root] of cases) {
    const expected = root === runner ? join(runner, 'godot-x') : join(root, 'gdharness', 'tools', 'godot-x');
    assert.equal(toolHome('godot-x', env), expected, said);
  }
  const fallback = toolHome('godot-x', { XDG_CACHE_HOME: '', LOCALAPPDATA: local });
  assert.equal(
    fallback,
    process.platform === 'win32'
      ? join(local, 'gdharness', 'tools', 'godot-x')
      : join(homedir(), '.cache', 'gdharness', 'tools', 'godot-x'),
    'an empty cache home falls back',
  );
}

const ENTRY_LAUNCH = { command: 'npx', args: ['-y', 'gdharness@9.9.9'], env: {} };

const TABLE_ENTRY: TomlEntry = {
  header: '[mcp_servers.gdharness]',
  block: (launch) =>
    `[mcp_servers.gdharness]\ncommand = "${launch.command}"\nargs = ["-y", "gdharness@9.9.9"]`,
};

const ARRAY_ENTRY: TomlEntry = {
  header: '[[mcp.providers]]',
  identity: 'name = "gdharness"',
  block: () => '[[mcp.providers]]\nname = "gdharness"\ncommand = "npx"',
  enable: { header: '[mcp]', line: 'enabled = true' },
};

function parseToml(source: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(Bun.TOML.parse(source)));
}

function tablesNamed(source: string, header: string): number {
  return source.split('\n').filter((line) => line.trim() === header).length;
}

// The reader's comments, blank lines and strings are theirs, whatever form our entry was in.
// Every tool that keeps something for the machine finds the same folder, and a relative variable
// names no folder that two processes share.
export function testEveryToolFindsOneCacheFolderAndIgnoresARelativeVariable(): void {
  const absolute = join(sep, 'xdg');
  const local = join(sep, 'local');
  const win = cacheHome({ XDG_CACHE_HOME: absolute, LOCALAPPDATA: local }, 'win32', join(sep, 'home'));
  assert.equal(win, join(absolute, 'gdharness'), 'the cache variable wins on Windows too');
  for (const [said, value] of [
    ['a relative path', 'relative'],
    ['a space', ' '],
    ['an empty variable', ''],
  ] as const) {
    assert.equal(
      cacheHome({ XDG_CACHE_HOME: value }, 'linux', join(sep, 'home')),
      join(sep, 'home', '.cache', 'gdharness'),
      `${said} is not a folder`,
    );
  }
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-cache-home-'));
  try {
    const environment = { HOME: base, XDG_CACHE_HOME: base, LOCALAPPDATA: join(base, 'local') };
    assert.equal(
      dirname(cacheFile(environment)),
      cacheHome(environment),
      'the update check keeps its answer in that folder',
    );
  } finally {
    sweep(base);
  }
}

export function testATomlEntryIsReplacedInPlaceWhateverFormTheFileHoldsIt(): void {
  const fresh = writeToml('', TABLE_ENTRY, ENTRY_LAUNCH);
  assert.deepEqual(parseToml(fresh), {
    mcp_servers: { gdharness: { command: 'npx', args: ['-y', 'gdharness@9.9.9'] } },
  });

  const old = '"gdharness@1.0.0"';
  for (const [said, header] of [
    ['a header with a trailing comment', `[mcp_servers.gdharness] # pinned by hand`],
    ['a header with spaces inside', '[ mcp_servers . gdharness ]'],
    ['a plain header', '[mcp_servers.gdharness]'],
  ] as const) {
    const before = `# top\n${header}\ncommand = "npx"\nargs = ["-y", ${old}]\n\n# Mine: do not touch.\n[mcp_servers.mine]\ncommand = "mine"\n`;
    const written = writeToml(before, TABLE_ENTRY, ENTRY_LAUNCH);
    assert.equal(tablesNamed(written, '[mcp_servers.gdharness]'), 1, `${said}: one table of ours`);
    assert.match(written, /gdharness@9\.9\.9/, `${said}: the new pin`);
    assert.doesNotMatch(written, /gdharness@1\.0\.0/, `${said}: the old pin is gone`);
    assert.match(written, /^# top\n/, `${said}: the comment above`);
    assert.match(
      written,
      /\n\n# Mine: do not touch\.\n\[mcp_servers\.mine]\n/,
      `${said}: their comment and blank line`,
    );
    assert.equal(parseToml(written)['mcp_servers'] !== undefined, true, `${said}: it parses`);
    const removed = removeToml(written, TABLE_ENTRY);
    assert.equal(
      removed,
      '# top\n\n# Mine: do not touch.\n[mcp_servers.mine]\ncommand = "mine"\n',
      `${said}: removal`,
    );
  }

  const withSubTable =
    '[mcp_servers.gdharness]\ncommand = "npx"\n\n[mcp_servers.gdharness.env]\nGODOT_PATH = "/old"\n\n[other]\nx = 1\n';
  const replaced = writeToml(withSubTable, TABLE_ENTRY, ENTRY_LAUNCH);
  assert.equal(
    replaced,
    `${TABLE_ENTRY.block(ENTRY_LAUNCH)}\n\n[other]\nx = 1\n`,
    'a sub-table goes with its table',
  );
  assert.equal(removeToml(withSubTable, TABLE_ENTRY), '[other]\nx = 1\n', 'and leaves nothing behind');

  const twice = `${fresh}\n${fresh.replace('9.9.9', '1.0.0')}`;
  assert.equal(
    tablesNamed(writeToml(twice, TABLE_ENTRY, ENTRY_LAUNCH), '[mcp_servers.gdharness]'),
    1,
    'two become one',
  );
  assert.equal(removeToml(twice, TABLE_ENTRY), '', 'and both come out');

  const crlf = '# mine\r\n[a]\r\nx = 1\r\n';
  const crlfWritten = writeToml(crlf, TABLE_ENTRY, ENTRY_LAUNCH);
  assert.equal(crlfWritten.replace(/\r\n/g, '').includes('\n'), false, 'only Windows line ends');
  assert.equal(removeToml(crlfWritten, TABLE_ENTRY), crlf, 'and back to the file as it was');

  const multiline = 'notes = """\nfirst\n\n\nsecond\n"""\n\n[mcp_servers.gdharness]\ncommand = "npx"\n';
  assert.equal(
    removeToml(multiline, TABLE_ENTRY),
    'notes = """\nfirst\n\n\nsecond\n"""\n',
    'a multi-line string keeps its blank lines',
  );

  const continued = '[mcp_servers.gdharness]\ncommand = "npx"\nargs = [\n  "-y",\n[1, 2],\n]\n\n[z]\n';
  assert.equal(
    removeToml(continued, TABLE_ENTRY),
    '[z]\n',
    'a continuation line starting with a bracket is not a header',
  );
}

export function testATomlEntryWrittenAsKeysIsRefusedNotDuplicated(): void {
  for (const [said, before] of [
    ['dotted keys', 'mcp_servers.gdharness.command = "npx"\n'],
    ['an inline table', '[mcp_servers]\ngdharness = { command = "npx" }\n'],
  ] as const) {
    assert.throws(() => writeToml(before, TABLE_ENTRY, ENTRY_LAUNCH), Refusal, `${said}: write`);
    assert.throws(() => removeToml(before, TABLE_ENTRY), Refusal, `${said}: remove`);
    assert.equal(tomlHas(before, TABLE_ENTRY), false, `${said}: not a header block`);
  }
}

export function testATomlEnableTableKeepsTheByteOrderMarkAndRootKeys(): void {
  const bom = '﻿';
  const written = writeToml(`${bom}model = "x"\n\n[agent]\nname = "a"\n`, ARRAY_ENTRY, ENTRY_LAUNCH);
  assert.equal(
    written.startsWith(`${bom}model = "x"`),
    true,
    'the mark stays first and the root key stays root',
  );
  assert.equal(written.indexOf(bom, 1), -1, 'and appears once');
  assert.deepEqual(parseToml(written.slice(1))['mcp'], {
    enabled: true,
    providers: [{ name: 'gdharness', command: 'npx' }],
  });
  assert.equal(parseToml(written.slice(1))['model'], 'x');
  const again = writeToml(written, ARRAY_ENTRY, ENTRY_LAUNCH);
  assert.equal(again, written, 'a second write changes nothing');
}

export function testAYamlConfigWeCannotReadIsRefusedAndOneWithEmptyKeysIsWritten(): void {
  const path = ['mcp', 'servers', 'gdharness'];
  const empty = writeYaml('mcp:\n', path, { command: 'npx' });
  assert.match(empty, /gdharness:\n\s+command: npx/, 'a key with nothing under it is filled');
  const comment = writeYaml('mcp:\n  servers:\n    # theirs\n', path, { command: 'npx' });
  assert.match(comment, /gdharness:/, 'and so is one holding only a comment');
  for (const broken of ['mcp:\n  servers: {}\nmcp:\n  servers: {}\n', 'a: 1\n---\nb: 2\n']) {
    assert.throws(() => writeYaml(broken, path, {}), Refusal, 'write');
    assert.throws(() => removeYaml(broken, path), Refusal, 'remove');
    assert.equal(parsedYamlHas(broken, path), false, 'and it holds nothing of ours');
  }
  const crlf = '﻿# mine\r\nmodel: x\r\n';
  const written = writeYaml(crlf, path, { command: 'npx' });
  assert.equal(written.startsWith('﻿# mine\r\n'), true, 'the mark and the comment stay');
  assert.equal(written.replace(/\r\n/g, '').includes('\n'), false, 'line ends stay Windows');
  const removed = removeYaml(written, path);
  assert.equal(
    removed,
    '﻿# mine\r\nmodel: x\r\nmcp: {}\r\n',
    'and removal keeps the mark, comment and line ends',
  );
}

// The pin is the version a client fetches, so only a gdharness package of that name counts, and an
// editor's own spelling of JSON must not hide it.
export function testAConfigPinNamesOnlyGdharnessWhateverTheEditorWroteTheFileAs(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-pin-'));
  const pin = (body: string): string | null => {
    writeFileSync(join(project, '.mcp.json'), body);
    return configDisagrees(project, '1.2.3');
  };
  const entry = (spec: string): string =>
    `{ "mcpServers": { "x": { "command": "npx", "args": ["-y", "${spec}"] } } }`;
  try {
    assert.match(pin(entry('gdharness@0.0.1')) ?? '', /names gdharness@0\.0\.1,/, 'a plain pin');
    assert.equal(pin(entry('@someone/not-gdharness@7.0.0')), null, 'a scoped package of a like name');
    assert.equal(pin(entry('godot-gdharness@4.5.6')), null, 'a package ending in the name');
    assert.equal(pin(entry('gdharness@1.2.3')), null, 'a pin equal to the server');
    assert.match(pin(`﻿${entry('gdharness@0.0.1')}`) ?? '', /gdharness@0\.0\.1/, 'a byte-order mark');
    const commented = `// mine\n{ /* why */ "mcpServers": { "x": { "args": ["gdharness@0.0.1", "// not a comment",], }, }, }`;
    assert.match(pin(commented) ?? '', /gdharness@0\.0\.1/, 'comments and trailing commas');
    assert.equal(pin('{ "args": [ gdharness@0.0.1 '), null, 'a file that is not JSON');
  } finally {
    sweep(project);
  }
}

/**
 * `gdharness lsp` finds the language server from what each editor of the project recorded.
 *
 * An editor gdharness opened beside another project's serves on a port of its own, which Godot
 * records nowhere, so the bridge reads the file the addon writes for each editor process. A record
 * outlives a crash and a pid is handed out again, so a record counts only while the process under
 * its pid started before it was written. A gate's `--import` loads the addon too and is nobody's
 * editor. A left record is deleted only when its pid is provably not its writer: one the platform
 * would not say about may be a live editor.
 */
export function testTheLspCommandFindsTheEditorsPort(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-lsp-records-'));
  try {
    const directory = join(project, '.godot', 'gdharness-editors');
    mkdirSync(directory, { recursive: true });
    const record = (pid: number, lspPort: number, writtenAtMs: number, protocol = 1): string =>
      JSON.stringify({ protocol, pid, lsp_port: lspPort, dap_port: 6006, written_at_ms: writtenAtMs });
    writeFileSync(join(directory, '101.json'), record(101, 6101, 5000));
    writeFileSync(join(directory, '102.json'), record(102, 6102, 9000));
    writeFileSync(join(directory, '103.json'), record(103, 6103, 7000, 2));
    writeFileSync(join(directory, '104.json'), '{"protocol": 1, "pid": 104');
    writeFileSync(join(directory, 'notes.json'), record(105, 6105, 8000));
    writeFileSync(join(directory, '106.json'), record(106, 0, 8000));
    const records = editorRecordsIn(project);
    assert.deepEqual(
      records.map((one) => [one.pid, one.lspPort]),
      [
        [102, 6102],
        [101, 6101],
      ],
      'newest first, and only the shape the addon writes',
    );
    assert.deepEqual(editorRecordsIn(join(project, 'nowhere')), [], 'a project no editor recorded');

    const startedAt = new Map([
      [101, 4000],
      [102, 11_000],
    ]);
    assert.deepEqual(
      liveEditorRecords(records, startedAt, new Map([[101, null]])).map((one) => one.pid),
      [101],
      'a process started after its record holds a reused pid',
    );
    assert.deepEqual(
      liveEditorRecords(
        records,
        new Map([
          [101, 4000],
          [102, 8500],
        ]),
        new Map([[101, '--import']]),
      ).map((one) => one.pid),
      [],
      "a gate importing the project is nobody's editor, and a command line not read is not taken as one",
    );
    assert.deepEqual(
      liveEditorRecords(records, new Map([[102, 9800]]), new Map([[102, null]])).map((one) => one.pid),
      [102],
      'started within the second some platforms round a start to',
    );

    // 101 started before its record and stays. 102's pid went to a later process. Of the two the
    // platform did not answer for, only the one whose pid nothing holds is deleted.
    writeFileSync(join(directory, '108.json'), record(108, 6108, 3000));
    writeFileSync(join(directory, '109.json'), record(109, 6109, 3000));
    const removed = removeLeftRecords(editorRecordsIn(project), startedAt, (pid) => pid === 109);
    assert.equal(removed, 2);
    assert.deepEqual(
      readdirSync(directory).toSorted(),
      ['101.json', '103.json', '104.json', '106.json', '109.json', 'notes.json'],
      'only the records provably left behind are deleted',
    );

    assert.deepEqual(lspPortChoices(7001, 7002, records), [{ port: 7001, from: '--port' }]);
    assert.deepEqual(lspPortChoices(undefined, 7002, records), [{ port: 7002, from: 'GDHARNESS_LSP_PORT' }]);
    const recorded = [
      { file: 'a', pid: 102, lspPort: 6102, writtenAtMs: 9000 },
      { file: 'b', pid: 101, lspPort: DEFAULT_LSP_PORT, writtenAtMs: 5000 },
    ];
    assert.deepEqual(
      lspPortChoices(undefined, null, recorded),
      [
        { port: 6102, from: 'the editor with pid 102' },
        { port: DEFAULT_LSP_PORT, from: 'the editor with pid 101' },
      ],
      'no variable leaves the editors, and the default is not tried twice',
    );
    assert.deepEqual(lspPortChoices(undefined, null, []), [
      { port: DEFAULT_LSP_PORT, from: "Godot's default" },
    ]);

    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    assert.deepEqual(lspOptionsOf([project, '--port', '7003', '--wait', '0'], tmpdir()), {
      projectPath: resolve(project),
      port: 7003,
      waitSeconds: 0,
    });
    assert.deepEqual(lspOptionsOf([], project), {
      projectPath: resolve(project),
      port: undefined,
      waitSeconds: LSP_WAIT_SECONDS,
    });
    for (const [args, said] of [
      [['--port', '70000'], /^--port takes a port, 1 to 65535, not 70000\.$/],
      [['--port'], /^--port takes a port, 1 to 65535, not nothing\.$/],
      [['--port', '0x1F90'], /^--port takes a port, 1 to 65535, not 0x1F90\.$/],
      [['--port', '1e3'], /^--port takes a port, 1 to 65535, not 1e3\.$/],
      [['--port', '7002.0'], /^--port takes a port, 1 to 65535, not 7002\.0\.$/],
      [['--wait', '-1'], /^--wait takes a number of seconds, not -1\.$/],
      [['--wait', ''], /^--wait takes a number of seconds, not \.$/],
      [['--wait', 'Infinity'], /^--wait takes a number of seconds, not Infinity\.$/],
      [['--verbose'], /^Unknown option --verbose\. gdharness lsp takes --port N and --wait S\.$/],
      [[project, 'other'], /^gdharness lsp takes one project, and was given .+ and other\.$/],
      [
        [join(project, '.godot')],
        /^Not a Godot project: .+ holds no project\.godot\. Run from the project directory, or name it on the command line\.$/,
      ],
    ] as const) {
      assert.throws(
        () => lspOptionsOf(args, project),
        (error: unknown) => error instanceof EngineUsageError && said.test(error.message),
        args.join(' '),
      );
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A project whose engine is only in its own configuration is still upgradable.
 *
 * A project that vendors Godot under its own root, verified and kept off PATH deliberately, has
 * nowhere for the usual search to look: `.mcp.json`'s `env.GODOT_PATH` is the whole record of
 * where the engine is, and gdharness is what wrote it there. `upgrade` read that file, quoted it
 * back in its own output, refused for want of the value in it, and on the next attempt copied that
 * value through to the new config untouched.
 *
 * Driven with the variable unset, because the fault is only reachable when the search fails: with
 * `GODOT_PATH` in the environment every path here passes whether or not the config is ever read.
 */
export function testAnUpgradeReadsTheEngineOutOfTheConfigItRewrites(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('config engine path regression skipped (Godot not found)');
    return;
  }
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-vendored-'));
  // Every variable the search reads, taken away, so the only place the engine is named is the
  // file the command is about to rewrite.
  const { GODOT_PATH: _path, GODOT: _godot, PATH: _search, Path: _windowsPath, ...blind } = process.env;
  const cli = (...cliArgs: string[]): { status: number | null; output: string } => {
    const run = spawnSyncHidden(process.execPath, ['build/cli.js', ...cliArgs], {
      encoding: 'utf8',
      timeout: 180000,
      env: withHome(blind, join(projectDir, '.home')),
    });
    return { status: run.status, output: `${run.stdout}${run.stderr}` };
  };
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Vendored"\n',
    );
    const mcp = join(projectDir, '.mcp.json');
    writeFileSync(
      mcp,
      `${JSON.stringify(
        {
          mcpServers: {
            gdharness: {
              command: 'npx',
              args: ['-y', 'gdharness@0.0.1'],
              env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: projectDir },
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    const nothing = cli('upgrade', projectDir);
    assert.notEqual(nothing.status, 0, `with no addons there is nothing to upgrade: ${nothing.output}`);
    assert.match(nothing.output, /gdharness is not installed in .*gdharness setup/s, nothing.output);

    // Installed, so upgrade has something to upgrade from, and written without the search too.
    const first = cli('setup', projectDir, '--no-connect');
    assert.equal(first.status, 0, `setup should find the engine in the config: ${first.output}`);
    // A checkout that drops dot-files leaves no digest, and then nothing says the editor code is
    // unchanged.
    const digestMarker = join(projectDir, 'addons', 'gdharness_editor', '.gdharness-digest');
    assert.ok(existsSync(digestMarker), 'setup should have written the digest it is removed from here');
    rmSync(digestMarker);
    // And a copy with no version marker, which a checkout that drops dot-files leaves, is still an
    // install to upgrade. It was told gdharness was not installed.
    for (const addon of ['gdharness_editor', 'gdharness_runtime', 'auto_reload']) {
      const marker = join(projectDir, 'addons', addon, '.gdharness-version');
      assert.ok(existsSync(marker), `setup should have written the marker removed here for ${addon}`);
      rmSync(marker);
    }
    // And the tests addon gone, as from a release before it existed, which the upgrade adds.
    rmSync(join(projectDir, 'addons', 'gdharness_tests'), { recursive: true });

    // Two git worktrees of the project, which an upgrade here does not reach: one with addons
    // releases behind, named with the command that upgrades it, and one already on this version,
    // not named. Reported from game-b, whose worktree sat on 1.1.32 behind a main checkout on 1.2.4.
    const worktrees = mkdtempSync(join(tmpdir(), 'gdharness-vendored-worktrees-'));
    const behind = join(worktrees, 'behind');
    const level = join(worktrees, 'level');
    for (const [checkout, marked] of [
      [behind, '1.1.32'],
      [level, SERVER_VERSION],
    ] as const) {
      const entry = join(projectDir, '.git', 'worktrees', basename(checkout));
      mkdirSync(entry, { recursive: true });
      writeFileSync(join(entry, 'gitdir'), `${join(checkout, '.git')}\n`);
      mkdirSync(join(checkout, 'addons', 'gdharness_runtime'), { recursive: true });
      writeFileSync(join(checkout, 'project.godot'), 'config_version=5\n');
      writeFileSync(join(checkout, 'addons', 'gdharness_runtime', '.gdharness-version'), `${marked}\n`);
    }
    const upgraded = cli('upgrade', projectDir);
    rmSync(join(projectDir, '.git'), { recursive: true, force: true });
    rmSync(worktrees, { recursive: true, force: true });
    assert.equal(
      upgraded.status,
      0,
      `upgrade should not refuse for a path it is holding: ${upgraded.output}`,
    );
    assert.ok(
      upgraded.output.includes(`  ${behind}: 1.1.32. Run  gdharness upgrade ${behind}`),
      `a worktree whose addons trail is named with the command that upgrades it: ${upgraded.output}`,
    );
    assert.ok(!upgraded.output.includes(level), `and one already on this version is not: ${upgraded.output}`);
    assert.match(upgraded.output, /an unmarked copy -> /, upgraded.output);
    assert.match(upgraded.output, /replaced .*gdharness_editor/, upgraded.output);
    // A folder the upgrade adds is named as new, so a project filtering the addons by name extends
    // its filters. The ones it replaced are not.
    assert.match(
      upgraded.output,
      /^installed .*gdharness_tests\n {2}addons\/gdharness_tests\/ is new to this project: a \.gitignore entry or export filter naming gdharness's addons one by one has to name it too$/m,
      upgraded.output,
    );
    assert.equal(
      [...upgraded.output.matchAll(/is new to this project/g)].length,
      1,
      `and only it: ${upgraded.output}`,
    );
    // Without the digest the editor code may have changed, and no editor of the project is open to
    // restart.
    assert.match(
      upgraded.output,
      /1\. Nothing for the editor: none of this project is running, and the next one opened loads\n\s+these addons\./,
      upgraded.output,
    );
    assert.doesNotMatch(upgraded.output, /Restart/, upgraded.output);
    assert.ok(existsSync(digestMarker), 'and the upgrade writes the digest back');
    // And the value it read is still the value it writes, which is what made the refusal absurd.
    assert.equal(
      text(get(JSON.parse(readFileSync(mcp, 'utf8')), 'mcpServers', 'gdharness', 'env', 'GODOT_PATH')),
      godotPath,
      'the engine path should come through the rewrite unchanged',
    );

    // A machine-wide config may have been written for another project, so its engine is not this
    // project's to borrow: with the entry gone from the project's own file there is nothing left
    // to read, and the refusal is the right answer again.
    rmSync(mcp);
    const refused = cli('classes', projectDir);
    assert.notEqual(
      refused.status,
      0,
      `with nothing recording the engine it should refuse: ${refused.output}`,
    );
    assert.match(refused.output, /No Godot executable found/, refused.output);
  } finally {
    sweep(projectDir);
  }
}

/**
 * Taking the addons out removes `addons/` only when that leaves it empty, and only when something
 * of gdharness was there to take: a project's own addon keeps the directory, and an empty one that
 * gdharness never filled is not its to remove.
 */
export function testUninstallLeavesAddonsItDidNotMake(): void {
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-uninstall-'));
  try {
    installAddons(projectDir);
    mkdirSync(join(projectDir, 'addons', 'someone_else'));
    writeFileSync(join(projectDir, 'addons', 'someone_else', 'plugin.cfg'), '[plugin]\n');
    const kept = removeAddons(projectDir);
    assert.equal(kept.length, ADDONS.length, JSON.stringify(kept));
    assert.deepEqual(
      readdirSync(join(projectDir, 'addons')),
      ['someone_else'],
      'their addon keeps the directory',
    );

    rmSync(join(projectDir, 'addons', 'someone_else'), { recursive: true });
    assert.deepEqual(removeAddons(projectDir), [], 'nothing of gdharness was there');
    assert.ok(
      existsSync(join(projectDir, 'addons')),
      'so the empty directory is left where the project had it',
    );
  } finally {
    sweep(projectDir);
  }
}

/**
 * The shipped loader brings the runtime up in a game that has the addon, before the main scene's
 * `_ready`, and does nothing at all in one that does not.
 *
 * Before is the point of adding the runtime as the loader's child rather than deferring it to the
 * root, which every project's own loader did: a deferred add runs only once the main scene's
 * `_ready` has returned, so a scene doing its work there could not be reached while it did. The
 * main scene here says what it finds, and the runtime's own line says it served. Without the addon
 * the game prints no error and announces nothing, which is what a clone without `addons/` meets.
 */
export function testTheShippedLoaderBringsTheRuntimeUpFirst(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('shipped loader regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-loader-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-loader-runtime-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Loader"\n' +
        `run/main_scene="res://main.tscn"\n\n[autoload]\n\n${RUNTIME_AUTOLOAD.name}="res://${RUNTIME_AUTOLOAD.path}"\n`,
    );
    writeFileSync(
      join(project, 'main.gd'),
      [
        'extends Node',
        '',
        '',
        'func _ready() -> void:',
        '\tvar found: Node = get_node_or_null("/root/GdharnessRuntime/GdharnessRuntime")',
        '\tprint("runtime before main: %s" % (found != null and found.is_node_ready()))',
        '\tprint("serving: %s" % get_node("/root/GdharnessRuntime").call("serving"))',
        '\tget_tree().quit.call_deferred()',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    assert.equal(writeLoader(project), true, 'the loader is written into a project that has none');
    assert.equal(loaderState(project), 'current');
    const loaderUid = join(project, ...`${RUNTIME_AUTOLOAD.path}.uid`.split('/'));
    assert.equal(
      readFileSync(loaderUid, 'utf8'),
      readFileSync(`${shippedLoader()}.uid`, 'utf8'),
      'its .uid goes with it, so no scan writes one for a file the project did not write',
    );
    assert.equal(writeLoader(project), false, 'and left alone once it is the shipped one');
    writeFileSync(loaderUid, 'uid://cprojectowned\n');
    writeFileSync(join(project, ...RUNTIME_AUTOLOAD.path.split('/')), 'extends Node\n');
    assert.equal(writeLoader(project), true, 'a loader that differs is put back');
    assert.equal(
      readFileSync(loaderUid, 'utf8'),
      'uid://cprojectowned\n',
      'and the uid the project knows it by kept',
    );
    rmSync(loaderUid);
    assert.equal(writeLoader(project), true, 'a current loader missing its .uid gets it');
    assert.equal(readFileSync(loaderUid, 'utf8'), readFileSync(`${shippedLoader()}.uid`, 'utf8'));
    rmSync(loaderUid);
    writeLoader(project);
    const play = (): string => {
      const ran = spawnSyncHidden(godotPath, ['--headless', '--path', project, '--quit-after', '600'], {
        encoding: 'utf8',
        timeout: ENGINE_CALL_TIMEOUT_MS,
        env: { ...process.env, GDHARNESS_RUNTIME_DIR: runtime },
      });
      assert.equal(ran.status, 0, `${ran.stdout}${ran.stderr}`);
      return stripVTControlCharacters(`${ran.stdout}${ran.stderr}`);
    };

    // A clone without the addon: the loader finds nothing to bring up, and says nothing about it.
    const bare = play();
    assert.match(bare, /^runtime before main: false$/m, bare);
    assert.match(bare, /^serving: false$/m, `the loader answers that nothing serves: ${bare}`);
    assert.doesNotMatch(bare, /ERROR/, `nothing is missing when the addon is not there: ${bare}`);
    assert.deepEqual(readdirSync(runtime), [], 'and no runtime announced');

    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    const served = play();
    assert.match(served, /^runtime before main: true$/m, served);
    assert.doesNotMatch(served, /ERROR/, served);
    // Printed once it serves. The announcement itself is taken back as the game quits.
    assert.match(served, /\[gdharness\] runtime listening on [\d.]+:\d+, announced at /, served);
    assert.match(served, /^serving: true$/m, `and the loader says it serves: ${served}`);

    // A script run has the loader and the runtime under it, and the runtime refuses to serve it, so
    // whether the node is there no longer tells a suite which engine it is in.
    writeFileSync(
      join(project, 'probe.gd'),
      [
        'extends SceneTree',
        '',
        '',
        'func _initialize() -> void:',
        '\tvar asked: Error = process_frame.connect(_ask, CONNECT_ONE_SHOT) as Error',
        '\tassert(asked == OK)',
        '',
        '',
        'func _ask() -> void:',
        '\tvar loader: Node = root.get_node_or_null("GdharnessRuntime")',
        '\tvar inner: Node = root.get_node_or_null("GdharnessRuntime/GdharnessRuntime")',
        '\tprint("script run: %s, %s, serving %s" % [loader != null, inner != null, loader.call("serving")])',
        '\tquit()',
        '',
      ].join('\n'),
    );
    const scripted = spawnSyncHidden(godotPath, ['--headless', '--path', project, '-s', 'res://probe.gd'], {
      encoding: 'utf8',
      timeout: ENGINE_CALL_TIMEOUT_MS,
      env: { ...process.env, GDHARNESS_RUNTIME_DIR: runtime },
    });
    const said = stripVTControlCharacters(`${scripted.stdout}${scripted.stderr}`);
    assert.equal(scripted.status, 0, said);
    assert.match(
      said,
      /^script run: true, true, serving false$/m,
      `a script run has both nodes and is not served: ${said}`,
    );
  } finally {
    sweep(project, runtime);
  }
}

/**
 * The CLI against a real engine: setup puts the addons in and turns the editor ones on,
 * runtime on and off registers and removes the autoload, and doctor says so, then says what
 * is wrong once something is.
 */
export function testCommandLineSetup(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('command line setup regression skipped (Godot not found)');
    return;
  }

  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-cli-'));
  const cli = (...cliArgs: string[]): { status: number | null; stdout: string; stderr: string } => {
    const run = spawnSyncHidden(process.execPath, ['build/cli.js', ...cliArgs], {
      encoding: 'utf8',
      timeout: 180000,
      env: withHome({ ...process.env, GODOT_PATH: godotPath }, join(projectDir, '.home')),
    });
    return { status: run.status, stdout: run.stdout, stderr: run.stderr };
  };
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="CliRegression"\n',
    );

    const before = cli('doctor', projectDir);
    assert.equal(before.status, 1, `doctor fails a bare project:\n${before.stdout}${before.stderr}`);
    assert.match(
      before.stdout,
      /^problem: 4 addons are not installed \(gdharness_editor, gdharness_runtime, auto_reload, gdharness_tests\)\. Run gdharness setup$/m,
    );

    const setup = cli('setup', projectDir);
    assert.equal(setup.status, 0, `setup:\n${setup.stdout}${setup.stderr}`);
    assert.match(setup.stdout, /GdharnessRuntime autoload registered at /, setup.stdout);
    for (const addon of ['gdharness_editor', 'gdharness_runtime', 'auto_reload']) {
      assert.ok(existsSync(join(projectDir, 'addons', addon, '.gdharness-version')), `${addon} is installed`);
    }
    const written = readFileSync(join(projectDir, 'project.godot'), 'utf8');
    assert.match(written, /res:\/\/addons\/gdharness_editor\/plugin\.cfg/, 'the editor plugin is enabled');
    assert.match(written, /res:\/\/addons\/auto_reload\/plugin\.cfg/, 'and auto reload');
    const loaderEntry = /^GdharnessRuntime="res:\/\/gdharness\/loader\.gd"$/m;
    assert.match(
      written,
      loaderEntry,
      'the runtime autoload names the shipped loader, in this project alone',
    );
    assert.equal(loaderState(projectDir), 'current', 'and the loader it names is the shipped one');
    assert.match(
      setup.stdout,
      /Commit it with project\.godot/,
      'and setup says the loader is to be committed',
    );
    assert.match(
      setup.stdout,
      /^ {2}commit res:\/\/gdharness\/loader\.gd with project\.godot, since the entry names it$/m,
      'a loader that setup wrote is named as the file to commit',
    );
    assert.doesNotMatch(setup.stdout, /runtime off/, 'rather than to turn it off before an export');
    const ships =
      /^ {2}a debug export carries gdharness\/\. A check or export filter that keeps unknown top-level folders out of a debug pack has to allow it$/m;
    assert.match(setup.stdout, ships, 'and that its new folder goes into a debug export');

    const healthy = cli('doctor', projectDir, '--json');
    assert.equal(healthy.status, 0, `doctor after setup:\n${healthy.stdout}${healthy.stderr}`);
    const report: unknown = JSON.parse(healthy.stdout);
    assert.deepEqual(get(report, 'problems'), []);
    assert.equal(get(report, 'runtimeAutoload'), true);
    assert.match(
      cli('doctor', projectDir).stdout,
      /^runtime autoload: registered through res:\/\/gdharness\/loader\.gd, the loader gdharness ships$/m,
    );

    // A loader that has drifted from the shipped text is a problem, and setup writes it again.
    const loaderFile = join(projectDir, 'gdharness', 'loader.gd');
    writeFileSync(loaderFile, `${readFileSync(loaderFile, 'utf8')}\n# edited by hand\n`);
    const drifted = cli('doctor', projectDir);
    assert.equal(drifted.status, 1, drifted.stdout);
    assert.match(
      drifted.stdout,
      /problem: res:\/\/gdharness\/loader\.gd is not the loader this gdharness ships/,
    );
    const rewritten = cli('runtime', 'on', projectDir);
    assert.match(rewritten.stdout, /and the loader written again, since it differed/, rewritten.stdout);
    assert.doesNotMatch(rewritten.stdout, ships, 'a folder the project already ships is not news');
    assert.equal(loaderState(projectDir), 'current');
    // CRLF, as git on Windows checks the file out, is the same loader.
    writeFileSync(loaderFile, readFileSync(shippedLoader(), 'utf8').replaceAll('\n', '\r\n'));
    assert.equal(cli('doctor', projectDir).status, 0, 'a checkout with CRLF endings is the shipped loader');

    const turnedOff = cli('runtime', 'off', projectDir);
    assert.equal(turnedOff.status, 0, turnedOff.stdout);
    assert.match(turnedOff.stdout, /autoload removed, with res:\/\/gdharness\/loader\.gd/, turnedOff.stdout);
    assert.doesNotMatch(readFileSync(join(projectDir, 'project.godot'), 'utf8'), /GdharnessRuntime/);
    assert.equal(
      existsSync(join(projectDir, 'gdharness')),
      false,
      'the loader goes with the entry, and its folder',
    );
    assert.equal(get(JSON.parse(cli('doctor', projectDir, '--json').stdout), 'runtimeAutoload'), false);
    const backOn = cli('runtime', 'on', projectDir);
    assert.equal(backOn.status, 0, backOn.stdout);
    assert.match(backOn.stdout, ships, `runtime on bringing the folder back says so too: ${backOn.stdout}`);
    assert.match(readFileSync(join(projectDir, 'project.godot'), 'utf8'), loaderEntry);

    // The entry earlier versions wrote names the addon's own script. Doctor says so, and turning the
    // runtime on points it at the loader.
    const projectFile = join(projectDir, 'project.godot');
    writeFileSync(
      projectFile,
      readFileSync(projectFile, 'utf8').replace(loaderEntry, `GdharnessRuntime="*res://${RUNTIME_SCRIPT}"`),
    );
    const direct = cli('doctor', projectDir);
    assert.equal(direct.status, 1, direct.stdout);
    assert.match(
      direct.stdout,
      /problem: the GdharnessRuntime autoload names the addon's own script/,
      direct.stdout,
    );
    const moved = cli('runtime', 'on', projectDir);
    assert.match(moved.stdout, /autoload moved from the addon's own script to res:\/\/gdharness\/loader\.gd/);
    assert.match(readFileSync(projectFile, 'utf8'), loaderEntry);

    // The opt-out, in its own project, because the flag only means anything on a fresh install.
    const bare = mkdtempSync(join(tmpdir(), 'gdharness-cli-bare-'));
    try {
      writeFileSync(
        join(bare, 'project.godot'),
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="NoRuntime"\n',
      );
      const withoutRuntime = cli('setup', bare, '--no-runtime');
      assert.equal(withoutRuntime.status, 0, `setup --no-runtime:\n${withoutRuntime.stdout}`);
      assert.doesNotMatch(readFileSync(join(bare, 'project.godot'), 'utf8'), /GdharnessRuntime/);
    } finally {
      sweep(bare);
    }

    // An upgrade puts the same things back in the same places. It once wrote the skill into every
    // directory any harness could read it from, rather than the ones an install chose, so running
    // it created two directories that setup had deliberately not created. Nothing new appears.
    const skillDirs = (): string[] =>
      ['.agents', '.claude', '.github', '.cursor', '.kiro', '.cline', '.opencode']
        .map((dir) => join(projectDir, dir, 'skills', 'gdharness'))
        .filter((path) => existsSync(path))
        .toSorted();
    // A project that brings the runtime up its own way keeps doing so across an upgrade.
    //
    // Repointing a project's own loader takes away whatever that file refuses, and does it to the
    // file written to keep it. Nothing fails: the loader is still on disk and correct, and no gate
    // asks what project.godot registers, so one project found it in git status after twelve green
    // ones. It had been told about five other replacements and not this.
    const guard = join(projectDir, 'boot');
    mkdirSync(guard, { recursive: true });
    writeFileSync(
      join(guard, 'gdharness_loader.gd'),
      `extends Node\n\n\nfunc _ready() -> void:\n\tif OS.has_feature("template"):\n\t\treturn\n\tload("res://${RUNTIME_SCRIPT}")\n`,
    );
    const project = join(projectDir, 'project.godot');
    writeFileSync(
      project,
      readFileSync(project, 'utf8').replace(
        loaderEntry,
        'GdharnessRuntime="*res://boot/gdharness_loader.gd"',
      ),
    );

    // A machine-wide config whose entry serves another project, beside a server of somebody else's.
    // An upgrade here re-pointed it at this project, and an uninstall removed it while printing
    // that it had been left alone.
    const windsurf = join(projectDir, '.home', '.codeium', 'windsurf', 'mcp_config.json');
    const elsewhere = join(projectDir, '.home', 'another-project');
    mkdirSync(dirname(windsurf), { recursive: true });
    const machineWide = `${JSON.stringify(
      {
        mcpServers: {
          other: { command: 'theirs' },
          gdharness: {
            command: 'npx',
            args: ['-y', 'gdharness@1.0.0'],
            env: { GDHARNESS_PROJECT: elsewhere },
          },
        },
      },
      null,
      2,
    )}\n`;
    writeFileSync(windsurf, machineWide);

    const beforeUpgrade = skillDirs();
    const upgraded = cli('upgrade', projectDir);
    assert.equal(upgraded.status, 0, `upgrade:\n${upgraded.stdout}${upgraded.stderr}`);
    assert.equal(
      readFileSync(windsurf, 'utf8'),
      machineWide,
      'a machine-wide entry serving another project is left alone',
    );
    assert.ok(
      upgraded.stdout.includes(
        `Windsurf: left alone. Its config is machine-wide and serves ${elsewhere}. Pass --windsurf`,
      ),
      `and the upgrade says which project it serves: ${upgraded.stdout}`,
    );

    // Named, it is pointed at this project, and the other server in the file stays.
    const pointed = cli('upgrade', projectDir, '--windsurf');
    assert.equal(pointed.status, 0, `upgrade --windsurf:\n${pointed.stdout}${pointed.stderr}`);
    const repointed: unknown = JSON.parse(readFileSync(windsurf, 'utf8'));
    assert.ok(
      isSameDirectory(
        text(get(repointed, 'mcpServers', 'gdharness', 'env', 'GDHARNESS_PROJECT')),
        projectDir,
      ),
      `named, the entry serves this project: ${JSON.stringify(repointed)}`,
    );
    assert.deepEqual(get(repointed, 'mcpServers', 'other'), { command: 'theirs' });
    const pointedAt = readFileSync(windsurf, 'utf8');
    // Setup and upgrade from one build install the same editor code, so there is nothing to
    // restart the editor for, and saying there was sent a project to a restart that changed nothing.
    assert.match(
      upgraded.stdout,
      /Nothing for the editor: this upgrade left the editor addons the same code/,
      upgraded.stdout,
    );
    assert.doesNotMatch(upgraded.stdout, /Restart/, upgraded.stdout);
    assert.match(
      readFileSync(project, 'utf8'),
      /GdharnessRuntime="\*res:\/\/boot\/gdharness_loader\.gd"/,
      'an upgrade leaves an autoload it did not write where the project put it',
    );
    assert.match(
      upgraded.stdout,
      /boot\/gdharness_loader\.gd/,
      'and names it, since being specific about five replacements and silent about this one is what cost a project a day',
    );
    // The same guard reached through a name instead of a path. A project is free to call its
    // loader anything, and one calls it GdharnessLoader, so every check for "is the runtime
    // registered" answers no: registering would put the addon's own script in the tree beside the
    // guard rather than behind it. Found by the path, since the name is the part a project chooses.
    writeFileSync(
      project,
      readFileSync(project, 'utf8').replace(
        /GdharnessRuntime="\*res:\/\/boot\/gdharness_loader\.gd"/,
        'GdharnessLoader="*res://boot/gdharness_loader.gd"',
      ),
    );
    const underAnotherName = cli('runtime', 'on', projectDir);
    assert.equal(underAnotherName.status, 0, `runtime on:\n${underAnotherName.stdout}`);
    assert.doesNotMatch(
      readFileSync(project, 'utf8'),
      /GdharnessRuntime=/,
      'a loader registered under another name is not joined by a second entry',
    );
    assert.match(underAnotherName.stdout, /GdharnessLoader autoload already names/, underAnotherName.stdout);
    assert.match(
      underAnotherName.stdout,
      /gdharness ships a loader that does the same: take the GdharnessLoader entry out of project\.godot's \[autoload\] and delete res:\/\/boot\/gdharness_loader\.gd, then run gdharness runtime on/,
      `and it says how to use the shipped loader instead: ${underAnotherName.stdout}`,
    );

    // And the doctor says the runtime is brought up, and names the file that does it. Asking only
    // whether an entry under our own name existed answered "not registered" about a runtime that
    // was binding a port and serving queries.
    const seen = cli('doctor', projectDir);
    assert.match(
      seen.stdout,
      /runtime autoload: registered through res:\/\/boot\/gdharness_loader\.gd, as GdharnessLoader/,
      `doctor names the entry that brings it up: ${seen.stdout}`,
    );

    // Turning it off when the project brings the runtime up its own way. There is nothing of ours
    // registered, and the engine refuses to remove an autoload that is not there, so this used to
    // fail with "Autoload not found: GdharnessRuntime": a command that could not succeed, about an
    // entry the project never had, run by somebody getting ready to ship. It succeeds and says
    // what is actually there, because the loader is the project's line and not this tool's.
    const off = cli('runtime', 'off', projectDir);
    assert.equal(off.status, 0, `runtime off:\n${off.stdout}${off.stderr}`);
    assert.match(off.stdout, /nothing to remove/, off.stdout);
    assert.match(
      off.stdout,
      /GdharnessLoader names res:\/\/boot\/gdharness_loader\.gd/,
      `the loader still bringing it up is said out loud: ${off.stdout}`,
    );

    writeFileSync(
      project,
      readFileSync(project, 'utf8').replace(
        /GdharnessLoader="\*res:\/\/boot\/gdharness_loader\.gd"/,
        'GdharnessRuntime="*res://boot/gdharness_loader.gd"',
      ),
    );

    // A wrapper that is not on disk is still not rewritten, because a file can be absent for a
    // moment and a rewritten line is gone for good. But it is said, since an entry naming nothing
    // boots the project with a missing script and "left as it is" alone would read as approval.
    rmSync(join(guard, 'gdharness_loader.gd'));
    const orphaned = cli('runtime', 'on', projectDir);
    assert.equal(orphaned.status, 0, `runtime on:\n${orphaned.stdout}${orphaned.stderr}`);
    assert.match(
      readFileSync(project, 'utf8'),
      /GdharnessRuntime="\*res:\/\/boot\/gdharness_loader\.gd"/,
      'a missing wrapper is still the project’s line to own',
    );
    assert.match(
      orphaned.stdout,
      /that file is not in this project/,
      'and the answer says the entry names nothing, rather than reading as approval',
    );
    assert.match(
      orphaned.stdout,
      /take the GdharnessRuntime entry out of project\.godot's \[autoload\] and delete res:\/\/boot\/gdharness_loader\.gd/,
      orphaned.stdout,
    );

    // Back to ours, so everything after this reads the project the rest of the test expects.
    writeFileSync(
      project,
      readFileSync(project, 'utf8').replace(
        /GdharnessRuntime="\*res:\/\/boot\/gdharness_loader\.gd"/,
        `GdharnessRuntime="res://${RUNTIME_AUTOLOAD.path}"`,
      ),
    );
    assert.deepEqual(
      skillDirs(),
      beforeUpgrade,
      'an upgrade should write the skill where the install put it, and nowhere else',
    );
    assert.equal(get(JSON.parse(cli('doctor', projectDir, '--json').stdout), 'runtimeAutoload'), true);

    // A class written after the cache was built is what doctor is for.
    writeFileSync(join(projectDir, 'late.gd'), 'class_name LateArrival\nextends Node\n');
    const stale = cli('doctor', projectDir);
    assert.equal(stale.status, 1, 'a stale class cache is a problem');
    assert.match(stale.stdout, /class cache: stale for LateArrival/);
    assert.equal(cli('classes', projectDir).status, 0);
    assert.equal(cli('doctor', projectDir).status, 0, 'and rebuilding it is the cure');

    // Everything back out, with the reader's own file left holding what was theirs.
    const shared = join(projectDir, '.cursor', 'mcp.json');
    mkdirSync(dirname(shared), { recursive: true });
    writeFileSync(shared, JSON.stringify({ mcpServers: { other: { command: 'theirs' } } }), 'utf8');
    const setupAgain = cli('setup', projectDir, '--cursor');
    assert.equal(setupAgain.status, 0, `setup again:\n${setupAgain.stdout}${setupAgain.stderr}`);
    assert.match(
      setupAgain.stdout,
      /GdharnessRuntime autoload already registered at /,
      'a setup over one already done says so, as the plugins do, rather than reporting a registration',
    );
    assert.doesNotMatch(
      setupAgain.stdout,
      /commit res:\/\/gdharness\/loader\.gd/,
      'and a loader already current is not asked to be committed again',
    );
    assert.ok(existsSync(join(projectDir, '.agents', 'skills', 'gdharness', 'SKILL.md')), 'the skill is in');

    assert.match(
      readFileSync(join(projectDir, '.godot', 'global_script_class_cache.cfg'), 'utf8'),
      /addons\/gdharness_tests\//,
      'setup lists the classes the test addon declares',
    );
    const removed = cli('uninstall', projectDir);
    assert.equal(removed.status, 0, `uninstall:\n${removed.stdout}${removed.stderr}`);
    assert.equal(
      readFileSync(windsurf, 'utf8'),
      pointedAt,
      'an uninstall leaves a machine-wide config as it was, even one serving this project',
    );
    assert.match(removed.stdout, /Windsurf: left alone\. Its config is machine-wide/, removed.stdout);
    for (const addon of ['gdharness_editor', 'gdharness_runtime', 'auto_reload']) {
      assert.equal(existsSync(join(projectDir, 'addons', addon)), false, `${addon} is gone`);
    }
    assert.match(
      removed.stdout,
      /removed .*[\\/]addons\r?\n/,
      'the addons directory setup made is named as removed',
    );
    assert.equal(existsSync(join(projectDir, 'addons')), false, 'and is gone, holding nothing else');
    // The test addon declares classes, and a list still naming their deleted files is read by the
    // project's next headless run.
    assert.match(removed.stdout, /class list rebuilt: \d+ classes/, removed.stdout);
    const classList = readFileSync(join(projectDir, '.godot', 'global_script_class_cache.cfg'), 'utf8');
    assert.doesNotMatch(classList, /addons\/gdharness/, classList);
    const stripped = readFileSync(join(projectDir, 'project.godot'), 'utf8');
    assert.doesNotMatch(stripped, /GdharnessRuntime/, 'the autoload is gone');
    assert.equal(existsSync(join(projectDir, 'gdharness')), false, 'with the loader it named');
    assert.match(removed.stdout, /autoload removed, with res:\/\/gdharness\/loader\.gd/, removed.stdout);
    assert.doesNotMatch(stripped, /gdharness_editor\/plugin\.cfg/, 'and the editor plugin is off');
    assert.equal(existsSync(join(projectDir, '.agents')), false, 'the directory the skill made is gone');
    const theirs: unknown = JSON.parse(readFileSync(shared, 'utf8'));
    assert.deepEqual(
      get(theirs, 'mcpServers'),
      { other: { command: 'theirs' } },
      'their server survives ours',
    );

    // Twice. The engine refuses to remove an autoload that is not registered and to disable a
    // plugin that is not enabled, so a second uninstall failed where the first had succeeded, and
    // one on a project that never had gdharness failed outright while reporting removals it had
    // not made.
    const again = cli('uninstall', projectDir);
    assert.equal(again.status, 0, `a second uninstall:\n${again.stdout}${again.stderr}`);
    assert.match(again.stdout, /Nothing of gdharness was in this project/, 'and says so plainly');
    assert.doesNotMatch(again.stdout, /autoload removed/, 'rather than reporting work it did not do');

    // A project that brings the runtime up through a loader of its own, under its own name, and
    // has no entry of ours. Uninstall read any loader as ours and asked the engine to remove
    // GdharnessRuntime, which was not there, so it failed at that line on every run and never
    // reached the addons.
    const reinstalled = cli('setup', projectDir);
    assert.equal(
      reinstalled.status,
      0,
      `setup for the loader case:\n${reinstalled.stdout}${reinstalled.stderr}`,
    );
    mkdirSync(guard, { recursive: true });
    writeFileSync(
      join(guard, 'gdharness_loader.gd'),
      `extends Node\nconst RUNTIME = "res://${RUNTIME_SCRIPT}"\n`,
    );
    writeFileSync(
      project,
      readFileSync(project, 'utf8').replace(loaderEntry, 'GdharnessLoader="*res://boot/gdharness_loader.gd"'),
    );
    assert.match(
      readFileSync(project, 'utf8'),
      /GdharnessLoader=/,
      'the fixture has the loader and not our entry',
    );
    assert.equal(loaderState(projectDir), 'current', 'and the shipped loader, which nothing names now');
    const throughALoader = cli('uninstall', projectDir);
    assert.equal(
      throughALoader.status,
      0,
      `uninstall beside a loader:\n${throughALoader.stdout}${throughALoader.stderr}`,
    );
    assert.equal(existsSync(join(projectDir, 'addons')), false, 'the addons are removed');
    assert.equal(existsSync(join(projectDir, 'gdharness')), false, 'and the shipped loader nothing named');
    assert.match(throughALoader.stdout, /removed res:\/\/gdharness\/loader\.gd, which no autoload named/);
    assert.doesNotMatch(throughALoader.stdout, /GdharnessRuntime autoload removed/, throughALoader.stdout);
    assert.match(
      readFileSync(project, 'utf8'),
      /GdharnessLoader="\*res:\/\/boot\/gdharness_loader\.gd"/,
      "the loader is the project's line and stays",
    );
    assert.match(
      throughALoader.stdout,
      /GdharnessLoader names res:\/\/boot\/gdharness_loader\.gd, .*left in place\. The addon it brings up is gone now/,
      `and the answer says it stayed, and what it now brings up: ${throughALoader.stdout}`,
    );
  } finally {
    sweep(projectDir);
  }
}

/**
 * Whether a program answers `--version`, which both runners do.
 *
 * A Windows `.cmd` is a script rather than an image, so CreateProcess refuses it and it has to go
 * through the command interpreter. Its path holds a space on every GitHub runner, so the line is
 * quoted and handed over verbatim rather than left to be re-split.
 */
function answersVersion(command: string): SpawnSyncReturns<string> {
  const options = { encoding: 'utf8' as const, timeout: 60000 };
  if (process.platform === 'win32' && command.toLowerCase().endsWith('.cmd')) {
    return spawnSyncHidden(
      process.env['ComSpec'] ?? 'cmd.exe',
      ['/d', '/s', '/c', `"${command}" --version`],
      {
        ...options,
        windowsVerbatimArguments: true,
      },
    );
  }
  return spawnSyncHidden(command, ['--version'], options);
}

/**
 * What setup wrote into a harness config is a program the operating system can start.
 *
 * Everything else about an install can be right while this one thing is wrong, and then setup
 * reports success and the harness silently starts nothing: it spawns what the config names, the
 * way the system does, through PATH. `bunx` went in as a bare name and a Bun installed under a
 * project ships no `bunx` beside its `bun`, so the entry named a program that was not there.
 *
 * The unit test covers which spelling each runner gets. This covers the only claim that matters
 * to somebody who ran the documented line: the thing in their config starts.
 */
export function testTheWrittenConfigNamesAProgramThatStarts(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('written config regression skipped (Godot not found)');
    return;
  }

  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-config-'));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="ConfigRegression"\n',
    );

    const setup = spawnSyncHidden(process.execPath, ['build/cli.js', 'setup', projectDir, '--claude-code'], {
      encoding: 'utf8',
      timeout: 180000,
      env: withHome({ ...process.env, GODOT_PATH: godotPath }, join(projectDir, '.home')),
    });
    assert.equal(setup.status, 0, `setup --claude-code:\n${setup.stdout}${setup.stderr}`);

    const written: unknown = JSON.parse(readFileSync(join(projectDir, '.mcp.json'), 'utf8'));
    const entry = get(get(written, 'mcpServers'), 'gdharness');
    const command = text(get(entry, 'command'));
    const spawnArgs = asArray(get(entry, 'args')).map((one) => text(one));

    assert.ok(
      isAbsolute(command) && existsSync(command),
      `the runner that installed us should be named by its path, got ${command}`,
    );
    assert.match(
      spawnArgs.at(-1) ?? '',
      /^gdharness@\d+\.\d+\.\d+/,
      `and the pinned version should be the last argument, got ${JSON.stringify(spawnArgs)}`,
    );

    // Starting it is the assertion the bug would have failed: every runner answers --version, and
    // one that is not there answers nothing at all.
    const started = answersVersion(command);
    assert.equal(started.status, 0, `${command} --version: ${started.error?.message ?? started.stderr}`);

    const godotForTheServer = text(get(get(entry, 'env'), 'GODOT_PATH'));
    assert.ok(
      isAbsolute(godotForTheServer) && existsSync(godotForTheServer),
      `and the engine it carries should exist, got ${godotForTheServer}`,
    );
  } finally {
    sweep(projectDir);
  }
}

/**
 * An argument this server has never heard of is refused with the op's own list and the version.
 *
 * "This tool has no such argument" and "the server you are talking to does not have it yet" are the
 * same sentence, and a server left running through an upgrade says the second while sounding like
 * the first. A caller who asked for an argument a newer gdharness has could not tell whether they
 * had misspelled it, invented it, or were talking to a server from before it existed, and the
 * answer only arrived when a later call happened to mention the version.
 *
 * The list is the op's, not the tool's: a caller who wrote `get` is asking what `get` takes, and
 * being handed every argument the other ten ops accept between them answers a question nobody put.
 */
export async function testAnUnknownArgumentSaysWhichServerSaysSo(): Promise<void> {
  const server = new ServerProcess();
  try {
    await server.initialize('regression-test');
    const response = await server.request('tools/call', {
      name: 'project_settings',
      arguments: { projectPath: '/p', op: 'get', setting: 'a/b', nosuchargument: 1 },
    });
    const said = text(get(parseTextContent(response), 'error') ?? JSON.stringify(response));
    assert.match(said, /nosuchargument/, `the refusal names what was not taken: ${said}`);
    assert.match(said, /project_settings get does not take/, `and names the op it was asked of: ${said}`);
    assert.match(
      said,
      new RegExp(SERVER_VERSION.replaceAll('.', '\\.')),
      `and which server says so: ${said}`,
    );
    // The list is what this op actually accepts, which is what makes it worth printing: an
    // argument declaring no ops is read by all of them, so a long list here is the schema being
    // loose rather than the refusal being careless. `prefix` is on it because `get` takes it, and
    // `frames` is not because it belongs to a different tool entirely.
    assert.match(said, /prefix/, `the list is what the op takes: ${said}`);
    assert.doesNotMatch(said, /frames/, `and nothing from another tool: ${said}`);

    // Each argument with what it takes. game-b guessed `suites` for a list of suite files and was
    // told `path`, not that path takes that list, and found the form only in its own transcript.
    const guessed =
      textOf(
        await server.request('tools/call', {
          name: 'project_test',
          arguments: { projectPath: '/p', suites: ['tests/a_test.gd'] },
        }),
      ) ?? '';
    assert.match(guessed, /project_test does not take suites\. It takes: /, guessed);
    assert.match(guessed, /\bpath \(string or array of strings\)/, guessed);
    assert.match(guessed, /\bfailFast \(boolean\)/, guessed);
    // A tool with ops asked for nothing in particular names the ops op takes.
    const unasked =
      textOf(
        await server.request('tools/call', { name: 'project_settings', arguments: { nosuchargument: 1 } }),
      ) ?? '';
    assert.match(unasked, /\bop \(get, set[^)]*\)/, unasked);
    // A name written in snake_case is the one slip worth naming, since every argument is camelCase.
    // The second key has no camelCase twin, so it is refused with nothing said about its spelling.
    const snaked =
      textOf(
        await server.request('tools/call', {
          name: 'project_settings',
          arguments: { project_path: '/p', op: 'get', setting: 'a/b', no_such_key: 1 },
        }),
      ) ?? '';
    assert.match(
      snaked,
      /^project_settings get does not take project_path, no_such_key\. project_path is spelled projectPath\. It takes: /,
      snaked,
    );
    // A word every object inherits is no op, so the refusal is not worded for one.
    for (const inherited of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
      const refusal =
        textOf(
          await server.request('tools/call', {
            name: 'project_settings',
            arguments: { projectPath: '/p', op: inherited, nosuchargument: 1 },
          }),
        ) ?? '';
      assert.match(refusal, /^project_settings does not take nosuchargument\. It takes: /, refusal);
      assert.match(
        refusal,
        /\bop \(get, set[^)]*\)/,
        `${inherited} is not an op, so the ops are listed: ${refusal}`,
      );
    }
  } finally {
    await server.stop();
  }
}

/**
 * An upgrade tells the user to restart an editor only when one of the project is running, and
 * names it. Told to restart "the open editor" with none open, the reader looks for one that is not
 * there.
 */
export function testAnUpgradeRestartsOnlyAnEditorThatIsOpen(): void {
  assert.match(
    editorUpgradeNote(true, [41]),
    /^ {2}1\. Nothing for the editor: this upgrade left the editor addons the same code/,
  );
  assert.equal(
    editorUpgradeNote(false, []),
    '  1. Nothing for the editor: none of this project is running, and the next one opened loads\n     these addons.',
  );
  assert.equal(
    editorUpgradeNote(false, [41]),
    '  1. The open editor (pid 41) is still running the addons loaded at startup. Restart with the\n     editor_launch restart tool, which closes and reopens the window.',
  );
  assert.match(
    editorUpgradeNote(false, [41, 57]),
    /^ {2}1\. The open editors \(pids 41, 57\) are still running/,
  );
  // The process table unread is not taken as no editor.
  assert.match(
    editorUpgradeNote(false, null),
    /^ {2}1\. An editor of this project that is open is still running/,
  );
}
