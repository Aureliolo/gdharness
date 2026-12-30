import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { isSameDirectory } from '../../src/paths.js';
import { currentRunner, runLine } from '../../src/runner.js';
import {
  RUNTIME_PROTOCOL,
  type RuntimeEndpoint,
  runtimesAnnounced,
} from '../../src/runtime-announcements.js';
import { chooseRuntime } from '../../src/runtime-choice.js';
import { errorReportOf } from '../../src/runtime-console.js';
import { runtimeMismatch, SERVER_VERSION } from '../../src/server-version.js';
import {
  installAddons,
  installedEditorDigest,
  installedRuntimeDigest,
  shippedEditorDigest,
  shippedRuntimeDigest,
} from '../../src/setup.js';
import { theGamePicked } from '../../src/tool-definitions.js';
import { get, text } from '../support/json.js';
import { runnerPrefix } from '../support/regression/played-games.js';
import { sweep } from '../support/sweep.js';

export function testAGameTooNewToTalkToIsStillAGame(): void {
  const root = mkdtempSync(join(tmpdir(), 'gdharness-unspoken-'));
  try {
    const directory = join(root, 'gdharness');
    mkdirSync(directory, { recursive: true });
    const announcement = join(directory, `runtime-${process.pid}.json`);
    writeFileSync(
      announcement,
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL + 1,
        pid: process.pid,
        port: 51_235,
        address: '127.0.0.1',
        project: { name: 'Fixture', path: root },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
      }),
      'utf8',
    );

    const announced = runtimesAnnounced([directory]);

    assert.deepEqual(announced.running, [], 'there is nothing this server can talk to');
    assert.equal(announced.unspoken.length, 1, 'but the game is reported rather than dropped');
    assert.equal(announced.unspoken[0]?.protocol, RUNTIME_PROTOCOL + 1);
    assert.ok(existsSync(announcement), 'and its announcement is still there for the next server');

    const choice = chooseRuntime(announced.running, undefined, announced.unspoken);
    assert.ok('problem' in choice, 'the call still fails');
    const problem = 'problem' in choice ? choice.problem : '';
    assert.ok(!problem.includes('No game'), `the answer does not claim nobody is playing: ${problem}`);
    assert.ok(problem.includes('this server is the older half'), `it names the older half: ${problem}`);

    const game = (
      pid: number,
      protocol: number,
    ): { pid: number; protocol: number; project: { name: string; path: string } } => ({
      pid,
      protocol,
      project: { name: 'Fixture', path: root },
    });
    const bothSides = chooseRuntime([], undefined, [
      game(41, RUNTIME_PROTOCOL + 1),
      game(42, RUNTIME_PROTOCOL - 1),
    ]);
    const said = text(get(bothSides, 'problem'));
    assert.match(said, /reconnect this server for pid 41/, said);
    assert.match(said, /reinstall the addon and restart pid 42/, said);
    assert.match(said, /in protocols this server does not speak/, `two numbers are not one: ${said}`);

    const bothOlder = chooseRuntime([], undefined, [
      game(43, RUNTIME_PROTOCOL - 1),
      game(44, RUNTIME_PROTOCOL - 1),
    ]);
    const older = text(get(bothOlder, 'problem'));
    assert.match(older, /2 games are running, in a protocol this server does not speak/, older);
    assert.match(
      older,
      /reinstall it and restart those games$|reinstall it and restart those games\./,
      older,
    );

    const olderExport = chooseRuntime([], undefined, [{ ...game(46, RUNTIME_PROTOCOL - 1), exported: true }]);
    assert.match(
      text(get(olderExport, 'problem')),
      /reinstall it and restart the game\. pid 46 is an exported build, which holds the addon it was exported with: once the project's addon is reinstalled, export again with project_export run and debug: true, and start the new build\./,
    );

    const strayPid = chooseRuntime([], undefined, [game(45, RUNTIME_PROTOCOL + 1)], 999);
    const stray = text(get(strayPid, 'problem'));
    assert.match(stray, /No game reachable from here has pid 999/, stray);
    assert.match(stray, /pid 45 speaks/, `and the game that is running is named: ${stray}`);
    assert.doesNotMatch(stray, /Start one with editor_run/, stray);

    const dead = join(directory, 'runtime-999999999.json');
    writeFileSync(dead, '{}', 'utf8');
    runtimesAnnounced([directory]);
    assert.ok(!existsSync(dead), 'an announcement nobody is behind is still deleted');
  } finally {
    sweep(root);
  }
}

