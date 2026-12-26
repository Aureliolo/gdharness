import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { asNumber, get } from '../json.js';
import { parseTextContent, textOf } from '../json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from './played-games.js';
import { withAPlayingEditor } from './playing-editor.js';
import { resolveGodotPath } from './scene-projects.js';
import { delay } from './waiting.js';

export interface ReadingGame {
  readonly ask: (name: string, args: Record<string, unknown>) => Promise<string>;
  readonly counted: (expected?: number) => Promise<{ errors: number; clean: unknown }>;
  readonly stderr: () => string;
  readonly errorOutput: () => Promise<unknown>;
}

export async function withAReadingGame(
  skipped: string,
  body: (game: ReadingGame) => Promise<void>,
): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log(`${skipped} skipped (Godot not found)`);
    return;
  }
  await withAPlayingEditor(
    () => () => ({ ok: true, playing: false, scenePath: '' }),
    async ({ server, project }) => {
      writeFileSync(
        join(project, 'main.gd'),
        [
          'extends Node',
          '',
          'signal go',
          '',
          'var held: Node',
          'var count: int = 0',
          'var locked: int = 0:',
          '\tset(_value):',
          '\t\tpass',
          'var nodes: Array[Node] = []',
          'var list: Array = [1, 2]',
          'var late_reads: int = 0',
          'var late: int:',
          '\tget:',
          '\t\tlate_reads += 1',
          '\t\tif late_reads >= 3:',
          '\t\t\tpush_error("late getter")',
          '\t\treturn late_reads',
          'var _reads: int = 0',
          'var flaky: int:',
          '\tget:',
          '\t\t_reads += 1',
          '\t\tif _reads == 2:',
          '\t\t\tpush_error("flaky read")',
          '\t\treturn _reads',
          'var loud: Node:',
          '\tget:',
          '\t\tpush_error("loud getter")',
          '\t\treturn self',
          'var grumble: Node:',
          '\tget:',
          '\t\tpush_error("grumble getter")',
          '\t\treturn self',
          '',
          '',
          'func take(_node: Node) -> void:',
          '\tpass',
          '',
          '',
          'func take2(_first: Node, _second: Node) -> void:',
          '\tpass',
          '',
          '',
          'func one(_value: int) -> void:',
          '\tpass',
          '',
          '',
          'func noisy() -> Node:',
          '\tpush_error("noisy step")',
          '\treturn self',
          '',
          '',
          'func noisy25() -> Node:',
          '\tfor _round: int in 25:',
          '\t\tpush_error("noisy step %d" % _round)',
          '\treturn self',
          '',
          '',
          'func odd() -> Node:',
          '\tpush_error("odd step")',
          '\treturn self',
          '',
          '',
          'func slow() -> Node:',
          '\tawait get_tree().create_timer(0.6).timeout',
          '\treturn self',
          '',
          '',
          'func reset_flaky() -> void:',
          '\t_reads = 0',
          '',
          '',
          'func drop_later() -> void:',
          '\tget_tree().create_timer(0.5).timeout.connect($Rows/Who/Kid.queue_free)',
          '',
          '',
          'func await_go() -> Node:',
          '\tawait go',
          '\treturn self',
          '',
          '',
          'func release() -> Node:',
          '\tpush_error("release step")',
          '\tgo.emit()',
          '\treturn self',
          '',
          '',
          'func add_later() -> void:',
          '\tget_tree().create_timer(0.5).timeout.connect(',
          '\t\tfunc() -> void: $Rows/Pad.add_child(Label.new())',
          '\t)',
          '',
          '',
          'func fail() -> void:',
          '\tpush_error("the game failed on its own")',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n\n' +
          '[node name="Rows" type="Node" parent="."]\n\n' +
          '[node name="When" type="Label" parent="Rows"]\n\n' +
          '[node name="Who" type="Label" parent="Rows"]\n\n' +
          '[node name="Kid" type="Label" parent="Rows/Who"]\n\n' +
          '[node name="Pad" type="Label" parent="Rows"]\n',
      );
      const started = parseTextContent(
        await server.request(
          'tools/call',
          {
            name: 'editor_run',
            arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 20_000 },
          },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
      assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
      const ask = async (name: string, args: Record<string, unknown>): Promise<string> =>
        textOf(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ?? '';
      const counted = async (expected = 0): Promise<{ errors: number; clean: unknown }> => {
        const deadline = Date.now() + 5000;
        let answer = parseTextContent(
          await server.request('tools/call', { name: 'editor_output', arguments: { severity: 'error' } }),
        );
        const settled = (): boolean =>
          expected === 0 ? get(answer, 'clean') === true : asNumber(get(answer, 'errors')) >= expected;
        while (!settled() && Date.now() < deadline) {
          await delay(250);
          answer = parseTextContent(
            await server.request('tools/call', { name: 'editor_output', arguments: { severity: 'error' } }),
          );
        }
        return { errors: asNumber(get(answer, 'errors')), clean: get(answer, 'clean') };
      };
      try {
        await body({
          ask,
          counted,
          stderr: () => server.stderr,
          errorOutput: async () =>
            parseTextContent(
              await server.request('tools/call', { name: 'editor_output', arguments: { severity: 'error' } }),
            ),
        });
      } finally {
        await server.request(
          'tools/call',
          { name: 'editor_run', arguments: { op: 'stop' } },
          ENGINE_CALL_TIMEOUT_MS,
        );
      }
    },
    { realAddon: true, engine, playsWindowed: true },
  );
}
