import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import type { Server } from 'node:net';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import { alive } from '../../src/alive.js';
import { declaredClassLines } from '../../src/class-cache.js';
import { howTheEditorEnded } from '../../src/editor-end.js';
import {
  bursts,
  clearEditorLog,
  editorConsole,
  editorLogPath,
  readEditorLogNote,
  shapeOf,
  theConsoleWasNotCaptured,
  writeEditorLogNote,
} from '../../src/editor-log.js';
import { answersTo, forAnswer, GameLog } from '../../src/game-log.js';
import { defectReport, defectSignature, withoutMachinePaths } from '../../src/issues.js';
import { editorArguments } from '../../src/launch.js';
import {
  descendantsIn,
  processTree,
  startTimesOf,
  whyTheProcessTreeFailed,
} from '../../src/process-children.js';
import { settingsDroppedReport } from '../../src/resources.js';
import { installAddons } from '../../src/setup.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { untilNothingRunsUnder } from '../support/engines.js';
import { greeting } from '../support/greeting.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { jsonOf, killTheTree } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay, isAlive } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * A wall of one message collapses to a count, what varied in it, and the line above it. That
 * context is found by walking back past the burst, not by counting lines, since a fixed count
 * breaks on a longer wall.
 */
export function testAWallOfOneMessageCollapsesToItsShape(): void {
  const shaped = shapeOf('Parse Error: Could not parse global class "Run" from "res://core/run.gd"');
  assert.equal(shaped.shape, 'Parse Error: Could not parse global class … from …');
  assert.deepEqual(shaped.values, ['"Run"', '"res://core/run.gd"']);
  const located = shapeOf('res://tests/parts_test.gd:26 - Parse Error');
  assert.equal(located.shape, '… - Parse Error', 'a path and the line on it are one slot');
  assert.deepEqual(located.values, ['res://tests/parts_test.gd:26']);

  // Three placeholders and three values in line order. Taken a pattern at a time, the file an
  // error was found in would be read as the script that would not parse.
  const wholeLine = shapeOf(
    'res://tests/parts_test.gd:26 - Parse Error: Could not parse global class "Run" from "res://core/run.gd"',
  );
  assert.equal(wholeLine.shape, '… - Parse Error: Could not parse global class … from …');
  assert.deepEqual(wholeLine.values, ['res://tests/parts_test.gd:26', '"Run"', '"res://core/run.gd"']);

  const log = new GameLog();
  const classes = ['Run', 'Round', 'Part', 'Run', 'Round'];
  log.append(
    'transcript',
    [
      'Godot Engine v4.7.2.stable.official',
      'Loading GdUnit4 Plugin success',
      ...classes.map(
        (name, at) =>
          `ERROR: Parse Error: Could not parse global class "${name}" from "res://core/file${at}.gd"`,
      ),
      'ERROR: Could not find script for class "Missing"',
      'ERROR: Could not find script for class "Absent"',
      '',
    ].join('\n'),
  );
  log.finish();
  const groups = bursts(log.everything(), 3);
  assert.equal(groups.length, 2, `two shapes, not one and not seven: ${JSON.stringify(groups)}`);

  const wall = groups[0];
  assert.ok(wall !== undefined);
  assert.equal(wall.count, 5, JSON.stringify(wall));
  assert.equal(wall.shape, 'Parse Error: Could not parse global class … from …');
  assert.equal(wall.severity, 'error');
  assert.match(wall.first.text, /"Run" from "res:\/\/core\/file0\.gd"/, JSON.stringify(wall));

  // The slot that says something and the slot that says nothing, told apart. Three names across
  // five lines is the finding. Five different paths across five lines is the count again.
  assert.deepEqual(wall.slots[0], { distinct: 3, some: ['"Run"', '"Round"', '"Part"'] });
  assert.deepEqual(wall.slots[1], { distinct: 5, allDifferent: true });

  // The plugin line, which is info and sits above a burst five lines long.
  assert.deepEqual(
    wall.before,
    ['Godot Engine v4.7.2.stable.official', 'Loading GdUnit4 Plugin success'],
    `the ordinary lines above the wall come with it: ${JSON.stringify(wall)}`,
  );

  const other = groups[1];
  assert.ok(other !== undefined);
  assert.equal(other.count, 2, JSON.stringify(other));
  assert.equal(other.shape, 'Could not find script for class …');
  assert.deepEqual(
    other.before,
    ['Godot Engine v4.7.2.stable.official', 'Loading GdUnit4 Plugin success'],
    'and the walk back past the first burst finds the same two rather than five error lines',
  );

  // A line printed once is not a burst: it is already in the entries, and a group of one would be
  // the same line said twice in one answer.
  const single = new GameLog();
  single.append('transcript', 'ERROR: something happened\nsomething else\n');
  single.finish();
  assert.deepEqual(bursts(single.everything(), 3), []);

  // A read for one phrase carries the shapes holding it and no others. The groups are formed over
  // the whole console first, so the one kept is counted whole, with the same lines above it.
  const about = (phrase: string): readonly string[] =>
    bursts(log.everything(), 3, (entry) => answersTo(entry, 'info', phrase)).map((group) => group.shape);
  assert.deepEqual(about('Round'), [wall.shape], 'a phrase in the first shape keeps that one only');
  assert.equal(
    bursts(log.everything(), 3, (entry) => answersTo(entry, 'info', 'Round'))[0]?.count,
    5,
    'counted over every line, not over the matching ones',
  );
  assert.deepEqual(about('Absent'), [other.shape], 'a phrase in a later line of a burst keeps its shape');
  assert.deepEqual(about('nowhere in this console'), [], 'and a phrase nothing holds keeps none');

  // Two slots that go one for one, which is the sentence a reader is trying to arrive at: every
  // name that would not resolve belongs to one directory and every file it is named in belongs to
  // another. Two slots each reading "three distinct" leaves that to be guessed.
  const paired = new GameLog();
  paired.append(
    'transcript',
    ['Run', 'Round', 'Part', 'Run']
      .map(
        (name, at) =>
          `ERROR: res://tests/suite${at}.gd:${at + 4} - Could not parse global class "${name}" from "res://core/${name.toLowerCase()}.gd"`,
      )
      .join('\n'),
  );
  paired.finish();
  const together = bursts(paired.everything(), 3)[0];
  assert.ok(together !== undefined);
  const [where, named, script] = together.slots;
  assert.ok(where !== undefined && named !== undefined && script !== undefined);
  assert.equal(where.allDifferent, true, 'the location is a different one every time');
  assert.equal(named.distinct, 3, JSON.stringify(together.slots));
  assert.equal(script.distinct, 3, JSON.stringify(together.slots));
  assert.equal(script.movesWith, 1, `the path follows the name: ${JSON.stringify(together.slots)}`);
  assert.equal(named.movesWith, undefined, 'and the first of a pair is not said to follow');

  // Two slots of the same size that do not go one for one, which is what tells this apart from
  // counting. Without a case like it, equal counts and a correspondence are the same thing here
  // and the check agrees whatever it does.
  const crossed = new GameLog();
  crossed.append(
    'transcript',
    [
      ['Alpha', 'one'],
      ['Alpha', 'two'],
      ['Beta', 'one'],
      ['Beta', 'two'],
    ]
      .map(([name, part]) => `ERROR: class "${name}" needs "${part}"`)
      .join('\n'),
  );
  crossed.finish();
  const independent = bursts(crossed.everything(), 3)[0];
  assert.ok(independent !== undefined);
  const [first, second] = independent.slots;
  assert.ok(first !== undefined && second !== undefined);
  assert.equal(first.distinct, 2, JSON.stringify(independent.slots));
  assert.equal(second.distinct, 2, JSON.stringify(independent.slots));
  assert.equal(
    second.movesWith,
    undefined,
    `two of each that vary independently are not a correspondence: ${JSON.stringify(independent.slots)}`,
  );

  // Biggest first, which is what makes capping the list in the answer safe: the answer keeps the
  // largest twenty groups, and a console with more kinds of repeated warning than that drops the
  // smallest, which are the ones already visible among the entries.
  const crowd = new GameLog();
  const said: string[] = [];
  for (let kind = 0; kind < 25; kind += 1) {
    for (let again = 0; again <= kind; again += 1) {
      said.push(`WARNING: kind ${kind} said "${again}"`);
    }
  }
  crowd.append('transcript', `${said.join('\n')}\n`);
  crowd.finish();
  const counts = bursts(crowd.everything(), 3).map((group) => group.count);
  assert.equal(counts.length, 24, `a shape said once is no group: ${counts.join(', ')}`);
  assert.deepEqual(
    counts,
    [...counts].toSorted((one, another) => another - one),
    `groups come biggest first: ${counts.join(', ')}`,
  );
}

/**
 * The editor's console leaves out the error Godot prints about a ViewportTexture's path as the
 * addon loads a scene, and keeps the same error raised from a game's own script. The block is the
 * engine's own, from an editor on 4.7.2.
 */
