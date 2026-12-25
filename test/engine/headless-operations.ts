import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { engineExtras, runOperation as runThroughTheServersOwnPath } from '../../src/headless.js';
import { userDataIn } from '../../src/launch.js';
import { spawnHidden } from '../../src/spawn.js';
import { everyWarning } from '../support/engine/project.js';
import { runOperation, runRefusedOperation } from '../support/engine/scripts.js';
import { asArray, asNumber, asString, get } from '../support/json.js';
import { sweep } from '../support/sweep.js';

function benchLog(home: string): string | null {
  const look = (directory: string): string | null => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        const found = look(path);
        if (found !== null) {
          return found;
        }
      } else if (entry.name === 'godot.log') {
        return path;
      }
    }
    return null;
  };
  return look(home);
}

export async function testAnOperationLeavesARunningLogAlone(godotPath: string): Promise<void> {
  // `user://` comes off APPDATA and XDG_DATA_HOME, and HOME where neither is read. On macOS this
  // would write into the real Godot directory of whoever runs it.
  if (process.platform === 'darwin') {
    console.log('the log race is not checked on macOS: user:// cannot be moved off the real HOME');
    return;
  }

  const home = mkdtempSync(join(tmpdir(), 'gdharness-userdata-'));
  const project = mkdtempSync(join(tmpdir(), 'gdharness-lograce-'));
  const name = `LogRace${process.pid}`;
  writeFileSync(
    join(project, 'project.godot'),
    [
      '; Engine configuration file.',
      'config_version=5',
      '',
      '[application]',
      `config/name="${name}"`,
      '',
      '[debug]',
      'file_logging/enable_file_logging=true',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'bench.gd'),
    [
      'extends SceneTree',
      '',
      'var _rows: int = 0',
      '',
      '',
      'func _init() -> void:',
      '\tvar ticker := Timer.new()',
      '\tticker.wait_time = 0.25',
      '\tticker.autostart = true',
      '\troot.add_child(ticker)',
      '\tticker.timeout.connect(_row)',
      '',
      '',
      'func _row() -> void:',
      '\t_rows += 1',
      '\tprint("row %04d %s" % [_rows, "settling".repeat(6)])',
      '\tif _rows >= 120:',
      '\t\tquit(0)',
      '',
    ].join('\n'),
  );

  const bench = spawnHidden(
    godotPath,
    ['--headless', '--path', project, '--script', join(project, 'bench.gd')],
    {
      stdio: 'ignore',
      env: userDataIn(home),
    },
  );
  const moved = ['APPDATA', 'XDG_DATA_HOME'];
  const saved = new Map(moved.map((variable) => [variable, process.env[variable]]));
  // Put back, not set back: assigning undefined stores "undefined", and a relative XDG_DATA_HOME
  // makes the engine warn on stderr in every later operation.
  const restore = (): void => {
    for (const [variable, value] of saved) {
      if (value === undefined) {
        delete process.env[variable];
      } else {
        process.env[variable] = value;
      }
    }
  };
  try {
    let log: string | null = null;
    const ready = Date.now() + 60_000;
    while (log === null && Date.now() < ready) {
      await delay(500);
      log = benchLog(home);
    }
    assert.ok(log, 'the bench should have started writing a log to the moved user directory');
    while (!readFileSync(log, 'utf8').includes('row 0004') && Date.now() < ready) {
      await delay(500);
    }
    const before = readFileSync(log, 'utf8');
    assert.match(before, /row 0004/, `the bench should be logging rows: ${before.slice(0, 200)}`);

    process.env['APPDATA'] = home;
    process.env['XDG_DATA_HOME'] = home;
    const answered = await runThroughTheServersOwnPath(
      { godotPath, script: resolve('src/godot/operations/godot_operations.gd'), debug: false },
      'get_project_setting',
      { setting: 'debug/gdscript/warnings/unsafe_call_argument' },
      project,
    );
    assert.ok(answered.ok, `the operation should still answer: ${answered.ok ? '' : answered.message}`);

    const rows = (logText: string): number => (logText.match(/row \d{4}/g) ?? []).length;
    const grown = Date.now() + 30_000;
    while (rows(readFileSync(log, 'utf8')) <= rows(before) && Date.now() < grown) {
      await delay(500);
    }

    const after = readFileSync(log);
    assert.ok(
      rows(after.toString('latin1')) > rows(before),
      'the bench should have gone on logging, or this proves nothing',
    );
    assert.equal(after.indexOf(0), -1, 'a log written over at a stale offset is zero-filled to reach it');
    assert.ok(
      after.toString('latin1').startsWith(before.slice(0, 200)),
      'and the rows written before the operation should still be at the front of it',
    );
    assert.ok(
      !after.toString('latin1').includes('get_project_setting'),
      "the operation's own log should not be in the project's",
    );
    assert.deepEqual(
      readdirSync(join(log, '..')),
      ['godot.log'],
      'and nothing should have been rotated aside',
    );
  } finally {
    restore();
    bench.kill();
    await delay(500);
    sweep(project);
    sweep(home);
  }

  for (const [variable, value] of saved) {
    assert.equal(process.env[variable], value, `${variable} should be back as it was, unset included`);
  }
}

