import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { runImport } from '../../src/headless.js';
import { EDITOR_ANSWERS } from '../../src/headless-operations.js';
import { installAddons } from '../../src/setup.js';
import { opTakes, TOOL_SPECS } from '../../src/tool-definitions.js';
import { portKeyHeaders } from '../support/bridge-key.js';
import { endEnginesUnder } from '../support/engines.js';
import { greeting } from '../support/greeting.js';
import { get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { FAKE_EDITOR_PID } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAnEditorRefusingAnUncachedClassSaysWhy(): Promise<void> {
  const port = await reservePort();
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-uncached-create-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Uncached"\n',
  );
  mkdirSync(join(project, '.godot'));
  writeFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'list=[]\n');
  writeFileSync(join(project, 'lamp_note.gd'), 'class_name LampNote\nextends Resource\n');
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: join(tmpdir(), 'gdharness-no-such-engine') },
  });
  let editor: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`, portKeyHeaders(port));
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    const asked: string[] = [];
    socket.on('message', (data: Buffer) => {
      const message: unknown = JSON.parse(data.toString('utf8'));
      if (get(message, 'type') === 'tool_invoke' && get(message, 'tool') === 'create_resource') {
        const type = text(get(message, 'args', 'resourceType'));
        asked.push(type);
        socket.send(
          JSON.stringify({
            type: 'tool_result',
            id: get(message, 'id'),
            success: false,
            error: `${type} is neither an engine class nor a class_name in the project's class list.`,
          }),
        );
      }
    });
    socket.send(JSON.stringify(greeting(project)));
    for (let waited = 0; waited < 10_000; waited += 100) {
      const now = get(
        parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} })),
        'editor',
      );
      if (get(now, 'connected') === true) {
        break;
      }
      await delay(100);
    }
    const create = async (resourceType: string): Promise<string> =>
      textOf(
        await server.request(
          'tools/call',
          {
            name: 'resource_edit',
            arguments: { projectPath: project, op: 'create', resourcePath: 'made.tres', resourceType },
          },
          30_000,
        ),
      ) ?? '';
    const declared = await create('LampNote');
    assert.match(
      declared,
      /: LampNote is neither an engine class nor a class_name in the project's class list\./,
      declared,
    );
    assert.match(
      declared,
      /LampNote is declared in this project and missing from \.godot\/global_script_class_cache\.cfg, so a game launched now would not resolve it either\. Try editor_rescan first/,
      declared,
    );
    const undeclared = await create('Statz');
    assert.match(
      undeclared,
      /: Statz is neither an engine class nor a class_name in the project's class list\.$/,
      undeclared,
    );
    assert.deepEqual(asked, ['LampNote', 'Statz'], 'both creates reached the editor');
  } finally {
    editor?.terminate();
    await server.stop();
    rmSync(project, { recursive: true, force: true });
  }
}

export function testTheEditorIsOfferedWhereItCanAnswer(): void {
  const offered = new Set<string>();
  for (const spec of TOOL_SPECS) {
    if (spec.parameters['from'] === undefined) {
      continue;
    }
    for (const op of Object.keys(spec.operations ?? {})) {
      if (opTakes(spec, op, 'from')) {
        offered.add(`${spec.name} ${op}`);
      }
    }
  }
  const answerable = new Set([
    ...Object.entries(EDITOR_ANSWERS).flatMap(([tool, ops]) => Object.keys(ops).map((op) => `${tool} ${op}`)),
    // These read the open scene through their editor call.
    'scene_node get',
    'scene_node measure',
    'scene_node run',
  ]);
  assert.ok(answerable.size > 0, 'no op has an editor side, so this compared two empty sets');
  assert.deepEqual([...offered].toSorted(), [...answerable].toSorted());
}

export async function testAReadAskedOfTheEditorIsNotAnsweredFromDisk(): Promise<void> {
  const server = new ServerProcess();
  try {
    await server.initialize('regression-test');
    const asked = await server.request('tools/call', {
      name: 'project_settings',
      arguments: { projectPath: '/p', op: 'get', setting: 'application/config/name', from: 'editor' },
    });
    const refused = textOf(asked) ?? JSON.stringify(asked);
    assert.match(refused, /^Editor not connected: no Godot editor/, `it says why it cannot: ${refused}`);
    assert.match(refused, /was asked of the editor/, `and that the editor was what was asked: ${refused}`);
    assert.match(refused, /from: "disk"/, `and what to pass to read the file instead: ${refused}`);

    const unasked = await server.request('tools/call', {
      name: 'project_settings',
      arguments: { projectPath: '/p', op: 'get', setting: 'application/config/name' },
    });
    const went = textOf(unasked) ?? JSON.stringify(unasked);
    assert.match(went, /Not a Godot project: \/p/, `the default reading is disk: ${went}`);
  } finally {
    await server.stop();
  }
}

