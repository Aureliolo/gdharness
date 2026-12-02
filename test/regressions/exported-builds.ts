import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, sep } from 'node:path';
import { alive } from '../../src/alive.js';
import { GameLog } from '../../src/game-log.js';
import { HIDDEN_WINDOW_FPS } from '../../src/launch.js';
import { freeLibraryCopies } from '../../src/library-copies.js';
import { exportedBuild, resolveWithinProject } from '../../src/paths.js';
import { readRunRecord } from '../../src/run-record.js';
import { exportAnswer } from '../../src/server/export.js';
import { scanWaitAnswer } from '../../src/server/import-scan.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * The exported build editor_run starts is a file inside the project, judged where it really is.
 *
 * It is a file this server runs, so a link inside the project leading to any program on the machine
 * must not pass for the game: a directory junction to a folder outside holds that, and the plain
 * containment check, which does not follow links, passes it.
 */
export function testAnExportedBuildIsFoundInsideTheProject(): void {
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-exported-'));
  const project = join(sandbox, 'project');
  const outside = join(sandbox, 'outside');
  try {
    mkdirSync(join(project, 'export'), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(project, 'export', 'game.exe'), 'a build', { mode: 0o755 });
    writeFileSync(join(outside, 'game.exe'), 'another program', { mode: 0o755 });
    symlinkSync(outside, join(project, 'linked'), 'junction');

    const found = exportedBuild(project, 'export/game.exe');
    assert.deepEqual(found, {
      ok: true,
      absolutePath: realpathSync.native(join(project, 'export', 'game.exe')),
      shownAs: 'export/game.exe',
    });
    const reason = (candidate: string): string => {
      const judged = exportedBuild(project, candidate);
      return judged.ok ? `accepted ${judged.absolutePath}` : judged.reason;
    };
    assert.match(reason('export/missing.exe'), /^There is no export\/missing\.exe in the project to start/);
    assert.match(reason('export'), /^export is not a file/);
    // A link inside the project that leads out of it is refused as for any file there, while a path
    // climbing out of it names a program outside, as its absolute path does.
    assert.match(reason('linked/game.exe'), /leads out of the project through the link res:\/\/linked\//);
    const climbing = exportedBuild(project, '../outside/game.exe');
    assert.equal(climbing.ok && climbing.absolutePath, realpathSync.native(join(outside, 'game.exe')));
  } finally {
    sweep(sandbox);
  }
}

/**
 * A project is judged as a project wherever it is opened from, and a link inside it that leads out
 * is refused however the program is spelt: the volume path of the project starts its export, and a
 * link to a share is answered as a link out of the project. Needs the right to make links.
 */
function projectsAreJudgedWhereTheyAreOpened(at: {
  project: string;
  builds: string;
  onShare: (path: string) => string;
}): void {
  const { project, builds, onShare } = at;
  const volume = spawnSyncHidden('mountvol', [project.slice(0, 2), '/L'], { encoding: 'utf8' });
  const named = /\\\\\?\\Volume\{[^}]+\}\\/.exec(volume.stdout)?.[0];
  if (named !== undefined) {
    const opened = exportedBuild(`${named}${project.slice(3)}`, 'export/game.exe');
    assert.equal(opened.ok && opened.shownAs, 'export/game.exe', JSON.stringify(opened));
  }
  try {
    symlinkSync(onShare(builds), join(project, 'netlink-in'), 'dir');
  } catch {
    return;
  }
  const plain = join(project, 'netlink-in', 'game.exe');
  for (const spelling of [plain, `\\\\?\\${plain}`, 'res://netlink-in/game.exe', 'netlink-in/game.exe']) {
    const judged = exportedBuild(project, spelling);
    assert.ok(!judged.ok, `${spelling}: ${JSON.stringify(judged)}`);
    assert.match(judged.reason, /leads out of the project through the link res:\/\/netlink-in\//, spelling);
  }
}

/** How a Windows path is judged by its spelling alone. */
function windowsProgramPathsAreJudged(at: { project: string; builds: string; there: string }): void {
  const { project, builds, there } = at;
  const reason = (candidate: string, folder = project): string => {
    const judged = exportedBuild(folder, candidate);
    return judged.ok ? `accepted ${judged.absolutePath}` : judged.reason;
  };
  // A rooted path with no drive is the project's when it lands inside it, and is refused with the
  // project's own suggestion when it does not, never looked up on the server's current drive.
  const rooted = reason('/export/game.exe');
  assert.match(rooted, /^Path '\/export\/game\.exe' is absolute and outside the project/, rooted);
  assert.match(rooted, /such as 'export\/game\.exe'/, rooted);
  assert.match(reason('\\export\\game.exe'), /such as 'export\/game\.exe'/);
  // A path with no drive resolves on the drive of the working directory, so this runs from the
  // project's own drive.
  const startedIn = process.cwd();
  process.chdir(project);
  try {
    for (const inside of [project.slice(2).replaceAll('\\', '/'), project.slice(2)]) {
      const own = exportedBuild(project, `${inside}/export/game.exe`);
      assert.equal(own.ok && own.shownAs, 'export/game.exe', JSON.stringify(own));
    }
  } finally {
    process.chdir(startedIn);
  }
  assert.match(reason(`${there}:inner.exe`), /contains ':'/);
  const onShare = (path: string): string => `\\\\localhost\\${path.replace(':', '$')}`;
  for (const form of [
    onShare(there),
    `\\\\?\\UNC\\localhost\\${there.replace(':', '$')}`,
    `\\\\.\\UNC\\localhost\\${there.replace(':', '$')}`,
    `\\\\?\\GLOBALROOT\\Device\\Mup\\localhost\\${there.replace(':', '$')}`,
    `\\\\.\\GLOBALROOT\\Device\\Mup\\localhost\\${there.replace(':', '$')}`,
  ]) {
    assert.match(reason(form), /is a network or device path/, form);
  }
  for (const form of [`\\\\?\\${there}`, `\\\\.\\${there}`]) {
    assert.match(reason(form), /is a network or device path/, form);
  }
  for (const resource of ['res://../builds/game.exe', 'res:///scratch/game.exe', `res://${there}`]) {
    const refused = reason(resource);
    assert.match(
      refused,
      /^Path 'res:\/\/[^']*' (resolves outside|is absolute and outside|contains ':')/,
      refused,
    );
  }
  const shared = onShare(project);
  if (existsSync(shared)) {
    const own = exportedBuild(shared, 'export/game.exe');
    assert.equal(own.ok && own.shownAs, 'export/game.exe', JSON.stringify(own));
    const resource = exportedBuild(shared, 'res://export/game.exe');
    assert.equal(resource.ok && resource.shownAs, 'export/game.exe', JSON.stringify(resource));
  }
  projectsAreJudgedWhereTheyAreOpened({ project, builds, onShare });
}