export function testRefusals(godotPath: string, projectDir: string): void {
  const missing = runRefusedOperation(godotPath, projectDir, 'get_script_info', {
    script_path: 'no/such/script.gd',
  });
  assert.notEqual(missing.status, 0, 'a missing script should fail the run');
  assert.match(missing.stderr, /\[ERROR\].*does not exist/, 'the reason should be on stderr');
  assert.equal(missing.answer, null, 'a failed operation should write no answer');

  const unknown = runRefusedOperation(godotPath, projectDir, 'no_such_operation', {});
  assert.notEqual(unknown.status, 0, 'an unknown operation should fail the run');
  assert.match(unknown.stderr, /Unknown operation: no_such_operation/);
}

export function testInstalledLayout(godotPath: string, projectDir: string): void {
  const installed = resolve('src/godot/operations/godot_operations.gd');
  const params = { class_name: 'Node' };
  const payload = runOperation(godotPath, projectDir, 'query_class_info', params, installed);
  assert.equal(get(payload, 'class_name'), 'Node');
  assert.ok(
    asNumber(get(payload, 'methods_count')) > 0,
    'the modules should have loaded from outside the project',
  );
}

export async function testTheAnswerIsTheOperations(godotPath: string): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'gdharness-answer-'));
  const operations = mkdtempSync(join(tmpdir(), 'gdharness-faulty-operations-'));
  try {
    writeFileSync(
      join(dir, 'project.godot'),
      [
        'config_version=5',
        '',
        '[application]',
        'config/name="Answered"',
        '',
        '[autoload]',
        'Loud="*res://loud.gd"',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'loud.gd'),
      [
        'extends Node',
        '',
        '',
        'func _ready() -> void:',
        '\tif FileAccess.file_exists("res://quiet_quit"):',
        '\t\tget_tree().quit(3)',
        '\t\treturn',
        '\tprint({"setting_path": "not the operation", "value": "loud _ready"})',
        '\tpush_error("raised by the loud autoload")',
        '\tif FileAccess.file_exists("res://quit_after"):',
        '\t\tget_tree().quit(3)',
        '',
        '',
        'func _process(_delta: float) -> void:',
        '\tprint({"setting_path": "not the operation", "value": "loud _process"})',
        '',
      ].join('\n'),
    );
    const engine = { godotPath, script: resolve('src/godot/operations/godot_operations.gd'), debug: false };

    const read = await runThroughTheServersOwnPath(
      engine,
      'get_project_setting',
      { setting: 'application/config/name' },
      dir,
    );
    assert.ok(read.ok, `the read should answer: ${read.ok ? '' : read.message}`);
    assert.deepEqual(
      [get(read.payload, 'setting_path'), get(read.payload, 'value'), read.afterAnswer],
      ['application/config/name', 'Answered', undefined],
      `the answer is the operation's, not the autoload's: ${JSON.stringify(read.payload)}`,
    );
    const raised = (entries: readonly { text: string }[] | undefined): boolean =>
      (entries ?? []).some((entry) => entry.text.includes('raised by the loud autoload'));
    assert.ok(
      raised(read.afterAnswerMessages),
      `the autoload's error is reported as printed after the answer: ${JSON.stringify(read.afterAnswerMessages)}`,
    );
    assert.ok(!raised(read.messages), `and not as the operation's: ${JSON.stringify(read.messages)}`);
    const extras = engineExtras(read);
    assert.match(
      String(get(extras, 'engine_messages_after_answer_note')),
      /^Printed after this operation had written its answer, while the engine ran the project's autoloads/,
      JSON.stringify(extras),
    );
    assert.ok(
      raised(
        asArray(get(extras, 'engine_messages_after_answer'), 'engine_messages_after_answer').map((entry) => ({
          text: asString(get(entry, 'text'), 'a message text'),
        })),
      ),
      JSON.stringify(extras),
    );

    writeFileSync(join(dir, 'quit_after'), '');
    const written = await runThroughTheServersOwnPath(
      engine,
      'set_project_setting',
      { setting: 'application/config/description', value: 'written before the quit' },
      dir,
    );
    assert.ok(written.ok, `a write that happened is answered as one: ${written.ok ? '' : written.message}`);
    assert.match(
      written.afterAnswer ?? '',
      /wrote this answer, and then the engine did not exit cleanly \(exit code 3\)\. What it reported on the way out is under engine_messages_after_answer\.$/,
      String(written.afterAnswer),
    );
    assert.match(
      readFileSync(join(dir, 'project.godot'), 'utf8'),
      /^config\/description="written before the quit"$/m,
      'and the write it answered for is on disk',
    );
    rmSync(join(dir, 'quit_after'));
    writeFileSync(join(dir, 'quiet_quit'), '');
    const quiet = await runThroughTheServersOwnPath(
      engine,
      'get_project_setting',
      { setting: 'application/config/name' },
      dir,
    );
    assert.ok(quiet.ok, `the quiet read still answers: ${quiet.ok ? '' : quiet.message}`);
    assert.deepEqual(
      [get(quiet.payload, 'value'), quiet.afterAnswer, quiet.afterAnswerMessages],
      [
        'Answered',
        'The operation finished and wrote this answer, and then the engine did not exit cleanly (exit code 3). It printed no error or warning on the way out.',
        undefined,
      ],
      JSON.stringify(quiet),
    );
    rmSync(join(dir, 'quiet_quit'));

    cpSync(resolve('src/godot/operations'), operations, { recursive: true });
    const reads = join(operations, 'setting_reads.gd');
    const source = readFileSync(reads, 'utf8');
    const faulted = source.replace('"setting_path": setting_path,', '"setting_path": _faulty(),');
    assert.notEqual(faulted, source, 'the fault should have gone in where the answer is built');
    writeFileSync(
      reads,
      `${faulted}\n\nstatic func _faulty() -> String:\n\tvar none: Array = []\n\treturn none[1]\n`,
    );
    const partial = await runThroughTheServersOwnPath(
      { ...engine, script: join(operations, 'godot_operations.gd') },
      'get_project_setting',
      { setting: 'application/config/name' },
      dir,
    );
    assert.ok(
      !partial.ok,
      `an answer the script faulted while building is refused: ${JSON.stringify(partial)}`,
    );
    assert.match(
      partial.message,
      /^get_project_setting hit an error in the operations script, so its answer is left out: .*Out of bounds get index '1'.* \(_faulty \(.*setting_reads\.gd:\d+\)\)$/,
      partial.message,
    );

    assert.doesNotMatch(
      String(get(extras, 'engine_messages_after_answer_note')),
      /did not compile/,
      'an autoload that only raised an error is not called one that did not compile',
    );
    writeFileSync(
      join(dir, 'broken.gd'),
      'extends Node\n\n\nfunc greet() -> String:\n\treturn missing_name\n',
    );
    writeFileSync(
      join(dir, 'project.godot'),
      readFileSync(join(dir, 'project.godot'), 'utf8').replace(
        'Loud="*res://loud.gd"',
        'Loud="*res://loud.gd"\nBroken="*res://broken.gd"',
      ),
    );
    const beside = await runThroughTheServersOwnPath(
      engine,
      'get_project_setting',
      { setting: 'application/config/name' },
      dir,
    );
    assert.ok(beside.ok, `a read beside a broken autoload still answers: ${beside.ok ? '' : beside.message}`);
    assert.equal(get(beside.payload, 'value'), 'Answered', JSON.stringify(beside.payload));
    assert.match(
      String(get(engineExtras(beside), 'engine_messages_after_answer_note')),
      /none of these changes the answer\. res:\/\/broken\.gd did not compile, so every run of this project starts its autoloads without it until it is fixed\. Its errors are among these\.$/,
      JSON.stringify(engineExtras(beside)),
    );
  } finally {
    sweep(dir);
    sweep(operations);
  }
}

