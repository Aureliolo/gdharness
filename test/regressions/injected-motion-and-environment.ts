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
 * An injected mouse motion carries the distance from where the last injected event put the pointer.
 *
 * A control that drags reads the event's `relative` rather than its position, and every motion
 * sent through the bridge said it had moved by nothing, so a grip under a bridge drag stood still
 * through the whole drag. The distance from where the bridge last put the pointer is what a real
 * move would carry, and the first motion has nowhere to have come from. A relative the caller
 * gives is kept. Read off a script in the game that records what the events said, since the
 * answer's own `relative` only says what was sent.
 *
 * Windowed wherever the host has a display, because the reading that is wrong is only wrong
 * there: the root viewport answers its mouse position from the operating system's pointer, which
 * an injected event never moves, so a bridge that took its last position from the viewport
 * answered the distance from wherever the user's mouse sat, another monitor included, off by
 * thousands on a played game while a headless run, with no pointer to read, measured it right. A
 * host with no display runs it headless and holds the arithmetic alone.
 *
 * The other thing a drag reads is which buttons are down as the pointer moves, and a motion
 * between a held click and its release carried none, so a drag written as "moved with the left
 * button down" never began. The mask is what Input holds, which the injected click sets. The
 * click's own events carry it too, the pressed button in on the press and out on the release.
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
  // Windows plays a windowed run on the server's hidden desktop, so only a desktop elsewhere needs
  // the leave to open a window.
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
      // Every motion, with where it landed: a windowed run on a desk has a real pointer, and a
      // motion of its own from that pointer arriving after an injected one is what a reading of
      // "the last motion" was measuring once. Each reading below is of the last motion at the
      // point the injection named, which no pointer resting in a new window lands on.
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
              // The compatibility renderer where there is a window, for the reason the opened
              // menu fixture asks for it: the window is what this needs, not the pipelines.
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
        // The addon writes its announcement whole under a name no server reads and moves it into
        // place, so a look never meets it empty: the announcement is there and the stage is not.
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
        // The last motion the game saw at a point, which is the injected one: named by position
        // rather than taken as the latest, since a real pointer resting inside a new window is a
        // motion of its own on a desk and on the Windows runner, and it lands nowhere named here.
        const motionAt = async (x: number, y: number): Promise<{ relative: unknown[]; mask: unknown }> => {
          const seen = asArray(await read('motions'));
          const last = seen.filter((motion) => get(motion, 'x') === x && get(motion, 'y') === y).at(-1);
          assert.ok(last !== undefined, `a motion reached the game at ${x},${y}: ${JSON.stringify(seen)}`);
          return { relative: [get(last, 'rx'), get(last, 'ry')], mask: get(last, 'mask') };
        };
        // The first motion has nowhere to have come from, wherever the real pointer sits.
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
        // Both injected motions reached the game at the points they were sent to, and the second
        // carried the distance the answer said.
        await motionAt(10, 10);
        assert.deepEqual(
          (await motionAt(40, 30)).relative,
          [30, 20],
          'and the game read the same distance off the event',
        );
        // A relative the caller gives is what the event carries, whatever the position says.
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
        // One axis given says the motion on it, and nothing on the other, rather than nothing at
        // all: the pair fallback answers zero for a missing pair, which would swallow the axis.
        const oneAxis = await call('runtime_input', { op: 'mouse_motion', x: 40, y: 30, relativeX: 7 });
        assert.deepEqual(get(oneAxis, 'relative'), [7, 0], JSON.stringify(oneAxis));
        // A motion while a button is held carries that button, as a real drag's does: a drag
        // written as "moved with the left button down" reads the mask and not the click before.
        await call('runtime_wait', { op: 'frames', frames: 2 });
        assert.equal((await motionAt(40, 30)).mask, 0, 'no button held, none carried');
        // Sent as fast as a caller can, with no wait between: an answer that came back before
        // the event was delivered would let the next event read the state from before it. The
        // press lands somewhere the pointer was not, since a press puts the pointer where it
        // pressed and the drag after it measures from there.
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
 * A run asked for an environment of its own gets one, and is started here to have it.
 *
 * Godot takes no flag for the user data directory, so `user://` can only be moved by the
 * environment, and the editor plays a game as a child of itself with the environment it was
 * started with. Downstream that left the one engine a session can watch, the windowed one, as the
 * only engine it could not isolate: playing to watch the game wrote into the player's saves,
 * because opening another save writes the one being left and a fresh one autosaves as it plays.
 *
 * The editor here is connected and the project's own run arguments say it plays headless, so this
 * start would be played by the editor, which in this fixture is a stub that never really plays.
 * Asking for an environment is what makes the server start the game itself. So the answer saying
 * `through: gdharness` and a real runtime announcing are the same assertion twice over: nothing
 * announces on the editor's path here at all.
 *
 * What the game reads back is the measurement. The saves are checked against `savesStayPut`, the
 * same function the answer's note reads, so an engine that starts honouring the variables on
 * macOS fails here and the change that makes it pass is the change that stops the note.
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
        // The editor plays this project headless, so a headless start would be its to play and
        // the environment is the only reason the server takes it instead.
        const settings = join(project, 'project.godot');
        writeFileSync(
          settings,
          `${readFileSync(settings, 'utf8')}\n[editor]\n\nrun/main_run_args="--headless"\n`,
        );
        // The game says what it read twice over: as properties, for the start that a runtime can
        // be asked about, and as a warning, which is what a boot probe's answer carries. Nothing
        // a boot prints reaches the check's entries, since those are warnings and above.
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
          // Where the game's user:// is, as its own engine says, both where it is started and where
          // the running games are listed, since no tool reads a user:// path and a caller checking a
          // save it wrote has to read it there.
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

        // The two a caller can get wrong, refused rather than trimmed: a variable of this
        // server's own would send the game's announcement where nothing looks, and a relative
        // directory names a place only this server's own working directory can find.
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

        // The boot probe takes the same two and spawns its own engine, so it is the branch a
        // start's reproduction never reaches: a caller checking whether a project comes up at all
        // is the one most likely to want it kept away from the saves, since a boot that fails
        // half way through is exactly what leaves files behind.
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
        // What the booted game itself read, off its own warning, rather than the note this server
        // writes from what it was asked for: that note reads the same whether or not the
        // environment ever reached the engine.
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
 * A key sent to the game does not choose from a menu a click has opened. `choose` does.
 *
 * An OptionButton's menu opens as a window of its own, and an injected key is delivered to the
 * game's main window, so it never reaches the menu: the item under the pointer stays where it
 * was, and Enter, which presses the button that owns the menu, closes it without choosing. The
 * key op's description sends a caller to choose for this, and this is what holds the description
 * to what the engine does. A windowed run played through the fake editor, the shape downstream
 * has: a headless engine has no windows and a click there opens nothing, and a host with no
 * display cannot run one and says so. The compatibility renderer, since the window is what this
 * needs and Forward+ on the macOS runner's paravirtual device spends the first twenty seconds
 * compiling pipelines. The scene counts what the button and its menu did and logs their focus
 * and visibility events by frame, which is what separated a menu the click never opened from
 * one that opened and shut on its own. Every assertion about the menu carries that account.
 *
 * It needs the foreground of whatever machine it runs on, which a CI runner gives and a
 * developer's does not: focus belongs to the desktop rather than to this game, so a window
 * opening beside it takes it away. Measured here on 2026-09-22, where an editor for another
 * project started at 17:02:39 and this failed at the focus wait between 17:03 and 17:11 with
 * `window focus_exited` in the log. The failure it produces then is about the machine and not
 * about the input path, which is why the assertion below says so rather than leaving the next
 * reader to debug the click.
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
          // The compatibility renderer, since the window is what this needs and not the
          // renderer: Forward+ on a macOS runner's paravirtual Metal device spent twenty
          // seconds compiling its pipelines before the scene ran, with nothing said but the
          // device's name. What the engine says is kept for the next time it does not announce.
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
      // The scene counts what the button and its menu did, so a menu that reads as closed can
      // be told apart from a click that never pressed the button and from a menu that opened
      // and shut again on its own.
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
      // Printed so the wait above can be sized to what a windowed boot takes on each leg.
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

      // The window has to be the focused one before the menu is opened, and to have been so
      // for a while. The macOS runner focuses it a frame or two after the game announces, and
      // an embedded popup closes when its window's focus moves: a menu opened on the frame
      // before that focus arrived was read as closed, with the log showing focus_entered on the
      // window, focus_exited on the menu and popup_hide on the same frame. Held for thirty
      // frames rather than read once, because the runner's focus also flickers: a window read as
      // focused lost it on frame 3 and got it back on frame 7, and the menu opened on frame 6
      // was closed by the return. A player's window is focused long before they click, so this
      // is the fixture catching up with that, not the click. Through the wait, which walks the
      // call again every frame.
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
      // Printed on a pass too, so a leg where it fails has a working leg's reading beside it.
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