/**
 * An executable names a program to run, so one kept outside the project is taken, as one inside is.
 * A path that is not there, a folder and a file the platform cannot run are refused by what is
 * wrong with them, never by the rule for files inside the project.
 */
export function testAnExecutableOutsideTheProjectIsJudgedAsAProgram(): void {
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-exported-outside-'));
  const project = join(sandbox, 'project');
  const builds = join(sandbox, 'builds');
  try {
    mkdirSync(join(project, 'export'), { recursive: true });
    mkdirSync(join(builds, 'folder'), { recursive: true });
    const program = process.platform === 'win32' ? 'game.exe' : 'game';
    const there = join(builds, program);
    writeFileSync(there, 'a build', { mode: 0o755 });
    writeFileSync(join(project, 'export', program), 'a build', { mode: 0o755 });
    writeFileSync(join(builds, 'notes.txt'), 'text', { mode: 0o644 });
    writeFileSync(join(project, 'export', `${program}.bin`), 'data', { mode: 0o644 });

    const real = realpathSync.native(there);
    assert.deepEqual(exportedBuild(project, there), {
      ok: true,
      absolutePath: real,
      shownAs: real.split(sep).join('/'),
    });
    assert.deepEqual(exportedBuild(project, `export/${program}`), {
      ok: true,
      absolutePath: realpathSync.native(join(project, 'export', program)),
      shownAs: `export/${program}`,
    });
    const reason = (candidate: string): string => {
      const judged = exportedBuild(project, candidate);
      return judged.ok ? `accepted ${judged.absolutePath}` : judged.reason;
    };
    const missing = reason(join(builds, 'missing', program));
    assert.match(missing, /^There is no file at .* to start\./, missing);
    const folder = reason(join(builds, 'folder'));
    assert.match(folder, /is not a file, so there is nothing to start\./, folder);
    for (const refused of [missing, folder]) {
      assert.doesNotMatch(refused, /outside the project/, refused);
    }
    // Any existing file is a build to start, inside the project or outside it: whether it can run
    // is the start's to report.
    const notes = exportedBuild(project, join(builds, 'notes.txt'));
    assert.equal(notes.ok && notes.absolutePath, realpathSync.native(join(builds, 'notes.txt')));
    const climbing = exportedBuild(project, `../builds/${program}`);
    assert.equal(climbing.ok && climbing.absolutePath, real, JSON.stringify(climbing));
    assert.match(reason('../builds/missing'), /^There is no file at .*builds[\\/]missing to start/);
    // Each guard of "outside": a res:// path is the project's even when it climbs, and the project's
    // own directory and its named streams are answered as the project answers them.
    assert.match(
      reason('res://../../builds/game.exe'),
      /^Path 'res:\/\/\.\.\/\.\.\/builds\/game\.exe' resolves outside/,
    );
    assert.match(reason('.'), /is the project directory itself/);
    assert.equal(exportedBuild(project, join(project, 'export', `${program}.bin`)).ok, true);
    assert.match(reason(`${join(project, 'export', program)}:inner.exe`), /contains ':'/);
    // Only the refusal for lying outside is lifted. Every other one keeps the project's text and cause.
    for (const spelling of [
      'uid://abc',
      'user://save.dat',
      'http://example.com/game.exe',
      'file:///builds/game.exe',
      'RES://export/game.exe',
      'res:/../../builds/game.exe',
      'export/game.exe:stream/../..',
      'X:../builds',
      'C:Windows\\System32\\whoami.exe',
      'C:game.exe',
      'C:',
      'export/game\0.exe',
    ]) {
      const refusal = resolveWithinProject(project, spelling);
      assert.ok(!refusal.ok, spelling);
      assert.equal(reason(spelling), refusal.reason, spelling);
    }
    if (process.platform === 'win32') {
      // Windows opens a colon a ".." step cancels as the folder it leaves, so it names no stream.
      const cancelled = exportedBuild(project, `${builds}\\x:y\\..\\${program}`);
      assert.equal(cancelled.ok && cancelled.absolutePath, real, JSON.stringify(cancelled));
    } else {
      // A colon is an ordinary character elsewhere, and a backslash is part of a relative name.
      mkdirSync(join(builds, 'night:ly'));
      writeFileSync(join(builds, 'night:ly', program), 'a build', { mode: 0o755 });
      const colonDir = exportedBuild(project, join(builds, 'night:ly', program));
      assert.equal(
        colonDir.ok && colonDir.absolutePath,
        realpathSync.native(join(builds, 'night:ly', program)),
      );
      const backslashed = resolveWithinProject(project, '\\export\\missing');
      assert.ok(!backslashed.ok);
      assert.equal(reason('\\export\\missing'), backslashed.reason);
    }
    assert.match(reason('C:game.exe'), /contains ':'/);
    assert.match(reason('export/game\0.exe'), /null byte/);

    if (process.platform === 'win32') {
      windowsProgramPathsAreJudged({ project, builds, there });
    }
  } finally {
    sweep(sandbox);
  }
}