export function testTheEditorsConsoleLeavesOutTheLookElsewhere(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-console-elsewhere-'));
  const block = (frame: string): string =>
    "ERROR: Path to node is invalid: 'Ground'.\n" +
    '   at: _setup_local_to_scene (scene/main/viewport.cpp:216)\n' +
    '   GDScript backtrace (most recent call first):\n' +
    `       [0] open (${frame}:115)\n` +
    '       [1] _open (res://addons/gdharness_editor/tools/scene_tools.gd:33)\n';
  try {
    writeEditorLogNote(project, 4242);
    writeFileSync(
      editorLogPath(project),
      `Godot Engine v4.7.2.stable.official\n${block('res://addons/gdharness_editor/scene_file.gd')}` +
        `${block('res://game/loader.gd')}ERROR: Parse Error: something\n` +
        block('res://addons/gdharness_editor/scene_file.gd').replaceAll('\n', '\r\n'),
    );
    const read = editorConsole(project, 4242, true);
    assert.ok(!('kind' in read), JSON.stringify(read));
    if (!('kind' in read)) {
      const errors = read.log.everything().filter((entry) => entry.severity === 'error');
      assert.deepEqual(
        errors.map((entry) => entry.text.split('\n')[0]),
        ["Path to node is invalid: 'Ground'.", 'Parse Error: something'],
        `the game's own error and the other stay, the addon's two go: ${JSON.stringify(errors)}`,
      );
      assert.match(JSON.stringify(errors[0]), /res:\/\/game\/loader\.gd/, "the one kept is the game's");
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * There is no console to read, said three different ways.
 *
 * An empty answer is never right, because an uncaptured editor and a silent one look alike.
 */
export function testAnUncapturedConsoleSaysWhichEditorItIs(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-console-'));
  try {
    const byHand = editorConsole(project, 4242, false);
    assert.ok('kind' in byHand && byHand.kind === 'not ours', JSON.stringify(byHand));
    assert.match(
      theConsoleWasNotCaptured(byHand, project),
      /not opened by gdharness.*not an editor that printed nothing/s,
      'an editor somebody opened is named as that rather than answered empty',
    );

    // Opened by a server, with no note: a server whose project could not be written into leaves this.
    const unnoted = editorConsole(project, 4242, true);
    assert.ok('kind' in unnoted && unnoted.kind === 'another editor', JSON.stringify(unnoted));

    // A note for a different editor, which is last night's log sitting beside this morning's
    // editor: the one way this could answer with somebody else's output.
    writeEditorLogNote(project, 111);
    writeFileSync(editorLogPath(project), 'ERROR: from the editor that has gone\n');
    const stale = editorConsole(project, 4242, true);
    assert.ok('kind' in stale && stale.kind === 'another editor', JSON.stringify(stale));
    assert.match(
      theConsoleWasNotCaptured(stale, project),
      /belongs to editor 111 rather than to this one/,
      'and it names the editor whose output that file is',
    );

    // The same note, the editor it names, and the log it was written for.
    writeEditorLogNote(project, 4242);
    writeFileSync(
      editorLogPath(project),
      'Godot Engine v4.7.2.stable.official\nERROR: Parse Error: something\n',
    );
    const ours = editorConsole(project, 4242, true);
    assert.ok(!('kind' in ours), `the editor named by the note is read: ${JSON.stringify(ours)}`);
    if (!('kind' in ours)) {
      assert.equal(ours.log.count('error'), 1, 'the severity comes off the headline as it does for a game');
      assert.equal(ours.log.everything().length, 2);
      assert.equal(ours.path, editorLogPath(project));
      assert.equal(ours.of, undefined, 'a console read whole says nothing about how much of it was read');
    }

    // An unbounded console file must not be read whole. The start is kept, and the cut lands on a
    // line boundary so the last entry is not half a line.
    const line = `WARNING: this editor has been open a long time ${'x'.repeat(200)}\n`;
    writeFileSync(editorLogPath(project), line.repeat(60_000));
    const huge = editorConsole(project, 4242, true);
    assert.ok(!('kind' in huge), JSON.stringify(huge));
    if (!('kind' in huge)) {
      assert.equal(huge.of, line.length * 60_000, 'the whole size is reported');
      assert.equal(
        huge.readBytes,
        Math.floor((8 * 1024 * 1024) / line.length) * line.length,
        'and the bytes read are the whole lines that fit under the cap',
      );
      const last = huge.log.everything().at(-1);
      assert.ok(last !== undefined);
      assert.equal(last.severity, 'warning', JSON.stringify(last));
      assert.equal(
        last.text,
        line.trimEnd().replace('WARNING: ', ''),
        `the last entry is a whole line rather than half of one: ${JSON.stringify(last)}`,
      );
    }
  } finally {
    sweep(project);
  }
}

/**
 * An editor's console is read to its last whole line, and what is reported as read is bytes.
 *
 * A line the editor is still writing is not an entry, and a console of accents is longer in bytes
 * than in characters, so a count of characters understates how much of the file was read.
 */
export function testTheEditorsConsoleIsCutAtItsLastWholeLineAndCountedInBytes(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-console-'));
  try {
    mkdirSync(join(project, '.godot'), { recursive: true });
    writeEditorLogNote(project, 4242);
    const entries = (): string[] => {
      const read = editorConsole(project, 4242, true);
      assert.ok(!('kind' in read), JSON.stringify(read));
      return 'kind' in read ? [] : read.log.everything().map((entry) => `${entry.severity}: ${entry.text}`);
    };
    writeFileSync(editorLogPath(project), '');
    assert.deepEqual(entries(), []);
    writeFileSync(editorLogPath(project), 'Godot Engine v4.7.2.stable.official\n');
    assert.deepEqual(entries(), ['info: Godot Engine v4.7.2.stable.official']);
    writeFileSync(
      editorLogPath(project),
      'Godot Engine v4.7.2.stable.official\r\nERROR: Could not parse glo',
    );
    assert.deepEqual(entries(), ['info: Godot Engine v4.7.2.stable.official']);
    writeFileSync(editorLogPath(project), 'one\ntwo\nthree\n');
    assert.deepEqual(entries(), ['info: one', 'info: two', 'info: three']);

    const line = 'WARNING: geöffnet für Änderungen an Größe\n';
    const bytes = Buffer.byteLength(line);
    const many = Math.ceil((9 * 1024 * 1024) / bytes);
    writeFileSync(editorLogPath(project), line.repeat(many));
    const huge = editorConsole(project, 4242, true);
    assert.ok(!('kind' in huge), JSON.stringify(huge));
    if (!('kind' in huge)) {
      assert.equal(huge.of, bytes * many);
      assert.equal(huge.readBytes, Math.floor((8 * 1024 * 1024) / bytes) * bytes);
    }

    const started = performance.now();
    writeFileSync(editorLogPath(project), `${'x'.repeat(6 * 1024 * 1024)}\nok\n`);
    assert.equal(entries().length, 2);
    assert.ok(performance.now() - started < 3000, 'a very long line is read in linear time');
  } finally {
    sweep(project);
  }
}

/** A line holding the placeholder character is not the same shape as a line holding a value. */
export function testALiteralEllipsisIsNotAValueInAShape(): void {
  assert.notEqual(shapeOf('Loading "a.png"').shape, shapeOf('Loading …').shape);
  assert.notEqual(shapeOf('Loading \\…').shape, shapeOf('Loading …').shape);
  const grouped = bursts(
    (() => {
      const log = new GameLog();
      log.append('transcript', 'ERROR: Loading "a.png"\nERROR: Loading …\n');
      log.finish();
      return log.everything();
    })(),
    0,
  );
  assert.deepEqual(grouped, [], 'two different shapes make no burst');
}

/**
 * A headless editor's progress bars are one line per task, and what was printed during one stays.
 *
 * A task that never finished keeps how far it got and the last step it named.
 */
export function testAnEditorsProgressIsOneLinePerTask(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-console-'));
  try {
    writeEditorLogNote(project, 4242);
    writeFileSync(
      editorLogPath(project),
      [
        'Godot Engine v4.7.2.stable.official',
        '',
        '[   0% ] first_scan_filesystem | Started Project initialization (5 steps)',
        '[   0% ] first_scan_filesystem | Scanning file structure...',
        'ERROR: Parse Error: printed during the scan',
        '[  83% ] first_scan_filesystem | Starting file scan...',
        '[ DONE ] first_scan_filesystem',
        '',
        // Coloured as the engine colours it on its standard output.
        '[   0% ] \u001b[90m\u001b[1mupdate_scripts_classes\u001b[22m | Started Registering global classes... (36 steps)\u001b[39m\u001b[0m',
        '[   2% ] update_scripts_classes | ',
        '[  91% ] update_scripts_classes | Hero',
        '[  94% ] update_scripts_classes | ',
        '[  40% ] reimport | an import whose start was never printed',
        '[ DONE ] reimport',
        '',
      ].join('\r\n'),
    );
    const read = editorConsole(project, 4242, true);
    assert.ok(!('kind' in read), JSON.stringify(read));
    if ('kind' in read) {
      return;
    }
    assert.deepEqual(
      read.log.everything().map((entry) => entry.text),
      [
        'Godot Engine v4.7.2.stable.official',
        '[ DONE ] first_scan_filesystem | Project initialization (5 steps)',
        'Parse Error: printed during the scan',
        '[ 94% ] update_scripts_classes | Registering global classes... (36 steps), which has not finished, and the last step it named was "Hero"',
        '[  40% ] reimport | an import whose start was never printed',
        '[ DONE ] reimport',
      ],
    );
    assert.equal(read.log.count('error'), 1, 'the error printed mid-task keeps its severity');
  } finally {
    sweep(project);
  }
}

/**
 * An editor started by another editor reports the ports it serves, not the ones in its environment.
 * Godot passes the child none of the arguments, measured on 4.7.2, and its own-pid variable still
 * names the earlier editor.
 */
export async function testAnEditorStartedByAnEditorSaysSo(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('editor started by an editor regression skipped (Godot not found)');
    return;
  }
  for (const how of ['by a server', 'by an editor'] as const) {
    await startAnEditorAndReadWhoStartedIt(godotPath, how);
  }
}

/** Starts one real headless editor the way [how] says, and holds what it reports of who started it. */
async function startAnEditorAndReadWhoStartedIt(
  godotPath: string,
  how: 'by a server' | 'by an editor',
): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-inherited-'));
  const home = join(project, '.home');
  mkdirSync(home, { recursive: true });
  const [bridgePort, lspPort, dapPort] = [await reservePort(), await reservePort(), await reservePort()];
  // The editor's own settings, runtime directory and user data, so nothing here is written into
  // the machine's editor settings, which the addon writes one setting to as it loads.
  const own = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home,
    XDG_DATA_HOME: home,
    XDG_CACHE_HOME: home,
    GDHARNESS_RUNTIME_DIR: join(home, 'runtime'),
  };
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(bridgePort), GDHARNESS_PROJECT: project, ...own },
  });
  let editor: ChildProcess | null = null;
  try {
    installAddons(project);
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\n\nconfig/name="Inherited"\n\n[editor_plugins]\n\n' +
        'enabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
    );
    await server.initialize('regression-test');
    const inherited = how === 'by an editor';
    editor = spawnHidden(
      godotPath,
      [
        '--editor',
        '--headless',
        '--path',
        project,
        // What a server passes and a Godot restart does not.
        ...(inherited ? [] : ['--lsp-port', String(lspPort), '--dap-port', String(dapPort)]),
      ],
      {
        env: {
          ...process.env,
          ...own,
          GDHARNESS_BRIDGE_PORT: String(bridgePort),
          GDHARNESS_LSP_PORT: String(lspPort),
          GDHARNESS_DAP_PORT: String(dapPort),
          GDHARNESS_OPENED_BY_A_SERVER: '1',
          // Set by the addon of the editor before it, which a child started by that editor has.
          ...(inherited ? { GDHARNESS_EDITOR_PID: String(process.pid) } : {}),
        },
        stdio: 'ignore',
      },
    );
    const greeted = await waitForTheEditorToGreet(server);
    assert.ok(greeted !== null, `the ${how} editor should have greeted`);
    const said = JSON.stringify(greeted);
    assert.equal(get(greeted, 'editorPid'), editor.pid, `it is the editor started here: ${said}`);
    assertWhoStartedTheGreetingEditor(greeted, inherited, { lspPort, dapPort });
  } finally {
    editor?.kill();
    await server.stop();
    sweep(project);
  }
}

