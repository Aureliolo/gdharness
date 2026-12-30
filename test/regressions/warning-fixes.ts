import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asArray, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

const WARNED = [
  'extends Node',
  '',
  'var count: int = 0',
  '',
  '',
  'func hit(damage: int, from: Node) -> void:',
  '\tvar spare: int = 3',
  '\tconst LIMIT := 2',
  '\tvar count: int = 1',
  '\tcount += 1',
  '\tprint(from, 7 / 2)',
  '',
  '',
  'func split(',
  '\t\tfirst: int,',
  '\t\tsecond: int,',
  ') -> int:',
  '\treturn first',
  '',
].join('\n');

export async function testWarningsAreFixedAndUnwrittenTextIsChecked(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('warning fix regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-warning-fixes-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-warning-fixes-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Fixed"\n\n[debug]\n\ngdscript/warnings/shadowed_variable_base_class=2\n',
  );
  writeFileSync(join(project, 'base.gd'), 'extends Node\n\nvar _idle: int = 0\n');
  writeFileSync(join(project, 'warned.gd'), WARNED);
  const server = new ServerProcess({
    env: {
      GODOT_PATH: engine,
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
    },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    const answered = await server.request(
      'tools/call',
      { name, arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    return get(answered, 'result', 'isError') === true ? textOf(answered) : parseTextContent(answered);
  };
  const fieldsOf = (entries: unknown, ...keys: string[]): unknown[][] =>
    asArray(entries).map((entry) => keys.map((key) => get(entry, key)));
  try {
    await server.initialize('regression-test');
    const fixed = await call('script_edit', { op: 'fix_warnings', scriptPath: 'warned.gd' });
    const shown = JSON.stringify(fixed);
    assert.deepEqual(
      fieldsOf(get(fixed, 'fixed'), 'line', 'now'),
      [
        [6, 'func hit(_damage: int, from: Node) -> void:'],
        [7, 'var _spare: int = 3'],
        [8, 'const _LIMIT := 2'],
        [16, '_second: int,'],
      ],
      shown,
    );
    assert.equal(get(fixed, 'errors'), 0, shown);
    assert.match(JSON.stringify(get(fixed, 'left')), /Integer division/, shown);
    assert.equal(
      readFileSync(join(project, 'warned.gd'), 'utf8'),
      WARNED.replace('damage', '_damage')
        .replace('spare', '_spare')
        .replace('LIMIT', '_LIMIT')
        .replace('second', '_second'),
    );

    // The base class holds _idle, so renaming raises a warning this project treats as an error.
    const clashing = 'extends "res://base.gd"\n\n\nfunc go() -> void:\n\tvar idle: int = 1\n';
    writeFileSync(join(project, 'clash.gd'), clashing);
    const putBack = await call('script_edit', { op: 'fix_warnings', scriptPath: 'clash.gd' });
    assert.match(JSON.stringify(putBack), /Nothing was changed/);
    assert.equal(readFileSync(join(project, 'clash.gd'), 'utf8'), clashing);

    const unwritten = await call('script_diagnostics', {
      scriptPath: 'new.gd',
      content: 'extends Node\n\n\nfunc go() -> void:\n\tvar idle := 1\n\tmissing()\n',
    });
    const said = JSON.stringify(unwritten);
    assert.deepEqual([get(unwritten, 'errors'), get(unwritten, 'warnings')], [1, 1], said);
    assert.deepEqual(
      fieldsOf(get(unwritten, 'diagnostics'), 'severity', 'line'),
      [
        ['warning', 5],
        ['error', 6],
      ],
      said,
    );
    assert.equal(existsSync(join(project, 'new.gd')), false);

    const shader = await call('script_diagnostics', {
      scriptPath: 'new.gdshader',
      content: 'shader_type canvas_item;\n\nvoid fragment() {\n\tCOLOR = nothing;\n}\n',
    });
    assert.deepEqual(
      fieldsOf(get(shader, 'diagnostics'), 'severity', 'line'),
      [['error', 4]],
      JSON.stringify(shader),
    );
    assert.equal(existsSync(join(project, 'new.gdshader')), false);
  } finally {
    await server.stop();
    sweep(project);
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}
