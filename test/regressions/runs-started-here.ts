import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { processTree } from '../../src/process-children.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { standInEngine, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { sweep } from '../support/sweep.js';

export async function testASilentRunIsStartedHereAndSaysWhy(): Promise<void> {
  const cases = [
    { how: 'by default', silent: undefined as boolean | undefined, spawned: true, playsWindowed: true },
    { how: 'asked for', silent: true, spawned: true, playsWindowed: true },
    { how: 'sound asked for', silent: false, spawned: false, playsWindowed: true },
    { how: 'played headless', silent: undefined, spawned: false, playsWindowed: false },
  ];
  for (const one of cases) {
    let plays = 0;
    let playing = false;
    await withAPlayingEditor(
      ({ adapter }) =>
        (tool) => {
          if (tool === 'play_scene') {
            plays += 1;
            playing = true;
            return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
          }
          if (tool === 'stop_playing') {
            const was = playing;
            playing = false;
            return { ok: true, wasPlaying: was, playing: false };
          }
          if (tool === 'playing_status') {
            return { ok: true, playing, scenePath: '', debugPort: adapter };
          }
          return { ok: true };
        },
      async ({ server, project }) => {
        const response = await server.request(
          'tools/call',
          {
            name: 'editor_run',
            arguments: {
              projectPath: project,
              op: 'start',
              headless: false,
              runtimeWaitMs: 500,
              ...(one.silent === undefined ? {} : { silent: one.silent }),
            },
          },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const answer = parseTextContent(response);
        const said = JSON.stringify(answer);
        if (one.spawned) {
          assert.equal(get(answer, 'through'), 'gdharness', `${one.how}: started here: ${said}`);
          const argv = asArray(get(answer, 'arguments')).map(text);
          assert.deepEqual(
            argv.slice(argv.indexOf('--audio-driver'), argv.indexOf('--audio-driver') + 2),
            ['--audio-driver', 'Dummy'],
            `${one.how}: with the Dummy audio driver: ${said}`,
          );
          assert.match(
            text(get(answer, 'message')),
            /The editor cannot play a game silent, which takes an engine flag, so this one was started here, silent as every run is unless asked otherwise, and silent: false plays it through the editor, with sound\./,
            `${one.how}: and says why: ${said}`,
          );
          assert.equal(plays, 0, `${one.how}: and the editor is not asked to play`);
        } else {
          assert.equal(get(answer, 'through'), 'editor', `${one.how}: played through the editor: ${said}`);
          assert.equal(plays, 1, `${one.how}: the editor is asked to play`);
        }
        await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } });
      },
      { playsWindowed: one.playsWindowed },
    );
  }
}

export async function testAHeadlessRunTheEditorWouldShowIsStartedHere(): Promise<void> {
  for (const one of [
    { how: 'an editor playing with a window', playsWindowed: true, spawned: true },
    { how: 'an editor playing headless', playsWindowed: false, spawned: false },
  ]) {
    let plays = 0;
    let playing = false;
    await withAPlayingEditor(
      ({ adapter }) =>
        (tool) => {
          if (tool === 'play_scene') {
            plays += 1;
            playing = true;
            return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
          }
          if (tool === 'stop_playing') {
            const was = playing;
            playing = false;
            return { ok: true, wasPlaying: was, playing: false };
          }
          if (tool === 'playing_status') {
            return { ok: true, playing, scenePath: '', debugPort: adapter };
          }
          return { ok: true };
        },
      async ({ server, project }) => {
        const answer = parseTextContent(
          await server.request(
            'tools/call',
            {
              name: 'editor_run',
              arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 500 },
            },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        const said = JSON.stringify(answer);
        if (one.spawned) {
          assert.deepEqual(
            [
              get(answer, 'through'),
              asArray(get(answer, 'arguments')).map(text).includes('--headless'),
              plays,
            ],
            ['gdharness', true, 0],
            `${one.how}: started here, headless, and the editor not asked: ${said}`,
          );
          assert.match(
            text(get(answer, 'message')),
            / The editor plays this project's games with a window, so a headless run was started here\. With --headless in the project's editor\/run\/main_run_args, which project_settings sets, the editor plays it headless\. Its debugger is the keeper/,
            `${one.how}: and says why: ${said}`,
          );
        } else {
          assert.deepEqual(
            [get(answer, 'through'), plays],
            ['editor', 1],
            `${one.how}: played by the editor: ${said}`,
          );
        }
        await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } });
      },
      { playsWindowed: one.playsWindowed },
    );
  }
}