/** The editor's status once it has greeted, or null when it has not within a minute. */
async function waitForTheEditorToGreet(server: ServerProcess): Promise<unknown> {
  for (let waited = 0; waited < 60_000; waited += 250) {
    await delay(250);
    const now = get(
      parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
      'editor',
    );
    if (typeof get(now, 'projectPath') === 'string') {
      return now;
    }
  }
  return null;
}

/** Holds a greeting to say what started the editor: another editor, or a server with the ports it gave. */
function assertWhoStartedTheGreetingEditor(
  greeted: unknown,
  inherited: boolean,
  ports: { readonly lspPort: number; readonly dapPort: number },
): void {
  const said = JSON.stringify(greeted);
  if (inherited) {
    assert.equal(get(greeted, 'startedByAnEditor'), true, `it says another editor started it: ${said}`);
    assert.equal(get(greeted, 'openedByAServer'), false, `and not that a server did: ${said}`);
    assert.notEqual(get(greeted, 'lspPort'), ports.lspPort, `nor the port it never bound: ${said}`);
    assert.notEqual(get(greeted, 'dapPort'), ports.dapPort, said);
    assert.match(text(get(greeted, 'startedByAnEditorNote')), /Another editor started this one/, said);
  } else {
    assert.equal(get(greeted, 'startedByAnEditor'), false, said);
    assert.equal(get(greeted, 'openedByAServer'), true, said);
    assert.equal(
      get(greeted, 'lspPort'),
      ports.lspPort,
      `a server's editor serves what it was given: ${said}`,
    );
    assert.equal(get(greeted, 'dapPort'), ports.dapPort, said);
  }
}

/**
 * A defect report goes into a public tracker, so no folder above a project, no project folder and
 * no home folder reaches it, whatever the folder is called or how its path is spelt.
 */
export function testADefectReportHidesTheFoldersOfTheMachine(): void {
  const made = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-redaction-'));
  // Handed in, since Bun on Linux and macOS reads the home folder from the user database and not
  // from HOME, so moving it through the environment holds on Windows alone.
  const fakeHome = join(made, 'Users', 'Jane Doe');
  const redact = (message: string): string => withoutMachinePaths(message, fakeHome);
  try {
    const plain = join(made, 'janedoe', 'secret-game');
    const spaced = join(made, 'Jane Doe', 'secret game');
    for (const project of [plain, spaced]) {
      mkdirSync(join(project, 'scenes'), { recursive: true });
      writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    }
    mkdirSync(fakeHome, { recursive: true });
    const slashes = (path: string): string => path.replaceAll('\\', '/');
    const scene = (project: string): string => join(project, 'scenes', 'a.tscn');

    for (const [label, project] of [
      ['without a space', plain],
      ['with a space', spaced],
    ] as const) {
      assert.equal(
        redact(`ENOENT: open '${scene(project)}'`),
        `ENOENT: open '<project>${sep}scenes${sep}a.tscn'`,
        `a quoted file in a project ${label}`,
      );
      assert.equal(
        redact(`ENOENT: open ${scene(project)}`),
        `ENOENT: open <project>${sep}scenes${sep}a.tscn`,
        `a file at the end of the line in a project ${label}`,
      );
      assert.equal(
        redact(`ENOENT: scandir '${project}'`),
        "ENOENT: scandir '<project>'",
        `the project folder itself, ${label}`,
      );
      assert.equal(
        redact(`cannot list ${project}.`),
        'cannot list <project>.',
        `the project folder before a full stop, ${label}`,
      );
      assert.equal(
        redact(`ENOENT: open '${slashes(scene(project))}'`),
        `ENOENT: open '<project>/scenes/a.tscn'`,
        `a forward-slash spelling, ${label}`,
      );
    }

    const outside = join(made, 'elsewhere', 'notes.txt');
    assert.equal(
      redact(`copy ${scene(spaced)} to '${outside}'`),
      `copy <project>${sep}scenes${sep}a.tscn to '${outside}'`,
      'two paths in one line are each read for themselves',
    );

    const cache = join(fakeHome, '.cache', 'thing.json');
    assert.equal(
      redact(`EBUSY: read ${cache}`),
      `EBUSY: read ~${sep}.cache${sep}thing.json`,
      'a home folder with a space',
    );
    assert.equal(
      redact(`EBUSY: read '${cache}'`),
      `EBUSY: read '~${sep}.cache${sep}thing.json'`,
      'and the same quoted',
    );
    assert.equal(
      redact(`${fakeHome}2${sep}x`),
      `${fakeHome}2${sep}x`,
      'a folder that only begins like the home folder is kept',
    );
    if (process.platform === 'win32') {
      assert.equal(
        redact(`EBUSY: read ${slashes(cache)}`),
        'EBUSY: read ~/.cache/thing.json',
        'the home folder spelt with forward slashes',
      );
    }

    const report = defectReport('gdharness test', new Error(`ENOENT: open '${scene(spaced)}'`));
    const body = new URL(/(https:\/\/github\.com\/\S+)/u.exec(report)?.[1] ?? 'about:blank').searchParams.get(
      'body',
    );
    for (const [what, said] of [
      ['the report', report],
      ['the link body', body ?? ''],
    ] as const) {
      assert.ok(
        said.includes(`<project>${sep}scenes${sep}a.tscn`),
        `${what} names the file inside the project`,
      );
      assert.ok(
        !said.includes('Jane Doe') && !said.includes('secret game') && !said.includes(made),
        `${what} names none of the folders`,
      );
    }
  } finally {
    rmSync(made, { recursive: true, force: true });
  }

  assert.equal(
    defectSignature('editor_scene op=open', 'ENOENT: C:\\Users\\Ana Maria\\game\\main.tscn line 42'),
    defectSignature('editor_scene op=open', 'ENOENT: C:\\Users\\Bo Li\\game\\main.tscn line 7'),
    'one defect on two machines signs the same when a folder holds a space',
  );
  assert.notEqual(
    defectSignature('editor_scene op=open', 'ENOENT: C:\\Users\\Ana Maria\\game\\main.tscn line 42'),
    defectSignature('editor_scene op=open', 'EBUSY: C:\\Users\\Ana Maria\\game\\main.tscn line 42'),
    'and two different failures still differ',
  );
}

/**
 * editor_output refuses a project that is not the run's, and answers for the run's own.
 *
 * The engine is a stand-in that exits at once, which still leaves an ended run with its project.
 */
export async function testEditorOutputChecksTheProjectItIsGiven(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-output-project-'));
  const project = join(root, 'ours');
  const other = join(root, 'theirs');
  for (const directory of [project, other]) {
    mkdirSync(directory);
    writeFileSync(
      join(directory, 'project.godot'),
      'config_version=5\n\n[application]\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(join(directory, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  }
  const server = new ServerProcess({ env: { GODOT_PATH: standInEngine(), GDHARNESS_PROJECT: project } });
  const output = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request('tools/call', { name: 'editor_output', arguments: args });
  try {
    await server.initialize('regression-test');
    const started = await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { op: 'start', projectPath: project, headless: true, runtimeWaitMs: 500 },
      },
      60_000,
    );
    assert.notEqual(get(started.result, 'isError'), true, `the fixture needs a run: ${textOf(started)}`);

    const unnamed = await output({});
    assert.notEqual(get(unnamed.result, 'isError'), true, `the run answers: ${textOf(unnamed)}`);
    const own = await output({ projectPath: project });
    assert.notEqual(get(own.result, 'isError'), true, `and answers to its own project: ${textOf(own)}`);
    assert.equal(get(parseTextContent(own), 'project'), project, textOf(own) ?? '');

    const refused = textOf(await output({ projectPath: other })) ?? '';
    assert.ok(
      refused.startsWith(
        `editor_output reads what this server holds, which is of ${project}, and this call names ${other}.`,
      ),
      `another project is refused, naming the run's: ${refused}`,
    );
  } finally {
    await server.stop();
    sweep(root);
  }
}

/**
 * A call needing the editor waits for the editor this server is opening, and close ends that editor
 * before it has connected. The real headless editor never dials in. A fake one connects meanwhile.
 */