export function testAnErrorReportOutlivesItsGameForAnHour(): void {
  const root = mkdtempSync(join(tmpdir(), 'gdharness-report-sweep-'));
  try {
    const directory = join(root, 'gdharness');
    mkdirSync(directory, { recursive: true });
    const hoursAgo = (hours: number): Date => new Date(Date.now() - hours * 60 * 60 * 1000);
    const stale = join(directory, 'runtime-999999998.log');
    const recent = join(directory, 'runtime-999999999.log');
    const living = join(directory, `runtime-${process.pid}.log`);
    for (const [path, age] of [
      [stale, 2],
      [recent, 0.5],
      [living, 48],
    ] as const) {
      writeFileSync(path, 'ERROR: something\n   at: somewhere (res://x.gd:1)\n', 'utf8');
      utimesSync(path, hoursAgo(age), hoursAgo(age));
    }
    assert.equal(errorReportOf(process.pid, [join(root, 'elsewhere'), directory]), living);
    assert.equal(errorReportOf(999999997, [directory]), null, 'a game that reported nothing has no file');

    const announced = runtimesAnnounced([directory]);
    assert.deepEqual(announced.running, [], 'a report is not an announcement');
    assert.ok(!existsSync(stale), 'a report whose game has been gone for two hours is swept');
    assert.ok(existsSync(recent), 'one whose game went half an hour ago is kept for the reader');
    assert.ok(existsSync(living), "a live game's report is kept whatever its age");
  } finally {
    sweep(root);
  }
}