export async function testASaveFromTheEditorIsRefusedWithNoEditor(): Promise<void> {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'gdharness-save-no-editor-')));
  const scene = join(project, 'card.tscn');
  const bytes = '[gd_scene format=3]\n\n[node name="Card" type="Node2D"]\n';
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="NoEditor"\n',
  );
  writeFileSync(scene, bytes);
  const server = new ServerProcess();
  try {
    await server.initialize('regression-test');
    const asked = await server.request('tools/call', {
      name: 'scene_create',
      arguments: { projectPath: project, op: 'save', scenePath: 'card.tscn', from: 'editor' },
    });
    const refused = textOf(asked) ?? JSON.stringify(asked);
    assert.match(refused, /Editor not connected/, `it says no editor is there: ${refused}`);
    assert.match(refused, /Leave from out/, `and how to save the file instead: ${refused}`);
    assert.match(refused, /editor_launch/, `and what opens an editor: ${refused}`);
    assert.equal(readFileSync(scene, 'utf8'), bytes, 'the scene is as it was');
  } finally {
    await server.stop();
    sweep(project);
  }
}

export async function testACallWaitsOutTheEditorsProgressTask(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('editor progress task regression skipped (Godot not found)');
    return;
  }
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'gdharness-editor-task-')));
  const home = join(project, 'home');
  mkdirSync(home);
  writeFileSync(join(home, '.gdignore'), '');
  installAddons(project);
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="EditorTask"\n\n[editor_plugins]\n\n' +
      'enabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
  );
  const scenes = Array.from({ length: 6 }, (_, at) => `scene_${String(at)}.tscn`);
  for (const scene of scenes) {
    writeFileSync(join(project, scene), '[gd_scene format=3]\n\n[node name="Root" type="Node"]\n');
  }
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_DAP_PORT: String(await reservePort()),
      HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      LOCALAPPDATA: home,
      XDG_CONFIG_HOME: home,
      XDG_DATA_HOME: home,
      XDG_CACHE_HOME: home,
      GDHARNESS_RUNTIME_DIR: join(home, 'runtime'),
    },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request('tools/call', { name, arguments: args }, 240_000);
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('editor-task');
    const opened = await call('editor_launch', { op: 'open', projectPath: project, hidden: true });
    assert.notEqual(get(opened.result, 'isError'), true, textOf(opened) ?? '');
    let connected = false;
    for (let waited = 0; waited < 180_000 && !connected; waited += 500) {
      await delay(500);
      connected = get(parseTextContent(await call('editor_status', {})), 'editor', 'connected') === true;
    }
    assert.ok(connected, 'the hidden editor connected');
    const made = join(home, 'gdharness', 'script-docs');
    assert.ok(
      existsSync(made) && readdirSync(made).some((name) => /^[0-9a-f]{16}\.res$/.test(name)),
      `the hidden editor's empty script reference cache was made: ${existsSync(made) ? readdirSync(made).join(', ') : 'no folder'}`,
    );

    const classes = 40;
    const added = await addsInFlightWhileTheEditorRegistersNewClasses({
      call,
      project,
      scenes,
      server,
      classes,
    });
    await theEditorFinishesScanningAndEachSceneKeptItsAdds({ call, project, scenes, added, classes });
  } finally {
    await call('editor_launch', { op: 'close' }).catch(() => undefined);
    await server.stop();
    for (const { pid } of await endEnginesUnder(project)) {
      console.log(`ended engine ${pid}, which was still holding the editor task fixture`);
    }
    sweep(project);
  }
}

interface EditorTaskAdds {
  call: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  project: string;
  scenes: string[];
  classes: number;
}