export async function testACallWaitsForTheEditorThisServerOpened(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('call waits for the opened editor regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-awaited-'));
  const home = join(project, '.home');
  // Where the server runs and what it takes for the temporary directory, each of the fixture's own.
  const workdir = join(project, '.workdir');
  const temp = join(project, '.temp');
  for (const directory of [home, workdir, temp]) {
    mkdirSync(directory, { recursive: true });
  }
  // The editor's own settings and user data, so nothing is written into the machine's. On Windows
  // the profile too: one with no local application data makes PowerShell save its module cache
  // relative to where it runs, which is the user's project.
  const windows = process.platform === 'win32';
  const own = {
    HOME: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home,
    XDG_DATA_HOME: home,
    XDG_CACHE_HOME: home,
    GDHARNESS_RUNTIME_DIR: join(home, 'runtime'),
    ...(windows ? { USERPROFILE: home, TEMP: temp, TMP: temp } : {}),
  };
  const port = await reservePort();
  const waitMs = 8_000;
  // Named, PowerShell saves its cache at that path and never where it runs, which leaves nothing
  // to look for. Set empty, it saves none at all. So it is taken out of what the server inherits
  // for the server's start and put back after.
  const cachePathVariable = 'PSModuleAnalysisCachePath';
  const inheritedCachePath = process.env[cachePathVariable];
  delete process.env[cachePathVariable];
  const server = new ServerProcess({
    env: {
      ...own,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(port),
      GODOT_PATH: godotPath,
      GDHARNESS_EDITOR_RESTART_TIMEOUT_MS: String(waitMs),
    },
    cwd: workdir,
  });
  if (inheritedCachePath !== undefined) {
    process.env[cachePathVariable] = inheritedCachePath;
  }
  const sceneCreate = async (): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      {
        name: 'scene_create',
        arguments: { op: 'create', projectPath: project, scenePath: 'res://made.tscn', rootNodeType: 'Node' },
      },
      60_000,
    );
  const run: AwaitedEditorRun = {
    project,
    port,
    server,
    met: new MetProcesses(),
    waitMs,
    windows,
    temp,
    workdir,
    cachePathVariable,
    inheritedCachePath,
    sceneCreate,
    pid: 0,
    launchedAt: 0,
    socket: null,
  };
  try {
    await openAnEditorThatNeverConnects(run);
    await callWaitsForTheEditorThatArrives(run);
    await assertACallToAnEditorThatNeverArrivesNamesIt(run);
    await assertLanguageServerCallsWaitForTheOpenedEditor(run);
    await assertThePowerShellSavedItsCacheInTheTemporaryDirectory(run);
    await assertCloseEndsAnEditorThatNeverConnected(run);
  } finally {
    run.socket?.close();
    await run.met.end();
    await run.met.gone(run.pid, 10_000);
    await server.stop();
    await untilNothingRunsUnder(project, 15_000);
    sweep(project);
  }
}

/** What the phases of the case of the awaited editor share. */
interface AwaitedEditorRun {
  readonly project: string;
  readonly port: number;
  readonly server: ServerProcess;
  readonly met: MetProcesses;
  readonly waitMs: number;
  readonly windows: boolean;
  readonly temp: string;
  readonly workdir: string;
  readonly cachePathVariable: string;
  readonly inheritedCachePath: string | undefined;
  readonly sceneCreate: () => Promise<JsonRpcMessage>;
  pid: number;
  launchedAt: number;
  socket: WebSocket | null;
}

/** Opens a real headless editor that runs and never dials in, and checks the note kept beside its console. */
async function openAnEditorThatNeverConnects(run: AwaitedEditorRun): Promise<void> {
  const { project, server, met } = run;
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Awaited"\n\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
  );
  mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
  await server.initialize('regression-test');
  run.launchedAt = Date.now();
  const opened = parseTextContent(
    await server.request('tools/call', {
      name: 'editor_launch',
      arguments: { op: 'open', projectPath: project, hidden: true },
    }),
  );
  const pid = asNumber(get(opened, 'pid'), 'pid');
  run.pid = pid;
  await met.meet(pid);
  assert.ok(alive(pid), `the fixture needs the opened editor running: ${JSON.stringify(opened)}`);
  // The note beside its console says when it began, which tells a server reading that console
  // after the editor has gone the editor from a later process given its pid. Here because this
  // is the editor that lives long enough to be asked: a stand-in engine exits first.
  const began = (await startTimesOf([pid])).get(pid);
  const noted = readEditorLogNote(project);
  assert.deepEqual([noted?.pid, noted?.processStartedAt], [pid, began], JSON.stringify(noted));
}

/** A call needing the editor, made while the opened editor is on its way, waits for a fake editor that arrives. */
async function callWaitsForTheEditorThatArrives(run: AwaitedEditorRun): Promise<void> {
  const { project, port, server, sceneCreate } = run;
  const asked = sceneCreate();
  await delay(1_500);
  const invoked: string[] = [];
  const arriving = new WebSocket(`ws://127.0.0.1:${port}/godot`);
  run.socket = arriving;
  await new Promise<void>((settle, reject) => {
    arriving.once('open', () => {
      settle();
    });
    arriving.once('error', reject);
  });
  arriving.on('message', (raw: Buffer) => {
    const message: unknown = JSON.parse(String(raw));
    if (isRecord(message) && message['type'] === 'tool_invoke') {
      invoked.push(String(message['tool']));
      arriving.send(
        JSON.stringify({
          type: 'tool_result',
          id: message['id'],
          success: true,
          result: { scenePath: 'res://made.tscn' },
        }),
      );
    }
  });
  arriving.send(JSON.stringify(greeting(project)));
  const answered = await asked;
  assert.notEqual(
    get(answered.result, 'isError'),
    true,
    `the call made before the editor arrived waits for it: ${textOf(answered)}\nthe editor ${howTheEditorEnded(project, readEditorLogNote(project)?.pid ?? run.pid)}; its console:\n${
      existsSync(editorLogPath(project))
        ? readFileSync(editorLogPath(project), 'utf8').slice(-2000)
        : '(none)'
    }`,
  );
  // An editor that died as it started is opened again by the call that waits for it, and the
  // phases after this name the one that lives.
  const lives = readEditorLogNote(project)?.pid;
  if (lives !== undefined && lives !== run.pid) {
    run.pid = lives;
    await run.met.meet(lives);
  }
  assert.deepEqual(invoked, ['create_scene'], 'and is answered by the editor that arrived');

  arriving.close();
  run.socket = null;
  for (let waited = 0; waited < 10_000; waited += 100) {
    const status = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    if (get(status, 'editor', 'connected') === false) {
      break;
    }
    await delay(100);
  }
}

/** Once the editor has gone, a call meets one that does not arrive within the wait, and names it. */
async function assertACallToAnEditorThatNeverArrivesNamesIt(run: AwaitedEditorRun): Promise<void> {
  const { project, pid, waitMs, sceneCreate } = run;
  const refused = textOf(await sceneCreate()) ?? '';
  assert.ok(
    refused.startsWith(
      `Editor not connected: the editor this server opened on ${project}, pid ${pid}, is still running and has not reached the bridge in the ${String(waitMs / 1000)}s this call waited.`,
    ),
    `one that does not arrive is named, and waited for as long as a restart waits: ${refused}`,
  );
  assert.doesNotMatch(refused, /Open the project in the editor with editor_launch/, refused);
  // The calls below are asked again, and each waits for the same editor.
  assert.match(refused, /- Ask again: the call waits for this editor rather than opening another\n/, refused);
}

async function assertLanguageServerCallsWaitForTheOpenedEditor(run: AwaitedEditorRun): Promise<void> {
  const { project, server, pid } = run;
  // Until the editor says which port it serves, the default is all there is to ask on, and an
  // editor opened beside another project's is moved off the default.
  writeFileSync(join(project, 'asked.gd'), 'extends Node\n\n\nfunc greet() -> void:\n\tpass\n');
  const languageServerCalls: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ['script_diagnostics', { scriptPath: 'res://asked.gd' }],
    ['script_info', { op: 'symbols', scriptPath: 'res://asked.gd' }],
    [
      'script_edit',
      { op: 'rename', scriptPath: 'res://asked.gd', symbol: 'greet', newName: 'welcome', preview: true },
    ],
  ];
  const answers = new Map<string, string>();
  for (const [name, asks] of languageServerCalls) {
    const answer = await server.request(
      'tools/call',
      { name, arguments: { projectPath: project, ...asks } },
      60_000,
    );
    answers.set(name, textOf(answer) ?? '');
  }
  const waiting = `Editor not connected: the editor this server opened on ${project}, pid ${pid}, is still running and has not reached the bridge`;
  assert.deepEqual(
    [...answers].filter(([, answer]) => !answer.startsWith(waiting)).map(([name]) => name),
    [],
    `each waits for the editor this server opened, and names it: ${JSON.stringify(Object.fromEntries(answers))}`,
  );
  // A rebind waits too.
  const rebind =
    textOf(
      await server.request('tools/call', { name: 'editor_launch', arguments: { op: 'rebind' } }, 60_000),
    ) ?? '';
  assert.ok(rebind.startsWith(waiting), `a rebind waits for it as well: ${rebind}`);
}

/** On Windows, the PowerShell the server runs saves its cache where the fixture said and leaves its directory empty. */
async function assertThePowerShellSavedItsCacheInTheTemporaryDirectory(run: AwaitedEditorRun): Promise<void> {
  const { windows, temp, workdir, launchedAt, cachePathVariable, inheritedCachePath } = run;
  if (windows) {
    // The module cache is saved about thirteen seconds after PowerShell first loads a module, so it
    // is waited for while both are running. The wait runs to the later of the two.
    const cache = join(temp, 'Microsoft', 'Windows', 'PowerShell', 'ModuleAnalysisCache');
    for (let waited = 0; waited < 40_000 && !existsSync(cache); waited += 250) {
      await delay(250);
    }
    assert.ok(
      existsSync(cache),
      `the PowerShell the server runs saved its module cache in the temporary directory (the suite had ${cachePathVariable} ${inheritedCachePath === undefined ? 'unset' : `as ${inheritedCachePath}`}, which the server was not given)`,
    );
    await delay(Math.max(0, launchedAt + 25_000 - Date.now()));
    assert.deepEqual(readdirSync(workdir), [], 'and nothing in the directory the server runs in');
  }
}

