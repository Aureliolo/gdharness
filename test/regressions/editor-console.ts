import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  bursts,
  clearEditorLog,
  editorConsole,
  editorLogPath,
  shapeOf,
  theConsoleWasNotCaptured,
  writeEditorLogNote,
} from '../../src/editor-log.js';
import { answersTo, forAnswer, GameLog } from '../../src/game-log.js';
import { editorArguments } from '../../src/launch.js';
import { spawnHidden } from '../../src/spawn.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { sweep } from '../support/sweep.js';

export function testAWallOfOneMessageCollapsesToItsShape(): void {
  const shaped = shapeOf('Parse Error: Could not parse global class "Run" from "res://core/run.gd"');
  assert.equal(shaped.shape, 'Parse Error: Could not parse global class … from …');
  assert.deepEqual(shaped.values, ['"Run"', '"res://core/run.gd"']);
  const located = shapeOf('res://tests/parts_test.gd:26 - Parse Error');
  assert.equal(located.shape, '… - Parse Error', 'a path and the line on it are one slot');
  assert.deepEqual(located.values, ['res://tests/parts_test.gd:26']);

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

  assert.deepEqual(wall.slots[0], { distinct: 3, some: ['"Run"', '"Round"', '"Part"'] });
  assert.deepEqual(wall.slots[1], { distinct: 5, allDifferent: true });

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

  const single = new GameLog();
  single.append('transcript', 'ERROR: something happened\nsomething else\n');
  single.finish();
  assert.deepEqual(bursts(single.everything(), 3), []);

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

    const unnoted = editorConsole(project, 4242, true);
    assert.ok('kind' in unnoted && unnoted.kind === 'another editor', JSON.stringify(unnoted));

    writeEditorLogNote(project, 111);
    writeFileSync(editorLogPath(project), 'ERROR: from the editor that has gone\n');
    const stale = editorConsole(project, 4242, true);
    assert.ok('kind' in stale && stale.kind === 'another editor', JSON.stringify(stale));
    assert.match(
      theConsoleWasNotCaptured(stale, project),
      /belongs to editor 111 rather than to this one/,
      'and it names the editor whose output that file is',
    );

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

    const parseError = printed.find((entry) => entry.text.startsWith('Parse Error: '));
    assert.ok(parseError !== undefined, `the engine reports the unparsable script: ${texts.join(' | ')}`);
    assert.equal(parseError.severity, 'error', JSON.stringify(parseError));
    assert.ok(
      parseError.detail.some((line) => line.startsWith('at: ')),
      `with its location folded under it rather than standing as its own entry: ${JSON.stringify(parseError)}`,
    );

    const groups = bursts(printed, 3);
    const wall = groups.find((group) => group.shape.includes('Could not parse global class'));
    assert.ok(wall !== undefined, `the two errors are one shape: ${JSON.stringify(groups)}`);
    assert.equal(wall.count, 2, JSON.stringify(wall));
    assert.deepEqual(wall.slots[0], { distinct: 2, allDifferent: true }, JSON.stringify(wall));
    assert.ok(
      wall.before.includes('CONSOLE PROBE loaded'),
      `with the line above the burst: ${JSON.stringify(wall)}`,
    );

    const asAnother = editorConsole(project, pid + 1, true);
    assert.ok('kind' in asAnother && asAnother.kind === 'another editor', JSON.stringify(asAnother));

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
