import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { FAKE_EDITOR_PID, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';

/**
 * A find by className reaches the nodes whose script extends that class, at any distance.
 *
 * `className Card` answered 0 over a tree of rows whose scripts extend Card two steps down,
 * InboxRow extends TicketCard extends Card: the match read the script's own class_name alone,
 * while a native class reaches every subclass through `is_class`. A caller naming a class means
 * what extends it, the way a typed `is` reads it, whichever side of the line the class is declared
 * on. Under the engine, since the matching is the addon's. The scripts extend by path so the
 * fixture does not depend on the class cache an editor would have written.
 */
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

/**
 * A line break written as a backslash and an n finds a label with the break in it.
 *
 * A button with two lines on it was asked for by `runtime_inspect find` with `says` carrying the
 * break as the two characters, the way it is typed into a JSON string one escape short, and was
 * answered as not there: 0 found, which reads as a control that is not on the screen. Nothing on a
 * screen says a backslash and an n, so the two characters mean the break. The same words on a
 * `runtime_wait until` are met rather than timed out. Under the engine, since the matching is the
 * addon's.
 */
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
        // The two characters, which is what a caller writing the break one escape short sends.
        const written = await call('runtime_inspect', { op: 'find', says: 'GLOW\\nshines 3' });
        assert.equal(
          asArray(get(written, 'nodes'))
            .map((node) => text(get(node, 'path')))
            .join(','),
          '/root/Main/Glow',
          `the break written as two characters finds the two-line button: ${JSON.stringify(written)}`,
        );
        // And the break itself, which the two characters are read as.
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
        // Issue #615: the skill waits for words with no node named, and the tool refused that. With
        // none, the whole game is where the words are looked for.
        const anywhere = await call('runtime_wait', {
          op: 'until',
          says: 'glow\\nSHINES',
          timeoutMs: 2_000,
        });
        assert.equal(get(anywhere, 'met'), true, `and with no nodePath at all: ${JSON.stringify(anywhere)}`);
        // A property still needs its node, since it belongs to one.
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

/**
 * A word drawn with an outline is one sign, and a 2D node answers the rectangle it covers.
 *
 * A label drawn with outline and glow copies of itself as children was answered by `find` as four
 * matches for one word, and `text` read the word four times. Every match stays listed, since a
 * caller may mean any of them, and each copy names the label it copies; `text` reads the word
 * once. A copy of a copy names the outermost, and a sibling saying the same words is a second sign,
 * as is the same word inside a sign saying something else.
 * A copy whose original is out of view is the one the player reads, so it is read.
 *
 * `rect` on a Node2D answered only its position, so the extent of a floor to aim inside took a read
 * of its shape and some arithmetic. A collision shape, a sprite and a polygon answer what they
 * cover, through the node's transform, scale and polygon offset included.
 */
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
          // A page named for a screen reader by the title its heading draws, which it does not draw.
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

/**
 * What a game the editor plays reports reaches editor_output and the transcript.
 *
 * The editor's game prints to the editor's own stderr, which nobody reads, and the debug adapter
 * relays what the game prints and not what it reports: a `push_error` raised in one reached
 * neither `editor_output` nor the transcript, and a run whose game had just refused something
 * out loud was answered `clean: true`. Every clean verdict a project had read off a played run
 * was in question. The runtime addon takes the report where it is made, with a Logger in the
 * game, and the server reads it beside the announcement.
 *
 * A real engine stands in for the editor's game: the fake editor starts it on `play_scene` with
 * the editor's mark in its environment, the way a real editor's game inherits it, so the addon
 * announces the editor and writes the report. One error and one warning at boot, and an error
 * raised later through a runtime call, so the report is read both on the first look and after.
 */
export async function testAPlayedGamesReportsReachTheOutput(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('played game reports regression skipped (Godot not found)');
    return;
  }
  const held: { game: ChildProcess | null } = { game: null };
  await withAPlayingEditor(
    ({ adapter, project, runtimeDir }) =>
      (tool) => {
        if (tool === 'play_scene') {
          held.game = spawnHidden(engine, ['--headless', '--path', project], {
            stdio: 'ignore',
            env: {
              ...process.env,
              GDHARNESS_RUNTIME_DIR: runtimeDir,
              GDHARNESS_EDITOR_PID: String(FAKE_EDITOR_PID),
            },
          });
          return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
        }
        if (tool === 'playing_status') {
          return {
            ok: true,
            playing: held.game?.exitCode === null,
            scenePath: 'res://main.tscn',
            debugPort: adapter,
          };
        }
        if (tool === 'stop_playing') {
          held.game?.kill();
          return { ok: true };
        }
        return { ok: true };
      },
    async ({ server, project, start }) => {
      writeFileSync(
        join(project, 'main.gd'),
        'extends Node\n\n\nfunc _ready() -> void:\n' +
          '\tpush_error("dial: 7.5 is past the last mark")\n' +
          '\tpush_warning("the ladder has five rungs")\n\n\n' +
          'func refuse(value: float) -> void:\n' +
          '\tpush_error("refused %s at runtime" % value)\n',
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const started = await start(20_000);
      assert.equal(get(started.answer, 'through'), 'editor', JSON.stringify(started.answer));
      assert.equal(get(started.answer, 'runtime', 'listening'), true, JSON.stringify(started.answer));

      const output = async (args: Record<string, unknown>): Promise<unknown> =>
        parseTextContent(
          await server.request(
            'tools/call',
            { name: 'editor_output', arguments: args },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
      const lines = (answer: unknown): string[] =>
        asArray(get(answer, 'entries')).map(
          (entry) => `${text(get(entry, 'severity'))}: ${text(get(entry, 'text'))}`,
        );
      // The boot's error and warning, with the engine's own `at:` line under the headline. Given a
      // moment to arrive: the runtime autoload announces in its own _ready and the main scene
      // reports in its, a frame later, so a read the instant the start answers can come before
      // the report is written, which it did once on macOS. What is held is that it arrives. Both
      // halves of it: the two are written as two lines, and a read between them has the error
      // and not yet the warning, which it did once on macOS as well.
      const deadline = Date.now() + 10_000;
      let first = await output({});
      while (
        (asNumber(get(first, 'errors')) === 0 || asNumber(get(first, 'warnings')) === 0) &&
        Date.now() < deadline
      ) {
        await delay(200);
        first = await output({});
      }
      assert.equal(
        get(first, 'clean'),
        false,
        `a run that reported an error is not clean: ${JSON.stringify(first)}`,
      );
      assert.equal(get(first, 'errors'), 1, JSON.stringify(lines(first)));
      assert.equal(get(first, 'warnings'), 1, JSON.stringify(lines(first)));
      assert.ok(
        lines(first).includes('error: dial: 7.5 is past the last mark'),
        `the push_error is an error entry: ${JSON.stringify(lines(first))}`,
      );
      assert.ok(
        lines(first).includes('warning: the ladder has five rungs'),
        `and the push_warning a warning entry: ${JSON.stringify(lines(first))}`,
      );
      const errorEntry = asArray(get(first, 'entries')).find(
        (entry) => text(get(entry, 'text')) === 'dial: 7.5 is past the last mark',
      );
      assert.match(
        asArray(get(errorEntry, 'detail')).map(text).join('\n'),
        /at: push_error/,
        `with where it was raised under it: ${JSON.stringify(errorEntry)}`,
      );
      const transcript = text(get(first, 'transcript'));
      assert.match(
        readFileSync(transcript, 'utf8'),
        /^ERROR: dial: 7\.5 is past the last mark$/m,
        "and the transcript carries the report in the engine's own line",
      );

      // An error raised later, through a runtime call, is in the next read and nothing is read
      // twice.
      const refused = parseTextContent(
        await server.request(
          'tools/call',
          {
            name: 'runtime_invoke',
            arguments: { op: 'call', nodePath: '/root/Main', method: 'refuse', args: [7.5] },
          },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
      assert.ok(refused !== null, 'the call reaches the game');
      const since = await output({ severity: 'error', sinceLastCall: true });
      assert.deepEqual(
        lines(since),
        ['error: refused 7.5 at runtime'],
        `only the new error, at error severity: ${JSON.stringify(lines(since))}`,
      );
      assert.equal(get(since, 'errors'), 2, JSON.stringify(since));
      assert.equal(get(since, 'clean'), false, JSON.stringify(since));
      const again = await output({ severity: 'error', sinceLastCall: true });
      assert.deepEqual(lines(again), [], `and nothing is reported twice: ${JSON.stringify(lines(again))}`);

      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    },
    { realAddon: true, engine, held },
  );
}

/** What a read-path regression asks of the played game, and how it reads the run's verdict. */
interface ReadingGame {
  /** A tool call, answered as text: a refusal is its message. */
  readonly ask: (name: string, args: Record<string, unknown>) => Promise<string>;
  /**
   * The errors the run counts against the game, once the report has settled: clean, or holding
   * [param expected] errors at least.
   */
  readonly counted: (expected?: number) => Promise<{ errors: number; clean: unknown }>;
  /** What the server has written to its stderr so far. */
  readonly stderr: () => string;
  /** The run's error output as it stands, without waiting for it to settle. */
  readonly errorOutput: () => Promise<unknown>;
}

/**
 * A headless game the server starts, with three labels under `Rows`: `When` and `Pad` have no children, `Who`
 * has one, `Kid`. Its method `fail` raises an error of the game's own.
 */
async function withAReadingGame(skipped: string, body: (game: ReadingGame) => Promise<void>): Promise<void> {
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

/** The nodes of a find answer by name, with what each says of the property asked. */
function foundByName(answer: string): Map<string, unknown> {
  const parsed: unknown = JSON.parse(answer);
  return new Map(asArray(get(parsed, 'nodes')).map((node) => [text(get(node, 'name')), node]));
}

/**
 * A find whose `property` path takes an index step past a node's children says the step is not
 * there, and the engine is never asked.
 *
 * `get_child(0):get_class()` over labels answered `has_property` false for the ones with no child
 * and left the engine's out-of-bounds error in the game's log for each, so the run read as unclean
 * with errors the game never made.
 */
export async function testAFindIndexStepPastTheChildrenIsNotThere(): Promise<void> {
  await withAReadingGame('find index step regression', async ({ ask, counted }) => {
    const found = foundByName(
      await ask('runtime_inspect', {
        op: 'find',
        className: 'Label',
        property: 'get_child(0):get_class()',
      }),
    );
    assert.deepEqual(
      ['When', 'Who', 'Kid', 'Pad'].map((name) => [
        name,
        get(found.get(name), 'has_property'),
        get(found.get(name), 'value'),
        get(found.get(name), 'errors'),
      ]),
      [
        ['When', false, undefined, undefined],
        ['Who', true, 'Label', undefined],
        ['Kid', false, undefined, undefined],
        ['Pad', false, undefined, undefined],
      ],
    );
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true], 'the run is still clean');
  });
}

/**
 * A find whose path takes a step that makes the engine report an error carries that error in the
 * match's answer, and the run stays clean.
 */
export async function testAFindStepThatErrorsReturnsTheErrorAndStaysClean(): Promise<void> {
  await withAReadingGame('find erroring step regression', async ({ ask, counted }) => {
    const found = foundByName(
      await ask('runtime_inspect', {
        op: 'find',
        className: 'Label',
        property: 'get_node("missing"):get_class()',
      }),
    );
    for (const name of ['When', 'Who', 'Kid', 'Pad']) {
      const node = found.get(name);
      assert.equal(get(node, 'has_property'), false, name);
      assert.match(
        asArray(get(node, 'errors')).map(text).join('\n'),
        /Node not found/,
        `${name} carries the engine's error`,
      );
    }
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true], 'the run is still clean');
  });
}

/**
 * Every op that walks a `property` path says what a step made the engine report, or that the step
 * is not there, and leaves nothing in the game's log.
 */
export async function testEveryPathOpSaysWhatAReadStepReported(): Promise<void> {
  await withAReadingGame('path op regression', async ({ ask, counted }) => {
    const label = '/root/Main/Rows/When';
    const erroring = 'get_node("missing"):name';
    const reported = /The engine reported: .*Node not found/;
    assert.match(
      await ask('runtime_inspect', { op: 'property', nodePath: label, property: erroring }),
      reported,
      'property',
    );
    assert.match(
      await ask('runtime_wait', {
        op: 'until',
        nodePath: label,
        property: erroring,
        value: 'x',
        timeoutMs: 1000,
      }),
      reported,
      'until',
    );
    assert.match(
      await ask('runtime_invoke', { op: 'set', nodePath: label, property: erroring, value: 'x' }),
      reported,
      'set',
    );
    assert.match(
      await ask('runtime_invoke', { op: 'call', nodePath: label, method: 'get_node("missing"):get_class' }),
      reported,
      'call',
    );
    const past = await ask('runtime_inspect', {
      op: 'property',
      nodePath: label,
      property: 'get_child(0):name',
    });
    assert.match(past, /has 0 children/, 'an index past the children is not there');
    assert.doesNotMatch(past, /engine reported/, 'and the engine was not asked');
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true], 'the run is still clean');
  });
}