async function assertCloseEndsAnEditorThatNeverConnected(run: AwaitedEditorRun): Promise<void> {
  const { server, pid, met } = run;
  const closed = parseTextContent(
    await server.request('tools/call', { name: 'editor_launch', arguments: { op: 'close' } }),
  );
  assert.equal(
    get(closed, 'closed'),
    true,
    `close ends the editor that never connected: ${JSON.stringify(closed)}`,
  );
  assert.equal(get(closed, 'beforeConnecting'), true, JSON.stringify(closed));
  assert.equal(get(closed, 'editorPid'), pid, JSON.stringify(closed));
  assert.equal(await met.runs(pid), false, 'and its process is gone');
}

/**
 * The console of an editor this server launched is read before that editor has connected.
 *
 * Who opened an editor was taken only from its greeting, so before it the answer was "not ours".
 * The engine is a stand-in that exits at once, so the server's own note for that pid is what is read.
 */
export async function testALaunchedEditorsConsoleIsReadBeforeItConnects(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-console-early-'));
  const server = new ServerProcess({ env: { GODOT_PATH: standInEngine(), GDHARNESS_PROJECT: project } });
  const call = async (name: string, args: Record<string, unknown>): Promise<string> =>
    textOf(await server.request('tools/call', { name, arguments: args })) ?? '';
  try {
    // The addon is there and enabled, because a launch on a project without it is refused: that
    // editor would never connect, and there would be nothing for it to be connecting.
    mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Early"\n\n' +
        '[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
    );
    await server.initialize('regression-test');

    const before = await call('editor_output', { op: 'editor' });
    assert.match(
      before,
      /^No editor is connected, and no editor gdharness opened on .+ left a console behind, so there is none to read\./,
      `nothing launched and nothing connected, and no console left on disk: ${before}`,
    );

    const opened = await call('editor_launch', { op: 'open', projectPath: project });
    const pid = asNumber(get(jsonOf(opened, 'editor_launch open'), 'pid'));
    assert.ok(pid > 0, `the fixture needs a launch with a pid: ${opened}`);

    writeFileSync(editorLogPath(project), 'Godot Engine v4.7.2.stable.official\nERROR: Parse Error: early\n');
    const early = await call('editor_output', { op: 'editor' });
    assert.ok(early.trimStart().startsWith('{'), `a console rather than a refusal: ${early}`);
    const read = jsonOf(early, 'editor_output op editor');
    assert.equal(get(read, 'editorPid'), pid, `the console is the launched editor's: ${early}`);
    assert.equal(get(read, 'counts', 'error'), 1, early);
    // Which of the two depends on the stand-in, which may still be running or may have gone: what
    // is held is that the answer says the editor has not connected, and says it once.
    assert.equal(
      [get(read, 'stillConnecting'), get(read, 'exitedBeforeConnecting')].filter((flag) => flag === true)
        .length,
      1,
      `and it says the editor has not connected: ${early}`,
    );

    // A filtered read carries the repeated shapes it asked about and no others.
    writeFileSync(
      editorLogPath(project),
      [
        'Godot Engine v4.7.2.stable.official',
        ...['Run', 'Ledger', 'Run'].map(
          (name) => `ERROR: Parse Error: Could not parse global class "${name}"`,
        ),
        ...['a.png', 'b.png', 'c.png'].map((file) => `imported "res://art/${file}"`),
        '',
      ].join('\n'),
    );
    const shapes = async (args: Record<string, unknown>): Promise<string[]> =>
      asArray(
        get(
          jsonOf(await call('editor_output', { op: 'editor', ...args }), 'editor_output op editor'),
          'repeated',
        ),
      ).map((group) => text(get(group, 'shape')));
    assert.equal((await shapes({})).length, 2, 'an unfiltered read carries every repeated shape');
    assert.deepEqual(
      await shapes({ contains: 'Ledger' }),
      ['Parse Error: Could not parse global class …'],
      'a read for a phrase carries the shape a line holding it belongs to',
    );
    assert.deepEqual(
      await shapes({ severity: 'error' }),
      ['Parse Error: Could not parse global class …'],
      'and a read at a severity leaves out the shapes below it',
    );
    const errorsRead = await call('editor_output', { op: 'editor', severity: 'error' });
    assert.deepEqual(
      asArray(get(jsonOf(errorsRead, 'editor_output op editor'), 'entries')).map((entry) => [
        text(get(entry, 'text')),
        get(entry, 'times'),
      ]),
      [
        ['Parse Error: Could not parse global class "Run"', 2],
        ['Parse Error: Could not parse global class "Ledger"', undefined],
      ],
      `identical console lines come back once, counted: ${errorsRead}`,
    );
  } finally {
    await server.stop();
    sweep(project);
  }
}

/**
 * editor_classes answers the project's own classes through the server, which reads what each
 * extends from the scripts and hands it to the engine. The engine case gives the operation that
 * reading itself, so only this one holds the server handing it over.
 */
export async function testEditorClassesAnswersTheProjectsClasses(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('project classes regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-own-classes-'));
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Own classes"\n',
  );
  writeFileSync(join(project, 'creature.gd'), 'class_name Creature\nextends Node2D\n');
  writeFileSync(join(project, 'dragon.gd'), 'class_name Dragon\nextends Creature\n');
  const server = new ServerProcess({ env: { GODOT_PATH: engine, GDHARNESS_PROJECT: project } });
  try {
    await server.initialize('regression-test');
    const asked = await server.request(
      'tools/call',
      { name: 'editor_classes', arguments: { projectPath: project, op: 'inheritance', className: 'Node2D' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const said = textOf(asked) ?? '';
    assert.deepEqual(
      get(parseTextContent(asked), 'project_descendants'),
      [
        { name: 'Creature', path: 'res://creature.gd', extends: 'Node2D', abstract: false },
        { name: 'Dragon', path: 'res://dragon.gd', extends: 'Creature', abstract: false },
      ],
      said,
    );
  } finally {
    await server.stop();
    sweep(project);
  }
}

/**
 * What each declared class extends and whether it is abstract, read from its script.
 *
 * Each script is a shape the header can take: indirect bases, quoted paths, annotations, an
 * @abstract on a function or in a comment, a loop of bases, and an inner class as base.
 */
export function testWhatADeclaredClassExtendsIsReadFromItsScript(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-class-lines-'));
  try {
    mkdirSync(join(project, 'sub'));
    const scripts: Record<string, string> = {
      'a.gd': '@tool\nclass_name A\nextends "res://sub/b.gd"\n',
      'sub/b.gd': 'extends "c.gd"\n',
      'sub/c.gd': 'class_name C\nextends Node\n',
      'd.gd': 'class_name D\n\n\n@abstract\nfunc f() -> void\n',
      'e.gd': '@abstract\n@icon("res://e.svg")\nclass_name E\nextends Resource\n',
      'f.gd': '# @abstract\n@icon("res://@abstract.svg")\nclass_name F extends Node  # @abstract\n',
      'loop1.gd': 'extends "loop2.gd"\n',
      'loop2.gd': 'extends "loop1.gd"\n',
      'g.gd': 'class_name G\nextends "loop1.gd"\n',
      'h.gd': 'class_name H\nextends C.Inner\n',
    };
    for (const [file, source] of Object.entries(scripts)) {
      writeFileSync(join(project, file), source);
    }
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    const lines = declaredClassLines(project);
    assert.deepEqual(
      [...lines.entries()].toSorted(([one], [other]) => one.localeCompare(other)),
      [
        ['A', { path: 'res://a.gd', extends: 'C', abstract: false }],
        ['C', { path: 'res://sub/c.gd', extends: 'Node', abstract: false }],
        ['D', { path: 'res://d.gd', extends: 'RefCounted', abstract: false }],
        ['E', { path: 'res://e.gd', extends: 'Resource', abstract: true }],
        ['F', { path: 'res://f.gd', extends: 'Node', abstract: false }],
        ['G', { path: 'res://g.gd', extends: '"loop1.gd"', abstract: false }],
        ['H', { path: 'res://h.gd', extends: 'C.Inner', abstract: false }],
      ],
    );
  } finally {
    sweep(project);
  }
}

/**
 * The console of an editor that has gone is still read, and says what became of it.
 *
 * A second server has none of the first one's memory and reads the note alone. The note's start
 * time tells the editor from a live process holding its pid.
 */
export async function testAGoneEditorsConsoleIsStillRead(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-console-gone-'));
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: standInEngine() },
  });
  let later: ServerProcess | null = null;
  let editor: WebSocket | null = null;
  const callOn = async (on: ServerProcess, name: string, args: Record<string, unknown>): Promise<string> =>
    textOf(await on.request('tools/call', { name, arguments: args })) ?? '';
  const greet = async (pid: number): Promise<WebSocket> => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (isRecord(message) && message['type'] === 'tool_invoke') {
        socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result: {} }));
        // Its process is already gone, so only the connection is left to end, later than the quit
        // is answered: a close answered on the process alone would leave a connected editor for
        // the read that follows.
        if (message['tool'] === 'quit_editor') {
          void delay(500).then(() => {
            socket.close();
          });
        }
      }
    });
    socket.send(JSON.stringify(greeting(project, { editor_pid: pid, opened_by_a_server: true })));
    let connected = false;
    for (let waited = 0; waited < 10_000 && !connected; waited += 100) {
      await delay(100);
      connected =
        get(
          parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
          'editor',
          'connected',
        ) === true;
    }
    assert.ok(connected, 'the stand-in editor should have been greeted');
    return socket;
  };
  const consoleOf = async (on: ServerProcess): Promise<{ said: string; read: unknown }> => {
    const said = await callOn(on, 'editor_output', { op: 'editor' });
    assert.ok(said.trimStart().startsWith('{'), `a console rather than a refusal: ${said}`);
    return { said, read: jsonOf(said, 'editor_output op editor') };
  };
  try {
    mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Gone"\n\n' +
        '[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
    );
    await server.initialize('regression-test');
    const opened = await callOn(server, 'editor_launch', { op: 'open', projectPath: project });
    const pid = asNumber(get(jsonOf(opened, 'editor_launch open'), 'pid'));
    assert.ok(pid > 0, `the fixture needs a launch with a pid: ${opened}`);
    for (let waited = 0; waited < 10_000 && alive(pid); waited += 100) {
      await delay(100);
    }
    assert.ok(!alive(pid), 'the stand-in engine has exited, as an editor that went has');
    writeFileSync(
      editorLogPath(project),
      'Godot Engine v4.7.2.stable.official\nbooting\nERROR: the last thing it said\n',
    );

    editor = await greet(pid);
    const connected = await consoleOf(server);
    assert.equal(get(connected.read, 'connected'), undefined, connected.said);
    assert.equal(get(connected.read, 'counts', 'error'), 1, connected.said);

    // Connected, then gone without a close: it did connect, so not "exited before connecting".
    editor.close();
    editor = null;
    for (let waited = 0; waited < 10_000; waited += 100) {
      await delay(100);
      if (
        get(
          parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
          'editor',
          'connected',
        ) === false
      ) {
        break;
      }
    }
    const crashed = await consoleOf(server);
    assert.deepEqual(
      [
        get(crashed.read, 'editorPid'),
        get(crashed.read, 'connected'),
        get(crashed.read, 'editorRunning'),
        get(crashed.read, 'exitedBeforeConnecting'),
        get(crashed.read, 'counts', 'error'),
        get(crashed.read, 'editorNote'),
      ],
      [
        pid,
        false,
        false,
        undefined,
        1,
        `Editor ${pid}, which gdharness opened on this project, is no longer running, and this server did not close it: it was closed by hand, ended from outside or crashed, and an editor that crashed has its last lines at the end of this console. The next editor gdharness opens on this project starts a new one.`,
      ],
      crashed.said,
    );

    // Back, then closed here: the close is named, with when.
    editor = await greet(pid);
    const closing = await callOn(server, 'editor_launch', { op: 'close' });
    assert.equal(get(jsonOf(closing, 'editor_launch close'), 'closed'), true, closing);
    editor = null;
    const closed = await consoleOf(server);
    const at = text(get(closed.read, 'closedAt'));
    assert.deepEqual(
      [get(closed.read, 'editorPid'), get(closed.read, 'editorRunning'), get(closed.read, 'editorNote')],
      [
        pid,
        false,
        `Editor ${pid} was closed with editor_launch close at ${at}, and this is the console it wrote, read from ${editorLogPath(project)}. The next editor gdharness opens on this project starts a new one.`,
      ],
      closed.said,
    );
    await server.stop();

    // A server that opened nothing reads the note the launch left.
    later = new ServerProcess({ env: { GDHARNESS_PROJECT: project, GODOT_PATH: standInEngine() } });
    await later.initialize('regression-test');
    const fresh = await consoleOf(later);
    assert.deepEqual(
      [get(fresh.read, 'editorPid'), get(fresh.read, 'editorRunning'), get(fresh.read, 'counts', 'error')],
      [pid, false, 1],
      fresh.said,
    );
    assert.match(
      text(get(fresh.read, 'editorNote')),
      /is no longer running, and this server did not close it/,
      fresh.said,
    );

    // A live process with the noted pid is the editor only if it began when the editor did.
    const began = (await startTimesOf([process.pid])).get(process.pid);
    assert.ok(began !== undefined, 'the platform says when this process began');
    writeEditorLogNote(project, process.pid, began);
    const running = await consoleOf(later);
    assert.deepEqual(
      [get(running.read, 'editorPid'), get(running.read, 'editorRunning'), get(running.read, 'editorNote')],
      [
        process.pid,
        true,
        `Editor ${process.pid}, which gdharness opened on this project, is still running and is not connected to this server, so this console may still be growing. editor_status says whether it may yet connect.`,
      ],
      running.said,
    );
    writeEditorLogNote(project, process.pid, began - 60_000);
    const reused = await consoleOf(later);
    assert.equal(get(reused.read, 'editorRunning'), false, `a later process holding the pid: ${reused.said}`);
  } finally {
    editor?.close();
    await server.stop();
    await later?.stop();
    sweep(project);
  }
}

