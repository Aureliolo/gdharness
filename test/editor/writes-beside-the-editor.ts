import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hook, writeWatched } from '../support/editor/hook.js';
import { fileText, nodeBody, nodePaths } from '../support/editor/scene-reads.js';
import type { Editor } from '../support/editor/session.js';
import { asArray, get, text } from '../support/json.js';

export async function testAReloadedScriptIsNotWrittenBackByTheNextSave({
  call,
  project,
}: Editor): Promise<void> {
  const script = join(project, 'resaved', 'held.gd');
  const addons = [
    'scene_file.gd',
    'scene_settling.gd',
    'opened_scene.gd',
    'scene_saving.gd',
    'stale_parameters.gd',
    'unmade_connections.gd',
    'missing_resources.gd',
    'script_classes.gd',
    'editor_files.gd',
    'disk_paths.gd',
  ].map((name) => join(project, 'addons', 'gdharness_editor', name));
  mkdirSync(join(project, 'resaved'), { recursive: true });
  writeFileSync(script, 'extends Node2D\n\nfunc ring() -> int:\n\treturn 1\n');
  writeFileSync(
    join(project, 'resaved', 'held.tscn'),
    '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://resaved/held.gd" id="1_held"]\n\n' +
      '[node name="Held" type="Node2D"]\nscript = ExtResource("1_held")\n',
  );
  try {
    await call('editor_rescan', { projectPath: project });
    await hook(project, { op: 'open', path: 'res://resaved/held.tscn' });
    const reloaded = await call('editor_rescan', {
      projectPath: project,
      reloadScript: 'res://resaved/held.gd',
    });
    assert.equal(get(reloaded, 'reloadProblem'), undefined, text(reloaded));

    const edited = 'extends Node2D\n\nfunc ring() -> int:\n\treturn 2\n';
    writeWatched(script, edited);
    const addonWritten = addons.map((addon) => statSync(addon).mtimeMs);
    await call('scene_create', { projectPath: project, scenePath: 'res://resaved/held.tscn', op: 'save' });
    assert.equal(
      fileText(project, 'resaved/held.gd'),
      edited,
      'the save kept the edit made outside the editor',
    );
    assert.deepEqual(
      addons.map((addon) => statSync(addon).mtimeMs),
      addonWritten,
      "the save left the addon's own script alone",
    );

    writeWatched(script, 'extends Node2D\n\nfunc ring( -> int:\n\treturn 3\n');
    const broken = await call('editor_rescan', {
      projectPath: project,
      reloadScript: 'res://resaved/held.gd',
    });
    assert.notEqual(get(broken, 'reloadProblem'), undefined, text(broken));
    const mended = 'extends Node2D\n\nfunc ring() -> int:\n\treturn 3\n';
    writeWatched(script, mended);
    await call('scene_create', { projectPath: project, scenePath: 'res://resaved/held.tscn', op: 'save' });
    assert.equal(
      fileText(project, 'resaved/held.gd'),
      mended,
      'the save kept the edit made outside the editor after a failed reload',
    );

    writeFileSync(
      join(project, 'resaved', 'quitting.tscn'),
      '[gd_scene format=3]\n\n[node name="Menu" type="Control"]\n\n[node name="Quit" type="Button" parent="."]\n\n' +
        '[connection signal="pressed" from="Quit" to="." method="_on_quit" binds= [3]]\n',
    );
    await call('editor_rescan', { projectPath: project });
    const relabelled = await call('scene_node', {
      projectPath: project,
      op: 'set',
      scenePath: 'res://resaved/quitting.tscn',
      nodePath: 'Quit',
      properties: { text: 'Quit' },
    });
    assert.equal(typeof get(relabelled, 'unmadeConnections'), 'string', text(relabelled));
    const afterNote = addons.map((addon) => statSync(addon).mtimeMs);
    await call('scene_create', { projectPath: project, scenePath: 'res://resaved/held.tscn', op: 'save' });
    assert.deepEqual(
      addons.map((addon) => statSync(addon).mtimeMs),
      afterNote,
      "the save after a note left the addon's own script alone",
    );
  } finally {
    await hook(project, { op: 'open', path: 'res://main.tscn' });
    rmSync(join(project, 'resaved'), { recursive: true, force: true });
    await call('editor_rescan', { projectPath: project });
  }
}