/**
 * A path given as a call's argument takes the same steps a property path does. An index past the
 * children is refused as not there, and an engine error a step makes comes back in the refusal and
 * stays out of the run's errors.
 */
export async function testACallArgumentPathSaysWhatItsStepsReported(): Promise<void> {
  await withAReadingGame('call argument path regression', async ({ ask, counted }) => {
    const take = (path: string): Promise<string> =>
      ask('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'take', args: [path] });
    const past = await take('/root/Main/Rows/When:get_child(0)');
    assert.match(past, /has 0 children/, 'an index past the children is not there');
    assert.doesNotMatch(past, /engine reported/, 'and the engine was not asked');
    assert.match(
      await take('/root/Main/Rows/When:get_node("missing"):get_parent()'),
      /The engine reported: .*Node not found/,
      'a step that errors says so',
    );
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true], 'the run is still clean');
  });
}

/**
 * A path given as the value of a write to an object slot takes the same steps a property path
 * does, with the same answers.
 */
export async function testAnObjectTargetPathSaysWhatItsStepsReported(): Promise<void> {
  await withAReadingGame('object target path regression', async ({ ask, counted }) => {
    const hold = (path: string): Promise<string> =>
      ask('runtime_invoke', { op: 'set', nodePath: '/root/Main', property: 'held', value: path });
    const past = await hold('/root/Main/Rows/When:get_child(0)');
    assert.match(past, /has 0 children/, 'an index past the children is not there');
    assert.doesNotMatch(past, /engine reported/, 'and the engine was not asked');
    assert.match(
      await hold('/root/Main/Rows/When:get_node("missing"):get_parent()'),
      /The engine reported: .*Node not found/,
      'a step that errors says so',
    );
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true], 'the run is still clean');
  });
}