/**
 * What a server starts to outlive it is nobody's child there, so the harness's tree kill of the
 * server leaves it running. A `detached` spawn was still a child, reached by a walk on parent pid.
 */
export async function testALaunchIsOutsideTheServersTree(): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), 'gdharness-outside-'));
  const met = new MetProcesses();
  let standIn: ReturnType<typeof spawnHidden> | null = null;
  try {
    const pidFile = join(scratch, 'launched.txt');
    const server = join(scratch, 'server.mjs');
    writeFileSync(
      server,
      [
        `import { renameSync, writeFileSync } from 'node:fs';`,
        `import { launchOutsideTheTree } from ${JSON.stringify(pathToFileURL(resolve('build', 'outside.js')).href)};`,
        `const launched = await launchOutsideTheTree(`,
        `  { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 120000)'] },`,
        `  process.execPath,`,
        `  ${JSON.stringify(resolve('build', 'keeper.js'))},`,
        `);`,
        // Renamed into place, since the file exists before what is written into it, and the wait
        // below is for the file: a macOS runner read it empty in between.
        `writeFileSync(${JSON.stringify(`${pidFile}.part`)}, JSON.stringify(launched));`,
        `renameSync(${JSON.stringify(`${pidFile}.part`)}, ${JSON.stringify(pidFile)});`,
        `setInterval(() => {}, 1000);`,
      ].join('\n'),
    );
    standIn = spawnHidden(process.execPath, [server], { stdio: 'ignore' });
    for (let waited = 0; waited < 20_000 && !existsSync(pidFile); waited += 100) {
      await delay(100);
    }
    const said: unknown = JSON.parse(readFileSync(pidFile, 'utf8'));
    const launched = asNumber(get(said, 'pid'));
    await met.meet(launched);
    assert.ok(isAlive(launched), `the launch should be running: ${JSON.stringify(said)}`);

    const tree = await processTree();
    assert.ok(
      tree !== undefined,
      `the platform should list its processes for this to prove anything: ${whyTheProcessTreeFailed() ?? 'no reason recorded'}`,
    );
    assert.ok(standIn.pid !== undefined && tree.has(standIn.pid), 'the stand-in server should be listed');
    assert.ok(
      !descendantsIn(tree, standIn.pid).includes(launched),
      `the launch should be in no branch of the server's tree: pid ${launched}`,
    );

    await killTheTree(standIn.pid);
    await delay(1_000);
    assert.equal(isAlive(standIn.pid), false, 'the tree kill should have ended the stand-in server');
    assert.equal(await met.runs(launched), true, `and left the launch running: pid ${launched}`);
  } finally {
    // Both, whichever assertion failed: a stand-in server left running keeps this runner from
    // exiting at all. The stand-in through the handle held on it, which no later process can share.
    standIn?.kill();
    await met.end();
    sweep(scratch);
  }
}

/**
 * A real editor writes its console where this server reads it, through `editorArguments`. The
 * `--log-file` claim is about Godot. The plugin prints on load, since the engine's own first line
 * would pass on any start.
 */