async function addsInFlightWhileTheEditorRegistersNewClasses(
  fixture: EditorTaskAdds & { server: ServerProcess },
): Promise<string[][]> {
  const { call, project, scenes, server, classes } = fixture;
  mkdirSync(join(project, 'many'));
  for (let at = 0; at < classes; at += 1) {
    writeFileSync(
      join(project, 'many', `many_${String(at)}.gd`),
      `class_name GdhMany${String(at)}\nextends RefCounted\n\nvar held: int = ${String(at)}\n`,
    );
  }
  const until = Date.now() + 8000;
  const added: string[][] = scenes.map(() => []);
  const refused: string[] = [];
  await Promise.all(
    scenes.map(async (scene, which) => {
      for (let at = 0; (Date.now() < until || at < 3) && refused.length === 0; at += 1) {
        const name = `Added${String(at)}`;
        const reply = await call('scene_node', {
          projectPath: project,
          scenePath: `res://${scene}`,
          op: 'add',
          nodeType: 'Node',
          nodeName: name,
        });
        if (get(reply.result, 'isError') === true) {
          refused.push(`${scene} ${name}: ${textOf(reply) ?? ''}`);
        } else {
          added[which]?.push(name);
        }
      }
    }),
  );
  const log = readFileSync(join(project, '.godot', 'gdharness-editor.log'), 'utf8');
  assert.doesNotMatch(
    log,
    /Task '\w+' already exists|Do not use progress dialog/,
    `no call ran inside the editor's task: ${log.slice(0, 3000)}`,
  );
  const bridgeSaid = server.stderr
    .split('\n')
    .filter((line) => line.includes('GodotBridge'))
    .join('\n');
  assert.deepEqual(
    refused,
    [],
    `every add was answered. The editor's log ends: ${log.slice(-4000)}\nThe bridge said: ${bridgeSaid.slice(-4000)}`,
  );
  return added;
}

async function theEditorFinishesScanningAndEachSceneKeptItsAdds(
  fixture: EditorTaskAdds & { added: string[][] },
): Promise<void> {
  const { call, project, scenes, added, classes } = fixture;
  let idle = false;
  for (let waited = 0; waited < 120_000 && !idle; waited += 500) {
    const scan = get(parseTextContent(await call('editor_status', {})), 'editor', 'scan');
    idle = get(scan, 'scanning') === false && get(scan, 'importing') === false;
    if (!idle) {
      await delay(500);
    }
  }
  assert.ok(idle, 'the editor finished scanning');
  assert.ok(
    added.every((names) => names.length >= 3),
    `each scene took its adds: ${JSON.stringify(added)}`,
  );
  const cache = readFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'utf8');
  assert.ok(
    cache.includes(`GdhMany${String(classes - 1)}`),
    'the editor registered the new classes, which is the task the adds met',
  );
  for (const [which, scene] of scenes.entries()) {
    const saved = readFileSync(join(project, scene), 'utf8');
    for (const name of added[which] ?? []) {
      assert.ok(
        saved.includes(`[node name="${name}" type="Node" parent="."`),
        `${scene} holds ${name}: ${saved}`,
      );
    }
  }
}

export async function testTheEditorAnswersOnlyForItsOwnProject(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
  const open = mkdtempSync(join(tmpdir(), 'gdharness-editor-has-this-'));
  writeFileSync(join(open, 'project.godot'), 'config_version=5\n');
  const elsewhere = mkdtempSync(join(tmpdir(), 'gdharness-editor-has-not-'));
  let editor: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`, portKeyHeaders(port));
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });

    const asked: string[] = [];
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      asked.push(String(message['tool']));
      socket.send(
        JSON.stringify({
          type: 'tool_result',
          id: message['id'],
          success: true,
          result: { ok: true, nodes: [], answered_by: 'the fixture editor' },
        }),
      );
    });
    socket.send(JSON.stringify(greeting(open, { editor_pid: FAKE_EDITOR_PID })));

    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows =
        text(get(parseTextContent(status), 'editor', 'projectPath')) === open &&
        get(parseTextContent(status), 'editor', 'connected') === true;
    }
    assert.ok(knows, 'the fixture editor should have told the server its project, or this proves nothing');

    const other = await server.request('tools/call', {
      name: 'project_settings',
      arguments: { op: 'get', projectPath: elsewhere, setting: 'application/config/name', from: 'editor' },
    });
    const refused = textOf(other) ?? JSON.stringify(other);
    assert.ok(
      refused.includes(`the editor on this bridge (pid ${FAKE_EDITOR_PID}) has`),
      `the refusal names the open project and what holds it: ${refused}`,
    );
    assert.match(refused, /gdharness-editor-has-not/, `and the one that was asked for: ${refused}`);
    assert.equal(
      asked.includes('get_project_setting'),
      false,
      'and the editor was never asked about a project it cannot see',
    );

    const its = await server.request('tools/call', {
      name: 'scene_node',
      arguments: { op: 'get', projectPath: open, scenePath: 'res://main.tscn', nodePath: '.' },
    });
    assert.equal(
      text(get(parseTextContent(its), 'answered_by')),
      'the fixture editor',
      `the editor's own project is served: ${textOf(its) ?? JSON.stringify(its)}`,
    );
    assert.deepEqual(
      asked.filter((one) => one === 'get_node_properties'),
      ['get_node_properties'],
      'and the call reached the editor exactly once',
    );
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(elsewhere);
    sweep(open);
  }
}
