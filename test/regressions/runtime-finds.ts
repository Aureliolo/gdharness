import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { asArray, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';

export async function testAFindByClassReachesWhatExtendsIt(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('find by class regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      writeFileSync(join(project, 'card.gd'), 'class_name Card\nextends Node\n');
      writeFileSync(join(project, 'ticket_card.gd'), 'class_name TicketCard\nextends "res://card.gd"\n');
      writeFileSync(join(project, 'inbox_row.gd'), 'class_name InboxRow\nextends "res://ticket_card.gd"\n');
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=4 format=3]\n\n' +
          '[ext_resource type="Script" path="res://card.gd" id="1"]\n' +
          '[ext_resource type="Script" path="res://ticket_card.gd" id="2"]\n' +
          '[ext_resource type="Script" path="res://inbox_row.gd" id="3"]\n\n' +
          '[node name="Main" type="Node"]\n\n' +
          '[node name="Plain" type="Node" parent="."]\nscript = ExtResource("1")\n\n' +
          '[node name="Ticket" type="Node" parent="."]\nscript = ExtResource("2")\n\n' +
          '[node name="Inbox" type="Node" parent="."]\nscript = ExtResource("3")\n\n' +
          '[node name="Buy" type="Button" parent="."]\ntext = "Buy"\n',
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
      try {
        assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
        const found = async (className: string): Promise<string[]> =>
          asArray(
            get(
              parseTextContent(
                await server.request(
                  'tools/call',
                  { name: 'runtime_inspect', arguments: { op: 'find', className } },
                  ENGINE_CALL_TIMEOUT_MS,
                ),
              ),
              'nodes',
            ),
          )
            .map((node) => text(get(node, 'path')))
            .toSorted();
        assert.deepEqual(
          await found('Card'),
          ['/root/Main/Inbox', '/root/Main/Plain', '/root/Main/Ticket'],
          'the base script class reaches everything that extends it',
        );
        assert.deepEqual(
          await found('TicketCard'),
          ['/root/Main/Inbox', '/root/Main/Ticket'],
          'a class in the middle reaches itself and what extends it',
        );
        assert.deepEqual(await found('InboxRow'), ['/root/Main/Inbox'], 'the leaf reaches itself alone');
        assert.deepEqual(
          await found('BaseButton'),
          ['/root/Main/Buy'],
          'and a native class still reaches its subclasses, as before',
        );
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

export async function testAWrittenLineBreakMatchesATwoLineLabel(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('written line break regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n\n' +
          '[node name="Glow" type="Button" parent="."]\ntext = "GLOW\\nshines 3"\n',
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
      try {
        assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
        const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
          parseTextContent(
            await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
          );
        const written = await call('runtime_inspect', { op: 'find', says: 'GLOW\\nshines 3' });
        assert.equal(
          asArray(get(written, 'nodes'))
            .map((node) => text(get(node, 'path')))
            .join(','),
          '/root/Main/Glow',
          `the break written as two characters finds the two-line button: ${JSON.stringify(written)}`,
        );
        const broken = await call('runtime_inspect', { op: 'find', says: 'GLOW\nshines 3' });
        assert.equal(
          asArray(get(broken, 'nodes'))
            .map((node) => text(get(node, 'path')))
            .join(','),
          '/root/Main/Glow',
          `and so does the break itself: ${JSON.stringify(broken)}`,
        );
        const waited = await call('runtime_wait', {
          op: 'until',
          nodePath: '/root/Main',
          says: 'glow\\nSHINES',
          timeoutMs: 2_000,
        });
        assert.equal(get(waited, 'met'), true, `a wait on the same words is met: ${JSON.stringify(waited)}`);
        const anywhere = await call('runtime_wait', {
          op: 'until',
          says: 'glow\\nSHINES',
          timeoutMs: 2_000,
        });
        assert.equal(get(anywhere, 'met'), true, `and with no nodePath at all: ${JSON.stringify(anywhere)}`);
        const unnamed = textOf(
          await server.request(
            'tools/call',
            { name: 'runtime_wait', arguments: { op: 'until', property: 'visible', value: true } },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        assert.equal(
          unnamed,
          'runtime_wait until needs nodePath to wait for a property: the property belongs to that node.' +
            'Next:\n- With says instead of property, nodePath can be left out and the whole game is searched',
        );
        const absent = await call('runtime_inspect', { op: 'find', says: 'GLOW\\nshines 4' });
        assert.deepEqual(
          asArray(get(absent, 'nodes')),
          [],
          `words the button does not say are still not found: ${JSON.stringify(absent)}`,
        );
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

export async function testALayeredWordIsOneSignAndAShapeHasExtent(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('layered word regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      const label = (name: string, parent: string, words: string, left: number, top: number): string =>
        `[node name="${name}" type="Label" parent="${parent}"]\noffset_left = ${String(left)}.0\n` +
        `offset_top = ${String(top)}.0\noffset_right = ${String(left + 80)}.0\n` +
        `offset_bottom = ${String(top + 20)}.0\ntext = "${words}"\n\n`;
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=3 format=3]\n\n' +
          '[sub_resource type="RectangleShape2D" id="floor"]\nsize = Vector2(800, 40)\n\n' +
          '[sub_resource type="PlaceholderTexture2D" id="picture"]\nsize = Vector2(64, 32)\n\n' +
          '[node name="Main" type="Control"]\nlayout_mode = 3\nanchors_preset = 0\n' +
          'offset_right = 1000.0\noffset_bottom = 600.0\n\n' +
          label('Back', '.', 'Zurück', 10, 10) +
          label('Shadow', 'Back', 'Zurück', 2, 2) +
          label('Glow', 'Back', 'Zurück', -1, -1) +
          label('Edge', 'Back/Glow', 'Zurück', 1, 1) +
          label('Again', '.', 'Zurück', 10, 100) +
          label('Help', 'Again', 'Hilfe', 0, 30) +
          label('Deep', 'Again/Help', 'Zurück', 0, 0) +
          label('Away', '.', 'Weiter', -3000, 200) +
          label('Peek', 'Away', 'Weiter', 3010, 0) +
          '[node name="Page" type="Control" parent="."]\noffset_left = 10.0\noffset_top = 300.0\n' +
          'offset_right = 400.0\noffset_bottom = 400.0\naccessibility_name = "Titel"\n\n' +
          label('Title', 'Page', 'Titel', 0, 0) +
          '[node name="Floor" type="StaticBody2D" parent="."]\nposition = Vector2(400, 500)\n\n' +
          '[node name="Shape" type="CollisionShape2D" parent="Floor"]\nshape = SubResource("floor")\n\n' +
          '[node name="Picture" type="Sprite2D" parent="."]\nposition = Vector2(100, 100)\n' +
          'scale = Vector2(2, 2)\ntexture = SubResource("picture")\n\n' +
          '[node name="Wedge" type="Polygon2D" parent="."]\nposition = Vector2(200, 200)\n' +
          'offset = Vector2(5, 5)\npolygon = PackedVector2Array(0, 0, 10, 0, 10, 20)\n\n' +
          '[node name="Marker" type="Node2D" parent="."]\nposition = Vector2(300, 300)\n',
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
      try {
        assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
        const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
          parseTextContent(
            await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
          );
        const back = '/root/Main/Back';
        const found = await call('runtime_inspect', { op: 'find', says: 'Zurück' });
        assert.deepEqual(
          asArray(get(found, 'nodes')).map((node) => [text(get(node, 'path')), get(node, 'copyOf') ?? null]),
          [
            [back, null],
            [`${back}/Shadow`, back],
            [`${back}/Glow`, back],
            [`${back}/Glow/Edge`, back],
            ['/root/Main/Again', null],
            ['/root/Main/Again/Help/Deep', null],
          ],
          `every match listed, each copy naming the label it copies: ${JSON.stringify(found)}`,
        );
        assert.equal(get(found, 'distinct'), 3, JSON.stringify(found));
        assert.match(
          text(get(found, 'note')),
          /3 of the 6 matches are copies drawn under a match saying the same words, as an outline or a glow is drawn, and name it under copyOf: 3 distinct/,
          JSON.stringify(found),
        );
        const alone = await call('runtime_inspect', { op: 'find', says: 'Zurück', nodePath: `${back}/Glow` });
        assert.deepEqual(
          asArray(get(alone, 'nodes')).map((node) => [text(get(node, 'path')), get(node, 'copyOf') ?? null]),
          [
            [`${back}/Glow`, null],
            [`${back}/Glow/Edge`, `${back}/Glow`],
          ],
          `with the original outside the search, a copy names the match it sits under: ${JSON.stringify(alone)}`,
        );
        const single = await call('runtime_inspect', { op: 'find', says: 'Weiter', includeHidden: false });
        assert.deepEqual(
          asArray(get(single, 'nodes')).map((node) => [text(get(node, 'path')), get(node, 'copyOf') ?? null]),
          [['/root/Main/Away/Peek', null]],
          `a copy whose original is left out of view is the one sign: ${JSON.stringify(single)}`,
        );
        assert.equal(get(single, 'distinct'), undefined, JSON.stringify(single));
        const titled = await call('runtime_inspect', { op: 'find', says: 'Titel' });
        assert.deepEqual(
          asArray(get(titled, 'nodes')).map((node) => [text(get(node, 'path')), get(node, 'copyOf') ?? null]),
          [
            ['/root/Main/Page', null],
            ['/root/Main/Page/Title', null],
          ],
          `the page is found by its name, and the heading drawn under it copies nothing: ${JSON.stringify(titled)}`,
        );

        const read = await call('runtime_inspect', { op: 'text', nodePath: '/root/Main' });
        assert.deepEqual(
          get(read, 'lines'),
          ['Zurück', 'Zurück', 'Hilfe', 'Zurück', 'Weiter', 'Titel'],
          `each sign once, and a word inside a different sign its own: ${JSON.stringify(read)}`,
        );
        assert.equal(get(read, 'copies'), 3, JSON.stringify(read));
        assert.equal(get(read, 'out_of_view'), 1, JSON.stringify(read));
        assert.match(
          text(get(read, 'note')),
          /3 lines drawn as a copy under a node saying the same words, as an outline or a glow is drawn, read once with the words they copy/,
          JSON.stringify(read),
        );
        const everything = await call('runtime_inspect', {
          op: 'text',
          nodePath: '/root/Main',
          includeHidden: true,
        });
        assert.deepEqual(
          [get(everything, 'lines'), get(everything, 'copies')],
          [['Zurück', 'Zurück', 'Hilfe', 'Zurück', 'Weiter', 'Titel'], 4],
          `with the original out of view read too, its copy reads once with it: ${JSON.stringify(everything)}`,
        );

        const covers = async (path: string): Promise<number[] | null> => {
          const rect = await call('runtime_inspect', { op: 'rect', nodePath: `/root/Main/${path}` });
          assert.equal(get(rect, 'type'), 'point', JSON.stringify(rect));
          if (get(rect, 'covers') === undefined) {
            return null;
          }
          return ['canvas', 'window'].flatMap((space) =>
            ['position', 'size'].flatMap((part) =>
              ['x', 'y'].map((axis) => Math.round(Number(get(rect, 'covers', space, part, axis)))),
            ),
          );
        };
        assert.deepEqual(await covers('Floor/Shape'), [0, 480, 800, 40, 0, 480, 800, 40]);
        assert.deepEqual(await covers('Picture'), [36, 68, 128, 64, 36, 68, 128, 64]);
        assert.deepEqual(await covers('Wedge'), [205, 205, 10, 20, 205, 205, 10, 20]);
        assert.equal(await covers('Marker'), null, 'a Node2D drawing nothing covers nothing');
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
