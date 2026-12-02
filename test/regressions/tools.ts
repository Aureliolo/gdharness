import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { dictionary, emptyRecord } from '../../src/dictionary.js';
import { forAnswer, GameLog } from '../../src/game-log.js';
import { HEADLESS_OPERATIONS, HEADLESS_TOOLS } from '../../src/headless-operations.js';
import type { SearchResult } from '../../src/project-scan.js';
import { PROMPT_SPECS } from '../../src/prompts.js';
import { currentRunner, runLine } from '../../src/runner.js';
import { patienceForFrames } from '../../src/server/dispatch.js';
import { longerWaitNote } from '../../src/server/runtime-calls.js';
import { misshapen, outOfBounds, unfitValues } from '../../src/server/validation.js';
import { serverInstructions } from '../../src/server-instructions.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { skillFiles } from '../../src/skill.js';
import { readNonNegativeNumber, readPositiveNumber } from '../../src/tool-args.js';
import {
  argumentsOf,
  buildToolDefinitions,
  callsWithoutProjectPath,
  opTakes,
  projectPathSentence,
  THE_GAME_PICKED_IN_SHORT,
  TOOL_SPECS,
  theGamePicked,
  toolSpec,
} from '../../src/tool-definitions.js';
import {
  argumentShape,
  headlessSection,
  namedType,
  renderToolsMarkdown,
  toolSection,
} from '../../src/tool-reference.js';
import { asArray, asObject, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { contentOf, isFeedbackBlock, isRecord, textOf } from '../support/json-rpc.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { type ArgumentSchema, requiredOf, schemaOf } from '../support/regression/scene-trees.js';
import { type RawRequest, withStdioServer } from '../support/regression/stdio-server.js';
import { listedText } from '../support/regression/tool-list.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/** Whether [param value] has the fields of a project_search answer the cases read. */
function isSearchResult(value: unknown): value is SearchResult {
  return (
    isRecord(value) &&
    Array.isArray(value['results']) &&
    value['results'].every(
      (entry) => typeof get(entry, 'file') === 'string' && Array.isArray(get(entry, 'matches')),
    ) &&
    isRecord(value['summary'])
  );
}

/** A project_search answer from its JSON, or an assertion failure quoting it. */
function searchAnswer(said: string): SearchResult {
  const parsed: unknown = JSON.parse(said);
  assert.ok(isSearchResult(parsed), `project_search answered no search result: ${said}`);
  return parsed;
}

/**
 * Every two hundred and fiftieth answer carries the block asking for the tool that is missing, as
 * a block of its own after the answer, and the suites read answers without it.
 *
 * Nothing measured this end to end, and the block landing on a refusal an editor case anchors on
 * its last sentence failed that case at whichever call the suite had reached.
 */
export async function testEveryTwoHundredAndFiftiethAnswerAsksForWhatIsMissing(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-feedback-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  writeFileSync(join(project, 'a.gd'), 'extends Node\n\nvar hp: int = 3\n');
  const server = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
    },
  });
  try {
    await server.initialize('regression-test');
    const counts: number[] = [];
    let last: JsonRpcMessage | null = null;
    for (let at = 1; at <= 250; at += 1) {
      last = await server.request(
        'tools/call',
        { name: 'script_info', arguments: { projectPath: project, scriptPath: 'a.gd', op: 'structure' } },
        30_000,
      );
      const content = get(last, 'result', 'content');
      counts.push(Array.isArray(content) ? content.length : 0);
    }
    assert.deepEqual([...new Set(counts.slice(0, 249))], [1], 'the first 249 answers are one block each');
    const blocks = contentOf(last) ?? [];
    assert.equal(blocks.length, 2, `the 250th has the ask after it: ${JSON.stringify(blocks)}`);
    const [answerBlock, askBlock] = blocks;
    assert.ok(askBlock !== undefined && isFeedbackBlock(askBlock), JSON.stringify(askBlock));
    assert.ok(
      answerBlock !== undefined && !isFeedbackBlock(answerBlock),
      'and the answer is not taken for it',
    );
    assert.equal(textOf(last), answerBlock.text, 'the suites read the answer without the ask');
    // With no engine every answer is the same refusal, which is answer enough to count.
    assert.match(
      textOf(last) ?? '',
      /^GODOT_PATH is set to .*, which does not exist\./,
      'the refusal it was',
    );
  } finally {
    await server.stop();
    sweep(project);
  }
}

/**
 * The longest wait the tool offers has to be one it can actually wait out.
 *
 * `runtime_wait frames` takes up to 600, which is ten seconds at sixty a second, and every runtime
 * command was given a flat ten seconds: the answer arrived as the call gave up on it, twice in one
 * session of driving a game. A wait is given the time those frames take at a rate no game falls
 * under now, which is a bound on patience rather than a delay: the answer still comes the moment
 * the frames have passed.
 */
export function testTheLongestWaitCanBeWaitedOut(): void {
  const flat = 10_000;
  const one = patienceForFrames(1, flat);
  assert.ok(one >= flat && one < flat * 2, `a wait of one frame is given about the usual patience: ${one}`);
  assert.ok(
    patienceForFrames(600, flat) > 30_000,
    `the longest wait is given longer than the frames take: ${patienceForFrames(600, flat)}`,
  );
  assert.ok(
    patienceForFrames(600, flat) > patienceForFrames(60, flat),
    'and a longer wait is given longer than a shorter one',
  );
}

/**
 * A runtime call that ran out of time is told what would wait longer for it, and only an argument
 * its own op takes. The note offered timeoutMs to every call, and runtime_wait frames refused it on a
 * game that had stopped answering. Rendered for every op of every runtime tool, against its schema.
 */
export function testTheLongerWaitIsOneTheCallTakes(): void {
  const rendered: string[] = [];
  for (const spec of TOOL_SPECS.filter((one) => one.name.startsWith('runtime_'))) {
    for (const op of Object.keys(spec.operations ?? {})) {
      const note = longerWaitNote(spec.name, op, 10_050);
      const takes = argumentsOf(spec, op).includes('timeoutMs');
      rendered.push(`${spec.name} ${op}`);
      assert.equal(
        note === 'timeoutMs waits longer next time.',
        takes,
        `${spec.name} ${op} ${takes ? 'takes' : 'does not take'} timeoutMs, and its note says: ${note}`,
      );
      if (!takes) {
        assert.match(
          note,
          new RegExp(`^${spec.name} ${op} takes no timeoutMs: it was given 10050ms, and `),
          note,
        );
      }
    }
  }
  // The ops this was written for, so a loop that found no runtime tool does not pass for one.
  for (const named of [
    'runtime_wait frames',
    'runtime_wait until',
    'runtime_input click',
    'runtime_inspect tree',
  ]) {
    assert.ok(rendered.includes(named), `${named} was rendered: ${rendered.join(', ')}`);
  }
  assert.match(
    longerWaitNote('runtime_wait', 'frames', 25_000),
    /waited on in fewer frames at a time, and a game inside one long frame, such as a long _ready, answers no call however few frames are asked for\.$/,
  );
  assert.match(
    longerWaitNote('runtime_capture', 'screenshot', 10_000),
    /the wait is GDHARNESS_RUNTIME_TIMEOUT_MS, which is set in the environment the server is started with\.$/,
  );
}

/**
 * The dictionaries every untrusted name is looked up in have nothing behind them.
 *
 * This is the one mechanism every lookup site in index.ts relies on, so it is asserted
 * directly rather than only through whichever of them a fixture can reach. A name
 * belonging to Object.prototype must read as absent, and writing `__proto__` must store a key
 * rather than re-parent the object.
 */
export function testDictionariesHaveNothingBehindThem(): void {
  const table = dictionary({ real: 'yes' });
  const blank = emptyRecord<unknown>();

  assert.equal(table['real'], 'yes', 'a dictionary must still answer for its own keys');

  for (const inherited of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf']) {
    assert.equal(table[inherited], undefined, `${inherited} must not resolve in a filled dictionary`);
    assert.equal(blank[inherited], undefined, `${inherited} must not resolve in an empty one`);
  }

  // Copied key by key out of parsed JSON, which is how such a name arrives in the first place:
  // JSON.parse makes __proto__ an own enumerable property rather than a prototype.
  const hostile = asObject(JSON.parse('{"__proto__": {"injected": true}}'), 'the parsed JSON');
  for (const key of Object.keys(hostile)) {
    blank[key] = hostile[key];
  }

  assert.deepEqual(
    Object.getOwnPropertyDescriptor(blank, '__proto__')?.value,
    { injected: true },
    '__proto__ must land as an ordinary key',
  );
  assert.equal(blank['injected'], undefined, 'writing __proto__ must not re-parent the dictionary');
  assert.equal(Object.getPrototypeOf(blank), null, 'the dictionary must still have no prototype');
}

/**
 * The tool table, the op table and the project_info sections are indexed by names off the wire,
 * so a name belonging to Object.prototype must not resolve. `constructor` is truthy on a plain
 * literal, so an existence check passes and the server dispatches on a function.
 */
export async function testToolAndOpLookupsCannotReachThePrototype(): Promise<void> {
  await withStdioServer(async (call, request) => {
    for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      const unknownTool = await request('tools/call', { name, arguments: {} });
      assert.match(unknownTool.error?.message ?? '', /Unknown tool/, `${name} must not resolve to a tool`);

      const unknownOp = await call('scene_node', { projectPath: '/p', scenePath: 'a.tscn', op: name });
      assert.match(unknownOp, /has no op/, `${name} must not resolve to an op`);
      // The table of ops another tool answers is indexed the same way.
      const elsewhere = await call('runtime_invoke', { op: name });
      assert.match(elsewhere, /^runtime_invoke has no op/, elsewhere);
      assert.doesNotMatch(elsewhere, /is read with/, `${name} is not an op answered elsewhere: ${elsewhere}`);

      // Named as a section rather than merely refused, because every one of these is refused by
      // something: what this asks is that it was turned away for not being a section, with the
      // sections there are listed beside it, rather than reaching the table and finding a function.
      const unknownSection = await call('project_info', { projectPath: process.cwd(), include: [name] });
      assert.match(
        unknownSection,
        /autoloads, classes, input_actions, plugins, export_presets, audio_buses, health, validation/,
        `${name} must not resolve to a section`,
      );
    }
    // The read two downstream sessions reached for after a set, sent where reads live. And an op
    // nothing answers, refused with the valid ops alone.
    for (const asked of ['get', 'property']) {
      assert.match(
        await call('runtime_invoke', { op: asked }),
        new RegExp(
          `^runtime_invoke has no op "${asked}"\\. Valid ops: set, call, result\\. A value is read with runtime_inspect property\\.`,
        ),
      );
    }
    assert.doesNotMatch(await call('runtime_invoke', { op: 'destroy' }), /is read with/);
  });
}

/**
 * An argument of the wrong type is refused rather than quietly dropped.
 *
 * `includeProperties` given the list of properties to include was taken, ignored, and answered as
 * though it had been read, so a caller saw nodes with no properties on them and no reason why. An
 * argument the tool does not name has always been refused. One it names and cannot use is the same
 * mistake wearing the right word.
 */
export async function testArgumentsOfTheWrongTypeAreRefused(): Promise<void> {
  await withStdioServer(async (call) => {
    assert.match(
      await call('runtime_inspect', { op: 'tree', includeProperties: ['text'] }),
      /includeProperties as boolean, not a list/,
      'a boolean given a list should be refused',
    );
    assert.match(
      await call('scene_tree', { projectPath: '/p', scenePath: 'a.tscn', depth: '3' }),
      /depth as integer, not a string/,
      'a number given a string should be refused',
    );

    // The other half, or the two above pass against a server that refuses everything. A key is
    // named or numbered and the schema says both, so neither may be turned away. What an accepted
    // one reaches is the runtime, which is not there, and that sentence is asserted rather than
    // the absence of a refusal: "not the complaint I named" is also what a crash answers.
    for (const keycode of ['Space', 32]) {
      assert.match(
        await call('runtime_input', { op: 'key', keycode }),
        /No game with the runtime addon is running/,
        `${JSON.stringify(keycode)} is a keycode the tool accepts`,
      );
    }
  });
}

/**
 * An editor tool asked with no editor connected says whether one could connect, and how to make it.
 */