export async function testAScriptNamingAnAutoloadCompiles(godotPath: string): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'gdharness-autoloads-'));
  try {
    writeFileSync(
      join(dir, 'project.godot'),
      [
        'config_version=5',
        '',
        '[application]',
        'config/name="Autoloads"',
        '',
        '[autoload]',
        'Thing="*res://thing.gd"',
        'Noisy="*res://noisy.gd"',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'thing.gd'),
      'extends Node\n\n\nfunc hello() -> int:\n\treturn 1\n\n\nfunc again() -> int:\n\treturn Thing.hello()\n',
    );
    writeFileSync(
      join(dir, 'noisy.gd'),
      [
        'extends Node',
        '',
        '',
        'func _ready() -> void:',
        '\tpush_error("raised by the noisy autoload")',
        '\tif FileAccess.file_exists("res://die_at_start"):',
        '\t\tvar _killed: Error = OS.kill(OS.get_process_id())',
        '',
      ].join('\n'),
    );
    writeFileSync(join(dir, 'user.gd'), 'extends RefCounted\n\n\nfunc f() -> int:\n\treturn Thing.hello()\n');
    writeFileSync(
      join(dir, 'wrong.gd'),
      'extends RefCounted\n\n\nfunc f() -> String:\n\tvar said: String = Thing.hello()\n\treturn said\n',
    );
    const engine = { godotPath, script: resolve('src/godot/operations/godot_operations.gd'), debug: false };

    const checked = await runThroughTheServersOwnPath(
      engine,
      'check_scripts',
      { paths: ['res://user.gd', 'res://wrong.gd'] },
      dir,
    );
    assert.ok(checked.ok, `the check should answer: ${checked.ok ? '' : checked.message}`);
    assert.deepEqual(
      [get(checked.payload, 'checked'), get(checked.payload, 'scripts')],
      [
        ['res://user.gd', 'res://wrong.gd'],
        [
          {
            path: 'res://wrong.gd',
            errors: [
              {
                line: 5,
                message:
                  'Parse Error: Cannot assign a value of type int to variable "said" with specified type String.',
              },
            ],
          },
        ],
      ],
      `the autoload resolves, and a wrong use of it is still an error at its line: ${JSON.stringify(checked.payload)}`,
    );
    const raised = (entries: readonly { text: string }[] | undefined): boolean =>
      (entries ?? []).some((entry) => entry.text === 'raised by the noisy autoload');
    assert.ok(raised(checked.beforeOperationMessages), JSON.stringify(checked.beforeOperationMessages));
    assert.ok(!raised(checked.messages), `and not as the operation's: ${JSON.stringify(checked.messages)}`);
    const extras = engineExtras(checked);
    assert.match(
      String(get(extras, 'engine_messages_before_operation_note')),
      /^Printed while the engine started the project's autoloads, before this operation ran/,
      JSON.stringify(extras),
    );

    const created = await runThroughTheServersOwnPath(
      engine,
      'create_script',
      { scriptPath: 'made.gd', content: 'extends Node\n\n\nfunc f() -> int:\n\treturn Thing.hello()\n' },
      dir,
    );
    const modified = await runThroughTheServersOwnPath(
      engine,
      'modify_script',
      {
        scriptPath: 'made.gd',
        modifications: [{ type: 'add_function', name: 'greet', body: 'print(Thing.hello())' }],
      },
      dir,
    );
    assert.deepEqual(
      [created, modified].map((made) => (made.ok ? get(made.payload, 'parses') : made.message)),
      [true, true],
      `a script written naming an autoload parses: ${JSON.stringify([created, modified])}`,
    );
    const indented = await runThroughTheServersOwnPath(
      engine,
      'modify_script',
      {
        scriptPath: 'made.gd',
        modifications: [
          { type: 'add_function', name: 'twice', body: '\tvar n: int = Thing.hello()\n\n\tprint(n, n)' },
        ],
      },
      dir,
    );
    assert.ok(indented.ok && get(indented.payload, 'parses') === true, JSON.stringify(indented));
    assert.match(
      readFileSync(join(dir, 'made.gd'), 'utf8'),
      /\nfunc greet\(\) -> void:\n\tprint\(Thing\.hello\(\)\)\n\n\nfunc twice\(\) -> void:\n\tvar n: int = Thing\.hello\(\)\n\n\tprint\(n, n\)\n$/,
      readFileSync(join(dir, 'made.gd'), 'utf8'),
    );
    const nested = await runThroughTheServersOwnPath(
      engine,
      'modify_script',
      {
        scriptPath: 'made.gd',
        modifications: [{ type: 'add_function', name: 'guarded', body: 'if Thing:\n  print(Thing)' }],
      },
      dir,
    );
    writeFileSync(
      join(dir, 'spaced.gd'),
      'extends Node\n\n\nfunc hurt() -> void:\n    if Thing:\n        pass\n',
    );
    const spaced = await runThroughTheServersOwnPath(
      engine,
      'modify_script',
      {
        scriptPath: 'spaced.gd',
        modifications: [{ type: 'add_function', name: 'heal', body: 'if Thing:\n\tprint(Thing)\n' }],
      },
      dir,
    );
    assert.deepEqual(
      [nested, spaced].map((made) => (made.ok ? get(made.payload, 'parses') : made.message)),
      [true, true],
      JSON.stringify([nested, spaced]),
    );
    assert.match(
      readFileSync(join(dir, 'made.gd'), 'utf8'),
      /\nfunc guarded\(\) -> void:\n\tif Thing:\n\t\tprint\(Thing\)\n$/,
      readFileSync(join(dir, 'made.gd'), 'utf8'),
    );
    assert.match(
      readFileSync(join(dir, 'spaced.gd'), 'utf8'),
      /\nfunc heal\(\) -> void:\n {4}if Thing:\n {8}print\(Thing\)\n$/,
      readFileSync(join(dir, 'spaced.gd'), 'utf8'),
    );
    const structure = await runThroughTheServersOwnPath(
      engine,
      'get_script_info',
      { scriptPath: 'made.gd' },
      dir,
    );
    assert.deepEqual(
      structure.ok
        ? [get(structure.payload, 'autoloads_used'), get(structure.payload, 'dependencies')]
        : structure,
      [[{ name: 'Thing', path: 'res://thing.gd' }], []],
      `the autoload the script names is answered with its script, apart from what it loads: ${JSON.stringify(structure)}`,
    );
    const itself = await runThroughTheServersOwnPath(
      engine,
      'get_script_info',
      { scriptPath: 'thing.gd' },
      dir,
    );
    assert.deepEqual(
      itself.ok ? get(itself.payload, 'autoloads_used') : itself,
      [],
      `an autoload's script naming its own global name uses no other: ${JSON.stringify(itself)}`,
    );

    writeFileSync(join(dir, 'die_at_start'), '');
    const died = await runThroughTheServersOwnPath(
      engine,
      'check_scripts',
      { paths: ['res://user.gd'] },
      dir,
    );
    assert.ok(!died.ok, `an engine that died before the check is no answer: ${JSON.stringify(died)}`);
    assert.match(
      died.message,
      /^check_scripts never ran: the engine ended \(.+\) while it started the project's autoloads, which this operation waits for\. The last it reported: raised by the noisy autoload$/,
      died.message,
    );
  } finally {
    sweep(dir);
  }
}