/**
 * An exported build kept in a folder beside the project is started and stopped as one inside it is.
 * It is a copy of Node, which starts no window and writes where it is told.
 */
export async function testAnExportedBuildOutsideTheProjectIsStarted(): Promise<void> {
  const node = spawnSyncHidden('node', ['-p', 'process.execPath'], { encoding: 'utf8' });
  const nodePath = node.status === 0 ? node.stdout.trim() : '';
  if (nodePath === '' || process.platform !== 'win32') {
    console.log('outside exported build regression skipped (needs a copy of node as a Windows build)');
    return;
  }
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-exported-beside-'));
  const project = join(sandbox, 'project');
  const builds = join(sandbox, 'builds');
  const runtimeDir = join(sandbox, 'runtime');
  mkdirSync(project);
  mkdirSync(builds);
  mkdirSync(runtimeDir);
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n\n[application]\nconfig/name="Beside"\n');
  const build = join(builds, 'game.exe');
  cpSync(nodePath, build);
  const script = join(builds, 'game-stand-in.js');
  writeFileSync(script, 'setInterval(() => {}, 1000);\n');
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtimeDir, GODOT_PATH: '' },
  });
  const met = new MetProcesses();
  try {
    await server.initialize('regression-test');
    const call = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { projectPath: project, ...args } },
        60_000,
      );
    const refused = textOf(await call({ op: 'start', executable: join(builds, 'missing.exe') })) ?? '';
    assert.match(refused, /^There is no file at .* to start\./, refused);
    assert.doesNotMatch(refused, /scenes\/main\.tscn|Point projectPath/, refused);
    const answered = await call({
      op: 'start',
      executable: build,
      headless: false,
      silent: false,
      visible: true,
      args: [script],
    });
    const started = parseTextContent(answered);
    const shown = textOf(answered) ?? JSON.stringify(answered);
    const pid = asNumber(get(started, 'pid'), shown);
    await met.meet(pid);
    assert.equal(get(started, 'executable'), realpathSync.native(build).split(sep).join('/'), shown);
    assert.ok(alive(pid), 'it runs until stopped');
    const stopped = parseTextContent(await call({ op: 'stop' }));
    assert.equal(get(stopped, 'stopped'), true, JSON.stringify(stopped));
    assert.equal(await met.gone(pid, 15_000), true, `stop ended it: ${JSON.stringify(stopped)}`);
  } finally {
    await met.end();
    await server.stop();
    sweep(sandbox);
  }
}