/** A second argument of get_child that is not a bool is the engine's to read, not the addon's fault. */
export async function testAChildStepWithAnOddSecondArgumentRaisesNoScriptError(): Promise<void> {
  await withAReadingGame('child step argument regression', async ({ ask, counted }) => {
    const who = '/root/Main/Rows/Who';
    const read = async (step: string): Promise<string> =>
      await ask('runtime_inspect', { op: 'property', nodePath: who, property: `${step}:name` });
    assert.equal(get(JSON.parse(await read('get_child(0, 1)')), 'value'), 'Kid');
    await read('get_child(0, "x")');
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true], 'the addon raised nothing itself');
  });
}

/** A wait on a child step waits for the child to come or go, as it does for any other step. */
export async function testAWaitOnAChildStepWaitsForTheChild(): Promise<void> {
  await withAReadingGame('child wait regression', async ({ ask, counted }) => {
    await ask('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'drop_later' });
    const gone: unknown = JSON.parse(
      await ask('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main/Rows/Who',
        property: 'get_child(0)',
        value: null,
        timeoutMs: 5000,
      }),
    );
    assert.equal(get(gone, 'met'), true, JSON.stringify(gone));
    await ask('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'add_later' });
    const came: unknown = JSON.parse(
      await ask('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main/Rows/Pad',
        property: 'get_child(0)',
        compare: '!=',
        value: null,
        timeoutMs: 5000,
      }),
    );
    assert.equal(get(came, 'met'), true, JSON.stringify(came));
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true]);
  });
}