export async function testAnEditorWritesItsConsoleWhereTheServerLooks(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('editor console regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-editor-console-'));
  try {
    const addon = join(project, 'addons', 'console_probe');
    mkdirSync(addon, { recursive: true });
    writeFileSync(
      join(project, 'project.godot'),
      [
        '; Engine configuration file.',
        'config_version=5',
        '',
        '[application]',
        'config/name="ConsoleProbe"',
        '',
        '[editor_plugins]',
        'enabled=PackedStringArray("res://addons/console_probe/plugin.cfg", "res://addons/wont_parse/plugin.cfg")',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(addon, 'plugin.cfg'),
      '[plugin]\nname="Console Probe"\ndescription=""\nauthor=""\nversion="1.0"\nscript="plugin.gd"\n',
    );
    writeFileSync(
      join(addon, 'plugin.gd'),
      [
        '@tool',
        'extends EditorPlugin',
        '',
        'func _enter_tree() -> void:',
        '\tprint("CONSOLE PROBE loaded")',
        '\tpush_error(\'Could not parse global class "Alpha"\')',
        '\tpush_error(\'Could not parse global class "Beta"\')',
        '',
      ].join('\n'),
    );

    // A second plugin that will not load puts the engine's own `SCRIPT ERROR: Parse Error: ...`
    // lines, with an indented `at:` line, in the console. They are not push_error.
    const broken = join(project, 'addons', 'wont_parse');
    mkdirSync(broken, { recursive: true });
    mkdirSync(join(project, 'core'), { recursive: true });
    writeFileSync(
      join(project, 'core', 'run.gd'),
      'extends RefCounted\nclass_name ConsoleProbeRun\n\nfunc broken() -> void:\n\tthis is not gdscript\n',
    );
    writeFileSync(
      join(broken, 'plugin.cfg'),
      '[plugin]\nname="Will Not Parse"\ndescription=""\nauthor=""\nversion="1.0"\nscript="plugin.gd"\n',
    );
    writeFileSync(
      join(broken, 'plugin.gd'),
      '@tool\nextends EditorPlugin\n\nconst Run = preload("res://core/run.gd")\n',
    );

    clearEditorLog(project);
    const editor = spawnHidden(
      godotPath,
      [
        // Headless on every platform: what the console holds does not depend on a window.
        ...editorArguments(project, { lsp: 0, dap: 0 }, editorLogPath(project), true, true, 'linux'),
        '--quit-after',
        '2000',
      ],
      { stdio: 'ignore' },
    );
    const pid = editor.pid ?? 0;
    assert.ok(pid > 0, 'the editor has a process id to write a note about');
    writeEditorLogNote(project, pid);
    await new Promise<void>((done) => {
      editor.once('exit', () => {
        done();
      });
    });

    const console_ = editorConsole(project, pid, true);
    assert.ok(!('kind' in console_), `the editor's console should be readable: ${JSON.stringify(console_)}`);
    if ('kind' in console_) {
      return;
    }
    const printed = console_.log.everything();
    const texts = printed.map((entry) => entry.text);
    assert.ok(
      texts.some((line) => line.startsWith('Godot Engine v')),
      `it is an engine console: ${texts.slice(0, 5).join(' | ')}`,
    );
    assert.ok(
      texts.includes('CONSOLE PROBE loaded'),
      `an editor plugin's print reaches it, so it is an editor's console: ${texts.join(' | ')}`,
    );
    // The engine's own progress format, which the folding reads and a new engine could change: the
    // first scan is one finished line, and no step survives as a bar with nothing after it.
    assert.ok(
      texts.some((line) => line.startsWith('[ DONE ] first_scan_filesystem | ')),
      `the first scan is folded into one finished line: ${texts.join(' | ')}`,
    );
    assert.deepEqual(
      texts.filter((line) => /^\[\s*\d+% \]/.test(line)),
      [],
      'and every task it reported on finished, so no step is left',
    );
    assert.ok(
      console_.log.count('error') >= 3,
      `push_error and the engine's own errors both arrive with their severity: ${JSON.stringify(forAnswer(printed))}`,
    );

    // The engine's own parse error has a flush-left headline and an indented `at:` line. Read as
    // ordinary text, a wall would come back as a few info entries with no symptom.
    const parseError = printed.find((entry) => entry.text.startsWith('Parse Error: '));
    assert.ok(parseError !== undefined, `the engine reports the unparsable script: ${texts.join(' | ')}`);
    assert.equal(parseError.severity, 'error', JSON.stringify(parseError));
    assert.ok(
      parseError.detail.some((line) => line.startsWith('at: ')),
      `with its location folded under it rather than standing as its own entry: ${JSON.stringify(parseError)}`,
    );

    // The two errors differ only by a quoted name, which is the shape the whole grouping exists
    // for, and the plugin's own print is the ordinary line above them.
    const groups = bursts(printed, 3);
    const wall = groups.find((group) => group.shape.includes('Could not parse global class'));
    assert.ok(wall !== undefined, `the two errors are one shape: ${JSON.stringify(groups)}`);
    assert.equal(wall.count, 2, JSON.stringify(wall));
    assert.deepEqual(wall.slots[0], { distinct: 2, allDifferent: true }, JSON.stringify(wall));
    assert.ok(
      wall.before.includes('CONSOLE PROBE loaded'),
      `with the line above the burst: ${JSON.stringify(wall)}`,
    );

    // The same file read as another editor's is refused rather than handed over, which is the one
    // way this could answer with output that is not the connected editor's.
    const asAnother = editorConsole(project, pid + 1, true);
    assert.ok('kind' in asAnother && asAnother.kind === 'another editor', JSON.stringify(asAnother));

    // The editor kept its project's data in the suite's own Godot home, which is what keeps every
    // editor a suite opens off the editor settings the machine's own editors share.
    if (process.platform === 'win32') {
      const home = process.env['APPDATA'] ?? '';
      assert.ok(
        resolve(home).startsWith(resolve(tmpdir())),
        `the suite's Godot home is a temporary one: ${home}`,
      );
      assert.ok(
        existsSync(join(home, 'Godot', 'app_userdata', 'ConsoleProbe')),
        `the editor wrote its project's folder there: ${home}`,
      );
    }
  } finally {
    sweep(project);
  }
}

/**
 * An open and a restart say the same thing about what the editor saved away.
 *
 * Godot drops a key at its own default whenever it saves. A restart waits for the editor and says so
 * in its answer, while an open returns at once, so `editor_status` makes the reading.
 */
export function testWhatTheEditorSavedAwayIsReportedTheSameWay(): void {
  const before = new Map<string, unknown>([
    ['debug/gdscript/warnings/return_value_discarded', 0],
    ['debug/gdscript/warnings/unsafe_call_argument', 2],
    ['application/config/name', 'Kept'],
  ]);
  const after = new Map<string, unknown>([
    ['debug/gdscript/warnings/unsafe_call_argument', 2],
    ['application/config/name', 'Kept'],
  ]);

  const said = settingsDroppedReport(before, after);
  assert.deepEqual(
    said.settingsDropped,
    [{ setting: 'debug/gdscript/warnings/return_value_discarded', was: 0 }],
    'the key that went is named, with the value it held',
  );
  assert.match(text(said.settingsNote), /project_settings set puts one back/, 'and the call to undo it');
  assert.match(
    text(said.settingsNote),
    /writes only what differs from its own defaults/,
    'with the mechanism, since the key going is not the editor misbehaving',
  );
  assert.match(
    text(said.settingsNote),
    /value 0/,
    'and the value inside the sentence, not only in the list beside it',
  );

  // Nothing dropped says nothing, rather than an empty list a caller has to test for. The positive
  // above is what shows this is the same function answering and not one that never reports.
  assert.deepEqual(settingsDroppedReport(after, after), {}, 'a save that took nothing says nothing');
  assert.deepEqual(
    settingsDroppedReport(new Map(), after),
    {},
    'and a project that named nothing cannot have lost anything',
  );

  // A file that could not be read must not arrive as a map naming nothing, since a comparison
  // against nothing finds nothing missing and the caller is told their settings survived.
  for (const [what, gap] of [
    ['before', settingsDroppedReport(null, after)],
    ['after', settingsDroppedReport(before, null)],
  ] as const) {
    assert.equal(
      gap.settingsDropped,
      undefined,
      `nothing is claimed to have gone when the ${what} reading failed`,
    );
    assert.match(
      text(gap.settingsNote),
      /could not be read/,
      `and the answer says the comparison did not happen: ${text(gap.settingsNote)}`,
    );
    assert.match(
      text(gap.settingsNote),
      new RegExp(`could not be read ${what} this`),
      `naming which end could not be read, since that is what a caller would go and look at`,
    );
    assert.doesNotMatch(
      text(gap.settingsNote),
      /project_settings set puts one back/,
      'and does not offer the remedy for a key it cannot name',
    );
  }
}

/**
 * What a launched editor's import saved away is read as that editor greets, and only for it.
 *
 * A key removed later by somebody else must not be credited to the import. The editor is a
 * stand-in, greeting under its pid after the file has lost the key.
 */
export async function testWhatALaunchedEditorDroppedIsReadAsItArrives(): Promise<void> {
  for (const whose of ['launched', 'another'] as const) {
    const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-launch-dropped-'));
    const port = await reservePort();
    const server = new ServerProcess({
      env: { GDHARNESS_BRIDGE_PORT: String(port), GDHARNESS_PROJECT: project, GODOT_PATH: standInEngine() },
    });
    let editor: WebSocket | null = null;
    try {
      mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
      const settings = join(project, 'project.godot');
      const plugins =
        '[editor_plugins]\n\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n';
      writeFileSync(
        settings,
        `config_version=5\n\n[debug]\n\ngdscript/warnings/return_value_discarded=0\ngdscript/warnings/unsafe_call_argument=2\n\n${plugins}`,
      );
      await server.initialize('regression-test');
      const call = async (name: string, args: Record<string, unknown>): Promise<string> =>
        textOf(await server.request('tools/call', { name, arguments: args })) ?? '';
      const opened = await call('editor_launch', { op: 'open', projectPath: project });
      const pid = asNumber(get(jsonOf(opened, 'editor_launch open'), 'pid'));

      // The import's save, which takes the key sitting at its default.
      writeFileSync(
        settings,
        `config_version=5\n\n[debug]\n\ngdscript/warnings/unsafe_call_argument=2\n\n${plugins}`,
      );
      const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
      editor = socket;
      await new Promise<void>((settle, reject) => {
        socket.once('open', () => {
          settle();
        });
        socket.once('error', reject);
      });
      socket.on('message', (raw: Buffer) => {
        const message: unknown = JSON.parse(String(raw));
        if (isRecord(message) && message['type'] === 'tool_invoke') {
          socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result: {} }));
        }
      });
      // The launched one says a server opened it, as the addon in an editor a server launched does:
      // the greeting without it is one no current addon sends, and the bridge looks such a process
      // up before taking it, which is a different case from the one read here.
      socket.send(
        // Another editor is a live process too: the bridge looks up the pid of a greeting no server
        // marked, and a made-up one is whatever holds that number, which can be turned away.
        JSON.stringify(
          greeting(project, {
            editor_pid: whose === 'launched' ? pid : process.pid,
            opened_by_a_server: whose === 'launched',
          }),
        ),
      );
      // Read off the server's own log rather than a status call, because the first status call is
      // where the answer is given and asking it here would be asking the question early.
      for (let waited = 0; waited < 10_000 && !server.stderr.includes('Godot ready:'); waited += 50) {
        await delay(50);
      }
      assert.ok(server.stderr.includes('Godot ready:'), 'the server should have taken the greeting');

      // Somebody else's removal, after the editor arrived and before anybody asked.
      writeFileSync(settings, `config_version=5\n\n${plugins}`);
      const status = parseTextContent(
        await server.request('tools/call', { name: 'editor_status', arguments: {} }),
      );
      const said = JSON.stringify(get(status, 'editor'));
      const dropped = asArray(get(status, 'editor', 'settingsDropped') ?? []).map((one) =>
        get(one, 'setting'),
      );
      if (whose === 'another') {
        assert.equal(
          get(status, 'editor', 'editorPid'),
          process.pid,
          `the other editor is the one connected: ${said}`,
        );
        assert.deepEqual(
          dropped,
          [],
          `an editor the launch did not start saved nothing it knows of: ${said}`,
        );
        continue;
      }
      assert.deepEqual(
        dropped,
        ['debug/gdscript/warnings/return_value_discarded'],
        `the import's key is named and the later removal is not: ${said}`,
      );
      const again = parseTextContent(
        await server.request('tools/call', { name: 'editor_status', arguments: {} }),
      );
      assert.equal(get(again, 'editor', 'settingsDropped'), undefined, 'and it is said once');
    } finally {
      editor?.terminate();
      await server.stop();
      sweep(project);
    }
  }
}