/**
 * A build kept outside the project, started by a server that has since gone, is still its run to the
 * server that took the project over: it reads as running, and a stop ends it. An export runs with no
 * `--path`, so the run is told by its absolute path and its start, not by the project.
 */
export async function testAnOutsideBuildStartedByAnEarlierServerIsStoppedByTheNext(): Promise<void> {
  await anOutsideBuildAcrossAReconnect('next');
}

/**
 * The same with the keeper gone too, so the stop has only the process to go on: it ends the build by
 * signal, once the run's note, its absolute path and its start show the process to be the build.
 * Asked of the server that started it as well, whose own record of the run says the same.
 */
export async function testAnOutsideBuildWhoseKeeperIsGoneIsStoppedBySignal(): Promise<void> {
  await anOutsideBuildAcrossAReconnect('keeperGone');
  await anOutsideBuildAcrossAReconnect('sameServer');
}

/** Starts an outside build from one server and stops it through the next or the same, with or without its keeper. */
async function anOutsideBuildAcrossAReconnect(mode: 'next' | 'keeperGone' | 'sameServer'): Promise<void> {
  const node = spawnSyncHidden('node', ['-p', 'process.execPath'], { encoding: 'utf8' });
  const nodePath = node.status === 0 ? node.stdout.trim() : '';
  if (nodePath === '' || process.platform !== 'win32') {
    console.log(
      'outside exported build reconnect regression skipped (needs a copy of node as a Windows build)',
    );
    return;
  }
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-exported-reconnect-'));
  const project = join(sandbox, 'project');
  const builds = join(sandbox, 'builds');
  const runtimeDir = join(sandbox, 'runtime');
  mkdirSync(project);
  mkdirSync(builds);
  mkdirSync(runtimeDir);
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n\n[application]\nconfig/name="Beside"\n');
  const build = join(builds, 'game.exe');
  cpSync(nodePath, build);
  const script = join(builds, 'game-stand-in.js');
  writeFileSync(script, 'setInterval(() => {}, 1000);\n');
  const env = { GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtimeDir, GODOT_PATH: '' };
  const callOn =
    (server: ServerProcess) =>
    async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
      await server.request('tools/call', { name, arguments: { projectPath: project, ...args } }, 60_000);
  const met = new MetProcesses();
  let pid: number;
  const first = new ServerProcess({ env });
  let next: ServerProcess | null = null;
  try {
    await first.initialize('regression-test');
    const started = parseTextContent(
      await callOn(first)('editor_run', {
        op: 'start',
        executable: build,
        headless: false,
        silent: false,
        visible: true,
        args: [script],
      }),
    );
    pid = asNumber(get(started, 'pid'), JSON.stringify(started));
    await met.meet(pid);
    if (mode !== 'sameServer') {
      await first.stop();
    }
    assert.ok(alive(pid), 'the build outlives the server that started it');
    if (mode !== 'next') {
      const keeperPid = readRunRecord(project, [runtimeDir])?.keeperPid ?? 0;
      assert.ok(keeperPid > 0 && alive(keeperPid), 'the run has a keeper to end');
      process.kill(keeperPid);
      for (let waited = 0; waited < 15_000 && alive(keeperPid); waited += 100) {
        await delay(100);
      }
      assert.ok(!alive(keeperPid), 'the keeper is gone');
      assert.ok(alive(pid), 'and the build is still going');
    }

    next = mode === 'sameServer' ? first : new ServerProcess({ env });
    if (mode !== 'sameServer') {
      await next.initialize('regression-test');
    }
    const output = parseTextContent(await callOn(next)('editor_output', {}));
    assert.equal(
      get(output, 'running'),
      true,
      `the next server finds the build running: ${JSON.stringify(output)}`,
    );
    const stopped = parseTextContent(await callOn(next)('editor_run', { op: 'stop' }));
    assert.equal(get(stopped, 'exitedBeforeStop'), false, JSON.stringify(stopped));
    assert.equal(
      get(stopped, 'endedThrough'),
      mode === 'next' ? 'keeper' : 'signal',
      JSON.stringify(stopped),
    );
    assert.equal(await met.gone(pid, 15_000), true, `the stop ended it: ${JSON.stringify(stopped)}`);
  } finally {
    await met.end();
    await first.stop();
    await next?.stop();
    sweep(sandbox);
  }
}