/** Every refusal after a successful walk carries the errors the walk's steps made. */
export async function testARefusalAfterAWalkCarriesTheWalksErrors(): Promise<void> {
  await withAReadingGame('refusal after walk regression', async ({ ask, counted }) => {
    const game = '/root/Main';
    const answers: Record<string, string> = {
      'value it cannot fit': await ask('runtime_invoke', {
        op: 'set',
        nodePath: game,
        property: 'noisy():count',
        value: 1.5,
      }),
      'setter that kept the old value': await ask('runtime_invoke', {
        op: 'set',
        nodePath: game,
        property: 'noisy():locked',
        value: 5,
      }),
      'wrong argument count': await ask('runtime_invoke', {
        op: 'call',
        nodePath: game,
        method: 'noisy():one',
        args: [],
      }),
      'refused argument': await ask('runtime_invoke', {
        op: 'call',
        nodePath: game,
        method: 'noisy():take',
        args: ['/root/Main/Nope'],
      }),
      'wait met on the first look': await ask('runtime_wait', {
        op: 'until',
        nodePath: game,
        property: 'noisy():count',
        compare: '>=',
        value: 0,
        timeoutMs: 1000,
      }),
    };
    for (const [what, answer] of Object.entries(answers)) {
      assert.match(answer, /noisy step/, `${what}: ${answer}`);
    }
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true]);
  });
}