export async function testANoEditorRefusalSaysWhetherOneCanConnect(): Promise<void> {
  const projectPath = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-no-editor-'));
  const announced = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-no-editor-runtimes-'));
  try {
    writeFileSync(join(projectPath, 'project.godot'), 'config_version=5\n');
    await withStdioServer(
      async (call) => {
        // A read asked of the editor, since every scene and resource write goes through a headless
        // engine when no editor serves the project.
        const fromTheEditor = { op: 'get', projectPath, setting: 'application/config/name', from: 'editor' };
        const create = await call('project_settings', fromTheEditor);
        assert.match(create, /^Editor not connected/, create);

        // A project never set up has no addon to enable and no editor that could dial in, so the
        // refusal says that and how to install it. Each half of the addon check gets the shape only it
        // refuses, as editor_launch's does, and then the project that has both, which an editor could
        // still connect from.
        const ask = async (): Promise<string> => await call('project_settings', fromTheEditor);
        assert.ok(
          create.startsWith(
            `Editor not connected, and no editor of this project can connect: the gdharness editor addon is not installed in ${projectPath}.`,
          ),
          create,
        );
        // Named as the command to type, since no tool installs it and a caller holding only the tools
        // went looking for one called setup.
        assert.ok(
          create.includes(
            `No gdharness tool installs the addon: run  ${runLine(currentRunner(), SERVER_VERSION, `setup "${projectPath}" --no-connect`)}  in a shell`,
          ),
          create,
        );
        assert.doesNotMatch(create, /Enable the addon under/, create);
        const settings = readFileSync(join(projectPath, 'project.godot'), 'utf8');
        const enabled = `${settings}\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n`;
        writeFileSync(join(projectPath, 'project.godot'), enabled);
        const enabledOnly = await ask();
        assert.match(enabledOnly, /addon is not installed in /, `enabled and not installed: ${enabledOnly}`);
        writeFileSync(join(projectPath, 'project.godot'), settings);
        mkdirSync(join(projectPath, 'addons', 'gdharness_editor'), { recursive: true });
        const installedOnly = await ask();
        assert.match(
          installedOnly,
          /addon is not enabled in /,
          `installed and not enabled: ${installedOnly}`,
        );
        assert.match(
          installedOnly,
          /project_settings enable_plugin with pluginName gdharness_editor enables it/,
          installedOnly,
        );
        writeFileSync(join(projectPath, 'project.godot'), enabled);
        const ready = await ask();
        assert.ok(
          ready.startsWith(
            'Editor not connected: no Godot editor with the gdharness editor addon has reached this server.',
          ),
          `a project an editor could connect from: ${ready}`,
        );
        assert.match(ready, /Open the project in the editor with editor_launch/, ready);
        // The addon is installed and enabled here, so enabling it is no remedy.
        assert.doesNotMatch(ready, /Enable the addon under/, ready);
      },
      { GDHARNESS_RUNTIME_DIR: announced },
    );
  } finally {
    sweep(projectPath);
    sweep(announced);
  }
}

/**
 * A wait given neither nodePath nor says, or a signal wait given neither its node and signal nor a
 * watch, is refused before any game is asked, and until says how to leave nodePath out. A wait that
 * names its node goes on to the game, which judges the property and value.
 */
export async function testAWaitMissingWhatItNeedsIsRefusedWithTheWayOut(): Promise<void> {
  await withStdioServer(async (call) => {
    for (const until of [
      { op: 'until', property: 'hp', value: 1 },
      { op: 'until' },
      { op: 'until', says: '   ' },
    ]) {
      assert.equal(
        await call('runtime_wait', until),
        'runtime_wait until needs nodePath to wait for a property: the property belongs to that node.' +
          'Next:\n- With says instead of property, nodePath can be left out and the whole game is searched',
        JSON.stringify(until),
      );
    }
    for (const named of [
      { op: 'until', nodePath: '/root/Main', property: 'hp' },
      { op: 'until', nodePath: '/root/Main', says: '' },
    ]) {
      assert.doesNotMatch(
        await call('runtime_wait', named),
        /^runtime_wait until needs/,
        JSON.stringify(named),
      );
    }
    for (const signal of [
      { op: 'signal', signal: 'pressed' },
      { op: 'signal', nodePath: '/root/Main' },
    ]) {
      assert.equal(
        await call('runtime_wait', signal),
        'runtime_wait signal needs nodePath and signal, or the watch an earlier runtime_wait watch answered.',
        JSON.stringify(signal),
      );
    }
  });
}

export async function testAnArgumentMeantForAnotherOpIsRefused(): Promise<void> {
  await withStdioServer(async (call) => {
    assert.match(
      await call('runtime_inspect', { op: 'text', includeProperties: true }),
      /runtime_inspect text does not take includeProperties/,
      'an argument named for tree should be refused on text',
    );
    // And the refusal spells out what the op does take, which is what saves the second wrong call.
    assert.match(
      await call('runtime_inspect', { op: 'text', depth: 2 }),
      /text takes: projectPath, pid, nodePath, limit, includeHidden/,
      'and should say what text takes instead',
    );
    // The run tools ask it of three ops that share a schema, where the wrong-op argument is the
    // likelier mistake: only one of them boots a fixed number of frames, only one of them can be
    // told to take a window, and the third takes nothing at all.
    assert.match(
      await call('editor_run', { op: 'check', projectPath: '/p', headless: true }),
      /editor_run check does not take headless/,
      'an argument only a start reads should be refused on check',
    );
    assert.match(
      await call('editor_run', { op: 'start', projectPath: '/p', frames: 3 }),
      /start takes: projectPath, scene, suites, args, engineArgs, headless, visible, silent, executable, godot, savesIn, env, runtimeWaitMs/,
      'and the refusal says what start takes instead',
    );
    assert.match(
      await call('editor_run', { op: 'start', projectPath: '/p', runtimeWaitMs: 30_000 }),
      /Not a Godot project/,
      'while the argument start does read reaches the project check',
    );

    // A create given the additions a modify takes wrote the bare template and answered success, so
    // the script looked complete. Found by a probe driving the tools through a model.
    const additions = [{ type: 'add_signal', name: 'died', params: 'points: int' }];
    assert.match(
      await call('script_edit', {
        op: 'create',
        projectPath: '/p',
        scriptPath: 'a.gd',
        modifications: additions,
      }),
      /script_edit create does not take modifications\. create takes: projectPath, scriptPath, className, extends, content, template\./,
      'additions are refused on create, naming what create takes',
    );
    assert.match(
      await call('script_edit', { op: 'modify', projectPath: '/p', scriptPath: 'a.gd', className: 'Enemy' }),
      /script_edit modify does not take className/,
      'and what only create reads is refused on modify',
    );
    assert.match(
      await call('script_edit', {
        op: 'modify',
        projectPath: '/p',
        scriptPath: 'a.gd',
        modifications: additions,
      }),
      /Not a Godot project/,
      'while modify with its additions reaches the project check',
    );
    // Inside a list of objects too: params sent as a list was written into the script as
    // `signal changed([])`, and a misspelt field was dropped and left a variable untyped.
    const nested = async (modification: Record<string, unknown>): Promise<string> =>
      await call('script_edit', {
        op: 'modify',
        projectPath: '/p',
        scriptPath: 'a.gd',
        modifications: [modification],
      });
    assert.equal(
      await nested({ type: 'add_signal', name: 'changed', params: [] }),
      'script_edit takes modifications[0].params as string, not a list.',
    );
    assert.equal(
      await nested({ type: 'add_variable', name: 'x', vartype: 'int' }),
      'script_edit takes modifications[0] with only the fields type, name, values, params, returnType, body, varType, defaultValue, isExport, exportHint, exportGroup, isOnready, isStatic, position, and vartype is none of them (the nearest is varType).',
    );
    assert.equal(
      await call('scene_animation', {
        op: 'add_track',
        projectPath: '/p',
        scenePath: 'a.tscn',
        playerNodePath: 'Player',
        animationName: 'spin',
        track: {
          type: 'property',
          nodePath: '.',
          property: 'rotation',
          keyframes: [{ time: '1', value: 1 }],
        },
      }),
      'scene_animation takes track.keyframes[0].time as number, not a string.',
    );
    // An object that names its fields and leaves the rest open takes one it does not name. Only a
    // closed one refuses it, and either checks the type of a field it names. No tool has an open
    // one today, so the schema is handed in.
    const open = { type: 'object', properties: { x: { type: 'number' } } };
    assert.deepEqual(misshapen(open, { x: 1, extra: true }, 'point'), []);
    assert.deepEqual(misshapen({ ...open, additionalProperties: false }, { x: 1, extra: true }, 'point'), [
      'point with only the fields x, and extra is none of them',
    ]);
    assert.deepEqual(misshapen(open, { x: 'one' }, 'point'), ['point.x as number, not a string']);

    // A field an object's schema requires is refused when left out or sent as null, before a
    // reader takes its default. Two missing fields are one complaint.
    assert.equal(
      await call('scene_animation', {
        op: 'add_track',
        projectPath: '/p',
        scenePath: 'a.tscn',
        playerNodePath: 'Player',
        animationName: 'spin',
        track: { type: 'property', nodePath: '.', property: 'rotation', keyframes: [{ value: 1 }] },
      }),
      'scene_animation takes track.keyframes[0] with its time, which is missing.',
    );
    const pair = { ...open, required: ['x', 'y'] };
    assert.deepEqual(misshapen(pair, {}, 'point'), ['point with its x, y, which are missing']);
    assert.deepEqual(misshapen(pair, { x: 1, y: null }, 'point'), ['point with its y, which is missing']);
    assert.deepEqual(misshapen(pair, { x: 1, y: 2 }, 'point'), []);
    assert.deepEqual(misshapen({ type: ['object', 'string'], required: ['x'] }, 'red', 'point'), []);
    assert.deepEqual(misshapen({ type: 'object', required: ['x'] }, {}, 'point'), [
      'point with its x, which is missing',
    ]);
    // A missing field that takes one of a few values is named with them, and a track's node is
    // asked for though the editor would aim a track naming none at the player's root.
    assert.equal(
      await call('scene_animation', {
        op: 'add_track',
        projectPath: '/p',
        scenePath: 'a.tscn',
        playerNodePath: 'Player',
        animationName: 'spin',
        track: { property: 'rotation', keyframes: [{ time: 0, value: 1 }] },
      }),
      'scene_animation takes track with its type (one of property, method, position_3d, rotation_3d, scale_3d, blend_shape, bezier, audio, animation), nodePath, which are missing.',
    );
    assert.equal(
      await call('project_settings', {
        op: 'add_input_action',
        projectPath: '/p',
        actionName: 'jump',
        events: [{ keycode: 'Space' }],
      }),
      'project_settings takes events[0] with its type (one of key, mouse_button, joypad_button, joypad_motion), which is missing.',
    );
    // An argument the call's op does not take is not asked for its missing fields, nor is one
    // beside an op the tool lacks: the caller who added them would be told that next.
    assert.equal(
      await call('project_settings', { op: 'get', projectPath: '/p', setting: 'a/b', events: [{}] }),
      'project_settings get does not take events. get takes: projectPath, setting, from, prefix.',
    );
    assert.match(
      await call('scene_animation', {
        op: 'read',
        projectPath: '/p',
        scenePath: 'a.tscn',
        playerNodePath: 'Player',
        animationName: 'spin',
        track: {},
      }),
      /^scene_animation read does not take track\. /,
    );
    assert.match(
      await call('project_settings', { op: 'nope', projectPath: '/p', events: [{}] }),
      /^project_settings has no op "nope"\. /,
    );
    assert.deepEqual(misshapen(pair, { x: 'one' }, 'point', false), ['point.x as number, not a string']);
    assert.deepEqual(misshapen({ type: 'array', items: pair }, [{}], 'points', false), []);
    // An infinity is refused as no number, so its range has nothing to add.
    assert.deepEqual(
      [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, Number.NaN, -1].map((held) =>
        outOfBounds({ type: 'number', exclusiveMinimum: 0, maximum: 120 }, held, 'seconds'),
      ),
      [[], [], [], ['seconds above 0, not -1']],
    );
    // A schema that names no number type refuses no infinity, so its range still has to.
    assert.deepEqual(
      [
        outOfBounds({ maximum: 120 }, Number.POSITIVE_INFINITY, 'seconds'),
        outOfBounds({ minimum: 0 }, Number.NEGATIVE_INFINITY, 'seconds'),
        outOfBounds({ type: ['number', 'null'], maximum: 120 }, Number.POSITIVE_INFINITY, 'seconds'),
        outOfBounds({ type: 'integer', maximum: 120 }, Number.POSITIVE_INFINITY, 'seconds'),
      ],
      [
        ['seconds of 120 or less, not Infinity'],
        ['seconds of 0 or more, not -Infinity'],
        ['seconds of 120 or less, not Infinity'],
        [],
      ],
    );

    // A list is held to the number of items its schema allows, at any depth. Only a pair is in a
    // tool's schema today, so the other three shapes are handed in.
    const numbers = { type: 'array', items: { type: 'number', minimum: 0 } };
    assert.deepEqual(outOfBounds({ ...numbers, minItems: 2 }, [1], 'list'), [
      'list with 2 items or more, not 1',
    ]);
    assert.deepEqual(outOfBounds({ ...numbers, maxItems: 2 }, [1, 2, 3], 'list'), [
      'list with 2 items or fewer, not 3',
    ]);
    assert.deepEqual(outOfBounds({ ...numbers, minItems: 2, maxItems: 3 }, [], 'list'), [
      'list with 2 to 3 items, not 0',
    ]);
    assert.deepEqual(outOfBounds({ ...numbers, minItems: 2, maxItems: 3 }, [1, 2, 3], 'list'), []);
    assert.deepEqual(
      [
        outOfBounds({ ...numbers, minItems: 1 }, [], 'list'),
        outOfBounds({ ...numbers, maxItems: 1 }, [1, 2], 'list'),
        outOfBounds({ ...numbers, minItems: 1, maxItems: 1 }, [1, 2], 'list'),
      ],
      [
        ['list with 1 item or more, not 0'],
        ['list with 1 item or fewer, not 2'],
        ['list with 1 item, not 2'],
      ],
    );
    // A range on an element or a field is read as one on an argument is.
    assert.deepEqual(outOfBounds(numbers, [1, -1], 'list'), ['list[1] of 0 or more, not -1']);
    assert.deepEqual(
      outOfBounds(
        { type: 'object', properties: { x: { type: 'number', maximum: 4 } } },
        { x: 5, y: 9 },
        'point',
      ),
      ['point.x of 4 or less, not 5'],
    );

    // project_info has no ops, and its preset and detail are read by one section of include. Sent
    // without it they were dropped and the answer had no validation in it to say so.
    assert.match(
      await call('project_info', { projectPath: '/p', preset: 'Windows' }),
      /^preset is read only by the validation section, which this call does not include: add "validation" to include, or leave it out\./,
      'a preset is refused without the section that reads it',
    );
    assert.match(
      await call('project_info', {
        projectPath: '/p',
        include: ['health'],
        preset: 'Windows',
        detail: 'full',
      }),
      /^preset and detail are read only by the validation section, .* or leave them out\./,
      'and so are both, beside another section',
    );
    assert.match(
      await call('project_info', {
        projectPath: '/p',
        include: ['validation'],
        preset: 'Windows',
        detail: 'full',
      }),
      /Not a Godot project/,
      'while with validation included they reach the project check',
    );
    assert.match(
      await call('project_info', { projectPath: '/p', include: ['autoloads'], addonClasses: ['kit'] }),
      /^addonClasses is read only by the classes section, which this call does not include: add "classes" to include, or leave it out\./,
      'addonClasses is refused without the section that reads it',
    );
    assert.match(
      await call('project_info', { projectPath: '/p', include: ['classes'], addonClasses: ['kit'] }),
      /Not a Godot project/,
      'while with classes included it reaches the project check',
    );

    // The editor's console is read off disk on every call, so there is no mark to be since and no
    // process to ask for processor time. Both would have been accepted and ignored.
    assert.match(
      await call('editor_output', { op: 'editor', sinceLastCall: true }),
      /editor_output editor does not take sinceLastCall/,
      'a mark the editor console cannot keep is refused rather than ignored',
    );
    assert.match(
      await call('editor_output', { op: 'editor', cpu: true }),
      /editor takes: projectPath, severity, contains, limit, before/,
      'and the refusal says what the editor op does take',
    );
    assert.match(
      await call('editor_output', { op: 'run', before: 3 }),
      /editor_output run does not take before/,
      'and the grouping argument is refused on the run the other way round',
    );

    // One rule across the editor_* family, and it is not "all or none": an op takes projectPath
    // where it is being told which project, and does not where it is about the editor already in
    // hand. Getting that boundary wrong cost a downstream session two calls, one in each
    // direction, so the boundary itself is asserted rather than left to whoever edits next. A stop
    // and a wait take it and check it against the run, because a call copied from the start
    // carries it. That they do is held where a run is going.
    for (const [tool, op] of [['editor_launch', 'restart']]) {
      assert.match(
        await call(String(tool), { op, projectPath: '/p' }),
        new RegExp(`${tool} ${op} does not take projectPath`),
        `${tool} ${op} is about what is already connected, so it should refuse being told the project`,
      );
    }
    for (const [tool, op] of [
      ['editor_run', 'start'],
      ['editor_run', 'check'],
      ['editor_launch', 'open'],
    ]) {
      assert.match(
        await call(String(tool), { op }),
        new RegExp(`${tool} ${op} needs projectPath`),
        `${tool} ${op} is being told which project, so it should ask for one`,
      );
    }
    // Sent but empty is told apart from not sent, since "needs actionName" to a caller who sent
    // one reads as a field the server never saw.
    assert.equal(
      await call('project_settings', {
        op: 'add_input_action',
        projectPath: '/p',
        actionName: ' ',
        events: [],
      }),
      'project_settings add_input_action needs actionName, which was given empty.',
    );
    assert.equal(
      await call('project_settings', { op: 'add_input_action', actionName: '' }),
      'project_settings add_input_action needs projectPath; actionName, which was given empty; events.',
    );
    for (const call_ of [
      { op: 'until', says: 'Start' },
      { op: 'until', nodePath: '/root/Main', property: 'target', value: null },
      { op: 'until', nodePath: '/root/Main', property: 'label', value: '' },
      { op: 'signal', watch: 1 },
    ]) {
      assert.match(
        await call('runtime_wait', call_),
        /No game with the runtime addon is running/,
        `${JSON.stringify(call_)} gives one whole set`,
      );
    }

    // The other half, or this passes against a server that refuses every op-specific argument.
    // Accepted means reaching the runtime and finding nothing there, which is one sentence. The
    // absence of "does not take" is every sentence in the program except one.
    for (const call_ of [
      { op: 'text', limit: 3 },
      { op: 'find', className: 'Label', limit: 3 },
      { op: 'tree', depth: 2, includeProperties: true },
    ]) {
      assert.match(
        await call('runtime_inspect', call_),
        /No game with the runtime addon is running/,
        `${JSON.stringify(call_)} is a call the op understands`,
      );
    }

    // A number outside the range its schema declares is refused before anything reads it, since
    // the readers take a number they cannot use as absent and apply the default. Each bound once,
    // and the edge of each range accepted, which is the half a refusal of everything also passes.
    const outside: [string, Record<string, unknown>, string][] = [
      ['runtime_inspect', { op: 'tree', depth: -1 }, 'depth of 0 or more, not -1'],
      ['runtime_inspect', { op: 'tree', depth: 1.5 }, 'depth as integer, not 1.5'],
      ['runtime_inspect', { op: 'find', className: 'Label', limit: 0 }, 'limit from 1 to 5000, not 0'],
      ['runtime_inspect', { op: 'text', limit: 5001 }, 'limit from 1 to 5000, not 5001'],
      ['runtime_wait', { op: 'frames', frames: 601 }, 'frames from 1 to 600, not 601'],
      ['runtime_input', { op: 'action', action: 'jump', strength: 1.5 }, 'strength from 0 to 1, not 1.5'],
      // Read as absent, a depth of 0 walked every level and a limit of -1 answered every line.
      ['project_dependencies', { resourcePath: 'res://a.gd', depth: 0 }, 'depth of 1 or more, not 0'],
      ['project_search', { query: 'extends', maxResults: -1 }, 'maxResults of 1 or more, not -1'],
      ['scene_tree', { scenePath: 'a.tscn', depth: -1 }, 'depth of 0 or more, not -1'],
      ['scene_tree', { scenePath: 'a.tscn', depth: 1.5 }, 'depth as integer, not 1.5'],
      // A wait of no seconds reached the game, whose own check holds only the upper bound.
      ['runtime_wait', { op: 'seconds', seconds: 0 }, 'seconds above 0, not 0'],
      ['runtime_wait', { op: 'seconds', seconds: -5 }, 'seconds above 0, not -5'],
      ['runtime_wait', { op: 'seconds', seconds: 200 }, 'seconds of 120 or less, not 200'],
      // A point of three numbers was taken and its third dropped.
      ['runtime_input', { op: 'mouse_drag', via: [[1, 2, 3]] }, 'via[0] with 2 items, not 3'],
      ['runtime_input', { op: 'mouse_drag', via: [[1, 2], [1]] }, 'via[1] with 2 items, not 1'],
    ];
    for (const [tool, args, said] of outside) {
      const answer = await call(tool, args);
      assert.ok(answer.includes(`${tool} takes ${said}.`), `${tool} ${JSON.stringify(args)}: ${answer}`);
    }
    for (const [tool, args] of [
      ['runtime_inspect', { op: 'tree', depth: 0 }],
      ['runtime_inspect', { op: 'text', limit: 5000 }],
      ['runtime_wait', { op: 'frames', frames: 600 }],
      ['runtime_input', { op: 'action', action: 'jump', strength: 0 }],
      ['runtime_wait', { op: 'seconds', seconds: 0.001 }],
      ['runtime_input', { op: 'mouse_drag', x: 1, y: 1, toX: 9, toY: 9, frames: 2, via: [[1, 2]] }],
    ] as const) {
      const answer = await call(tool, args);
      assert.match(
        answer,
        /No game with the runtime addon is running/,
        `${tool} ${JSON.stringify(args)} is inside its range: ${answer}`,
      );
    }
  });
}