/**
 * A build inside the project starts on a machine where no process can be asked about its path:
 * PowerShell is not on the server's PATH, and nothing is spawned to judge the path.
 */
export async function testAnExportedBuildInsideTheProjectStartsWithNoPowerShell(): Promise<void> {
  const node = spawnSyncHidden('node', ['-p', 'process.execPath'], { encoding: 'utf8' });
  const nodePath = node.status === 0 ? node.stdout.trim() : '';
  if (nodePath === '' || process.platform !== 'win32') {
    console.log('no-PowerShell regression skipped (needs a copy of node as a Windows build)');
    return;
  }
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-exported-nops-'));
  const project = join(sandbox, 'project');
  const runtimeDir = join(sandbox, 'runtime');
  mkdirSync(join(project, 'export'), { recursive: true });
  mkdirSync(runtimeDir);
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n\n[application]\nconfig/name="Inside"\n');
  cpSync(nodePath, join(project, 'export', 'game.exe'));
  writeFileSync(join(project, 'export', 'game-stand-in.js'), 'setInterval(() => {}, 1000);\n');
  const system = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32');
  const server = new ServerProcess({
    env: {
      GDHARNESS_PROJECT: project,
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GODOT_PATH: '',
      Path: [dirname(nodePath), system].join(delimiter),
      PATH: [dirname(nodePath), system].join(delimiter),
    },
  });
  const met = new MetProcesses();
  try {
    await server.initialize('regression-test');
    const started = parseTextContent(
      await server.request(
        'tools/call',
        {
          name: 'editor_run',
          arguments: {
            projectPath: project,
            op: 'start',
            executable: 'export/game.exe',
            headless: false,
            silent: false,
            visible: true,
            args: [join(project, 'export', 'game-stand-in.js')],
          },
        },
        60_000,
      ),
    );
    const pid = asNumber(get(started, 'pid'), JSON.stringify(started));
    await met.meet(pid);
    assert.equal(get(started, 'executable'), 'export/game.exe', JSON.stringify(started));
    await server.request(
      'tools/call',
      { name: 'editor_run', arguments: { projectPath: project, op: 'stop' } },
      60_000,
    );
    assert.equal(await met.gone(pid, 15_000), true, 'stop ended it');
  } finally {
    await met.end();
    await server.stop();
    sweep(sandbox);
  }
}

/**
 * An exported build is started on its own, with no project, no Godot and no debugger, and stopped.
 *
 * Asked by game-c to measure what a release costs a player, on the desktop of its own a
 * windowed run gets. The build is Node running a script, which needs no export template:
 * it writes what it was given and what it reads of its saves, and it would refuse the debugger's
 * --remote-debug and never write, which is what holds that none was given. The project names no
 * main scene, which a project run would be refused for.
 */