export function testAHeadlessGameGivenAFixedRateRacesTheClock(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names nothing usable.');
    }
    console.log('fixed rate regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-fixed-rate-'));
  try {
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Fixed rate"\nrun/main_scene="res://main.tscn"\n',
      'main.tscn':
        '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      'main.gd': [
        'extends Node',
        '',
        'var game_time := 0.0',
        'var lost := 0.0',
        'var began := 0',
        'var last := 0',
        '',
        '',
        'func _ready() -> void:',
        '\tbegan = Time.get_ticks_usec()',
        '\tlast = began',
        '',
        '',
        'func _process(delta: float) -> void:',
        '\tvar now: int = Time.get_ticks_usec()',
        '\tvar cap: float = float(Engine.max_physics_steps_per_frame) / Engine.physics_ticks_per_second',
        '\tlost += maxf(0.0, (now - last) / 1000000.0 - cap)',
        '\tlast = now',
        '\tgame_time += delta',
        '\tif now - began >= 1000000:',
        '\t\tprint("game seconds in one: %.2f, past the cap: %.2f" % [game_time, lost])',
        '\t\tget_tree().quit()',
        '',
      ].join('\n'),
    });
    const gameSeconds = (flags: readonly string[]): { game: number; lost: number } => {
      const ran = spawnSyncHidden(godotPath, ['--headless', '--path', project, ...flags], {
        encoding: 'utf8',
        timeout: 60000,
      });
      const said = /game seconds in one: ([\d.]+), past the cap: ([\d.]+)/.exec(`${ran.stdout}${ran.stderr}`);
      assert.ok(said !== null, `the game said how far it got: ${ran.stdout}${ran.stderr}`);
      return { game: Number(said[1]), lost: Number(said[2]) };
    };
    for (const [flags, what] of [
      [[], 'without the flag the game keeps to the clock'],
      [['--max-fps', '60'], '--max-fps alone keeps it to the clock'],
    ] as const) {
      const { game, lost } = gameSeconds(flags);
      assert.ok(game + lost >= 0.9 && game < 2, `${what}: ${game} game seconds and ${lost} past the cap`);
    }
    for (const flags of [
      ['--fixed-fps', '60'],
      ['--fixed-fps', '60', '--max-fps', '60'],
    ]) {
      const { game } = gameSeconds(flags);
      assert.ok(game > 60, `${flags.join(' ')}: more than a minute of game time in a second, got ${game}`);
    }
  } finally {
    sweep(project);
  }
}