export async function testAWriteKeepsWhatTheSceneComesFrom({
  call,
  refusal,
  project,
}: Editor): Promise<void> {
  const inherited = { projectPath: project, scenePath: 'res://layers/inherited.tscn' };
  await call('scene_node', { ...inherited, op: 'add', nodeType: 'Node2D', nodeName: 'Added' });
  const child = fileText(project, 'layers/inherited.tscn');
  assert.match(child, /\[node name="Base" [^\]]*instance=ExtResource/, `the scene still inherits: ${child}`);
  assert.doesNotMatch(child, /name="Given"/, `and holds no copy of the node its base gives it: ${child}`);
  assert.match(child, /\[node name="Added" type="Node2D" parent="\."/, `while the add is in it: ${child}`);

  const host = { projectPath: project, scenePath: 'res://layers/host.tscn' };
  await call('scene_node', { ...host, op: 'add', nodeType: 'Node', nodeName: 'Extra' });
  const hosting = fileText(project, 'layers/host.tscn');
  assert.equal(nodeBody(hosting, 'Part'), '', `the instance should carry no overrides: ${hosting}`);
  assert.doesNotMatch(hosting, /\[node name="Part" type=/, `nor be saved as a node of its own: ${hosting}`);

  const before = fileText(project, 'layers/host.tscn');
  const foreign = /Part\/Inner belongs to the scene instanced at Part \(res:\/\/layers\/part\.tscn\)/;
  const inside = { ...host, nodePath: 'Part/Inner' };
  assert.match(
    await refusal('scene_node', { ...inside, op: 'set', properties: { position: { x: 9, y: 9 } } }),
    foreign,
  );
  const made =
    /Part\/Inner is inside the scene instanced at Part \(res:\/\/layers\/part\.tscn\), which creates it again on load\./;
  assert.match(await refusal('scene_node', { ...inside, op: 'delete' }), made);
  assert.match(await refusal('scene_node', { ...inside, op: 'reparent', newParentPath: '.' }), made);
  assert.match(
    await refusal('scene_signal', {
      ...host,
      op: 'connect',
      sourceNodePath: 'Part/Inner',
      signalName: 'ready',
      targetNodePath: '.',
      methodName: 'queue_free',
    }),
    foreign,
  );
  assert.match(
    await refusal('scene_node', { ...inherited, op: 'delete', nodePath: 'Given' }),
    /Given is made by res:\/\/layers\/base\.tscn, a scene res:\/\/layers\/inherited\.tscn inherits/,
  );
  assert.match(
    await refusal('scene_node', { ...host, op: 'reparent', nodePath: 'Panel', newParentPath: 'Panel/Leaf' }),
    /Panel cannot go under Panel\/Leaf, which is itself or inside it/,
  );
  assert.equal(fileText(project, 'layers/host.tscn'), before, 'and no refusal should have touched the file');

  await call('scene_node', {
    ...host,
    op: 'set',
    nodePath: 'Part',
    properties: { position: { x: 1, y: 2 } },
  });
  assert.equal(nodeBody(fileText(project, 'layers/host.tscn'), 'Part'), 'position = Vector2(1, 2)');

  await call('scene_node', { ...host, op: 'reparent', nodePath: 'Part', newParentPath: 'Panel' });
  await call('scene_node', { ...host, op: 'duplicate', nodePath: 'Panel/Part', newName: 'Twin' });
  const moved = fileText(project, 'layers/host.tscn');
  assert.match(moved, /\[node name="Part" parent="Panel"[^\]]*instance=ExtResource/, `moved: ${moved}`);
  assert.match(moved, /\[node name="Twin" parent="Panel"[^\]]*instance=ExtResource/, `copied: ${moved}`);
  assert.doesNotMatch(moved, /name="Inner"/, `and neither carries the instance's own node: ${moved}`);
}

export async function testAHeldSceneIsWrittenFromItsFile({ call, project }: Editor): Promise<void> {
  const held = await hook(project, { op: 'hold', path: 'res://layers/held.tscn' });
  assert.equal(get(held, 'cached'), true, `the editor should hold the scene: ${JSON.stringify(held)}`);

  const scene = { projectPath: project, scenePath: 'res://layers/held.tscn' };
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Node2D', nodeName: 'First' });
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Node2D', nodeName: 'Second' });
  const written = fileText(project, 'layers/held.tscn');
  assert.match(written, /name="First"/, `the second write should keep the first: ${written}`);
  assert.match(written, /name="Second"/, `and add its own: ${written}`);
  assert.deepEqual(nodePaths(get(await call('scene_tree', scene), 'tree')), ['.', 'First', 'Second']);

  const holding = await hook(project, { op: 'held', path: 'res://layers/held.tscn' });
  assert.deepEqual(
    get(holding, 'children'),
    ['First', 'Second'],
    `the held copy: ${JSON.stringify(holding)}`,
  );

  writeFileSync(
    join(project, 'layers', 'held.tscn'),
    `${written}\n[node name="Outside" type="Node2D" parent="."]\n`,
  );
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Node2D', nodeName: 'Third' });
  const after = fileText(project, 'layers/held.tscn');
  assert.match(after, /name="Outside"/, `a write should keep what was changed on disk: ${after}`);
  assert.match(after, /name="Third"/, `and add its own: ${after}`);
}

export async function testAMoveBringsTheEditorAlong({ call, project }: Editor): Promise<void> {
  const dir = join(project, 'moving');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'hero.tscn'),
    '[gd_scene format=3]\n\n[node name="Hero" type="Node2D"]\n\n[node name="Sprite" type="Sprite2D" parent="."]\n',
  );
  writeFileSync(
    join(dir, 'stage.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="PackedScene" path="res://moving/hero.tscn" id="1_hero"]\n\n[node name="Stage" type="Node2D"]\n\n[node name="Hero" parent="." instance=ExtResource("1_hero")]\n',
  );
  writeFileSync(join(dir, 'mover.gd'), 'extends Node\n');
  await call('editor_rescan', { projectPath: project });
  await call('project_settings', {
    projectPath: project,
    op: 'add_autoload',
    name: 'Mover',
    path: 'res://moving/mover.gd',
  });
  const held = await hook(project, { op: 'hold', path: 'res://moving/hero.tscn' });
  assert.equal(get(held, 'cached'), true, `the editor should hold the scene: ${JSON.stringify(held)}`);
  await hook(project, { op: 'open', path: 'res://moving/hero.tscn' });
  const opened = await hook(project, { op: 'open', path: 'res://moving/stage.tscn' });
  assert.ok(
    asArray(get(opened, 'open')).includes('res://moving/stage.tscn'),
    `both scenes should be open: ${JSON.stringify(opened)}`,
  );

  const moved = await call('resource_edit', {
    op: 'move',
    projectPath: project,
    resourcePath: 'res://moving',
    newPath: 'res://moved',
  });
  assert.equal(get(moved, 'ok'), true, `the move settled: ${JSON.stringify(moved)}`);

  const tabs = await hook(project, { op: 'report', path: 'res://moved/stage.tscn' });
  const open = asArray(get(tabs, 'open')).map(String);
  assert.ok(
    open.includes('res://moved/stage.tscn') && open.includes('res://moved/hero.tscn'),
    `the tabs are named for the new paths: ${JSON.stringify(tabs)}`,
  );
  assert.ok(!open.some((path) => path.startsWith('res://moving/')), JSON.stringify(tabs));
  assert.deepEqual(get(tabs, 'children'), ['Hero'], 'the reloaded stage still instances the hero');
  const holding = await hook(project, { op: 'held', path: 'res://moved/hero.tscn' });
  assert.deepEqual(
    get(holding, 'children'),
    ['Sprite'],
    `the cached scene is held at its new path: ${JSON.stringify(holding)}`,
  );

  const autoload = await call('project_settings', {
    projectPath: project,
    op: 'get',
    setting: 'autoload/Mover',
    from: 'editor',
  });
  assert.equal(get(autoload, 'value'), '*res://moved/mover.gd', JSON.stringify(autoload));
  const saved = await hook(project, { op: 'save_settings' });
  assert.equal(get(saved, 'saved'), true, JSON.stringify(saved));
  assert.match(
    fileText(project, 'project.godot'),
    /^Mover="\*res:\/\/moved\/mover\.gd"$/m,
    'a settings save by the editor keeps the new path',
  );

  await call('scene_node', {
    projectPath: project,
    scenePath: 'res://moved/stage.tscn',
    op: 'add',
    nodeType: 'Node2D',
    nodeName: 'Added',
  });
  assert.match(fileText(project, 'moved/stage.tscn'), /path="res:\/\/moved\/hero\.tscn"/);
  const scenesSaved = await hook(project, { op: 'save_scenes' });
  assert.equal(get(scenesSaved, 'saved'), true, JSON.stringify(scenesSaved));
  assert.ok(!existsSync(dir), 'an editor saving every open tab does not recreate the old directory');
  assert.match(fileText(project, 'moved/stage.tscn'), /path="res:\/\/moved\/hero\.tscn"/);

  assert.deepEqual(
    asArray(get(moved, 'editor', 'retargetedTabs'))
      .map(String)
      .toSorted(),
    ['res://moving/hero.tscn', 'res://moving/stage.tscn'],
    JSON.stringify(get(moved, 'editor')),
  );
  assert.deepEqual(
    get(moved, 'editor', 'reloadedScenes'),
    ['res://moved/hero.tscn', 'res://moved/stage.tscn'],
    `every moved tab is read again, which is what names it for its new path: ${JSON.stringify(moved)}`,
  );
  assert.ok(
    asArray(get(moved, 'editor', 'settingsAdopted')).includes('autoload/Mover'),
    JSON.stringify(get(moved, 'editor')),
  );

  await call('project_settings', { projectPath: project, op: 'remove_autoload', name: 'Mover' });
}

export async function testAnEditInTheEditorIsKept({ call, refusal, project }: Editor): Promise<void> {
  const path = 'res://layers/edited.tscn';
  const edited = { projectPath: project, scenePath: path };
  const opened = await hook(project, { op: 'edit', path, node: 'ByHand' });
  assert.deepEqual(get(opened, 'unsaved'), [path], `the edit should be unsaved: ${JSON.stringify(opened)}`);
  const tabsOf = async (): Promise<unknown[]> => {
    const shown = get(await call('editor_status', {}), 'editor');
    const open = asArray(get(shown, 'openScenes'));
    return [open.includes(path), open.includes(''), get(shown, 'editedScene'), get(shown, 'unsavedScenes')];
  };
  assert.deepEqual(
    await tabsOf(),
    [true, false, path, [path]],
    'editor_status names the open, shown and unsaved',
  );

  const before = fileText(project, 'layers/edited.tscn');
  assert.match(
    await refusal('scene_node', { ...edited, op: 'add', nodeType: 'Node', nodeName: 'ByTool' }),
    /res:\/\/layers\/edited\.tscn has unsaved changes in the editor/,
  );
  assert.equal(fileText(project, 'layers/edited.tscn'), before, 'the refusal should leave the file');
  const kept = await hook(project, { op: 'report', path });
  assert.deepEqual(get(kept, 'children'), ['ByHand'], `and the edit in the editor: ${JSON.stringify(kept)}`);

  const saved = await call('scene_create', { ...edited, op: 'save' });
  assert.equal(
    get(saved, 'from'),
    'editor',
    `a save should be of the editor's copy: ${JSON.stringify(saved)}`,
  );
  assert.equal(get(saved, 'unsavedInEditor'), false, 'and leave nothing unsaved');
  assert.match(fileText(project, 'layers/edited.tscn'), /name="ByHand"/, 'so the file holds the edit');

  await call('scene_node', { ...edited, op: 'add', nodeType: 'Node', nodeName: 'ByTool' });
  await hook(project, { op: 'open', path: 'res://layers/tab.tscn' });
  await call('scene_node', { ...edited, op: 'add', nodeType: 'Node', nodeName: 'Behind' });
  const behind = await hook(project, { op: 'report', path });
  assert.deepEqual(
    get(behind, 'children'),
    ['ByHand', 'ByTool', 'Behind'],
    `the tab behind should show the write: ${JSON.stringify(behind)}`,
  );
  assert.equal(get(behind, 'current'), 'res://layers/tab.tscn', 'without being brought to the front');

  await hook(project, { op: 'edit', path, node: 'Late' });
  await hook(project, { op: 'open', path: 'res://layers/tab.tscn' });
  await call('scene_create', { ...edited, op: 'save' });
  assert.match(fileText(project, 'layers/edited.tscn'), /name="Late"/, 'the save should write the edit');
  const after = await hook(project, { op: 'report', path });
  assert.equal(
    get(after, 'current'),
    'res://layers/tab.tscn',
    `the tab in front stays: ${JSON.stringify(after)}`,
  );
  assert.deepEqual(get(after, 'unsaved'), [], 'with nothing left unsaved');
  assert.deepEqual(await tabsOf(), [true, false, 'res://layers/tab.tscn', []], 'and editor_status says so');

  const closed = await hook(project, { op: 'close_all', path: '' });
  assert.deepEqual(
    get(closed, 'open'),
    [''],
    `the editor lists its new tab by no path: ${JSON.stringify(closed)}`,
  );
  const bare = get(await call('editor_status', {}), 'editor');
  assert.deepEqual(
    [get(bare, 'openScenes'), get(bare, 'editedScene'), get(bare, 'unsavedScenes')],
    [[], null, []],
    `and editor_status lists no scene: ${JSON.stringify(bare)}`,
  );

  await hook(project, { op: 'open', path: 'res://main.tscn' });
}

export async function testAWriteWaitsForTheEditorsScan({ call, project }: Editor): Promise<void> {
  let gate: unknown = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    gate = await hook(project, { op: 'scan_gate' });
    if (get(gate, 'idle') === true && get(gate, 'scanning') === true && get(gate, 'stillScanning') === true) {
      break;
    }
    await delay(250);
  }
  assert.deepEqual(
    [get(gate, 'idle'), get(gate, 'scanning'), get(gate, 'stillScanning')],
    [true, true, true],
    `the hook should have caught the editor idle and read the gate while its scan ran: ${JSON.stringify(gate)}`,
  );
  assert.deepEqual(
    [get(gate, 'due'), get(gate, 'scanningWhileDue'), get(gate, 'turnedAwayWhileDue')],
    [true, false, false],
    `a scan asked for during a call is due and not started, so the rest of the call can still save: ${JSON.stringify(gate)}`,
  );
  assert.deepEqual(
    [get(gate, 'addNode'), get(gate, 'createResource'), get(gate, 'scanStatus'), get(gate, 'playingStatus')],
    [true, true, false, false],
    `while the scan runs, the calls that save are turned away and the ones that wait on it are not: ${JSON.stringify(gate)}`,
  );

  let after: unknown = null;
  for (let waited = 0; waited < 10_000; waited += 100) {
    after = await hook(project, { op: 'scan_due' });
    if (get(after, 'due') === false) {
      break;
    }
    await delay(100);
  }
  assert.equal(
    get(after, 'due'),
    false,
    `the scan asked for was started once the one running ended: ${JSON.stringify(after)}`,
  );

  const scene = { projectPath: project, scenePath: 'res://scan_gate.tscn' };
  await call('scene_create', { ...scene, rootNodeType: 'Node2D' });
  const added = await call('scene_node', { ...scene, op: 'add', nodeType: 'Sprite2D', nodeName: 'Picture' });
  assert.equal(
    get(added, 'nodePath'),
    'Picture',
    `a write asked for beside a scan is made: ${JSON.stringify(added)}`,
  );
}