export async function testAnExportedBuildIsStartedAndStopped(): Promise<void> {
  const node = spawnSyncHidden('node', ['-p', 'process.execPath'], { encoding: 'utf8' });
  const nodePath = node.status === 0 ? node.stdout.trim() : '';
  if (nodePath === '') {
    console.log('exported build regression skipped (no node on PATH to stand in for a build)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-exported-run-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-exported-run-rt-'));
  const saves = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-exported-run-saves-'));
  const build = process.platform === 'win32' ? 'export/game.exe' : 'export/game';
  // Named after the build, so the process the script becomes still names it on its command line, as
  // a real export does and as the check before a stop signals it asks.
  const script = join(project, 'export', 'game-stand-in.js');
  const said = join(project, 'export', 'said.json');
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Exported"\n',
  );
  mkdirSync(join(project, 'export'));
  // A real executable on Windows, which starts no script. Elsewhere a script handing on to Node,
  // since a copy of Node was no build: Homebrew's finds its library beside where it was installed,
  // and the copy on macOS exited at once without a word.
  if (process.platform === 'win32') {
    cpSync(nodePath, join(project, ...build.split('/')));
  } else {
    writeFileSync(join(project, ...build.split('/')), `#!/bin/sh\nexec "${nodePath}" "$@"\n`, {
      mode: 0o755,
    });
  }
  writeFileSync(
    script,
    "const { renameSync, writeFileSync } = require('node:fs');\n" +
      'const [, , saves, out] = process.argv;\n' +
      'const holding = Object.entries(process.env).filter(([, value]) => value.includes(saves)).map(([name]) => name);\n' +
      // Renamed into place, as the wait below is for the file and it exists before its content.
      "writeFileSync(out + '.part', JSON.stringify({ argv: process.argv.slice(2), holding }));\n" +
      "renameSync(out + '.part', out);\n" +
      'setInterval(() => {}, 1000);\n',
  );
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtimeDir, GODOT_PATH: '' },
  });
  let pid: number;
  const met = new MetProcesses();
  try {
    await server.initialize('regression-test');
    const call = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { projectPath: project, ...args } },
        60_000,
      );

    const withScene = textOf(await call({ op: 'start', executable: build, scene: 'main.tscn' })) ?? '';
    assert.match(
      withScene,
      /^An exported build runs the main scene its pack holds, and takes no scene/,
      withScene,
    );
    const profiled = textOf(await call({ op: 'start', executable: build, profile: true })) ?? '';
    assert.match(
      profiled,
      /^An exported build is started without the debugger, because a release build quits on --remote-debug\. A profile needs the debugger/,
    );

    // Silent unless asked otherwise, as every run is: the engine flag goes before the build's own
    // arguments. The stand-in is Node, which refuses the flag, so the build that has to run below is
    // given sound instead.
    const silentStart = parseTextContent(
      await call({
        op: 'start',
        executable: build,
        headless: false,
        args: [script, saves, `${said}.silent`],
      }),
    );
    // On Windows a window goes on the hidden desktop, which has no refresh for vsync to wait on.
    assert.deepEqual(
      get(silentStart, 'arguments'),
      [
        '--audio-driver',
        'Dummy',
        ...(process.platform === 'win32'
          ? ['--screen', '0', '--disable-vsync', '--max-fps', String(HIDDEN_WINDOW_FPS)]
          : []),
        '--',
        script,
        saves,
        `${said}.silent`,
      ],
      `an exported build is silent by default: ${JSON.stringify(silentStart)}`,
    );
    await call({ op: 'stop' });

    // Visible as well, so nothing goes before the build's own arguments on Windows either.
    const answered = await call({
      op: 'start',
      executable: build,
      headless: false,
      silent: false,
      visible: true,
      savesIn: saves,
      args: [script, saves, said],
    });
    const started = parseTextContent(answered);
    const shown = textOf(answered) ?? JSON.stringify(answered);
    pid = asNumber(get(started, 'pid'), shown);
    await met.meet(pid);
    assert.deepEqual(
      [
        get(started, 'started'),
        get(started, 'through'),
        get(started, 'executable'),
        get(started, 'arguments'),
        get(started, 'scene'),
      ],
      [true, 'gdharness', build, ['--', script, saves, said], undefined],
      `the build is started with no --path and its own arguments: ${shown}`,
    );
    assert.match(text(get(started, 'message')), /started without a debugger/, shown);
    assert.equal(get(started, 'runtime'), undefined, shown);

    const deadline = Date.now() + 30_000;
    while (!existsSync(said) && Date.now() < deadline) {
      await delay(100);
    }
    const transcript = text(get(started, 'transcript'));
    assert.ok(
      existsSync(said),
      `the build ran and wrote what it was given, so no debugger flag reached it: ${shown}\nIt printed: ${existsSync(transcript) ? readFileSync(transcript, 'utf8') : 'nothing'}`,
    );
    const read: unknown = JSON.parse(readFileSync(said, 'utf8'));
    assert.deepEqual(get(read, 'argv'), [saves, said], JSON.stringify(read));
    assert.ok(
      asArray(get(read, 'holding')).length > 0,
      `its saves are moved to savesIn: ${JSON.stringify(read)}`,
    );
    assert.ok(alive(pid), 'it runs until stopped');

    const stopped = parseTextContent(await call({ op: 'stop' }));
    assert.equal(get(stopped, 'stopped'), true, JSON.stringify(stopped));
    assert.equal(await met.gone(pid, 15_000), true, `stop ended it: ${JSON.stringify(stopped)}`);
  } finally {
    await met.end();
    await server.stop();
    sweep(project, runtimeDir, saves);
  }
}