export async function testARunGivenEngineFlagsIsStartedHere(): Promise<void> {
  let plays = 0;
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) => {
        if (tool === 'play_scene') {
          plays += 1;
          return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
        }
        return tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true };
      },
    async ({ server, project }) => {
      const run = async (asked: Record<string, unknown>): Promise<{ answer: unknown; said: string }> => {
        const response = await server.request(
          'tools/call',
          {
            name: 'editor_run',
            arguments: { projectPath: project, op: 'start', headless: false, runtimeWaitMs: 500, ...asked },
          },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const answer = parseTextContent(response) ?? { refused: textOf(response) };
        return { answer, said: JSON.stringify(answer) };
      };

      const flagged = await run({ engineArgs: ['--verbose', '--fixed-fps', '30'] });
      assert.equal(get(flagged.answer, 'through'), 'gdharness', `started here: ${flagged.said}`);
      const argv = asArray(get(flagged.answer, 'arguments')).map(text);
      assert.deepEqual(
        argv.slice(argv.indexOf('--verbose')),
        ['--verbose', '--fixed-fps', '30'],
        `with the flags on its command line: ${flagged.said}`,
      );
      assert.match(
        text(get(flagged.answer, 'message')),
        /The editor cannot be handed arguments for a game it plays, so this one was started here/,
        flagged.said,
      );
      assert.equal(get(flagged.answer, 'argsNote'), undefined, `nothing misplaced to say: ${flagged.said}`);
      assert.equal(
        get(flagged.answer, 'framesNote'),
        undefined,
        `a windowed run waits on its window: ${flagged.said}`,
      );
      await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } });

      const racing = await run({ headless: true, engineArgs: ['--fixed-fps', '60'], runtimeWaitMs: 15000 });
      assert.equal(get(racing.answer, 'started'), true, racing.said);
      assert.equal(
        get(racing.answer, 'framesNote'),
        "--fixed-fps 60 gives every frame 1/60 of a second of game time and stops holding frames to the clock, and a headless game has no window's refresh to wait on, so its game time races ahead: one given --fixed-fps 60 ran about two hours of game time in a second, and an animation or timer is over before the next call reaches it. --max-fps does not hold it back. Start it without --fixed-fps to keep it to the clock, and with --max-fps alone to cap its frames.",
        racing.said,
      );
      await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } });

      const misplaced = await run({ args: ['--verbose', '--level=2'] });
      assert.equal(get(misplaced.answer, 'through'), 'gdharness', misplaced.said);
      assert.deepEqual(
        asArray(get(misplaced.answer, 'arguments')).map(text).slice(-3),
        ['--', '--verbose', '--level=2'],
        `the game's arguments are run as asked: ${misplaced.said}`,
      );
      assert.match(
        text(get(misplaced.answer, 'argsNote')),
        /^--verbose is a flag the engine reads, and args goes to the game after --, where the engine does not read it\. engineArgs hands the engine its own flags/,
        misplaced.said,
      );
      await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } });

      const refused = await run({ engineArgs: ['--script', 'res://main.gd'] });
      assert.match(
        text(get(refused.answer, 'refused')),
        /--script is not one of the engine flags engineArgs takes/,
        refused.said,
      );

      const movies = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-movie-run-'));
      try {
        const trailer = join(movies, 'trailer.avi');
        const filmed = await run({ engineArgs: ['--write-movie', trailer] });
        assert.equal(get(filmed.answer, 'through'), 'gdharness', filmed.said);
        const filmedArgv = asArray(get(filmed.answer, 'arguments')).map(text);
        assert.deepEqual(
          filmedArgv.slice(filmedArgv.indexOf('--write-movie'), filmedArgv.indexOf('--write-movie') + 2),
          ['--write-movie', trailer],
          filmed.said,
        );
        await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } });
        const headlessMovie = await run({ engineArgs: ['--write-movie', trailer], headless: true });
        assert.match(
          text(get(headlessMovie.answer, 'refused')),
          /needs a run that draws, and this one is headless/,
          headlessMovie.said,
        );
        const checkedMovie = await server.request(
          'tools/call',
          {
            name: 'editor_run',
            arguments: { projectPath: project, op: 'check', engineArgs: ['--write-movie', trailer] },
          },
          ENGINE_CALL_TIMEOUT_MS,
        );
        assert.match(
          textOf(checkedMovie) ?? '',
          /needs a run that draws, and this one is headless/,
          textOf(checkedMovie) ?? '',
        );
        const misplacedMovie = await run({ engineArgs: ['--write-movie', join(project, 'trailer.avi')] });
        assert.match(
          text(get(misplacedMovie.answer, 'refused')),
          /is inside the project/,
          misplacedMovie.said,
        );
      } finally {
        sweep(movies);
      }
      const malformed = await run({ engineArgs: '--verbose' });
      assert.match(
        text(get(malformed.answer, 'refused')),
        /takes engineArgs as array, not a string/,
        malformed.said,
      );
      const onAnother = await run({ godot: standInEngine() });
      assert.equal(get(onAnother.answer, 'through'), 'gdharness', onAnother.said);
      assert.match(
        text(get(onAnother.answer, 'message')),
        /The editor plays a game only on its own engine, so a run on another was started here/,
        onAnother.said,
      );
      await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } });
      assert.equal(plays, 0, 'and the editor is never asked to play');
    },
  );
}