/**
 * The restart reports the settings its editor dropped, end to end.
 *
 * A real headless editor refuses to restart, so a fixture editor that answers `restart_editor`
 * takes the whole handler. `project.godot` loses a line between the answer and the new connection.
 */
export async function testARestartSaysWhatTheEditorDropped(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-restarting-'));
  let editor: WebSocket | null = null;
  let second: WebSocket | null = null;
  const servers: Server[] = [];
  try {
    const settings = join(project, 'project.godot');
    writeFileSync(
      settings,
      'config_version=5\n\n[debug]\n\ngdscript/warnings/return_value_discarded=0\ngdscript/warnings/unsafe_call_argument=2\n',
    );

    await server.initialize('regression-test');
    const greet = async (socket: WebSocket, saying: Record<string, unknown> = {}): Promise<void> => {
      await new Promise<void>((settle, reject) => {
        socket.once('open', () => {
          settle();
        });
        socket.once('error', reject);
      });
      socket.on('message', (raw: Buffer) => {
        const message: unknown = JSON.parse(String(raw));
        if (!isRecord(message) || message['type'] !== 'tool_invoke') {
          return;
        }
        // The panel has its lines whether or not anything failed, so an answer quoting them when
        // both servers came up would have something to quote.
        const result =
          message['tool'] === 'restart_editor'
            ? { ok: true, restarting: true, saved: ['res://level.tscn'] }
            : message['tool'] === 'editor_servers'
              ? {
                  ok: true,
                  said: ['--- GDScript language server started ---'],
                  rebound: false,
                  saidSince: [],
                }
              : { ok: true };
        socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
      });
      socket.send(JSON.stringify(greeting(project, saying)));
    };

    editor = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    await greet(editor, { hidden: false });
    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    // The restart itself: the file loses the key that was at its default, the editor goes, and a
    // newer connection takes its place. Sequenced off the call rather than raced against it.
    const restarting = server.request(
      'tools/call',
      { name: 'editor_launch', arguments: { op: 'restart' } },
      60_000,
    );
    await delay(500);
    writeFileSync(settings, 'config_version=5\n\n[debug]\n\ngdscript/warnings/unsafe_call_argument=2\n');
    editor.close();
    await delay(1100);
    // Godot binds the debug adapter as the editor is built, before the greeting, and the language
    // server once the editor is ready, after it. A restart reads that as a failed adapter.
    const [lspPort, dapPort] = [await reservePort(), await reservePort()];
    const listen = async (on: number): Promise<Server> => {
      const made = createServer((socket) => {
        socket.destroy();
      });
      await once(made.listen(on, '127.0.0.1'), 'listening');
      return made;
    };
    servers.push(await listen(dapPort));
    second = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    await greet(second, { lsp_port: lspPort, dap_port: dapPort });
    await delay(1000);
    servers.push(await listen(lspPort));

    const answer = parseTextContent(await restarting);
    const said = JSON.stringify(answer);
    assert.equal(get(answer, 'restarted'), true, said);
    assert.deepEqual(
      [get(answer, 'lspListening'), get(answer, 'dapListening'), get(answer, 'serversNote')],
      [true, true, undefined],
      `the restart waited for the adapter to start listening, and says both are: ${said}`,
    );
    // Both came up, so there was nothing to bind again and no failed port to explain.
    assert.deepEqual(
      [get(answer, 'serversSaid'), get(answer, 'debugAdapterRebound')],
      [undefined, undefined],
      said,
    );
    assert.deepEqual(
      get(answer, 'savedScenes'),
      ['res://level.tscn'],
      `with what it saved on the way out: ${said}`,
    );
    const gone = asArray(get(answer, 'settingsDropped') ?? []);
    assert.equal(gone.length, 1, `the key the save took out is named: ${said}`);
    assert.equal(get(gone[0], 'setting'), 'debug/gdscript/warnings/return_value_discarded', said);
    // The value with it, because the line it was on is not in the file any more: a caller told only
    // the name has to go and find what it held somewhere that no longer holds it.
    assert.equal(get(gone[0], 'was'), 0, `with the value it held: ${said}`);
    assert.match(
      text(get(answer, 'settingsNote')),
      /project_settings set puts one back/,
      `and the call that puts it back: ${said}`,
    );
    assert.match(
      text(get(answer, 'settingsNote')),
      /writes only what differs from its own defaults/,
      `with the mechanism, since the key going is not the editor misbehaving: ${said}`,
    );
  } finally {
    editor?.terminate();
    second?.terminate();
    await server.stop();
    for (const one of servers) {
      one.close();
    }
    sweep(project);
  }
}

/**
 * A restart whose editor came back without its debug adapter binds it again, and says what Godot
 * said about the port. It is asked once, since a second ask would bind a port already taken.
 */
export async function testARestartBindsAnAdapterThatCameBackWithoutItsPort(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-rebinding-'));
  let editor: WebSocket | null = null;
  let second: WebSocket | null = null;
  const servers: Server[] = [];
  const failed = '--- Failed to start Debug adapter server on port %d: Already in use ---';
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    await server.initialize('regression-test');
    const [lspPort, dapPort] = [await reservePort(), await reservePort()];
    const listen = async (on: number): Promise<Server> => {
      const made = createServer((socket) => {
        socket.destroy();
      });
      await once(made.listen(on, '127.0.0.1'), 'listening');
      return made;
    };
    const asked: unknown[] = [];
    const panel = [
      failed.replace('%d', String(dapPort)),
      `--- GDScript language server started on port ${lspPort} ---`,
    ];
    const fixture: RebindingEditor = { asked, panel, servers, dapPort, listen, adapter: null };
    const greet = async (socket: WebSocket, saying: Record<string, unknown> = {}): Promise<void> => {
      await new Promise<void>((settle, reject) => {
        socket.once('open', () => {
          settle();
        });
        socket.once('error', reject);
      });
      socket.on('message', (raw: Buffer) => {
        void (async (): Promise<void> => {
          const message: unknown = JSON.parse(String(raw));
          if (!isRecord(message) || message['type'] !== 'tool_invoke') {
            return;
          }
          let result: Record<string, unknown> = { ok: true };
          if (message['tool'] === 'editor_servers') {
            result = await answerTheServersOfAnEditorWhoseAdapterFailed(message['args'], fixture);
          }
          socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
        })();
      });
      socket.send(JSON.stringify(greeting(project, saying)));
    };

    editor = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    await greet(editor, { hidden: false });
    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    const restarting = server.request(
      'tools/call',
      { name: 'editor_launch', arguments: { op: 'restart' } },
      60_000,
    );
    await delay(500);
    editor.close();
    await delay(1100);
    servers.push(await listen(lspPort));
    second = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    await greet(second, { lsp_port: lspPort, dap_port: dapPort });

    const answer = parseTextContent(await restarting);
    const said = JSON.stringify(answer);
    assert.equal(get(answer, 'restarted'), true, said);
    assert.deepEqual(
      [get(answer, 'lspListening'), get(answer, 'dapListening'), get(answer, 'debugAdapterRebound')],
      [true, true, true],
      `the adapter is bound again in the editor that came back: ${said}`,
    );
    assert.equal(get(answer, 'serversNote'), undefined, `and nothing is left to do: ${said}`);
    assert.deepEqual(
      asArray(get(answer, 'serversSaid')),
      [
        failed.replace('%d', String(dapPort)),
        `--- GDScript language server started on port ${lspPort} ---`,
        `--- Debug adapter server started on port ${dapPort} ---`,
      ],
      `with what Godot said the first time and the second: ${said}`,
    );
    assert.deepEqual(asked, [{ rebind: true }], `asked to bind it once: ${said}`);
    // The language server listening without the adapter is an adapter that has already failed, so
    // the restart does not wait out the twenty seconds it gives servers that are still starting.
    assert.ok(Number(get(answer, 'tookMs')) < 15_000, `without waiting for an adapter that failed: ${said}`);

    // A rebind answers with what it made Godot say, not every line the panel has kept.
    for (const time of ['first', 'second']) {
      const rebound = parseTextContent(
        await server.request('tools/call', { name: 'editor_launch', arguments: { op: 'rebind' } }),
      );
      assert.deepEqual(
        [get(rebound, 'rebound'), get(rebound, 'serversSaid')],
        [
          true,
          ['--- Debug adapter server stopped ---', `--- Debug adapter server started on port ${dapPort} ---`],
        ],
        `the ${time} rebind says what it made the panel print: ${JSON.stringify(rebound)}`,
      );
    }
  } finally {
    editor?.terminate();
    second?.terminate();
    await server.stop();
    for (const one of servers) {
      one.close();
    }
    sweep(project);
  }
}

/** What the fixture editor of the rebinding case holds: the calls it was asked, the panel's lines and the adapter once bound. */
interface RebindingEditor {
  readonly asked: unknown[];
  readonly panel: string[];
  readonly servers: Server[];
  readonly dapPort: number;
  readonly listen: (on: number) => Promise<Server>;
  adapter: Server | null;
}

/** The fixture editor's answer to `editor_servers`: it binds the adapter only when asked to rebind. */
async function answerTheServersOfAnEditorWhoseAdapterFailed(
  args: unknown,
  editor: RebindingEditor,
): Promise<Record<string, unknown>> {
  const { asked, panel, servers, dapPort, listen } = editor;
  asked.push(args);
  const rebind = isRecord(args) && args['rebind'] === true;
  // The panel as the addon reads it, which keeps every line since the editor started.
  const said = [...panel];
  if (rebind) {
    if (editor.adapter === null) {
      editor.adapter = await listen(dapPort);
      servers.push(editor.adapter);
    } else {
      panel.push('--- Debug adapter server stopped ---');
    }
    panel.push(`--- Debug adapter server started on port ${dapPort} ---`);
  }
  return { ok: true, said, rebound: rebind, saidSince: panel.slice(said.length) };
}