/** Two paths in one request each keep the errors their steps made. */
export async function testTwoPathsInOneRequestKeepBothSetsOfErrors(): Promise<void> {
  await withAReadingGame('two paths regression', async ({ ask, counted }) => {
    const first = '/root/Main:noisy()';
    const second = '/root/Main/Rows:get_parent()';
    const called = await ask('runtime_invoke', {
      op: 'call',
      nodePath: '/root/Main',
      method: 'take2',
      args: [first, second],
    });
    assert.match(called, /noisy step/, `a call with two path arguments: ${called}`);
    const written = await ask('runtime_invoke', {
      op: 'set',
      nodePath: '/root/Main',
      property: 'nodes',
      value: [first, second],
    });
    assert.match(written, /noisy step/, `a typed array of two paths: ${written}`);
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true]);
  });
}

/**
 * What a call left pending says about where the time went: when its late answer came and what it
 * said, or that none did, and how many of its error lines the run held at the timeout. Only a
 * `pending: true` answer keeps the poll going. Words in place of JSON are a refusal or a lost
 * game, which no later poll changes.
 */
async function saidOfAPendingCall(
  { ask, stderr, errorOutput }: ReadingGame,
  sentAt: number,
  requestId: number,
): Promise<string> {
  const steps = JSON.stringify(await errorOutput()).match(/noisy step/g)?.length ?? 0;
  let cameAfter = 'never came';
  for (let waited = 0; waited < 60_000; waited += 500) {
    const late = await ask('runtime_invoke', { op: 'result', requestId });
    let pending = false;
    try {
      pending = get(JSON.parse(late), 'pending') === true;
    } catch {
      // Words in place of JSON end the poll.
    }
    if (!pending) {
      cameAfter = `came after ${Date.now() - sentAt} ms: ${late.slice(0, 300)}`;
      break;
    }
    await delay(500);
  }
  return `the late answer ${cameAfter}. The run held ${steps} 'noisy step' lines at the timeout. Server stderr tail:\n${stderr().slice(-2000)}`;
}

/**
 * How long a step that raises 25 errors is given. The game writes its output into a pipe, so an
 * error costs about 0.1 ms in the engine. Measured locally on Windows: the call took 220 to 285 ms
 * and the read 115 to 170 ms, a round trip through the server included. Five seconds is about 17
 * times the slowest of those.
 */
const NOISY_STEP_MS = 5000;