/**
 * An export that could not copy an extension library says which and why, for one and for two.
 * Reported from game-d, whose export straight after an editor restart failed with eight errors
 * and nothing saying the open editor's copies were the cause.
 */
export function testAnExportThatCouldNotCopyALibrarySaysSo(): void {
  const ran = (...libraries: string[]): unknown => {
    const log = new GameLog();
    for (const library of libraries) {
      log.append('stderr', `ERROR: Error copying library: ${library}\n`);
    }
    log.finish();
    const answer = exportAnswer(
      { log, exitCode: 0, exitSignal: null, failure: null },
      { preset: 'Windows Desktop', outputPath: 'export/game.exe', debug: false },
      null,
      null,
    );
    // An export that wrote nothing says so in prose first and gives its verdict after.
    return JSON.parse(String(answer.content.at(-1)?.text)) as unknown;
  };
  const one = ran('D:/game/bin/game.dll');
  assert.deepEqual(get(one, 'librariesNotLoaded'), ['D:/game/bin/game.dll'], JSON.stringify(one));
  assert.match(
    String(get(one, 'extensionNote')),
    /^The export could not load D:\/game\/bin\/game\.dll: on Windows .* ~ copy beside the library/,
    JSON.stringify(one),
  );
  const two = ran('D:/game/bin/game.dll', 'D:/game/bin/sandbox.dll');
  assert.match(
    String(get(two, 'extensionNote')),
    /could not load D:\/game\/bin\/game\.dll and D:\/game\/bin\/sandbox\.dll:/,
    JSON.stringify(two),
  );
  const none = ran();
  assert.equal(
    get(none, 'extensionNote'),
    undefined,
    `an export that copied everything: ${JSON.stringify(none)}`,
  );
  assert.equal(get(none, 'errors'), 0, JSON.stringify(none));
}

/**
 * Before an engine runs as the editor, each Windows library's ~ copy is moved aside and what is
 * named after it is swept, for the libraries the project's extensions list and no others.
 *
 * The manifest names a library by res:// and another by a path beside it, and has a Linux library
 * and a dependency the sweep must leave alone. Asked as Linux, nothing is touched, since there a
 * mapped copy can be replaced.
 */
export function testLibraryCopiesAreMovedAsideAndSwept(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-library-copies-'));
  try {
    mkdirSync(join(project, '.godot'));
    mkdirSync(join(project, 'bin'));
    mkdirSync(join(project, 'ext'));
    writeFileSync(join(project, '.godot', 'extension_list.cfg'), 'res://ext/game.gdextension\n');
    writeFileSync(
      join(project, 'ext', 'game.gdextension'),
      '[configuration]\n\nentry_symbol = "init"\nreloadable = true\n\n[libraries]\n\n' +
        'windows.debug.x86_64 = "res://bin/game.dll"\nwindows.release.x86_64 = "res://bin/game.dll"\n' +
        'linux.debug.x86_64 = "res://bin/libgame.so"\nwindows.debug.arm64 = "beside.dll"\n\n' +
        '[dependencies]\n\nwindows.debug.x86_64 = { "res://bin/dep.dll": "" }\n',
    );
    const files = [
      'bin/game.dll',
      'bin/~game.dll',
      'bin/~game.dll~RF1a2b3c.TMP',
      'bin/~game.dll.aside-1-2',
      'bin/~libgame.so',
      'bin/~dep.dll',
      'bin/~other.dll',
      'ext/beside.dll',
      'ext/~beside.dll',
    ];
    for (const file of files) {
      writeFileSync(join(project, file), 'library');
    }
    const left = (): string[] =>
      ['bin', 'ext']
        .flatMap((folder) => readdirSync(join(project, folder)).map((name) => `${folder}/${name}`))
        .toSorted();

    const elsewhere = freeLibraryCopies(project, 'linux');
    assert.deepEqual([elsewhere.setAside, elsewhere.swept], [[], []]);
    assert.deepEqual(
      left(),
      [...files, 'ext/game.gdextension'].toSorted(),
      'nothing is touched outside Windows',
    );

    const freed = freeLibraryCopies(project, 'win32');
    assert.deepEqual(
      freed.setAside.map((path) => basename(path).replace(/-\d+-\d+$/, '')).toSorted(),
      ['~beside.dll.aside', '~game.dll.aside'],
      JSON.stringify(freed),
    );
    assert.deepEqual(
      left(),
      [
        'bin/game.dll',
        'bin/~dep.dll',
        'bin/~libgame.so',
        'bin/~other.dll',
        'ext/beside.dll',
        'ext/game.gdextension',
      ],
      `each copy moved aside, and with nothing holding them every leftover swept: ${JSON.stringify(freed)}`,
    );
    assert.equal(freed.swept.length, 4, JSON.stringify(freed));
  } finally {
    sweep(project);
  }
}