/**
 * Every op an argument claims is an op its tool has.
 *
 * A typo here is the refusal firing on a call that was right, which is worse than the silence it
 * replaced, and nothing else would catch it: a name nothing matches simply never passes.
 */
export function testEveryArgumentNamesOpsItsToolHas(): void {
  for (const spec of TOOL_SPECS) {
    const ops = new Set(Object.keys(spec.operations ?? {}));
    assertTheOpsItsArgumentsNameAreItsOwn(spec, ops);
    for (const op of ops) {
      for (const needed of spec.operations?.[op]?.requires ?? []) {
        assert.ok(opTakes(spec, op, needed), `${spec.name} ${op} requires ${needed} and does not take it`);
      }
    }
  }
}

/** Holds each op that an argument of [spec] names to be an op [spec] has. */
function assertTheOpsItsArgumentsNameAreItsOwn(
  spec: (typeof TOOL_SPECS)[number],
  ops: ReadonlySet<string>,
): void {
  for (const [name, schema] of Object.entries(spec.parameters)) {
    const named = schema.ops;
    if (named === undefined) {
      continue;
    }
    assert.ok(ops.size > 0, `${spec.name} has no ops, so ${name} cannot name any`);
    assert.ok(named.length > 0, `${spec.name}.${name} names an empty list of ops`);
    for (const op of named) {
      assert.ok(ops.has(op), `${spec.name}.${name} names op ${op}, which ${spec.name} has not`);
    }
  }
}

/** The keys of an argument's schema that hold no rule for its value, or one read with the op. */
const NOT_A_VALUE_RULE: ReadonlySet<string> = new Set(['description', 'ops', 'blank']);

/** The values a wrong type is picked from: the first that is none of the kinds a schema names. */
const OF_EVERY_KIND: readonly [string, unknown][] = [
  ['string', 'a'],
  ['number', 7.5],
  ['boolean', true],
  ['array', []],
  ['object', {}],
];

/** A value [param schema] takes: the first it lists, its least number, its fewest items. */
function aValueFor(schema: ArgumentSchema): unknown {
  const listed = schema['enum'];
  if (Array.isArray(listed)) {
    return listed[0];
  }
  const declared = schema['type'];
  switch (Array.isArray(declared) ? declared[0] : declared) {
    case 'number':
    case 'integer':
      return leastNumber(schema);
    case 'boolean':
      return true;
    case 'array':
      return fittingList(schema, Math.max(1, Number(schema['minItems'] ?? 0)));
    case 'object':
      return Object.fromEntries(
        requiredOf(schema).map((field) => [
          field,
          aValueFor(schemaOf(schemaOf(schema['properties'])[field])),
        ]),
      );
    default:
      return 'a';
  }
}

function leastNumber(schema: ArgumentSchema): number {
  if (typeof schema['exclusiveMinimum'] === 'number') {
    return schema['exclusiveMinimum'] + 1;
  }
  if (typeof schema['minimum'] === 'number') {
    return schema['minimum'];
  }
  return typeof schema['maximum'] === 'number' ? Math.min(0, schema['maximum']) : 0;
}

function fittingList(schema: ArgumentSchema, length: number): unknown[] {
  return Array.from({ length }, () => aValueFor(schemaOf(schema['items'])));
}

/**
 * For each rule [param schema] holds, at any depth, a value that breaks that rule alone, with the
 * rule's keyword. A keyword with no entry here is one the argument check does not read.
 */
function breaking(schema: ArgumentSchema, at: string): [string, unknown][] {
  return Object.keys(schema)
    .filter((keyword) => !NOT_A_VALUE_RULE.has(keyword))
    .flatMap((keyword) =>
      breakingOne(schema, keyword, at).map((value): [string, unknown] => [keyword, value]),
    );
}

