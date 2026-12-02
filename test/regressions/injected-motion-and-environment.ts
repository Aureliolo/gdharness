import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SAVES_NOT_MOVED_NOTE, savesStayPut } from '../../src/launch.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnShown } from '../../src/spawn.js';
import { asArray, asNumber, get, plainFloats, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import {
  ENGINE_CALL_TIMEOUT_MS,
  WINDOWED_BOOT_MS,
  windowedRunRefused,
} from '../support/regression/played-games.js';
import { FAKE_EDITOR_PID, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { sweep } from '../support/sweep.js';

/**
 * An injected mouse motion carries the distance from the last injected pointer position (none for
 * the first, and a given relative is kept), plus the buttons held. Windowed where a display exists,
 * since the root viewport reads the OS pointer, which an injected event never moves.
 */
export async function testAnInjectedMotionCarriesHowFarThePointerMoved(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('injected motion regression skipped (Godot not found)');
    return;
  }
  // Windows plays a windowed run on the server's hidden desktop, so only other desktops need the leave.
  const windowRefused = process.platform === 'win32' ? null : windowedRunRefused();
  const headless = windowRefused !== null;
  console.log(`injected motion regression runs ${headless ? `headless: ${windowRefused}` : 'windowed'}`);
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project, runtimeDir }) => {
      // Every motion, with where it landed: a real pointer on a desk adds motions of its own, so each
      // reading is of the last motion at the point the injection named.
      writeFileSync(
        join(project, 'main.gd'),
        'extends Node\n\nvar last_button_mask: int = 0\nvar motions: Array[Dictionary] = []\n\n\n' +
          'func _input(event: InputEvent) -> void:\n' +
          '\tif event is InputEventMouseMotion:\n' +
          '\t\tvar motion: InputEventMouseMotion = event\n' +
          '\t\tmotions.append({"x": motion.position.x, "y": motion.position.y, ' +
          '"rx": motion.relative.x, "ry": motion.relative.y, "mask": motion.button_mask})\n' +
          '\tif event is InputEventMouseButton:\n' +
          '\t\tvar button: InputEventMouseButton = event\n' +
          '\t\tlast_button_mask = button.button_mask\n',
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const began = Date.now();
      const started = parseTextContent(
        await server.request(
          'tools/call',
          {
            name: 'editor_run',
            arguments: {
              projectPath: project,
              op: 'start',
              headless,
              // The compatibility renderer: the window is what this needs, not the pipelines.
              ...(headless ? {} : { args: ['--rendering-method', 'gl_compatibility'] }),
              runtimeWaitMs: headless ? 60_000 : WINDOWED_BOOT_MS,
            },
          },
          WINDOWED_BOOT_MS + 30_000,
        ),
      );
      try {
        assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
        console.log(`injected motion: the engine announced after ${Date.now() - began}ms`);
        // The addon writes its announcement whole under another name and moves it into place, so a look never meets it empty.
        const announcedAs = `runtime-${asNumber(get(started, 'runtime', 'pid'), 'pid')}.json`;
        const listed = readdirSync(runtimeDir);
        assert.ok(listed.includes(announcedAs), `the game announced under its number: ${listed.join(', ')}`);
        assert.deepEqual(
          listed.filter((entry) => entry.endsWith('.tmp')),
          [],
          `and nothing staged outlives the move: ${listed.join(', ')}`,
        );
        const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
          parseTextContent(
            await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
          );
        const read = async (property: string): Promise<unknown> =>
          plainFloats(
            get(await call('runtime_inspect', { op: 'property', nodePath: '/root/Main', property }), 'value'),
          );
        // Named by position rather than taken as the latest, since a real pointer resting in a new window is a motion too.
        const motionAt = async (x: number, y: number): Promise<{ relative: unknown[]; mask: unknown }> => {
          const seen = asArray(await read('motions'));
          const last = seen.findLast((motion) => get(motion, 'x') === x && get(motion, 'y') === y);
          assert.ok(last !== undefined, `a motion reached the game at ${x},${y}: ${JSON.stringify(seen)}`);
          return { relative: [get(last, 'rx'), get(last, 'ry')], mask: get(last, 'mask') };
        };
        const first = await call('runtime_input', { op: 'mouse_motion', x: 10, y: 10 });
        assert.deepEqual(
          get(first, 'relative'),
          [0, 0],
          `the first motion moves from nowhere: ${JSON.stringify(first)}`,
        );
        const moved = await call('runtime_input', { op: 'mouse_motion', x: 40, y: 30 });
        assert.deepEqual(
          get(moved, 'relative'),
          [30, 20],
          `the motion says how far the pointer moved: ${JSON.stringify(moved)}`,
        );
        await call('runtime_wait', { op: 'frames', frames: 2 });
        await motionAt(10, 10);
        assert.deepEqual(
          (await motionAt(40, 30)).relative,
          [30, 20],
          'and the game read the same distance off the event',
        );
        const told = await call('runtime_input', {
          op: 'mouse_motion',
          x: 40,
          y: 30,
          relativeX: 5,
          relativeY: -5,
        });
        assert.deepEqual(get(told, 'relative'), [5, -5], JSON.stringify(told));
        await call('runtime_wait', { op: 'frames', frames: 2 });
        assert.deepEqual((await motionAt(40, 30)).relative, [5, -5], 'a given relative is kept');
        // One axis given says the motion on it and nothing on the other: the pair fallback would swallow it.
        const oneAxis = await call('runtime_input', { op: 'mouse_motion', x: 40, y: 30, relativeX: 7 });
        assert.deepEqual(get(oneAxis, 'relative'), [7, 0], JSON.stringify(oneAxis));
        await call('runtime_wait', { op: 'frames', frames: 2 });
        assert.equal((await motionAt(40, 30)).mask, 0, 'no button held, none carried');
        // Sent with no wait between: an answer back before delivery would let the next event read older state.
        // The press lands where the pointer was not, since a drag measures from the press.
        await call('runtime_input', { op: 'mouse_click', x: 50, y: 40, pressed: true });
        const dragged = await call('runtime_input', { op: 'mouse_motion', x: 60, y: 30 });
        assert.deepEqual(
          get(dragged, 'relative'),
          [10, -10],
          `the drag measures from the press: ${JSON.stringify(dragged)}`,
        );
        await call('runtime_input', { op: 'mouse_click', x: 60, y: 30, pressed: false });
        assert.equal(await read('last_button_mask'), 0, 'the release carries the button no longer');
        assert.equal(
          (await motionAt(60, 30)).mask,
          1,
          'the left button was held through the motion before it',
        );
        await call('runtime_input', { op: 'mouse_click', x: 60, y: 30, pressed: true });
        assert.equal(await read('last_button_mask'), 1, 'the press carries the button it presses');
        await call('runtime_input', { op: 'mouse_click', x: 60, y: 30, pressed: false });
        await call('runtime_input', { op: 'mouse_motion', x: 80, y: 30 });
        await call('runtime_wait', { op: 'frames', frames: 2 });
        assert.equal((await motionAt(80, 30)).mask, 0, 'and a motion after the release carries none');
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
 * A run asked for an environment of its own is started by the server to have it, since Godot takes
 * no flag for `user://` and the editor passes on its own environment. The stub editor never plays,
 * so the answer's `through: gdharness` is not proof: the game's own reading and `savesStayPut` are.
 */
export async function testARunCanBeGivenItsOwnEnvironment(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('run environment regression skipped (Godot not found)');
    return;
  }
  const saves = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-run-saves-'));
  try {
    await withAPlayingEditor(
      ({ adapter }) =>
        (tool) =>
          tool === 'playing_status'
            ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
            : { ok: true },
      async ({ server, project }) => {
        // The editor plays this project headless, so the environment is the only reason the server starts it.
        const settings = join(project, 'project.godot');
        writeFileSync(
          settings,
          `${readFileSync(settings, 'utf8')}\n[editor]\n\nrun/main_run_args="--headless"\n`,
        );
        // The game says what it read as properties for a start and as a warning for a boot probe, since
        // a boot's prints do not reach the check's entries.
        writeFileSync(
          join(project, 'main.gd'),
          'extends Node\n\nvar saves: String = ""\nvar carried: String = ""\n\n\n' +
            'func _ready() -> void:\n' +
            '\tsaves = OS.get_user_data_dir()\n' +
            '\tcarried = OS.get_environment("GAME_FIXTURE_FLAG")\n' +
            '\tpush_warning("FIXTURE saves=%s flag=%s" % [saves, carried])\n',
        );
        writeFileSync(
          join(project, 'main.tscn'),
          '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
            '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
        );

        const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
          parseTextContent(
            await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
          );
        const started = await call('editor_run', {
          projectPath: project,
          op: 'start',
          headless: true,
          savesIn: saves,
          env: { GAME_FIXTURE_FLAG: 'carried' },
          runtimeWaitMs: 60_000,
        });
        try {
          assert.equal(
            get(started, 'through'),
            'gdharness',
            `a run given an environment is started here rather than played: ${JSON.stringify(started)}`,
          );
          assert.equal(
            get(started, 'runtime', 'listening'),
            true,
            `and it announced, which the editor's stub never would: ${JSON.stringify(started)}`,
          );
          const read = async (property: string): Promise<unknown> =>
            get(await call('runtime_inspect', { op: 'property', nodePath: '/root/Main', property }), 'value');
          assert.equal(await read('carried'), 'carried', "the game reads the run's own variable");

          const printed = text(await read('saves'));
          const spelled = (path: string): string => path.replaceAll('\\', '/').toLowerCase();
          const moved = spelled(printed).startsWith(spelled(saves));
          if (savesStayPut()) {
            assert.equal(
              moved,
              false,
              `${process.platform}: the engine has started honouring the moved environment, ${printed}`,
            );
            assert.equal(
              get(started, 'savesNote'),
              SAVES_NOT_MOVED_NOTE,
              `and the answer says the saves did not move: ${JSON.stringify(started)}`,
            );
          } else {
            assert.ok(moved, `user:// should be under ${saves}, not ${printed}`);
            assert.equal(
              get(started, 'savesNote'),
              undefined,
              `and nothing claims otherwise: ${JSON.stringify(started)}`,
            );
          }
          // Where the game's user:// is, as its engine says: no tool reads a user:// path, so a caller must read it there.
          assert.equal(get(started, 'runtime', 'userDir'), printed, JSON.stringify(started));
          const listed = asArray(get(await call('editor_status', {}), 'game', 'runtimes')).find(
            (one) => get(one, 'pid') === get(started, 'runtime', 'pid'),
          );
          assert.equal(get(listed, 'userDir'), printed, JSON.stringify(listed));
          const userPath = await server.request(
            'tools/call',
            {
              name: 'resource_edit',
              arguments: { projectPath: project, op: 'read', resourcePath: 'user://settings.cfg' },
            },
            ENGINE_CALL_TIMEOUT_MS,
          );
          assert.match(
            textOf(userPath) ?? '',
            /uses the 'user:\/\/' scheme, .* a running game's is under userDir in editor_status runtimes/,
          );
        } finally {
          await server.request(
            'tools/call',
            { name: 'editor_run', arguments: { op: 'stop' } },
            ENGINE_CALL_TIMEOUT_MS,
          );
        }

        // Refused rather than trimmed: a variable of this server's would misdirect the announcement and a
        // relative directory names a place only this server's working directory finds.
        const refused = async (args: Record<string, unknown>): Promise<string> => {
          const response = await server.request(
            'tools/call',
            { name: 'editor_run', arguments: { projectPath: project, op: 'start', ...args } },
            ENGINE_CALL_TIMEOUT_MS,
          );
          assert.equal(
            get(response, 'result', 'isError'),
            true,
            `should have been refused: ${text(response)}`,
          );
          return textOf(response) ?? '';
        };
        assert.match(
          await refused({ env: { GDHARNESS_RUNTIME_DIR: saves } }),
          /env may not set GDHARNESS_RUNTIME_DIR/,
          "a variable of this server's own is refused by name",
        );
        assert.match(
          await refused({ env: { WORKERS: 4 } }),
          /env values must be strings, and WORKERS is number/,
          'and a value that is not a string is refused saying what it was',
        );
        assert.match(
          await refused({ savesIn: 'saves' }),
          /savesIn must be an absolute path, not "saves"/,
          'and a relative directory for user:// is refused',
        );

        // The boot probe spawns its own engine, which a start's reproduction never reaches.
        const booted = await call('editor_run', {
          projectPath: project,
          op: 'check',
          savesIn: saves,
          env: { GAME_FIXTURE_FLAG: 'checked' },
          frames: 3,
        });
        assert.equal(
          get(booted, 'booted'),
          true,
          `the check boots with an environment: ${JSON.stringify(booted)}`,
        );
        // What the booted game read, since the note this server writes reads the same whether or not the environment arrived.
        const warned =
          asArray(get(booted, 'entries'))
            .map((entry) => text(get(entry, 'text')))
            .find((line) => line.includes('FIXTURE ')) ?? '';
        assert.match(
          warned,
          /flag=checked/,
          `the boot read the run's own variable: ${JSON.stringify(booted)}`,
        );
        const bootSaves = /saves=(.+?) flag=/.exec(warned)?.[1] ?? '';
        assert.equal(
          bootSaves.replaceAll('\\', '/').toLowerCase().startsWith(saves.replaceAll('\\', '/').toLowerCase()),
          !savesStayPut(),
          `and put user:// where the platform allows: ${warned}`,
        );
        assert.equal(
          get(booted, 'savesNote'),
          savesStayPut() ? SAVES_NOT_MOVED_NOTE : undefined,
          `and says what the platform did with the saves: ${JSON.stringify(booted)}`,
        );
      },
      { realAddon: true, engine },
    );
  } finally {
    sweep(saves);
  }
}

/**
 * A key sent to the game does not choose from a menu a click has opened. `choose` does. An
 * OptionButton's menu is a window of its own and an injected key goes to the main window. It needs
 * the desktop's foreground, so a focus loss fails with a message about the machine, not the input path.
 */
export async function testAKeyDoesNotChooseFromAnOpenedMenu(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('opened menu regression skipped (Godot not found)');
    return;
  }
  const refused = windowedRunRefused();
  if (refused !== null) {
    console.log(`opened menu regression skipped (${refused})`);
    return;
  }
  const held: { game: ChildProcess | null } = { game: null };
  const said: string[] = [];
  await withAPlayingEditor(
    ({ adapter, project, runtimeDir }) =>
      (tool) => {
        if (tool === 'play_scene') {
          // The compatibility renderer: Forward+ on the macOS runner's paravirtual device spends twenty
          // seconds compiling pipelines, and the engine's output is kept for when it does not announce.
          held.game = spawnShown(engine, ['--path', project, '--rendering-method', 'gl_compatibility'], {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              ...process.env,
              GDHARNESS_RUNTIME_DIR: runtimeDir,
              GDHARNESS_EDITOR_PID: String(FAKE_EDITOR_PID),
            },
          });
          held.game.stdout?.on('data', (chunk: Buffer) => {
            said.push(String(chunk));
          });
          held.game.stderr?.on('data', (chunk: Buffer) => {
            said.push(String(chunk));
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
      // The scene counts what the button and its menu did, to tell a menu that never opened from one that shut again.
      writeFileSync(
        join(project, 'main.gd'),
        'extends Control\n\nvar presses: int = 0\nvar openings: int = 0\nvar closings: int = 0\n' +
          'var log: Array[String] = []\nvar focus_changed_at: int = 0\n\n\n' +
          'func _ready() -> void:\n' +
          '\tvar pick: OptionButton = $Pick\n' +
          '\tvar menu: PopupMenu = pick.get_popup()\n' +
          '\tpick.pressed.connect(func() -> void:\n\t\tpresses += 1\n\t\t_note("pressed"))\n' +
          '\tmenu.about_to_popup.connect(func() -> void:\n\t\topenings += 1\n\t\t_note("about_to_popup"))\n' +
          '\tmenu.popup_hide.connect(func() -> void:\n\t\tclosings += 1\n\t\t_note("popup_hide"))\n' +
          '\tmenu.focus_entered.connect(func() -> void: _note("menu focus_entered"))\n' +
          '\tmenu.focus_exited.connect(func() -> void: _note("menu focus_exited"))\n' +
          '\tmenu.visibility_changed.connect(func() -> void: _note("menu visible %s" % menu.visible))\n' +
          '\tget_window().focus_entered.connect(func() -> void: _focus("window focus_entered"))\n' +
          '\tget_window().focus_exited.connect(func() -> void: _focus("window focus_exited"))\n' +
          '\tget_window().size_changed.connect(func() -> void: _note("window size %s" % get_window().size))\n\n\n' +
          'func _note(what: String) -> void:\n' +
          '\tlog.append("%d %s" % [Engine.get_process_frames(), what])\n\n\n' +
          'func _focus(what: String) -> void:\n' +
          '\tfocus_changed_at = Engine.get_process_frames()\n' +
          '\t_note(what)\n\n\n' +
          'func focus_settled() -> bool:\n' +
          '\treturn get_window().has_focus() and Engine.get_process_frames() - focus_changed_at >= 30\n',
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Control"]\nanchors_preset = 15\n' +
          'anchor_right = 1.0\nanchor_bottom = 1.0\nscript = ExtResource("1")\n\n' +
          '[node name="Pick" type="OptionButton" parent="."]\noffset_left = 20.0\n' +
          'offset_top = 20.0\noffset_right = 200.0\noffset_bottom = 60.0\nselected = 0\n' +
          'item_count = 3\npopup/item_0/text = "One"\npopup/item_0/id = 0\n' +
          'popup/item_1/text = "Two"\npopup/item_1/id = 1\n' +
          'popup/item_2/text = "Three"\npopup/item_2/id = 2\n',
      );
      const started = await start(WINDOWED_BOOT_MS);
      assert.equal(
        get(started.answer, 'runtime', 'listening'),
        true,
        `${JSON.stringify(started.answer)}\nthe engine said:\n${said.join('')}`,
      );
      console.log(`opened menu: the windowed engine announced after ${started.waitedMs}ms`);
      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
        parseTextContent(
          await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
        );
      const property = async (nodePath: string, name: string): Promise<unknown> =>
        get(await call('runtime_inspect', { op: 'property', nodePath, property: name }), 'value');
      const settle = async (): Promise<unknown> => await call('runtime_wait', { op: 'frames', frames: 3 });
      const account = async (): Promise<string> => {
        const counted = await Promise.all(
          ['presses', 'openings', 'closings'].map(
            async (name) => `${name} ${String(await property('/root/Main', name))}`,
          ),
        );
        const focused = await call('runtime_invoke', {
          op: 'call',
          nodePath: '/root',
          method: 'has_focus',
        });
        const noted = asArray(await property('/root/Main', 'log'))
          .map(text)
          .join('; ');
        return `${counted.join(', ')}, window focused ${JSON.stringify(get(focused, 'result'))}, noted: ${noted}`;
      };

      // The window must have been focused for thirty frames before the menu opens: the macOS runner's
      // focus arrives late and flickers, and an embedded popup closes when its window's focus moves.
      const settled = await call('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        property: 'focus_settled()',
        value: true,
        timeoutMs: 15_000,
      });
      assert.equal(
        get(settled, 'met'),
        true,
        `the window should have held the focus for thirty frames before anything is clicked: ${JSON.stringify(settled)}, ${await account()}. A focus_exited in that log, or a window that never reads as focused, is another window on this desktop holding the foreground rather than anything about the input path: check what else is open before reading this as a fault here.`,
      );

      const clicked = await call('runtime_input', { op: 'click', nodePath: '/root/Main/Pick' });
      assert.equal(get(clicked, 'landed'), true, JSON.stringify(clicked));
      await settle();
      const menus = asArray(
        get(await call('runtime_inspect', { op: 'find', className: 'PopupMenu' }), 'nodes'),
      );
      assert.equal(menus.length, 1, 'the button owns one menu');
      const menu = text(get(menus[0], 'path'));
      assert.equal(
        await property(menu, 'visible'),
        true,
        `the click opened the menu: ${await account()}, click ${JSON.stringify(clicked)}`,
      );
      console.log(`opened menu: after the click, ${await account()}`);

      await call('runtime_input', { op: 'key', keycode: 'Down' });
      await settle();
      assert.equal(
        await property(menu, 'visible'),
        true,
        `an arrow key leaves the menu open: ${await account()}`,
      );
      await call('runtime_input', { op: 'key', keycode: 'Enter' });
      await settle();
      assert.equal(await property(menu, 'visible'), false, `Enter closes it: ${await account()}`);
      assert.equal(await property('/root/Main/Pick', 'selected'), 0, 'having chosen nothing');

      const chosen = await call('runtime_input', { op: 'choose', nodePath: '/root/Main/Pick', index: 2 });
      assert.equal(get(chosen, 'type'), 'chosen', JSON.stringify(chosen));
      await settle();
      assert.equal(await property('/root/Main/Pick', 'selected'), 2, 'choose is what selects');
      assert.equal(await property('/root/Main/Pick', 'text'), 'Three', 'and the button shows it');

      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    },
    { realAddon: true, engine, held },
  );
}