/** The answer of a step given [param NOISY_STEP_MS], or the error saying where its time went. */
async function noisyAnswer(game: ReadingGame, said: string, sentAt: number, what: string): Promise<unknown> {
  let answer: unknown;
  try {
    answer = JSON.parse(said);
  } catch {
    throw new Error(`the ${what} was refused: ${said}`);
  }
  if (get(answer, 'pending') === true) {
    const requestId = asNumber(get(answer, 'requestId'), `requestId of ${said}`);
    throw new Error(`the ${what}: ${said}\n${await saidOfAPendingCall(game, sentAt, requestId)}`);
  }
  return answer;
}

/** The errors of the call itself come first, and a cut counts what it leaves out. */
export async function testWalkErrorsDoNotPushOutTheCallsOwn(): Promise<void> {
  await withAReadingGame('walk error cut regression', async (game) => {
    const { ask } = game;
    const sentAt = Date.now();
    const said = await ask('runtime_invoke', {
      op: 'call',
      nodePath: '/root/Main',
      method: 'noisy25():fail',
      timeoutMs: NOISY_STEP_MS,
    });
    const answer = await noisyAnswer(game, said, sentAt, 'call');
    const errors = asArray(get(answer, 'errors'), `errors of ${JSON.stringify(answer)}`).map(text);
    assert.equal(errors[0], 'the game failed on its own', JSON.stringify(errors));
    assert.equal(errors.length, 20);
    assert.equal(get(answer, 'errors_not_shown'), 6, 'the game raised 26 and 20 are shown');
    const readAt = Date.now();
    const readSaid = await ask('runtime_inspect', {
      op: 'property',
      nodePath: '/root/Main',
      property: 'noisy25():name',
      timeoutMs: NOISY_STEP_MS,
    });
    const read = await noisyAnswer(game, readSaid, readAt, 'read');
    assert.equal(asArray(get(read, 'errors'), `errors of ${JSON.stringify(read)}`).length, 20);
    assert.equal(get(read, 'errors_not_shown'), 5, 'a read that raised 25 shows 20');
  });
}

/** The errors of reading a call's result with `properties` come back in the call's answer. */
export async function testAResultReadWithPropertiesReportsItsStepErrors(): Promise<void> {
  await withAReadingGame('result properties regression', async ({ ask, counted }) => {
    const answer: unknown = JSON.parse(
      await ask('runtime_invoke', {
        op: 'call',
        nodePath: '/root/Main/Rows',
        method: 'get_parent',
        properties: ['noisy():name'],
      }),
    );
    assert.match(asArray(get(answer, 'errors')).map(text).join('\n'), /noisy step/);
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true]);
  });
}

/**
 * A tree read with named properties puts the errors a node's property steps made on that node, and
 * on no other node.
 */
export async function testATreeReadPutsAPropertyStepsErrorsOnItsNode(): Promise<void> {
  await withAReadingGame('tree property errors regression', async ({ ask, counted }) => {
    const answer: unknown = JSON.parse(
      await ask('runtime_inspect', {
        op: 'tree',
        nodePath: '/root/Main',
        depth: 1,
        properties: ['noisy():name'],
      }),
    );
    assert.match(
      asArray(get(answer, 'root', 'errors'))
        .map(text)
        .join('\n'),
      /noisy step/,
      'the node that made the errors carries them',
    );
    for (const child of asArray(get(answer, 'root', 'children'))) {
      assert.equal(get(child, 'errors'), undefined, `${text(get(child, 'name'))} made none`);
    }
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true]);
  });
}

/** A call on a list or a map that is refused still carries the errors of the path's steps. */
export async function testAListCallRefusalCarriesTheStepErrors(): Promise<void> {
  await withAReadingGame('list call refusal regression', async ({ ask, counted }) => {
    for (const [method, args] of [
      ['noisy():list:size', [1]],
      ['noisy():list:bogus', []],
    ] as const) {
      const said = await ask('runtime_invoke', { op: 'call', nodePath: '/root/Main', method, args });
      assert.match(said, /The engine reported: .*noisy step/, `${method}: ${said}`);
    }
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true]);
  });
}