export async function testACrashedRunIsNeverClean(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('crashed run regression skipped (Godot not found)');
    return;
  }
  const projectDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-crashed-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-crashed-rt-'));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Crashed"\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(projectDir, 'main.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tfor i in 60:\n\t\tprint("line %d" % i)\n' +
        '\tfor i in 3:\n\t\tprint("again")\n\tprint("about to crash")\n\tboom()\n\n\n' +
        'func boom() -> void:\n\tOS.crash("deliberate")\n',
    );
    writeFileSync(
      join(projectDir, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    const theCrash = (answer: unknown): unknown =>
      asArray(get(answer, 'entries')).find((entry) =>
        /Program crashed with signal \d+/.test(text(get(entry, 'text'))),
      );
    const backtraced = (entry: unknown): boolean =>
      asArray(get(entry, 'detail') ?? []).some((line) => text(line).includes('boom (res://main.gd:14)'));
    await withStdioServer(
      async (call) => {
        const checked: unknown = JSON.parse(
          await call('editor_run', { projectPath: projectDir, op: 'check' }, ENGINE_CALL_TIMEOUT_MS),
        );
        const said = JSON.stringify(checked);
        assert.equal(get(checked, 'booted'), false, said);
        assert.ok(asNumber(get(checked, 'errors')) >= 1, `the crash is counted: ${said}`);
        const checkCrash = theCrash(checked);
        assert.equal(get(checkCrash, 'severity'), 'error', `the crash is an entry, as an error: ${said}`);
        assert.ok(backtraced(checkCrash), `with its GDScript backtrace: ${said}`);
        const printed = asArray(get(checked, 'printed')).map((entry) => [
          text(get(entry, 'text')),
          get(entry, 'times'),
        ]);
        assert.equal(printed.length, 50, said);
        const again = printed.findIndex(([line]) => line === 'again');
        assert.deepEqual(
          printed.slice(again, again + 2),
          [
            ['again', 3],
            ['about to crash', undefined],
          ],
          said,
        );
        const firstShown = text(printed[0]?.[0]);
        assert.match(firstShown, /^line 1\d$/, said);
        const afterTheCheck = await call('editor_output', {});
        assert.match(
          afterTheCheck,
          /^No game is running\. The editor_run check \d+s ago kept no run: its answer held what the game printed, under entries and printed\./,
          afterTheCheck,
        );

        const started: unknown = JSON.parse(
          await call(
            'editor_run',
            { projectPath: projectDir, op: 'start', headless: true, runtimeWaitMs: 0 },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        assert.equal(get(started, 'started'), true, JSON.stringify(started));
        const waited: unknown = JSON.parse(
          await call('editor_run', { op: 'wait', timeoutMs: 60_000 }, ENGINE_CALL_TIMEOUT_MS),
        );
        const read = JSON.stringify(waited);
        // Windows Error Reporting can hold a crashed process for over a minute.
        const heldAfterTheCrash = text(get(waited, 'note')).includes(
          'because the game crashed and printed its crash report',
        );
        if (get(waited, 'running') !== false && !heldAfterTheCrash) {
          const pid = asNumber(get(waited, 'pid'));
          const tree = await processTree();
          const attached =
            tree === undefined
              ? 'a process table the platform would not list'
              : [...tree]
                  .filter(
                    ([, listed]) =>
                      listed.parent === pid || new RegExp(`-p ${String(pid)}\\b`).test(listed.command),
                  )
                  .map(([one, listed]) => `${String(one)} ${listed.command}`)
                  .join('; ') || 'nothing attached';
          assert.fail(`the crashed engine ${String(pid)} still runs, with ${attached}: ${read}`);
        }
        assert.equal(get(waited, 'clean'), false, `a crashed run is not clean: ${read}`);
        assert.ok(asNumber(get(waited, 'errors')) >= 1, read);
        const waitCrash = theCrash(waited);
        assert.equal(get(waitCrash, 'severity'), 'error', read);
        assert.ok(backtraced(waitCrash), read);
        const output: unknown = JSON.parse(await call('editor_output', { severity: 'error' }));
        assert.equal(get(output, 'clean'), false, JSON.stringify(output));
        assert.ok(
          theCrash(output) !== undefined,
          `editor_output names the crash as an error: ${JSON.stringify(output)}`,
        );
        const lines = asArray(
          get(JSON.parse(await call('editor_output', { severity: 'info', limit: 500 })), 'entries'),
        ).filter((entry) => get(entry, 'severity') === 'info');
        const cut = lines.findIndex((entry) => text(get(entry, 'text')) === firstShown);
        assert.ok(cut > 10, JSON.stringify(lines));
        const before = lines
          .slice(0, cut)
          .reduce((sum: number, entry) => sum + asNumber(get(entry, 'times') ?? 1), 0);
        assert.equal(get(checked, 'printedLinesNotShown'), before, said);
        if (heldAfterTheCrash) {
          await call('editor_run', { op: 'stop' }, ENGINE_CALL_TIMEOUT_MS);
        }
      },
      { GODOT_PATH: godotPath, GDHARNESS_RUNTIME_DIR: runtimeDir },
    );
  } finally {
    sweep(projectDir);
    sweep(runtimeDir);
  }
}