function breakingOne(schema: ArgumentSchema, keyword: string, at: string): unknown[] {
  const held = schema[keyword];
  switch (keyword) {
    case 'type': {
      const wanted = new Set<unknown>(Array.isArray(held) ? held : [held]);
      const numeric = wanted.has('number') || wanted.has('integer');
      const other = OF_EVERY_KIND.find(([kind]) => !(wanted.has(kind) || (kind === 'number' && numeric)));
      assert.ok(other !== undefined, `${at} takes every kind of value`);
      return [other[1]];
    }
    case 'enum':
      assert.ok(
        Array.isArray(held) && held.every((one) => typeof one === 'string'),
        `${at} lists values that are no strings, which the check does not read`,
      );
      return ['listed nowhere'];
    case 'minimum':
      return [Number(held) - 1];
    case 'maximum':
      return [Number(held) + 1];
    case 'exclusiveMinimum':
      return [Number(held)];
    case 'minItems':
      return Number(held) > 0 ? [fittingList(schema, Number(held) - 1)] : [];
    case 'maxItems':
      return [fittingList(schema, Number(held) + 1)];
    case 'required':
      // Left out, as a call's JSON can carry it, and not given as undefined.
      return requiredOf(schema).map((field) =>
        Object.fromEntries(Object.entries(schemaOf(aValueFor(schema))).filter(([name]) => name !== field)),
      );
    case 'additionalProperties':
      assert.equal(
        typeof held,
        'boolean',
        `${at} holds a schema for its other fields, which the check does not read`,
      );
      return held === false ? [{ ...schemaOf(aValueFor(schema)), 'named nowhere': 1 }] : [];
    case 'items':
      return breaking(schemaOf(held), `${at}[]`).map(([, value]) => [
        value,
        ...fittingList(schema, Math.max(0, Number(schema['minItems'] ?? 0) - 1)),
      ]);
    case 'properties':
      return Object.entries(schemaOf(held)).flatMap(([field, inner]) =>
        breaking(schemaOf(inner), `${at}.${field}`).map(([, value]) => ({
          ...schemaOf(aValueFor(schema)),
          [field]: value,
        })),
      );
    default:
      return assert.fail(
        `${at} holds ${keyword}, which the argument check does not read: add the reader and its case here`,
      );
  }
}

/**
 * Every rule a tool's schema holds for an argument's value is one the argument check reads.
 *
 * A client is shown the schema, so a rule in it that nothing reads is a promise to refuse that is
 * not kept: a wait of 0 seconds passed, and a point of three numbers lost its third. Each rule is
 * broken alone, in a value that otherwise fits, and has to be refused once.
 */
export function testEveryRuleOfAnArgumentsSchemaIsChecked(): void {
  let broken = 0;
  for (const spec of TOOL_SPECS) {
    for (const [name, schema] of Object.entries(spec.parameters)) {
      const at = `${spec.name}.${name}`;
      // The call names an op that takes the argument, since one that does not is not held to the
      // fields its values lack.
      const op = Object.keys(spec.operations ?? {}).find((held) => opTakes(spec, held, name));
      const beside = name === 'op' || op === undefined ? {} : { op };
      assert.deepEqual(
        unfitValues(spec, { ...beside, [name]: aValueFor(schema) }),
        [],
        `${at} refuses a value its schema takes`,
      );
      for (const [keyword, value] of breaking(schema, at)) {
        const said = unfitValues(spec, { ...beside, [name]: value });
        assert.equal(
          said.length,
          1,
          `${at}: ${JSON.stringify(value)} breaks ${keyword} alone: ${JSON.stringify(said)}`,
        );
        broken += 1;
      }
    }
  }
  assert.ok(broken > 400, `${broken} rules were broken, of the hundreds the schemas hold`);
}

/** The arguments with a sentence opening by naming the ops that read them, as the table stands. */
const READ_IN_WORDS = 24;

export function testAnArgumentScopedInWordsIsScopedInItsSchema(): void {
  let read = 0;
  for (const spec of TOOL_SPECS) {
    const ops = Object.keys(spec.operations ?? {});
    if (ops.length < 2) {
      continue;
    }
    read += assertArgumentsScopedInWordsAreScoped(spec, ops);
  }
  assert.equal(read, READ_IN_WORDS, 'the arguments with a sentence opening by naming their ops');
}

/** The most characters the whole tool list may take, and one tool of it. */
const MOST_LIST_CHARACTERS = 80_000;

const MOST_TOOL_CHARACTERS = 6_500;

/**
 * The tool list a client is sent stays small. A client carries the whole list in every request, so
 * its size is paid on every call of every session. What only a later call needs goes in `answer`.
 */
export function testTheToolListStaysSmall(): void {
  const sizes = buildToolDefinitions().map((tool) => ({
    name: tool.name,
    size: JSON.stringify(tool).length,
  }));
  const total = sizes.reduce((sum, { size }) => sum + size, 0);
  assert.ok(
    total <= MOST_LIST_CHARACTERS,
    `the tool list is ${total} characters, past ${MOST_LIST_CHARACTERS}`,
  );
  const large = sizes
    .filter(({ size }) => size > MOST_TOOL_CHARACTERS)
    .map(({ name, size }) => `${name} ${size}`);
  assert.deepEqual(large, [], `tools past ${MOST_TOOL_CHARACTERS} characters`);
}

/**
 * Sentences of the tool text that once said something the code does not do, held against the code.
 */
export function testTheToolTextSaysWhatTheCodeDoes(): void {
  // add_autoload refuses enabled: false, so the argument says so rather than offering it.
  assert.match(listedText('project_settings', 'enabled'), /add_autoload refuses false/);

  // printed matches ignoring case, and is not limited to the ordinary lines.
  const printed = listedText('project_test', 'printed');
  assert.match(printed, /ignoring case/);
  assert.doesNotMatch(printed, /ordinary/, 'printed matches error and warning lines too');

  // scene_create has no read, so it has no readBy to name.
  assert.equal(toolSpec('scene_create')?.operations?.['read'], undefined, 'scene_create has no read op');
  assert.doesNotMatch(listedText('scene_create'), /readBy/);

  // A TileSet source takes a texture, never a .tres resource.
  const tileSet = toolSpec('resource_edit')?.parameters['sources'];
  const texture = text(get(tileSet, 'items', 'properties', 'texture', 'description'));
  assert.match(texture, /A texture file/, `the source's texture is a texture: ${texture}`);
  assert.doesNotMatch(texture, /\.tres/);

  // A scene that prints and quits is waited for with the op made for it.
  assert.ok(toolSpec('editor_run')?.operations?.['wait'], 'editor_run has a wait op');
  assert.match(listedText('editor_run'), /is start, then wait\./);

  // Which runs the server starts: silent names every argument that makes it, each one editor_run
  // takes, and debug_objects names the answer that says so rather than a partial list of its own.
  const silent = listedText('editor_run', 'silent');
  for (const spawning of ['args', 'engineArgs', 'env', 'savesIn', 'godot', 'executable']) {
    assert.ok(silent.includes(spawning), `silent names ${spawning}: ${silent}`);
    assert.ok(toolSpec('editor_run')?.parameters[spawning], `and editor_run takes ${spawning}`);
  }
  assert.match(silent, /cannot reach an executable/, 'an exported build has no debugger to reach');
  assert.match(listedText('debug_objects'), /whose editor_run start answered through gdharness\./);
  assert.match(
    toolSpec('editor_run')?.answer ?? '',
    /start answers through, gdharness for a game this server started/,
  );

  // The tool names are an area and what it works on, scene_node and editor_status among them.
  for (const [where, page] of [
    ['the reference', renderToolsMarkdown()],
    ['the skill', skillFiles('0.0.0').get('SKILL.md') ?? ''],
  ] as const) {
    assert.doesNotMatch(page, /domain_verb/, `${where} names no domain_verb`);
    assert.match(
      page,
      /each named for its area\s+and\s+what it works on/,
      `${where} says how tools are named`,
    );
  }
}

/**
 * What a first call of an op needs, in the tool list a client is sent, where it is read before the
 * call rather than in a refusal after it.
 */
export function testTheFirstCallRulesAreInTheToolList(): void {
  const operations = (tool: string): string => {
    const described = listedText(tool);
    return described.slice(described.indexOf('Operations:'));
  };
  assert.match(
    operations('scene_node'),
    /add[^:;]*: a node of class nodeType, or an instance of the scene at instancePath/,
  );
  assert.match(
    operations('runtime_input'),
    /choose[^:]*: take an item out of a menu, by its words in text or its place in index/,
  );
  assert.match(
    operations('runtime_wait'),
    /signal \(needs nodePath and signal, or watch\): wait for the signal and answer with what it carried/,
  );
  assert.match(
    operations('runtime_wait'),
    /until[^:]*: wait for property to read as value, or for the words in says/,
  );
  assert.match(
    listedText('runtime_inspect', 'timeoutMs'),
    /requestId, which runtime_invoke op result collects/,
  );
  assert.match(listedText('scene_animation', 'track'), /add_track: the track to add/);
  const track = toolSpec('scene_animation')?.parameters['track'];
  assert.match(text(get(track, 'properties', 'type', 'description')), /add_track: property or method/);
  assert.match(
    listedText('project_export', 'outputPath'),
    /add_preset, set_preset: the path the preset stores/,
  );
  for (const debug of ['debug_objects', 'debug_control']) {
    const listed = `${listedText(debug)} ${JSON.stringify(buildToolDefinitions().find((entry) => entry.name === debug))}`;
    assert.match(listed, /this server started/, `${debug} says which games it reaches`);
  }
}

/**
 * An object slot is emptied by the text null. The server refuses a JSON null as a missing value, so
 * the tool list names the text the game reads as no object.
 */
export function testAnObjectSlotIsEmptiedByTheTextNull(): void {
  const value = listedText('runtime_invoke', 'value');
  assert.match(value, /An object property takes a path to one the game holds, or the text null to empty it/);
}

/**
 * What editor_launch and editor_run do to the work around them, said where the call is chosen, and
 * where each answer field is explained, said once at connect.
 */