export function testAPidPicksOneOfSeveralGames(): void {
  const project = join(tmpdir(), 'gdharness-bench');
  const other = join(tmpdir(), 'gdharness-other');
  const game = (pid: number, path: string): RuntimeEndpoint => ({
    pid,
    port: 50_000 + pid,
    address: '127.0.0.1',
    project: { name: basename(path), path },
    file: join(path, `runtime-${pid}.json`),
    addon: { version: SERVER_VERSION, digest: '' },
  });
  const workers = [game(11, project), game(12, project), game(13, project)];
  const all = [...workers, game(21, other)];

  const several = chooseRuntime(all, project);
  assert.ok('problem' in several, 'three games from one project is a question the path cannot settle');
  assert.match(text(get(several, 'problem')), /^3 games are running from .*Pass pid to choose one/);

  const benchAlone = chooseRuntime(workers);
  assert.ok('problem' in benchAlone, 'three games of one project settle no better unasked');
  const unasked = text(get(benchAlone, 'problem'));
  assert.match(unasked, /^3 games are running from /, unasked);
  assert.match(unasked, /Pass pid to choose one\. projectPath cannot/, unasked);
  for (const worker of workers) {
    assert.match(unasked, new RegExp(`pid ${worker.pid} on 127\\.0\\.0\\.1:${worker.port}`), unasked);
  }
  // Counted by folder name: an 8.3 short name in the temporary directory comes back long on Windows.
  assert.equal(unasked.split(basename(project)).length - 1, 1, `the project is named once: ${unasked}`);

  const pathless = (pid: number): RuntimeEndpoint => ({
    pid,
    port: 50_000 + pid,
    address: '127.0.0.1',
    project: { name: '', path: '' },
    file: join(tmpdir(), `runtime-${pid}.json`),
    addon: { version: SERVER_VERSION, digest: '' },
  });
  const unnamed = text(get(chooseRuntime([pathless(61), pathless(62)]), 'problem'));
  assert.doesNotMatch(unnamed, new RegExp(resolve('.').replaceAll('\\', '\\\\')), unnamed);
  assert.match(unnamed, /^Several games are running: /, `they are listed one by one instead: ${unnamed}`);
  for (const pid of [61, 62]) {
    assert.match(unnamed, new RegExp(`pid ${pid} on `), unnamed);
  }
  const here = resolve('.');
  const byPath = text(get(chooseRuntime([pathless(61)], here), 'problem'));
  assert.match(byPath, /^No running game is from /, `a pathless game is not this folder's: ${byPath}`);
  const byPid = text(get(chooseRuntime([pathless(61)], here, [], 61), 'problem'));
  assert.match(
    byPid,
    /^The game with pid 61 announced no project path, not /,
    `nor when its pid is named: ${byPid}`,
  );
  assert.equal(isSameDirectory('', here), false, 'an empty path names no directory');
  assert.equal(isSameDirectory(here, ''), false, 'on either side');
  assert.equal(isSameDirectory('.', here), true, 'while a relative path still resolves');

  const none = chooseRuntime(all);
  assert.match(
    text(get(none, 'problem')),
    /Pass pid to choose one, or projectPath when the project you mean is running only one/,
    text(get(none, 'problem')),
  );

  const picked = chooseRuntime(all, project, [], 12);
  assert.deepEqual(picked, { endpoint: workers[1] }, 'the pid picks the worker, with the path agreeing');
  const alone = chooseRuntime(all, undefined, [], 13);
  assert.deepEqual(alone, { endpoint: workers[2] }, 'and on its own');

  const wrong = chooseRuntime(all, project, [], 21);
  assert.match(
    text(get(wrong, 'problem')),
    /pid 21 is running .*gdharness-other, not .*gdharness-bench/,
    `a pid from another project is refused rather than reached: ${JSON.stringify(wrong)}`,
  );
  const gone = chooseRuntime(all, project, [], 99);
  assert.match(
    text(get(gone, 'problem')),
    /No running game has pid 99\. Running: pid 11/,
    JSON.stringify(gone),
  );
  const nothing = chooseRuntime([], undefined, [], 99);
  assert.match(text(get(nothing, 'problem')), /none with pid 99/, JSON.stringify(nothing));
  const tooNewOne = chooseRuntime(
    [],
    undefined,
    [{ pid: 7, protocol: RUNTIME_PROTOCOL + 1, project: { name: 'x', path: project } }],
    7,
  );
  assert.match(
    text(get(tooNewOne, 'problem')),
    /protocol this server does not speak/,
    JSON.stringify(tooNewOne),
  );

  const sentence = theGamePicked();
  assert.match(sentence, /`pid` within one project/, sentence);
  assert.match(sentence, /`projectPath` across projects/, sentence);
  assert.deepEqual(
    chooseRuntime([game(51, project), game(52, other)], other),
    { endpoint: game(52, other) },
    'the project path settles it when the project named is running one game',
  );

  const theOnlyOne = chooseRuntime([game(31, other)]);
  assert.deepEqual(theOnlyOne, { endpoint: game(31, other) }, 'the only game there is answers');
  const twoProjects = chooseRuntime([game(41, project), game(42, other)]);
  assert.ok('problem' in twoProjects, 'two projects and nothing to tell them apart is a refusal');
  for (const named of [project, other]) {
    assert.match(
      text(get(twoProjects, 'problem')),
      new RegExp(named.replaceAll('\\', '\\\\')),
      `and it names every game running: ${JSON.stringify(twoProjects)}`,
    );
  }
}