/** A wait keeps the errors of every look it took, not only the last. */
export async function testAWaitKeepsTheErrorsOfEveryLook(): Promise<void> {
  await withAReadingGame('wait looks regression', async ({ ask, counted }) => {
    for (const args of [{ compare: '>=', value: 5 }, { value: 5 }]) {
      await ask('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'reset_flaky' });
      const said = await ask('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        property: 'flaky',
        timeoutMs: 5000,
        ...args,
      });
      assert.match(said, /flaky read/, `${JSON.stringify(args)}: ${said}`);
    }
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true]);
  });
}

/** A watch pushed out by newer ones stops reading, so its errors are not marked and shown nowhere. */
export async function testAnEvictedWatchStopsReading(): Promise<void> {
  await withAReadingGame('evicted watch regression', async ({ ask }) => {
    const readCount = async (): Promise<unknown> =>
      get(
        JSON.parse(
          await ask('runtime_inspect', { op: 'property', nodePath: '/root/Main', property: 'late_reads' }),
        ),
        'value',
      );
    await ask('runtime_wait', { op: 'watch', nodePath: '/root/Main', property: 'late' });
    for (let armed = 0; armed < 16; armed += 1) {
      await ask('runtime_wait', { op: 'watch', nodePath: '/root/Main', property: 'count' });
    }
    await ask('runtime_wait', { op: 'frames', frames: 3 });
    const before = await readCount();
    await ask('runtime_wait', { op: 'frames', frames: 30 });
    assert.equal(await readCount(), before, 'the evicted watch reads no more');
  });
}

/**
 * Requests that overlap in the game each answer with their own errors. A wait on a getter that
 * errors is in flight while an awaiting call that reads its result, a find and a property read
 * each make errors of their own.
 */
export async function testOverlappingRequestsKeepTheirOwnErrors(): Promise<void> {
  await withAReadingGame('overlap regression', async ({ ask, counted }) => {
    // The order matters: the call awaits, so a request that starts after it and is still waiting
    // when the call resumes is the one the game last bound.
    const waiting = ask('runtime_wait', {
      op: 'until',
      nodePath: '/root/Main',
      property: 'loud:name',
      value: 'never',
      timeoutMs: 2500,
    });
    await delay(100);
    const calling = ask('runtime_invoke', {
      op: 'call',
      nodePath: '/root/Main',
      method: 'slow',
      properties: ['noisy():name'],
    });
    await delay(100);
    const ordering = ask('runtime_wait', {
      op: 'until',
      nodePath: '/root/Main',
      property: 'grumble:count',
      compare: '>=',
      value: 5,
      timeoutMs: 2500,
    });
    await delay(200);
    const [found, read] = await Promise.all([
      ask('runtime_inspect', {
        op: 'find',
        className: 'Label',
        nodePath: '/root/Main/Rows',
        property: 'get_node("/root/Main"):odd():name',
      }),
      ask('runtime_inspect', {
        op: 'property',
        nodePath: '/root/Main/Rows/When',
        property: 'get_node("missing"):name',
      }),
    ]);
    const [called, waited, ordered] = await Promise.all([calling, waiting, ordering]);
    assert.match(called, /noisy step/, called);
    assert.doesNotMatch(called, /loud getter|grumble getter|odd step|Node not found/, called);
    assert.match(found, /odd step/, found);
    assert.doesNotMatch(found, /loud getter|grumble getter|noisy step|Node not found/, found);
    assert.match(read, /Node not found/, read);
    assert.doesNotMatch(read, /loud getter|grumble getter|noisy step|odd step/, read);
    assert.match(waited, /loud getter/, waited);
    assert.doesNotMatch(waited, /grumble getter|noisy step|odd step|Node not found/, waited);
    assert.match(ordered, /grumble getter/, ordered);
    assert.doesNotMatch(ordered, /loud getter|noisy step|odd step|Node not found/, ordered);
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true]);
  });
}

/**
 * Two awaiting calls that a read's step resumes, inside that read, each keep their own errors, and
 * the read keeps its own.
 *
 * The step emits the signal both calls wait on, so both end and read their results inside the step.
 * Each call's end put back the collector bound when that call began, which left the read adding
 * its errors to a call already answered. The read's listener also heard what the calls' own reads
 * raised.
 */