export function testTheOperationsSurviveEveryWarning(godotPath: string): void {
  const dir = mkdtempSync(join(tmpdir(), 'gdharness-strict-'));
  try {
    writeFileSync(
      join(dir, 'project.godot'),
      [
        '; Engine configuration file.',
        'config_version=5',
        '',
        '[application]',
        'config/name="Strictest"',
        '',
        '[debug]',
        ...everyWarning(godotPath).map((warning) => `gdscript/warnings/${warning}=2`),
        '',
      ].join('\n'),
    );

    const installed = resolve('src/godot/operations/godot_operations.gd');
    const payload = runOperation(godotPath, dir, 'query_class_info', { class_name: 'Node' }, installed);
    assert.equal(get(payload, 'class_name'), 'Node');
    assert.ok(
      asNumber(get(payload, 'methods_count')) > 0,
      'the operation should have answered, not just compiled',
    );
  } finally {
    sweep(dir);
  }
}

export function testBinaryScenesAreScenes(godotPath: string, projectDir: string): void {
  const counted = (): number =>
    asNumber(
      get(runOperation(godotPath, projectDir, 'get_project_health', {}), 'checks', 'scenes', 'total_scenes'),
    );
  const before = counted();
  const binary = join(projectDir, 'only_binary.scn');
  writeFileSync(binary, '');
  try {
    assert.equal(counted(), before + 1, 'a binary scene is counted as a scene');
  } finally {
    rmSync(binary);
  }
}