export async function testAScanWaitsOutAProgressTask({ project }: Editor): Promise<void> {
  const state = async (): Promise<unknown> => await hook(project, { op: 'task_state' });
  let before: unknown = null;
  for (let waited = 0; waited < 30_000; waited += 250) {
    before = await state();
    if (
      [get(before, 'due'), get(before, 'scanning'), get(before, 'importing')].every((one) => one === false)
    ) {
      break;
    }
    await delay(250);
  }
  assert.deepEqual(
    [get(before, 'due'), get(before, 'scanning'), get(before, 'importing')],
    [false, false, false],
    `the editor settled before the task: ${JSON.stringify(before)}`,
  );
  let held: unknown = null;
  try {
    const opened = await hook(project, { op: 'task_open' });
    assert.deepEqual(
      [get(opened, 'found'), get(opened, 'inATask')],
      [true, true],
      `the hook found the dialog and the addon reads it as a task: ${JSON.stringify(opened)}`,
    );
    assert.deepEqual(
      [get(opened, 'addNode'), get(opened, 'scanStatus')],
      [true, false],
      `during the task a call that saves is turned away and a status read is not: ${JSON.stringify(opened)}`,
    );
    assert.deepEqual(
      get(opened, 'busyWith'),
      ['running its task "Probing the editor"', 'Probing the editor...\nstep one'],
      `the busy answer names the task, with a mark holding its step: ${JSON.stringify(opened)}`,
    );
    await delay(1500);
    held = await state();
  } finally {
    const closed = await hook(project, { op: 'task_close' });
    assert.equal(get(closed, 'inATask'), false, `the dialog was put away: ${JSON.stringify(closed)}`);
  }
  assert.deepEqual(
    [get(held, 'due'), get(held, 'scanning'), get(held, 'importing')],
    [true, false, false],
    `the scan waits while the task is open, with nothing else holding it: ${JSON.stringify(held)}`,
  );
  let after: unknown = null;
  for (let waited = 0; waited < 10_000; waited += 100) {
    after = await state();
    if (get(after, 'due') === false) {
      break;
    }
    await delay(100);
  }
  assert.equal(get(after, 'due'), false, `and starts once the task is over: ${JSON.stringify(after)}`);
}

export async function testABakeReadsOnlyItsOwnScene({ call, project }: Editor): Promise<void> {
  await hook(project, { op: 'open', path: 'res://nav/other.tscn' });
  const baked = await call('scene_node', {
    projectPath: project,
    scenePath: 'res://nav/grouped.tscn',
    op: 'bake_navigation',
    nodePath: 'Region',
  });
  assert.equal(get(baked, 'savedTo'), 'res://nav/outline.tres', text(baked));
  const saved = fileText(project, 'nav/outline.tres');
  const listed = /^vertices = PackedVector2Array\(([^)]*)\)/m.exec(saved)?.[1] ?? '';
  const numbers = listed.split(',').map(Number);
  const points = numbers.flatMap((x, at) => (at % 2 === 0 ? [[x, numbers[at + 1] ?? Number.NaN]] : []));
  assert.ok(
    points.some(([x = 0, y = 0]) => Math.hypot(x - 150, y - 150) <= 41),
    `the scene's own pillar is carved out: ${listed}`,
  );
  const inOthers = points.filter(([x = 0, y = 0]) => x >= 219 && x <= 281 && y >= 19 && y <= 81);
  assert.deepEqual(inOthers, [], `the open scene's wall is not carved: ${listed}`);
}