export async function testCallsEndedInsideAReadKeepTheirOwnErrors(): Promise<void> {
  await withAReadingGame('ended inside a read regression', async ({ ask, counted }) => {
    const first = ask('runtime_invoke', {
      op: 'call',
      nodePath: '/root/Main',
      method: 'await_go',
      properties: ['noisy():name'],
    });
    await delay(300);
    const second = ask('runtime_invoke', {
      op: 'call',
      nodePath: '/root/Main',
      method: 'await_go',
      properties: ['odd():name'],
    });
    await delay(300);
    const read: unknown = JSON.parse(
      await ask('runtime_inspect', { op: 'property', nodePath: '/root/Main', property: 'release():name' }),
    );
    const said = JSON.stringify(read);
    assert.deepEqual(get(read, 'errors'), ['release step'], said);
    const [firstSaid, secondSaid] = await Promise.all([first, second]);
    const firstAnswer: unknown = JSON.parse(firstSaid);
    const secondAnswer: unknown = JSON.parse(secondSaid);
    assert.deepEqual(get(firstAnswer, 'errors'), ['noisy step'], firstSaid);
    assert.deepEqual(get(secondAnswer, 'errors'), ['odd step'], secondSaid);
    const quiet: unknown = JSON.parse(
      await ask('runtime_inspect', { op: 'property', nodePath: '/root/Main', property: 'name' }),
    );
    assert.equal(get(quiet, 'errors'), undefined, JSON.stringify(quiet));
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true]);
  });
}

/** A property watch reports the errors its readings made when its recording is collected. */
export async function testAPropertyWatchReportsItsReadingsErrors(): Promise<void> {
  await withAReadingGame('watch errors regression', async ({ ask, counted }) => {
    await ask('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'reset_flaky' });
    const armed: unknown = JSON.parse(
      await ask('runtime_wait', { op: 'watch', nodePath: '/root/Main', property: 'flaky' }),
    );
    await ask('runtime_wait', { op: 'frames', frames: 6 });
    const recorded = await ask('runtime_wait', { op: 'recorded', watch: get(armed, 'watch') });
    assert.match(recorded, /flaky read/, recorded);
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true]);
  });
}

/** A property step whose getter errors is reported in the answer and kept out of the verdict. */
export async function testAPropertyStepWhoseGetterErrorsIsReported(): Promise<void> {
  await withAReadingGame('getter step regression', async ({ ask, counted }) => {
    const answer: unknown = JSON.parse(
      await ask('runtime_inspect', { op: 'property', nodePath: '/root/Main', property: 'loud:name' }),
    );
    assert.equal(get(answer, 'value'), 'Main');
    assert.match(asArray(get(answer, 'errors')).map(text).join('\n'), /loud getter/);
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true], 'the run is still clean');
  });
}

/** An error the game makes on its own while reads run still counts against the run. */
export async function testAGamesOwnErrorStillCountsBesideReads(): Promise<void> {
  await withAReadingGame('own error regression', async ({ ask, counted }) => {
    await ask('runtime_inspect', {
      op: 'find',
      className: 'Label',
      property: 'get_node("missing"):get_class()',
    });
    await ask('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'fail' });
    const verdict = await counted(1);
    assert.equal(verdict.errors, 1, "only the game's own error counts");
    assert.equal(verdict.clean, false);
  });
}

/** Indexes inside the children, negative ones included, are read as before. */
export async function testIndexStepsInsideTheChildrenStillRead(): Promise<void> {
  await withAReadingGame('index step regression', async ({ ask, counted }) => {
    const who = '/root/Main/Rows/Who';
    for (const index of ['0', '-1']) {
      const answer: unknown = JSON.parse(
        await ask('runtime_inspect', { op: 'property', nodePath: who, property: `get_child(${index}):name` }),
      );
      assert.equal(get(answer, 'value'), 'Kid', `get_child(${index})`);
    }
    for (const index of ['1', '-2']) {
      assert.match(
        await ask('runtime_inspect', { op: 'property', nodePath: who, property: `get_child(${index}):name` }),
        /has 1 child,/,
        `get_child(${index}) is past the one child`,
      );
    }
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true]);
  });
}