/**
 * A copy an engine has loaded is moved aside, kept while it is held, and swept once it is not.
 *
 * The open editor's copy is a mapped image, which Windows lets be renamed and not deleted, and a
 * plain file stands in for neither: here a child process loads the copy with LoadLibrary, as the
 * engine does. That the copy set aside is still there while held is what shows the hold was real.
 */
export async function testAHeldLibraryCopyIsSetAsideAndSweptLater(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log(
      'held library copy regression skipped (Windows only: elsewhere a mapped copy can be replaced)',
    );
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-copy-'));
  let holder: ChildProcess | null = null;
  try {
    mkdirSync(join(project, '.godot'));
    mkdirSync(join(project, 'bin'));
    writeFileSync(join(project, '.godot', 'extension_list.cfg'), 'res://game.gdextension\n');
    writeFileSync(
      join(project, 'game.gdextension'),
      '[libraries]\n\nwindows.debug.x86_64 = "res://bin/game.dll"\n',
    );
    const system = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32');
    cpSync(join(system, 'version.dll'), join(project, 'bin', 'game.dll'));
    const copy = join(project, 'bin', '~game.dll');
    cpSync(join(system, 'version.dll'), copy);
    holder = spawnHidden(
      join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$k = Add-Type -Name Loader -Namespace Held -PassThru -MemberDefinition '[DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)] public static extern IntPtr LoadLibraryW(string path);'; ` +
          `$h = $k::LoadLibraryW('${copy.replace(/'/g, "''")}'); "handle $h"; Start-Sleep -Seconds 120`,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let said = '';
    holder.stdout?.on('data', (chunk: Buffer) => {
      said += chunk.toString();
    });
    holder.stderr?.on('data', (chunk: Buffer) => {
      said += chunk.toString();
    });
    const deadline = Date.now() + 60_000;
    while (!/handle \d+/.test(said) && Date.now() < deadline) {
      await delay(100);
    }
    assert.match(said, /handle [1-9]\d*/, `the copy is loaded: ${said}`);

    const held = freeLibraryCopies(project);
    assert.equal(held.setAside.length, 1, JSON.stringify(held));
    const aside = held.setAside[0] ?? '';
    assert.equal(existsSync(copy), false, 'the name is free for the next engine to make its own copy');
    assert.equal(
      existsSync(aside),
      true,
      `the loaded copy is kept while it is held: ${JSON.stringify(held)}`,
    );
    assert.deepEqual(held.swept, [], JSON.stringify(held));

    const exited = new Promise<void>((done) => {
      holder?.once('exit', () => {
        done();
      });
    });
    holder.kill();
    await exited;
    holder = null;
    const after = freeLibraryCopies(project);
    assert.deepEqual([after.setAside, after.swept], [[], [aside]], JSON.stringify(after));
    assert.equal(existsSync(aside), false, 'and swept once nothing holds it');
  } finally {
    holder?.kill();
    sweep(project);
  }
}

/**
 * The note on a scan still running names what started and where its complaints are.
 *
 * A headless operation's answer once carried the game's note: it spoke of a game that never
 * existed and sent the caller to editor_output, which holds nothing from that engine, while the
 * engine's own complaints were in the same answer under engine_messages.
 */
export function testTheScanNoteNamesWhatStarted(): void {
  const running = { waitedMs: 30_000, stillScanning: true };
  const game = scanWaitAnswer(running).scanNote ?? '';
  assert.match(game, /this game started during the scan/, game);
  assert.match(game, /If editor_output shows "Could not find type"/, game);

  const engine = scanWaitAnswer(running, 'engine').scanNote ?? '';
  assert.match(engine, /the engine answering this started during the scan/, engine);
  assert.match(engine, /If engine_messages shows "Could not find type"/, engine);
  assert.match(engine, /a class cache it wrote can be written over when the scan finishes/, engine);
  assert.doesNotMatch(engine, /\bgame\b|editor_output/, engine);

  assert.deepEqual(
    scanWaitAnswer({ waitedMs: 1_200, stillScanning: false }, 'engine'),
    { waitedForEditorScanMs: 1_200, scanNote: undefined },
    'a scan that finished in time is a wait and no note',
  );
}