export function testAGameOnAnotherRuntimeAddonSaysSo(): void {
  const shipped = shippedRuntimeDigest();
  assert.match(shipped, /^[0-9a-f]{64}$/, 'the shipped runtime addon has a digest');
  const where = join(tmpdir(), 'a-worktree');
  const note = (
    addon: { version: string; digest: string },
    onDisk: string | null | undefined,
  ): string | undefined => runtimeMismatch(4242, addon, SERVER_VERSION, shipped, onDisk, where);

  assert.equal(note({ version: SERVER_VERSION, digest: shipped }, shipped), undefined, "this server's own");
  assert.equal(
    note({ version: '1.0.0', digest: shipped }, shipped),
    undefined,
    'an older version carrying the same code is not stale',
  );
  assert.equal(note({ version: '', digest: '' }, null), undefined, 'a game that could not read its markers');

  const older = note({ version: '1.1.20', digest: 'an older digest' }, null) ?? '';
  assert.match(
    older,
    /^The game \(pid 4242\) is running the 1\.1\.20 runtime addon, while this server ships /,
    older,
  );
  assert.ok(
    older.includes(
      `run  ${runLine(currentRunner(), SERVER_VERSION, `upgrade "${where}"`)}  in a shell, which installs the ${SERVER_VERSION} addons`,
    ),
    `a project holding the old addon is told to upgrade, by its own path: ${older}`,
  );
  const restartable = note({ version: '1.1.20', digest: 'an older digest' }, shipped) ?? '';
  assert.match(
    restartable,
    /The project holds this server's runtime addon, so the game picks it up when it next starts\./,
  );
  assert.doesNotMatch(restartable, /\bupgrade\b/, `a current project is not sent to upgrade: ${restartable}`);
  const behind = { version: '1.1.20', digest: 'an older digest' };
  const stale = (onDisk: string): string =>
    runtimeMismatch(4242, behind, SERVER_VERSION, shipped, onDisk, where, true) ?? '';
  assert.match(
    stale(shipped),
    /This is an exported build, which holds the addon it was exported with, and the project now holds this server's: export it again with project_export run and debug: true, then start the new build\.$/,
  );
  assert.ok(
    stale('an older digest').includes(
      `run  ${runLine(currentRunner(), SERVER_VERSION, `upgrade "${where}"`)}  in a shell, which installs the ${SERVER_VERSION} addons, then export it again with project_export run`,
    ),
    stale('an older digest'),
  );

  const unknownProject = note({ version: '1.1.20', digest: 'an older digest' }, undefined) ?? '';
  assert.ok(
    unknownProject.includes(
      `The game reported no project, so what it loads when it next starts is not known. Run  ${runLine(currentRunner(), SERVER_VERSION, 'upgrade')}  in a shell in its project directory`,
    ),
    unknownProject,
  );
  assert.doesNotMatch(
    unknownProject,
    /The project holds this server's runtime addon/,
    'a project nothing was read from is not called current',
  );

  const unmarked = note({ version: '', digest: 'an older digest' }, 'an older digest') ?? '';
  assert.match(
    unmarked,
    /is running a runtime addon with no version marker, while this server ships /,
    unmarked,
  );
  assert.match(unmarked, new RegExp(`${runnerPrefix()} gdharness@\\S+ upgrade "`), unmarked);

  const rebuilt = note({ version: SERVER_VERSION, digest: 'another build' }, shipped) ?? '';
  assert.match(
    rebuilt,
    new RegExp(`a different build of the ${SERVER_VERSION.replaceAll('.', '\\.')} runtime addon`),
    rebuilt,
  );

  const newer = note({ version: '99.0.0', digest: 'a newer digest' }, 'a newer digest') ?? '';
  assert.match(
    newer,
    /running the 99\.0\.0 runtime addon while this server ships .*This server is the older half: reconnect it in your harness so it spawns 99\.0\.0\./,
    newer,
  );
  assert.doesNotMatch(
    newer,
    /upgrade|next starts/,
    `a newer game is not sent anywhere but the reconnect: ${newer}`,
  );

  const from = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-runtime-digest-from-'));
  const into = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-runtime-digest-into-'));
  try {
    installAddons(into);
    assert.equal(installedRuntimeDigest(into), shipped, 'the install writes the shipped runtime digest');
    assert.notEqual(
      installedRuntimeDigest(into),
      installedEditorDigest(into),
      'the two addons have digests of their own',
    );
    cpSync(join('src', 'godot', 'addons'), from, { recursive: true });
    const autoload = join(from, 'gdharness_runtime', 'runtime_autoload.gd');
    writeFileSync(autoload, `${readFileSync(autoload, 'utf8')}\n# changed\n`);
    installAddons(into, from);
    const changed = installedRuntimeDigest(into);
    assert.ok(changed !== null && changed !== shipped, `an edit to the runtime moves its digest: ${changed}`);
    assert.equal(installedEditorDigest(into), shippedEditorDigest(), 'and leaves the editor digest alone');
  } finally {
    rmSync(from, { recursive: true, force: true });
    rmSync(into, { recursive: true, force: true });
  }
}