export function testTheLaunchAndRunWarningsAreInTheToolList(): void {
  const launch = listedText('editor_launch');
  assert.match(
    launch,
    /open and close save project\.godot, which drops a key set on purpose to its default value\./,
  );
  assert.match(launch, /A restart of an editor this server opened is a quit and then a launch\./);
  assert.match(launch, /Ending this server between them, as a reconnect does, leaves no editor\./);
  assert.match(launch, /rebind: end the connected editor's debug sessions/);
  assert.match(launch, /close and restart save the open scenes\./);
  assert.match(
    listedText('editor_run'),
    /A start ends the run of its project and user:\/\/ folder, and goes beside any other\./,
  );
  assert.match(
    serverInstructions(),
    /The gdharness skill's tool reference and the site say what each answer field means\./,
  );
}

/**
 * What a call does beyond its named target, and the forms a caller cannot guess, said in the tool
 * list a client is sent, by tool and argument (none for the description, which holds the op lines).
 */
const SAID_BEFORE_THE_CALL: readonly (readonly [string, string | undefined, RegExp])[] = [
  ['editor_rescan', undefined, /A scan rewrites the class list in \.godot, writes missing \.uid files/],
  ['editor_rescan', 'reloadScript', /One with unsaved edits in a script tab is reloaded from the file/],
  ['script_edit', undefined, /ok false after a write leaves the files changed\./],
  [
    'script_edit',
    undefined,
    /create writes a \.uid and puts its class_name in the class list, and an open editor then scans/,
  ],
  ['script_edit', undefined, /A rename's lists past 300 lines go to a file under \.godot\./],
  ['resource_edit', undefined, /A modify drops the lines read lists under notLoaded\./],
  [
    'resource_edit',
    undefined,
    /move with no editor writes \.uid and \.import files, and leaves paths in \.scn and \.res/,
  ],
  ['resource_edit', 'unset', /An editor's next save writes an unset shader parameter back\./],
  ['resource_edit', 'controlType', /A name that is no class is set as a variation\./],
  ['resource_edit', 'item', /with its base_type when it is a variation\./],
  [
    'scene_node',
    undefined,
    /A rename or a reparent rewrites the paths naming the node, here and in the scenes/,
  ],
  ['scene_node', undefined, /A delete rewrites none\./],
  ['scene_node', 'properties', /\{"_type": "Vector2", "x": 1, "y": 2\}/],
  ['scene_node', 'properties', /\{"_type": "Dictionary", "entries": \[\[key, value\]\]\}/],
  ['scene_node', 'properties', /an enum takes its name/],
  ['scene_node', 'properties', /A "metadata\/" key adds metadata, and null takes it off\./],
  ['scene_node', 'properties', /2\^53 or more is \{"_type": "int", "value": "9007199254740993"\}/],
  ['scene_node', 'properties', /"sources\/0\/0:0\/0\/probability" writes inside a built-in resource\./],
  ['scene_animation', undefined, /create[^:]*: a new animation, and its library when the player lacks it/],
  [
    'scene_animation',
    undefined,
    /add_state[^:]*: a state playing an animation, written even when the player lacks it/,
  ],
  [
    'scene_animation',
    undefined,
    /remove_track[^:]*: every matching track, or some of its keys, and a track left with no key goes/,
  ],
  [
    'scene_animation',
    undefined,
    /remove[^:_]*: an animation, clearing the player's autoplay when it named it/,
  ],
  ['scene_animation', 'fromState', /One from Start sets the first state\./],
  ['scene_animation', undefined, /Headless, it updates \.godot's class list and starts autoloads\./],
  ['scene_tree', undefined, /Headless, it updates \.godot's class list and starts autoloads\./],
  ['project_info', undefined, /Headless, it updates \.godot's class list/],
  ['project_dependencies', undefined, /Headless, it updates \.godot's class list/],
  ['editor_classes', undefined, /Headless, it updates \.godot's class list/],
  ['script_diagnostics', undefined, /Headless, it updates \.godot's class list/],
  ['scene_create', undefined, /Headless, it updates \.godot's class list/],
  ['scene_node', undefined, /Headless, it updates \.godot's class list/],
  ['scene_signal', undefined, /Headless, it updates \.godot's class list/],
  ['resource_edit', undefined, /Headless, it updates \.godot's class list/],
  ['scene_create', undefined, /create makes any missing folder of the path\./],
  ['scene_signal', undefined, /A missing method is refused with binds or unbinds\./],
  ['scene_signal', undefined, /A write puts back each connection the engine dropped on load/],
  ['project_settings', 'parentBusIndex', /every later bus moves one along\./],
  [
    'project_settings',
    'newBusName',
    /every scene and resource line giving a node the old bus is rewritten\./,
  ],
  [
    'project_settings',
    undefined,
    /remove_audio_bus[^:]*: remove a bus, sending what sent to it on to where it sent/,
  ],
  [
    'project_settings',
    'value',
    /Infinity is \{"_type": "float", "value": "inf"\}, and "" writes an empty string\./,
  ],
  ['project_settings', 'enabled', /whether the effect is on, a kept one too\./],
  ['project_export', 'exportFilter', /leave out a file named only in a string or by class_name\./],
  ['project_export', undefined, /Removing the runnable preset makes the next of its platform runnable\./],
  [
    'project_import',
    undefined,
    /reimport and set_options import every file that is behind, not only resourcePath\./,
  ],
  ['project_import', undefined, /An open editor scans the project first\./],
  ['project_import', 'options', /\{"opentype_features": \{"liga": 0\}\}/],
  ['project_test', undefined, /It first updates \.godot's class list and imports what is behind\./],
  [
    'project_test',
    undefined,
    /The run's user:\/\/ is its own and is deleted after, but on macOS it is the player's\./,
  ],
  ['project_test', undefined, /A suite needing a window shows one on Linux and macOS\./],
  ['editor_run', undefined, /start and check first import what changed on disk since its import\./],
  ['editor_run', 'visible', /with --disable-vsync and --max-fps 60\./],
  ['editor_run', 'scene', /A script is no scene: put it on a scene's root\./],
  ['editor_run', 'engineArgs', /--fixed-fps lets a headless game run faster than the clock\./],
  ['editor_run', 'suites', /Needs gdUnit4 and this release's tests addon in the project\./],
  ['editor_launch', undefined, /close and restart save the open scenes\./],
  [
    'editor_launch',
    undefined,
    /close stops the process of an editor this server opened that has not connected yet\./,
  ],
  ['editor_launch', undefined, /A game a visible editor plays opens a window\./],
  ['runtime_input', undefined, /A control hidden in a ScrollContainer is scrolled to first\./],
  ['runtime_input', undefined, /After a lone wheel press, every click lands on the control that took it\./],
  [
    'runtime_input',
    'action',
    /A button whose Shortcut holds it is pressed too\. ui_cancel does not close an AcceptDialog\./,
  ],
  ['runtime_input', 'replace', /with text "" empties it/],
  ['runtime_input', 'button', /wheel_down or a button number/],
  [
    'runtime_inspect',
    'property',
    /calls an engine method marked as only reading, with literal arguments, 'get_theme_constant\("separation"\)'/,
  ],
  [
    'runtime_inspect',
    'property',
    /A negative index counts from the end, and a key holding a colon is quoted/,
  ],
  ['runtime_inspect', undefined, /or accessibility_support at Always Active/],
  ['runtime_invoke', 'method', /"get_world_2d\(\):direct_space_state:intersect_point"/],
  [
    'runtime_wait',
    'value',
    /compared at its precision\. An enum takes a name or a number, and an object property the text null\./,
  ],
  ['runtime_wait', 'watch', /used up by the answer\./],
  ['runtime_wait', undefined, /A game held by its debugger answers nothing until it resumes\./],
  ['debug_breakpoint', undefined, /The set is kept in the project until removed\./],
  ['debug_breakpoint', undefined, /The addon turns on network\/debug_adapter\/sync_breakpoints\./],
  ['debug_breakpoint', undefined, /A game this server started does not stop on a script error\./],
  [
    'debug_breakpoint',
    undefined,
    /remove[^:]*: remove a breakpoint, whoever set it, the editor's gutter included/,
  ],
  ['debug_state', undefined, /evaluate[^:]*: [^;]*the first loading every global class/],
  [
    'runtime_inspect',
    'property',
    /It also calls a game method taking no arguments unless declared -> void, even one that changes the game, and runtime_wait until calls it every frame\./,
  ],
  [
    'editor_run',
    'visible',
    /By default on Windows it goes on a desktop of its own.*On Linux and macOS the window shows either way\./,
  ],
  [
    'editor_run',
    'savesIn',
    /whose path runtime\.userDir answers\. macOS ignores it, so the run writes the player's own saves\./,
  ],
  ['runtime_wait', undefined, /A call sent beside a wait can run during it, noted in ranAlongside\./],
  [
    'scene_animation',
    'track.update',
    /continuous for a whole float, vector, colour or transform property, else discrete, position:x too\./,
  ],
  ['scene_node', 'index', /Default last, or right after the original for a copy under its parent\./],
  [
    'resource_edit',
    undefined,
    /A relative path stays as written in text, tooltip_text, placeholder_text, resource_name, node names, groups, ; comment lines and \.import files\. A GDScript comment stays whole\./,
  ],
  ['script_edit', 'newScriptPath', /The paths naming it are rewritten as resource_edit move rewrites them\./],
  [
    'editor_output',
    undefined,
    /clean is absent when the console was lost, or when a game the editor played left no runtime report \(errorsUnread true\)\./,
  ],
  [
    'scene_node',
    undefined,
    /bake_navigation[^:]*: [^;]*into the scene or the navigation resource's own file, which every scene using it shares/,
  ],
  ['scene_node', undefined, /That saves an animation library kept in a \.tres of its own\./],
  ['scene_node', 'unset', /An editor's next save writes an unset shader parameter back\./],
  [
    'project_export',
    undefined,
    /set_preset writes one to \.godot\/export_credentials\.cfg, and remove_preset takes the preset's out of it\./,
  ],
  [
    'project_settings',
    'newBusName',
    /A script naming it in a string is left as it is and listed under namedInScripts\./,
  ],
  [
    'scene_animation',
    'track.method',
    /A missing method or args that do not fit are written too, with methodFound or argumentsFit false\./,
  ],
  [
    'scene_signal',
    undefined,
    /A connect to a method the target lacks, or one that cannot take what the signal passes, is written, with methodFound or argumentsFit false\./,
  ],
  [
    'script_edit',
    'modifications.items.exportGroup',
    /or "" for none\. Without it, an export joins the group open below the last variable\./,
  ],
  ['project_export', 'options', /An enum takes the name the dialog shows, or its number\./],
  [
    'editor_capture',
    'inline',
    /Default true, as a JPEG when smaller than the PNG and nothing is transparent\./,
  ],
  [
    'runtime_capture',
    'inline',
    /Default true, as a JPEG when smaller than the PNG and nothing is transparent\./,
  ],
];

/**
 * Each hazard and working form of SAID_BEFORE_THE_CALL is in the tool list as tools/list sends it.
 * An argument written "track.update" is a property of an object argument, and "items" steps into
 * an array argument's items.
 */
export async function testTheHazardsAndWorkingFormsAreInTheToolList(): Promise<void> {
  await withStdioServer(async (_call, request) => {
    const listed = asArray(get((await request('tools/list', {}, 30_000)).result, 'tools'));
    const said = (tool: string, argument: string | undefined): string => {
      const entry = listed.find((one) => get(one, 'name') === tool);
      assert.ok(entry, `${tool} is in tools/list`);
      return argument === undefined
        ? text(get(entry, 'description'))
        : text(
            get(
              entry,
              'inputSchema',
              ...argument.split('.').flatMap((name) => (name === 'items' ? [name] : ['properties', name])),
              'description',
            ),
          );
    };
    for (const [tool, argument, form] of SAID_BEFORE_THE_CALL) {
      assert.match(said(tool, argument), form, `${tool}${argument === undefined ? '' : `.${argument}`}`);
    }
  });
}

/**
 * Holds each argument of [spec] with a sentence of its description opening by naming ops, as
 * "check: ... wait: ...", to be taken by those ops, and one whose description opens so to declare
 * them. Answers how many it read.
 */
function assertArgumentsScopedInWordsAreScoped(
  spec: (typeof TOOL_SPECS)[number],
  ops: readonly string[],
): number {
  let read = 0;
  const namedIn = (head: string | undefined): string[] =>
    head?.split(/, and |, | and /).filter((word) => ops.includes(word)) ?? [];
  for (const [name, schema] of Object.entries(spec.parameters)) {
    const said = typeof schema['description'] === 'string' ? schema['description'] : '';
    const heads = [...said.matchAll(/(?:^|\. )([a-z_]+(?:(?:, | and |, and )[a-z_]+)*):/g)];
    const named = heads.flatMap(([, head]) => namedIn(head));
    if (named.length === 0) {
      continue;
    }
    read += 1;
    const opening = namedIn(/^([a-z_]+(?:(?:, | and |, and )[a-z_]+)*):/.exec(said)?.[1]);
    assert.ok(
      opening.length === 0 || schema.ops !== undefined,
      `${spec.name}.${name} says it is for ${opening.join(', ')} and every op takes it`,
    );
    for (const op of named) {
      assert.ok(
        opTakes(spec, op, name),
        `${spec.name}.${name} says it is for ${op} and ${op} does not take it`,
      );
    }
  }
  return read;
}

/**
 * What a client is told before it calls a tool: a title, and whether the call can change or destroy
 * anything, read off the list the server sends.
 *
 * A client may run a read-only tool without asking and asks before a destructive one, so a hint
 * that understates is the one that costs somebody's work. Held three ways: tools whose class is
 * plain from what they do, the size of each class as the table stands, and the op names that say a
 * call removes or ends something, which a new op of that kind is caught by however its tool is
 * written up.
 */
export async function testEveryToolTellsAClientWhatItCanChange(): Promise<void> {
  const server = new ServerProcess();
  try {
    await server.initialize('regression-test');
    const listed = get((await server.request('tools/list')).result, 'tools');
    assert.ok(Array.isArray(listed), 'tools/list answers a list');
    const hints = new Map<string, { title: unknown; annotations: Record<string, unknown> }>();
    for (const tool of listed) {
      const annotations = get(tool, 'annotations');
      assert.ok(isRecord(annotations), `${String(get(tool, 'name'))} carries annotations`);
      hints.set(String(get(tool, 'name')), { title: get(tool, 'title'), annotations });
    }
    assert.equal(hints.size, TOOL_SPECS.length, 'every tool is listed with its hints');

    const classOf = (name: string): 'read' | 'additive' | 'destructive' => {
      const annotations = hints.get(name)?.annotations;
      assert.ok(annotations !== undefined, `${name} is listed`);
      if (annotations['readOnlyHint'] === true) {
        assert.equal(
          annotations['destructiveHint'],
          undefined,
          `${name} is read-only, so nothing about destroying`,
        );
        return 'read';
      }
      assert.equal(annotations['readOnlyHint'], false, `${name} says whether it is read-only`);
      assert.equal(typeof annotations['destructiveHint'], 'boolean', `${name} says whether it can destroy`);
      return annotations['destructiveHint'] === true ? 'destructive' : 'additive';
    };
    for (const [name, { title, annotations }] of hints) {
      assert.ok(
        typeof title === 'string' && title.length > 0 && title !== name,
        `${name} has a title of its own`,
      );
      assert.equal(annotations['openWorldHint'], false, `${name} works on the project and this machine only`);
    }

    assert.equal(classOf('editor_status'), 'read', 'a status read changes nothing');
    assert.equal(classOf('runtime_inspect'), 'read', 'nor does inspecting the game');
    assert.equal(classOf('scene_animation'), 'destructive', 'scene_animation can remove an animation');
    assert.equal(classOf('runtime_input'), 'additive', 'input is what a player could send');
    assert.equal(classOf('scene_node'), 'destructive', 'scene_node can delete a node');
    assert.equal(classOf('resource_edit'), 'destructive', 'resource_edit writes over a resource');
    assert.equal(classOf('editor_run'), 'destructive', 'editor_run stop ends a process');
    assert.equal(
      classOf('debug_state'),
      'destructive',
      'an expression debug_state evaluates can call any method',
    );

    const counts = { read: 0, additive: 0, destructive: 0 };
    for (const name of hints.keys()) {
      counts[classOf(name)] += 1;
    }
    assert.deepEqual(
      counts,
      { read: 14, additive: 4, destructive: 14 },
      'each class holds what the table holds',
    );

    // An op called one of these overwrites, takes away or ends something that was there.
    const removing = /^(?:remove|delete|disconnect|stop|restart|set)(?:_|$)/;
    for (const spec of TOOL_SPECS) {
      for (const op of Object.keys(spec.operations ?? {}).filter((name) => removing.test(name))) {
        assert.equal(classOf(spec.name), 'destructive', `${spec.name} has ${op}, so it is destructive`);
      }
    }
  } finally {
    await server.stop();
  }
}

/**
 * Every call a prompt tells an agent to make is one the tool takes: the tool and op exist, every
 * argument named is one that op reads, and every argument the op requires is passed. A prompt that
 * names an argument the tool refuses starts every use of it with a refusal.
 */
export function testEveryPromptAsksForCallsTheToolsTake(): void {
  assert.equal(PROMPT_SPECS.length, 3, 'the prompts are the three written');
  for (const prompt of PROMPT_SPECS) {
    const declared = new Set(prompt.arguments.map((argument) => argument.name));
    assert.ok(prompt.steps.length > 0, `${prompt.name} asks for at least one call`);
    for (const step of prompt.steps) {
      assertAPromptStepIsACallTheToolTakes(prompt, step, declared);
    }
  }
}

/** Holds one step of [prompt] to name a tool and op there are, to pass arguments the op takes, and to pass those it requires. */
function assertAPromptStepIsACallTheToolTakes(
  prompt: (typeof PROMPT_SPECS)[number],
  step: (typeof PROMPT_SPECS)[number]['steps'][number],
  declared: ReadonlySet<string>,
): void {
  const call = `${prompt.name}: ${step.tool}${step.op === undefined ? '' : ` ${step.op}`}`;
  const spec = toolSpec(step.tool);
  assert.ok(spec !== undefined, `${call} names a tool there is`);
  assert.ok(
    step.op === undefined
      ? spec.operations === undefined || spec.defaultOperation !== undefined
      : step.op in (spec.operations ?? {}),
    `${call} names an op the tool has, or none where the tool needs none`,
  );
  const op = step.op ?? spec.defaultOperation ?? '';
  const takes = argumentsOf(spec, op);
  const given = [...step.passes, ...Object.keys(step.fixed ?? {})];
  for (const name of given) {
    assert.ok(takes.includes(name), `${call} passes ${name}, which it takes`);
  }
  for (const name of step.passes) {
    assert.ok(declared.has(name), `${call} passes ${name} on from an argument ${prompt.name} declares`);
  }
  const required = [...spec.requires, ...(spec.operations?.[op]?.requires ?? [])];
  for (const name of required) {
    const passedOnRequired =
      step.passes.includes(name) && prompt.arguments.find((a) => a.name === name)?.required;
    assert.ok(
      passedOnRequired === true || name in (step.fixed ?? {}),
      `${call} requires ${name}, so the prompt always passes it`,
    );
  }
}

/** Nobody is at the terminal unless both ends are one, and the answer is a boolean either way. */
export async function testInteractiveIsABooleanWhateverTheStreamsAre(): Promise<void> {
  const { interactive, Ask } = await import('../../src/prompt.js');
  const held = (stream: NodeJS.ReadStream | NodeJS.WriteStream): PropertyDescriptor | undefined =>
    Object.getOwnPropertyDescriptor(stream, 'isTTY');
  const heldIn = held(process.stdin);
  const heldOut = held(process.stdout);
  const set = (stream: NodeJS.ReadStream | NodeJS.WriteStream, value: boolean | undefined): void => {
    Object.defineProperty(stream, 'isTTY', { value, configurable: true, writable: true });
  };
  const restore = (
    stream: NodeJS.ReadStream | NodeJS.WriteStream,
    was: PropertyDescriptor | undefined,
  ): void => {
    if (was === undefined) {
      Reflect.deleteProperty(stream, 'isTTY');
    } else {
      Object.defineProperty(stream, 'isTTY', was);
    }
  };
  try {
    set(process.stdin, undefined);
    set(process.stdout, true);
    assert.strictEqual(interactive(), false, 'a pipe on stdin leaves isTTY undefined, and that is false');
    set(process.stdin, true);
    set(process.stdout, undefined);
    assert.strictEqual(interactive(), false, 'a pipe on stdout is false too');
    set(process.stdout, false);
    assert.strictEqual(interactive(), false);
    set(process.stdout, true);
    assert.strictEqual(interactive(), true, 'both ends at a terminal');
    set(process.stdin, undefined);
    const ask = new Ask();
    assert.strictEqual(await ask.confirm('Write it?', true), true, 'nobody to ask takes the default');
    assert.strictEqual(await ask.confirm('Write it?', false), false, 'whichever way it points');
    ask.close();
  } finally {
    restore(process.stdin, heldIn);
    restore(process.stdout, heldOut);
  }
}

/**
 * The prompts as a client gets them: listed by name, rendered with the values given and nothing for
 * the optional ones left out, and refused with the reason when an argument is missing or unknown.
 */
export async function testAPromptIsRenderedWithWhatWasGiven(): Promise<void> {
  const server = new ServerProcess();
  try {
    const init = await server.initialize('regression-test');
    assert.ok(isRecord(get(get(init.result, 'capabilities'), 'prompts')), 'the server offers prompts');
    const listed = asArray(get((await server.request('prompts/list')).result, 'prompts'));
    assert.deepEqual(
      listed.map((prompt) => get(prompt, 'name')),
      ['run_and_check', 'diagnose_project', 'run_tests'],
      'every prompt is listed',
    );

    const run = await server.request('prompts/get', {
      name: 'run_and_check',
      arguments: { projectPath: 'C:/games/ladder', scene: 'res://arena.tscn' },
    });
    const said = text(get(get(asArray(get(run.result, 'messages'))[0], 'content'), 'text'));
    assert.match(said, /1\. Call editor_status, to /, said);
    assert.match(
      said,
      /Call editor_run start with projectPath: "C:\/games\/ladder", scene: "res:\/\/arena\.tscn"/,
      said,
    );
    assert.match(said, /Call editor_output run, to read what it printed/, said);

    const tests = await server.request('prompts/get', {
      name: 'run_tests',
      arguments: { projectPath: '/p' },
    });
    const plain = text(get(get(asArray(get(tests.result, 'messages'))[0], 'content'), 'text'));
    assert.match(
      plain,
      /Call project_test with projectPath: "\/p", to run the suites\./,
      `no path left out: ${plain}`,
    );

    const missing = await server.request('prompts/get', { name: 'run_tests', arguments: {} });
    assert.match(text(get(missing.error, 'message')), /run_tests needs projectPath/, JSON.stringify(missing));
    const unknown = await server.request('prompts/get', {
      name: 'diagnose_project',
      arguments: { projectPath: '/p', scene: 'x' },
    });
    assert.match(
      text(get(unknown.error, 'message')),
      /diagnose_project does not take scene/,
      JSON.stringify(unknown),
    );
    const nothing = await server.request('prompts/get', { name: 'no_such_prompt' });
    assert.match(
      text(get(nothing.error, 'message')),
      /Prompts: run_and_check, diagnose_project, run_tests/,
      JSON.stringify(nothing),
    );
  } finally {
    await server.stop();
  }
}

/**
 * A template's path completes to the project's files of that kind, the ones starting with what was
 * typed first, and never to what the engine steps over: `.godot`, a directory with `.gdignore`, or
 * a file of another kind.
 */
export async function testAResourcePathCompletesToTheProjectsFiles(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-complete-'));
  const server = new ServerProcess();
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    for (const file of [
      'scenes/main.tscn',
      'scenes/menu/main_menu.tscn',
      'levels/domain.tscn',
      'scripts/main.gd',
      'themes/main.tres',
      '.godot/editor/cached.tscn',
      'vendored/old_main.tscn',
    ]) {
      mkdirSync(join(project, dirname(file)), { recursive: true });
      writeFileSync(join(project, file), '');
    }
    writeFileSync(join(project, 'vendored', '.gdignore'), '');

    await server.initialize('regression-test');
    const complete = async (uri: string, value: string): Promise<unknown> =>
      get(
        (
          await server.request('completion/complete', {
            ref: { type: 'ref/resource', uri },
            argument: { name: 'path', value },
          })
        ).result,
        'completion',
      );

    const before = await complete('godot://scene/{path}', 'main');
    assert.deepEqual(
      get(before, 'values'),
      [],
      `nothing to offer before a project is known: ${JSON.stringify(before)}`,
    );

    // Any call naming the project makes it the one resources are read under, refused or not.
    await server.request('tools/call', { name: 'project_info', arguments: { projectPath: project } });

    const scenes = await complete('godot://scene/{path}', 'main');
    assert.deepEqual(
      get(scenes, 'values'),
      ['scenes/main.tscn', 'scenes/menu/main_menu.tscn', 'levels/domain.tscn'],
      `scenes named starting with the words, then any holding them, none from .godot or a .gdignore directory: ${JSON.stringify(scenes)}`,
    );
    const started = await complete('godot://scene/{path}', 'le');
    assert.deepEqual(get(started, 'values'), ['levels/domain.tscn'], JSON.stringify(started));
    const ordered = await complete('godot://resource/{path}', 's');
    assert.deepEqual(
      get(ordered, 'values'),
      [
        'scenes/main.tscn',
        'scenes/menu/main_menu.tscn',
        'scripts/main.gd',
        'levels/domain.tscn',
        'themes/main.tres',
      ],
      `the ones starting with what was typed first, then the rest holding it: ${JSON.stringify(ordered)}`,
    );
    const scripts = await complete('godot://script/{path}', '');
    assert.deepEqual(
      get(scripts, 'values'),
      ['scripts/main.gd'],
      `a script template offers scripts only: ${JSON.stringify(scripts)}`,
    );
    assert.equal(get(scripts, 'total'), 1, 'and says how many there are');
  } finally {
    await server.stop();
    sweep(project);
  }
}

/**
 * What a client puts in front of its agent at connect: the habits the skill opens with, naming
 * only tools there are, and short enough to be worth what it costs every session.
 */
export async function testTheServerTellsAClientHowToStart(): Promise<void> {
  const server = new ServerProcess();
  try {
    const init = await server.initialize('regression-test');
    const said = text(get(init.result, 'instructions'));
    assert.match(said, /Call editor_status first/, said);
    assert.match(said, /editor_run start, never by spawning an engine/, said);
    assert.ok(
      said.includes(projectPathSentence()),
      `with the projectPath rule as the skill says it: ${said}`,
    );
    const families = new Set(TOOL_SPECS.map((spec) => spec.name.split('_')[0]));
    for (const [whole, family] of said.matchAll(/\b([a-z]+)_[a-z_]+\b/g)) {
      if (families.has(family ?? '')) {
        assert.ok(toolSpec(whole) !== undefined, `${whole} is a tool there is`);
      }
    }
    assert.ok(said.length < 1200, `short enough to cost little: ${said.length} characters`);
  } finally {
    await server.stop();
  }
}

/**
 * The sentence about which calls need a projectPath is generated, and names every call that does
 * not take one: a tool that declares none, and an op whose tool's `projectPath` belongs to other
 * ops.
 *
 * Both the skill and the tool reference open with it, and both said it in prose naming the
 * `runtime_*` and `debug_*` families. `editor_status` takes no arguments at all and `editor_output`
 * takes its own, and an argument a tool does not declare is refused rather than ignored, so a
 * session following that sentence failed on what is often its first call. Generated by tool, it
 * named four and stood beside per-op lines that refused what it promised: `editor_launch restart`
 * takes none, and a session following the sentence was refused twice in an hour with "stop takes:
 * andChildren". A call is an op, so the list is by op.
 *
 * Held against the schemas rather than reread by eye, because the sentence was true when written
 * and stopped being true when a tool was added. Rewriting it by hand would buy the same sentence
 * wrong again on the next one. The list is compared whole against a walk of every op's declared
 * arguments, so an op that stops taking the argument, or starts, moves the sentence with it.
 */
export function testTheProjectPathSentenceNamesEveryCallThatTakesNone(): void {
  const without = callsWithoutProjectPath();
  assert.ok(
    without.includes('editor_status'),
    `the one that started this is in the list: ${without.join(', ')}`,
  );
  assert.ok(
    without.includes('editor_launch restart'),
    `and the ops of a tool that takes one elsewhere: ${without.join(', ')}`,
  );
  // A stop and a wait take it, checked against the run, since a call copied from the start carries
  // it. So they are not in the sentence, which would otherwise tell a caller to leave it off.
  assert.ok(
    !without.includes('editor_run stop') && !without.includes('editor_run wait'),
    `and not the stop or the wait, which take one: ${without.join(', ')}`,
  );
  // Nor editor_output, which reads the one run this server holds and takes the project as a check
  // on it, since sessions sent it there as they do to every runtime tool beside it.
  assert.ok(!without.includes('editor_output'), `nor editor_output: ${without.join(', ')}`);
  assertTheCallsWithoutProjectPathAreWalkedFromEveryOp(without);
  assertEveryCallWithoutProjectPathRefusesIt(without);
  assertTheGeneratedClauseIsCarriedUnaltered(without);
  assertTheGamePickIsCarriedUnaltered();
}

/** The list of calls that take no projectPath is the same as a walk of every op's own arguments. */
function assertTheCallsWithoutProjectPathAreWalkedFromEveryOp(without: readonly string[]): void {
  // The whole set, walked from every op's own arguments rather than from the function under test:
  // a call takes projectPath when its op does, and a tool without ops when the tool does.
  const walked = callsWalkedWithoutProjectPath();
  assert.deepEqual(
    without,
    [...new Set(walked)].toSorted(),
    'the sentence names exactly the calls whose op takes none',
  );
}

/** Every op, or tool without ops, whose own arguments leave projectPath out, named as the sentence names it. */
function callsWalkedWithoutProjectPath(): string[] {
  return TOOL_SPECS.flatMap((spec) => callsOfAToolWithoutProjectPath(spec));
}

/** The calls of one tool whose op, or the tool itself where it has no ops, takes no projectPath. */
function callsOfAToolWithoutProjectPath(spec: (typeof TOOL_SPECS)[number]): string[] {
  const walked: string[] = [];
  const ops = Object.keys(spec.operations ?? {});
  if (ops.length === 0) {
    if (!argumentsOf(spec, '').includes('projectPath')) walked.push(spec.name);
    return walked;
  }
  for (const op of ops) {
    if (!argumentsOf(spec, op).includes('projectPath')) {
      walked.push(Object.hasOwn(spec.parameters, 'projectPath') ? `${spec.name} ${op}` : spec.name);
    }
  }
  return walked;
}

/** Every call the sentence names refuses a projectPath, which is what makes the sentence matter. */
function assertEveryCallWithoutProjectPathRefusesIt(without: readonly string[]): void {
  // Every one of them genuinely refuses the argument, which is what makes the sentence matter. A
  // call that merely ignored it would leave the old wording harmless.
  for (const call of without) {
    const [name, op] = call.split(' ');
    const spec = toolSpec(name ?? '');
    assert.ok(spec, `${name} should be a tool`);
    if (op === undefined) {
      assert.equal(
        Object.hasOwn(spec.parameters, 'projectPath'),
        false,
        `${name} is listed as taking no projectPath and declares one`,
      );
    } else {
      assert.equal(
        opTakes(spec, op, 'projectPath'),
        false,
        `${call} is listed as taking no projectPath and its op reads one`,
      );
    }
  }
}

/** The tool reference and the skill carry the generated clause as it is, naming each call as a code span. */
function assertTheGeneratedClauseIsCarriedUnaltered(without: readonly string[]): void {
  const shared = projectPathSentence();
  for (const [what, content] of [
    ['the tool reference', renderToolsMarkdown()],
    ['the skill', skillFiles('0.0.0').get('SKILL.md') ?? ''],
  ] as const) {
    const sentence = content.split('\n').find((line) => line.includes('Every call takes'));
    assert.ok(sentence, `${what} should still open by saying which calls need a projectPath`);
    // The clause verbatim, not the names in it. Two renderings building the same sentence is the
    // arrangement that let one of them escape every backtick while the other did not, and a check
    // reading the names out of each reads through exactly the part that differed.
    assert.ok(sentence.includes(shared), `${what} should carry the generated clause unaltered: ${sentence}`);
    for (const name of without) {
      assert.ok(
        sentence.includes(`\`${name}\``),
        `${what} should name ${name} as a code span among the calls that take none: ${sentence}`,
      );
    }
  }
  assert.match(shared, /which take none$/, 'four of them read as plural');
  // The branches the surface does not currently produce. At none the list-joining version said
  // "except , which take none", which would ship in the skill every agent reads.
  assert.equal(
    projectPathSentence([]),
    "Every call takes `projectPath`, the project folder's absolute path",
    'with nothing to except, the sentence is the rule on its own',
  );
  assert.match(
    projectPathSentence(['editor_status']),
    /except `editor_status`, which takes none$/,
    'and one of them reads as one',
  );
}

/** The sentence about which game answers a call that names neither is the same in both renderings. */
function assertTheGamePickIsCarriedUnaltered(): void {
  // The other sentence both renderings share: which game answers a call that names neither. It was
  // written three times and said a different amount each time, which is how a session with a
  // second project's game listed beside its own was left with "not needed with one game" and no
  // way to tell what had answered it.
  const picked = theGamePicked();
  assert.ok(
    renderToolsMarkdown().includes(picked),
    'the tool reference carries the generated pick unaltered',
  );
  assert.ok((skillFiles('0.0.0').get('SKILL.md') ?? '').includes(picked), 'and so does the skill');
  // An agent that loads only the tool list still reads the server instructions, so the pick in
  // short is said there once rather than in each running-game path.
  assert.ok(
    serverInstructions().includes(THE_GAME_PICKED_IN_SHORT),
    `the instructions state the pick: ${serverInstructions()}`,
  );
  const picking = TOOL_SPECS.filter((spec) => spec.name.startsWith('runtime_')).map((spec) => spec.name);
  assert.equal(picking.length, 5, `the running-game tools are found: ${picking.join(', ')}`);
  for (const name of picking) {
    const schema = text(toolSpec(name)?.parameters['projectPath']?.['description']);
    assert.equal(schema, 'Game by project folder.', `${name} projectPath`);
  }
  for (const step of ['this server started or plays', 'the only game running']) {
    assert.ok(THE_GAME_PICKED_IN_SHORT.includes(step), `the short pick names ${step}`);
  }
}

/**
 * Every argument in the reference says what it is for.
 *
 * Ten did not, and the renderer put the colon after the name rather than in front of the
 * description, so each came out as a line ending in a colon: `signalName` (string): and nothing
 * after it, in the published page and in the skill an agent reads before its first call. An
 * argument with no description is a gap whichever way it renders, and the reference is generated,
 * so the only place to close it is the schema.
 *
 * Both halves are held. The count is not a floor because it is zero, which is the one count that
 * does not need raising when something is added.
 */
export function testEveryArgumentInTheReferenceIsDescribed(): void {
  const undescribed: string[] = [];
  for (const tool of TOOL_SPECS) {
    for (const [name, schema] of Object.entries(tool.parameters)) {
      if (typeof schema['description'] !== 'string' || schema['description'].trim() === '') {
        undescribed.push(`${tool.name}.${name}`);
      }
    }
  }
  assert.deepEqual(undescribed, [], 'every argument should say what it is for');

  const markdown = renderToolsMarkdown();
  const dangling = markdown.split('\n').filter((line) => /^- `[^`]+` \([^)]+\):\s*$/.test(line));
  assert.deepEqual(dangling, [], 'and no argument line should end on a colon with nothing after it');
  // The positive: the list is rendered at all, and rendered with the descriptions attached rather
  // than merely without empty ones. A reference with no argument lines passes both checks above.
  const described = markdown.split('\n').filter((line) => /^- `[^`]+` \([^)]+\): \S/.test(line));
  assert.ok(
    described.length > 100,
    `the reference should be full of described arguments: ${described.length}`,
  );
}

/**
 * The reference's list of calls a CI job can make names every tool that always answers headless.
 *
 * `project_dependencies` runs only a headless engine and was left out, because the list was built
 * from tables keyed by op and the tool has none. It is held by name as the positive, beside every
 * entry of the tables the list is built from.
 */
export function testTheHeadlessListNamesEveryHeadlessTool(): void {
  const listed = headlessSection()
    .map((line) => /^- `([a-z_]+)`/.exec(line)?.[1])
    .filter((name) => name !== undefined);
  assert.ok(
    listed.includes('project_dependencies'),
    `project_dependencies, which runs only a headless engine, is listed: ${listed.join(', ')}`,
  );
  for (const tool of [...Object.keys(HEADLESS_OPERATIONS), ...Object.keys(HEADLESS_TOOLS)]) {
    assert.ok(listed.includes(tool), `${tool} answers headless and should be listed: ${listed.join(', ')}`);
  }
  assert.equal(new Set(listed).size, listed.length, `each tool is listed once: ${listed.join(', ')}`);
}

/**
 * Under its heading a tool says what it can change, and each op is a line with its default mark and
 * what it needs and takes.
 *
 * Read-only tools say they change nothing. A tool with destructive ops names exactly those ops.
 */
export function testAToolSectionSaysWhatItChangesAndEachOpLineSaysWhatItTakes(): void {
  const lines = renderToolsMarkdown().split('\n');
  const section = (name: string): string[] => {
    const at = lines.indexOf(`## ${name}`);
    assert.ok(at >= 0, `${name} has a section`);
    const end = lines.findIndex((line, index) => index > at && line.startsWith('## '));
    return lines.slice(at, end === -1 ? undefined : end);
  };
  const classes = toolSpec('editor_classes');
  const exported = toolSpec('project_export');
  assert.ok(classes?.operations !== undefined && exported?.operations !== undefined);
  assert.equal(section('editor_classes')[4], 'Changes nothing.');
  const destructive = Object.entries(exported.operations)
    .filter(([, op]) => op.effect === 'destructive')
    .map(([name]) => `\`${name}\``);
  assert.deepEqual(destructive, ['`run`', '`set_preset`', '`remove_preset`']);
  assert.equal(
    section('project_export')[4],
    'Can overwrite, remove or end what is there, through every op but `list` and `add_preset`.',
    'the ops that spare what is there are named when they are the fewer',
  );
  assert.equal(
    section('scene_signal')[4],
    'Can overwrite, remove or end what is there, through `disconnect`.',
    'and the destructive ones when they are',
  );
  assert.equal(section('project_export')[6], 'Every op needs `projectPath`, and takes `preset`.');
  const query = classes.operations['query'];
  assert.equal(classes.defaultOperation, 'query');
  assert.ok(query !== undefined);
  assert.equal(
    section('editor_classes').find((line) => line.startsWith('- `query`')),
    `- \`query\` (default, takes \`filter\`, \`category\` and \`instantiableOnly\`): ${query.summary}.`,
    'the op line has the tool list form, with projectPath said once for the tool',
  );
  assert.equal(
    exported.operations['remove_preset']?.summary,
    '',
    'remove_preset says nothing its name does not',
  );
  assert.equal(
    section('project_export').find((line) => line.startsWith('- `remove_preset`')),
    '- `remove_preset` (needs `preset`).',
    'an op that is not the default has no mark and takes nothing past what every op takes, and no gloss when it has none',
  );
  assert.ok(
    section('scene_node').every((line) => !line.startsWith('- `') || !line.includes('needs `scenePath`')),
    'an argument every op needs is said once, not on each op line',
  );
  assert.ok(section('scene_node').includes('Every op needs `projectPath` and `scenePath`.'));
  // An op that needs one of two sets says both, so its arguments do not read as all optional.
  for (const [op, needs, takes] of [
    ['signal', '`nodePath` and `signal`, or `watch`', '`timeoutMs`'],
    ['until', '`nodePath`, or `says`', '`property`, `value`, `compare`, `includeHidden` and `timeoutMs`'],
  ]) {
    assert.ok(
      section('runtime_wait').some((line) =>
        line.startsWith(`- \`${op}\` (needs ${needs}, takes ${takes}): `),
      ),
      `runtime_wait ${op} says what it needs: ${section('runtime_wait').join('\n')}`,
    );
  }

  // The answer comes last, under a heading of its own, and the forms the reference used to print
  // are gone.
  const answerAt = section('scene_node').indexOf('### scene_node answer');
  assert.ok(answerAt > section('scene_node').indexOf('Arguments:'), 'the answer follows the arguments');
  const markdown = lines.join('\n');
  for (const gone of ['The answer:', '`op: ', ' Needs: ', ' Takes: ', ') applies.']) {
    assert.ok(!markdown.includes(gone), `the reference no longer prints ${gone}`);
  }

  // A tool with one op, which no tool has today: the op line carries only its gloss.
  const single = toolSection({
    name: 'only_tool',
    title: 'One op',
    description: 'One op.',
    answer: '',
    parameters: { projectPath: { type: 'string' }, size: { type: 'number' } },
    requires: ['projectPath'],
    operations: { only: { effect: 'read', summary: 'read it', requires: ['size'] } },
  });
  assert.ok(single.includes('Its op needs `projectPath` and `size`.'), single.join('\n'));
  assert.ok(single.includes('- `only`: read it.'), single.join('\n'));
  assert.ok(!single.some((line) => line.startsWith('### ')), 'an empty answer gets no heading');
  // A tool whose ops share nothing past projectPath says nothing for the tool.
  assert.ok(!section('editor_launch').some((line) => line.startsWith('Every op ')));
}

/**
 * Every arm of the type the reference prints, including the one two arguments reach.
 *
 * `namedType` has three: a plain type, a union written as a list, and a fallback for an argument
 * that declares no type at all because it takes any JSON value. 190 arguments reach the first, three
 * reach the third, and two reach the second. Two of a hundred and ninety-five is the arm that reads
 * as covered because the others plainly are, and losing it would print `(any)` where the schema says
 * `string or number`, which is a reference entry that is wrong rather than missing.
 *
 * The two are named rather than counted. A count would also have to move when a third union is
 * added, and what wants confirming is a union going away, not one arriving.
 */
export function testTheReferencePrintsEveryShapeOfType(): void {
  assert.equal(namedType('string'), 'string', 'a plain type is itself');
  assert.equal(namedType(['string', 'number']), 'string or number', 'a union reads as one');
  assert.equal(namedType(undefined), 'any', 'and an argument with no declared type takes any value');
  assert.equal(namedType({ oneOf: [] }), 'any', 'as does a shape this does not read');
  assert.equal(namedType(['string', 7]), 'any', 'a list that is not all names is not a union');
  // What an array holds, which "array" alone hid: `path` takes a suite or a list of them.
  assert.equal(argumentShape({ type: 'array', items: { type: 'string' } }), 'array of strings');
  assert.equal(
    argumentShape({ type: ['string', 'array'], items: { type: 'string' } }),
    'string or array of strings',
  );
  assert.equal(
    argumentShape({ type: 'array' }),
    'array',
    'an array of any values says no more than it knows',
  );
  assert.equal(argumentShape({ type: 'integer' }), 'integer');
  assert.equal(
    argumentShape({ type: 'string', enum: ['node', 'physics2d'] }),
    'one of node, physics2d',
    'a string with a fixed set names every value',
  );
  assert.equal(argumentShape({ type: 'string', enum: [] }), 'string', 'an empty set is a plain string');
  const classes = renderToolsMarkdown()
    .split('\n')
    .filter((line) => line.startsWith('- `category` (one of '));
  assert.ok(
    classes.some((line) => line.includes('physics2d')),
    'and the rendered reference lists the values of editor_classes category',
  );
  assert.equal(argumentShape({}), 'any');

  const markdown = renderToolsMarkdown();
  for (const name of ['keycode', 'button']) {
    const line = markdown.split('\n').find((entry) => entry.startsWith(`- \`${name}\` `));
    assert.ok(line, `${name} should be in the reference`);
    assert.match(line, /\(string or number\)/, `${name} should print both types it takes: ${line}`);
  }
  // The positive for the fallback, so that an arm printing `any` for everything would be caught by
  // the lines above rather than satisfying this one too.
  const anyLines = markdown.split('\n').filter((line) => line.includes('` (any):'));
  assert.equal(anyLines.length, 3, `three arguments take any value: ${anyLines.join(' | ')}`);
}

/**
 * The godot:// resources read inside the project this server serves, and nowhere else.
 *
 * Three ways they read elsewhere, found in review. The containment check was lexical, so a link in
 * the project (a junction here, which needs no privileges on Windows) was followed to whatever it
 * named. The root was the projectPath of the last call, checked for nothing, so a call naming the
 * root of a drive made every file under it readable. And a call naming another project's game
 * moved the root there, so a server set up for one project answered from another.
 */
export async function testTheResourcesReadOnlyTheProject(): Promise<void> {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'gdharness-resources-'));
  const ours = join(root, 'ours');
  const theirs = join(root, 'theirs');
  const outside = join(root, 'outside');
  for (const directory of [ours, theirs, outside]) {
    mkdirSync(directory);
  }
  writeFileSync(join(ours, 'project.godot'), 'config_version=5\n');
  writeFileSync(join(theirs, 'project.godot'), 'config_version=5\n');
  writeFileSync(join(ours, 'main.gd'), 'extends Node # ours\n');
  writeFileSync(join(theirs, 'main.gd'), 'extends Node # theirs\n');
  writeFileSync(join(outside, 'secret.gd'), 'the secret\n');
  symlinkSync(outside, join(ours, 'vendor'), 'junction');
  mkdirSync(join(ours, 'scripts'));
  writeFileSync(join(ours, 'scripts', 'hero.gd'), 'extends Node # hero\n');
  mkdirSync(join(ours, 'scripts', 'foes'));
  const read = async (request: RawRequest, uri: string): Promise<string> => {
    const answer = await request('resources/read', { uri });
    return answer.error?.message ?? text(get(answer.result, 'contents', 0, 'text'));
  };
  try {
    await withStdioServer(
      async (call, request) => {
        assert.match(await read(request, 'godot://script/main.gd'), /# ours/, 'the project is read');
        const linked = await read(request, 'godot://script/vendor/secret.gd');
        assert.doesNotMatch(linked, /the secret/, `a link out of the project is not followed: ${linked}`);
        assert.match(linked, /through the link res:\/\/vendor\//, linked);

        // A search in one place: the folder is read, and a link out of the project is not.
        const inScripts = await call('project_search', {
          projectPath: ours,
          query: 'extends',
          path: 'res://scripts',
        });
        assert.deepEqual(
          searchAnswer(inScripts).results.map((entry) => entry.file),
          ['res://scripts/hero.gd'],
          inScripts,
        );
        for (const through of ['res://vendor', 'res://vendor/secret.gd']) {
          assert.equal(
            await call('project_search', { projectPath: ours, query: 'secret', path: through }),
            `Path '${through}' leads out of the project through the link res://vendor/, and only what is inside the project is taken here.`,
          );
        }
        assert.equal(
          await call('project_search', { projectPath: ours, query: 'extends', path: 'res://nowhere' }),
          "There is nothing at res://nowhere to search. The project's folders are scripts.",
        );
        // A path missing under a folder names the folders there, past a file in the way as well.
        const searchedAt = async (path: string): Promise<unknown> =>
          await call('project_search', { projectPath: ours, query: 'extends', path });
        assert.deepEqual(
          [
            await searchedAt('res://scripts/fose'),
            await searchedAt('res://scripts/hero.gd/deeper'),
            await searchedAt('res://scripts/foes/a/b'),
          ],
          [
            'There is nothing at res://scripts/fose to search. The folders in res://scripts/ are foes.',
            'There is nothing at res://scripts/hero.gd/deeper to search. The folders in res://scripts/ are foes.',
            'There is nothing at res://scripts/foes/a/b to search.',
          ],
        );
        // A query spanning two lines matches nothing a line-by-line search reads, and a limit of no
        // lines or part of one was taken as no limit and as the line after it.
        assert.equal(
          await call('project_search', { projectPath: ours, query: 'extends Node\n# ours' }),
          'query holds a line break, and project_search matches one line at a time: search for one of its lines.',
        );
        assert.deepEqual(
          [
            await call('project_search', { projectPath: ours, query: 'extends', maxResults: 0 }),
            await call('project_search', { projectPath: ours, query: 'extends', maxResults: 1.5 }),
          ],
          [
            'project_search takes maxResults of 1 or more, not 0.',
            'project_search takes maxResults as integer, not 1.5.',
          ],
        );
        const one = searchAnswer(
          await call('project_search', { projectPath: ours, query: 'extends', maxResults: 1 }),
        );
        const every = searchAnswer(await call('project_search', { projectPath: ours, query: 'extends' }));
        assert.deepEqual(
          [
            one.results.flatMap((entry) => entry.matches).length,
            one.summary.truncated,
            one.summary.total_matches,
          ],
          [1, true, every.summary.total_matches],
          'a limit of one answers one line, says there were more, and counts them all',
        );
        assert.ok(every.summary.total_matches > 1, JSON.stringify(every.summary));

        // The search with no fileTypes, through the server: every text file, project.godot included.
        const searched = await call('project_search', { projectPath: theirs, query: 'config_version' });
        assert.match(
          searched,
          /res:\/\/project\.godot/,
          `a search with no fileTypes reads project.godot: ${searched}`,
        );
        assert.match(
          await read(request, 'godot://script/main.gd'),
          /# ours/,
          "a call naming another project leaves the server's own as the one read",
        );
      },
      { GDHARNESS_PROJECT: ours, GODOT_PATH: standInEngine() },
    );

    await withStdioServer(
      async (call, request) => {
        await call('project_search', { projectPath: theirs, query: 'extends' });
        assert.match(
          await read(request, 'godot://script/main.gd'),
          /# theirs/,
          'a server with no project of its own reads the last project named',
        );
        await call('project_search', { projectPath: root, query: 'extends' });
        const underRoot = await read(request, 'godot://script/outside/secret.gd');
        assert.doesNotMatch(
          underRoot,
          /the secret/,
          `a directory with no project.godot is no root: ${underRoot}`,
        );
      },
      { GODOT_PATH: standInEngine() },
    );
  } finally {
    sweep(root);
  }
}

/**
 * A budget of zero is an answer, and an argument that cannot carry it cannot turn the wait off.
 *
 * `runtimeWaitMs` is documented as how long to wait for a game to announce itself. Read as a
 * positive number, zero was indistinguishable from the argument being absent, so the default came
 * back and the wait happened anyway: a scene that announces nothing by construction paid five
 * seconds on every start and the only escape was to stop using the tool.
 */
export function testAWaitOfNothingIsAWaitOfNothing(): void {
  assert.equal(readNonNegativeNumber({ runtimeWaitMs: 0 }, 'runtimeWaitMs'), 0);
  assert.equal(readPositiveNumber({ runtimeWaitMs: 0 }, 'runtimeWaitMs'), undefined);
  // And the rest of what it read before still reads the same way.
  assert.equal(readNonNegativeNumber({ runtimeWaitMs: 250 }, 'runtimeWaitMs'), 250);
  assert.equal(readNonNegativeNumber({ runtimeWaitMs: '250' }, 'runtimeWaitMs'), 250);
  assert.equal(readNonNegativeNumber({ runtimeWaitMs: -1 }, 'runtimeWaitMs'), undefined);
  assert.equal(readNonNegativeNumber({}, 'runtimeWaitMs'), undefined);
}

/**
 * An entry with nothing under it does not carry an empty list saying so.
 *
 * Almost every line an engine prints has no indented detail, so `"detail":[]` rode on nearly every
 * entry of every answer, and a caller watching a run reads that answer over and over. The lines are
 * what they came for. The empty list is thirteen characters of envelope each time.
 */
export function testAnEntryWithNoDetailDoesNotCarryAnEmptyOne(): void {
  const log = new GameLog();
  const eol = String.fromCharCode(10);
  log.append(
    'stdout',
    ['a plain line', 'ERROR: something went wrong', '   at: somewhere.gd:12', ''].join(eol),
  );
  log.finish();
  const reported = forAnswer(log.select({ severity: 'info', sinceLastCall: false, limit: 50 }).entries);
  assert.ok(reported.length >= 2, `the log should have kept what it was given: ${JSON.stringify(reported)}`);

  const plain = reported.find((entry) => entry.text === 'a plain line');
  assert.ok(plain, 'the plain line should be there');
  assert.ok(
    !Object.hasOwn(plain, 'detail'),
    `a line with nothing under it carries no detail: ${JSON.stringify(plain)}`,
  );

  // Paired with the positive, because an answer that dropped every detail would satisfy the check
  // above exactly as well as one that dropped only the empty ones.
  const withDetail = reported.find((entry) => entry.detail !== undefined);
  assert.ok(withDetail, `an entry with detail should still carry it: ${JSON.stringify(reported)}`);
  assert.deepEqual(withDetail.detail, ['at: somewhere.gd:12']);
}

/**
 * The sentences of [param content] that run into the next with no space between: a full stop or
 * other stop, then a capitalised word and a lower-case one, as in "{was, now}.A write is". A
 * description is assembled from template parts, and a part ending without its space reads fine in
 * the source on either side of the join.
 */
function sentencesRunTogether(content: string): string[] {
  return [...content.matchAll(/[a-z0-9)}\]"'`][.;:!?]([A-Z][a-z]* [a-z]+)/g)].map((found) =>
    content.slice(Math.max(0, found.index - 20), found.index + 2 + (found[1]?.length ?? 0)),
  );
}

/**
 * Every description, title and summary a tool's schema carries keeps a space after each sentence,
 * since that text is what an agent reads, and scene_node's ran one into the next.
 */
export function testToolTextKeepsASpaceBetweenSentences(): void {
  assert.deepEqual(sentencesRunTogether('as {was, now}.A write is refused'), ['as {was, now}.A write']);
  // A class and its member, and an abbreviation's stop, are not a sentence's end.
  assert.deepEqual(sentencesRunTogether('Object.ConnectFlags, such as 1. A write, e.g. this'), []);
  const said: string[] = [];
  const walk = (where: string, value: unknown): void => {
    if (typeof value === 'string') {
      said.push(...sentencesRunTogether(value).map((joined) => `${where}: ${joined}`));
    } else if (typeof value === 'object' && value !== null) {
      for (const [key, held] of Object.entries(value)) {
        walk(`${where}.${key}`, held);
      }
    }
  };
  for (const spec of TOOL_SPECS) {
    walk(spec.name, spec);
  }
  assert.deepEqual(said, []);
}

/**
 * A server that dies without a word leaves its exit as the only cause, so the rejection of a call
 * it never answered, and of the next call sent to it, both say how it ended.
 */
export async function testAServerThatDiesMidCallSaysHowItEnded(): Promise<void> {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-server-death-'));
  const entry = join(dir, 'silent.js');
  writeFileSync(entry, 'setInterval(() => {}, 1000);\n');
  const server = new ServerProcess({ entry });
  try {
    const pid = server.child.pid;
    assert.ok(pid !== undefined, 'the stand-in server starts');
    const rejection = async (call: Promise<unknown>): Promise<string> => {
      try {
        await call;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      return 'it answered';
    };
    const ending = '(exit code -?\\d+|killed by signal [A-Z0-9]+)';
    const midCall = rejection(server.request('tools/list', {}, 60_000));
    process.kill(pid);
    const said = await midCall;
    assert.match(said, new RegExp(`^Server exited before answering, ${ending}\\.\\n`), said);
    const after = await rejection(server.request('tools/list'));
    assert.match(
      after,
      new RegExp(`^Server already exited, ${ending}, so it cannot send tools/list\\.\\n`),
      after,
    );
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}
