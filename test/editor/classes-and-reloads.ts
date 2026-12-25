import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { hook } from '../support/editor/hook.js';
import { PEAL_GD, TOWER_GD } from '../support/editor/project.js';
import { fileText } from '../support/editor/scene-reads.js';
import type { Editor } from '../support/editor/session.js';
import { asArray, asString, get, text } from '../support/json.js';

export async function testAClassWrittenUnderTheEditorNeedsARescan({ call, project }: Editor): Promise<void> {
  writeFileSync(
    join(project, 'chime.gd'),
    ['class_name Chime', 'extends Node', '', '', 'func strike() -> void:', '\tpass', ''].join('\n'),
  );
  writeFileSync(
    join(project, 'striker.gd'),
    [
      'extends Node',
      '',
      'var chime: Chime = Chime.new()',
      '',
      '',
      'func go() -> void:',
      '\tchime.strike()',
      '',
    ].join('\n'),
  );

  const rebuilt = await call('project_import', { projectPath: project, op: 'refresh_classes' });
  assert.deepEqual(get(rebuilt, 'added'), ['Chime'], `the cache should gain it: ${JSON.stringify(rebuilt)}`);

  const readStriker = async (): Promise<unknown> => {
    await delay(2500);
    return await call('script_diagnostics', { projectPath: project, scriptPath: 'res://striker.gd' });
  };
  const namesChime = (answered: unknown): boolean =>
    asArray(get(answered, 'diagnostics'))
      .map((entry) => asString(get(entry, 'message'), 'message'))
      .some((message) => message.includes('Chime'));

  const before = await readStriker();
  assert.ok(
    namesChime(before),
    `the editor should not resolve a class written under it: ${JSON.stringify(before)}`,
  );
  assert.deepEqual(
    get(before, 'typesTheEditorHasNotLoaded'),
    [{ type: 'Chime', declaredIn: 'res://chime.gd', inTheClassCache: true }],
    `and the answer should name it, with the cache answer that picks the remedy: ${JSON.stringify(before)}`,
  );
  assert.match(
    asString(get(before, 'staleAnalysis'), 'staleAnalysis'),
    /editor_rescan/,
    'and should send the caller to the cheap remedy rather than to a restart',
  );

  for (const attemptNumber of [1, 2]) {
    assert.ok(
      namesChime(await readStriker()),
      `waiting alone should not clear it (attempt ${attemptNumber}), or the rescan below is being credited with time passing`,
    );
  }

  await call('editor_rescan', { projectPath: project });
  const after = await readStriker();
  assert.equal(
    namesChime(after),
    false,
    `editor_rescan should make the editor resolve it, with no restart: ${JSON.stringify(after)}`,
  );
  assert.equal(get(after, 'typesTheEditorHasNotLoaded'), undefined, 'and the answer should stop naming it');
  assert.equal(get(after, 'clean'), true, JSON.stringify(after));
}

export async function testAMethodScriptEditAddsIsSeenByTheEditor({ call, project }: Editor): Promise<void> {
  const script = 'res://chime.gd';
  writeFileSync(
    join(project, 'chime.gd'),
    ['extends Node', '', '', 'func ring() -> void:', '\tpass', ''].join('\n'),
  );
  writeFileSync(
    join(project, 'chime.tscn'),
    [
      '[gd_scene load_steps=2 format=3]',
      '',
      `[ext_resource type="Script" path="${script}" id="1_chime"]`,
      '',
      '[node name="Chime" type="Node"]',
      'script = ExtResource("1_chime")',
      '',
      '[node name="Striker" type="Node" parent="."]',
      '',
    ].join('\n'),
  );
  try {
    await call('editor_rescan', { projectPath: project });
    const scene = { projectPath: project, scenePath: 'res://chime.tscn' };
    const connection = {
      sourceNodePath: 'Striker',
      signalName: 'renamed',
      targetNodePath: '.',
      methodName: '_on_struck',
    };
    const missing = await call('scene_signal', { ...scene, op: 'connect', ...connection });
    assert.equal(get(missing, 'methodFound'), false, `nothing declares it yet: ${text(missing)}`);
    const opened = await hook(project, { op: 'tab_open', path: script });
    assert.equal(get(opened, 'tabOpen'), true, `the script is open in a tab: ${JSON.stringify(opened)}`);

    const modify = (name: string): Promise<unknown> =>
      call('script_edit', {
        projectPath: project,
        scriptPath: script,
        op: 'modify',
        modifications: [{ type: 'add_function', name, body: 'pass' }],
      });
    const added = await modify('_on_struck');
    assert.equal(get(added, 'editorReloaded'), true, text(added));
    assert.equal(get(added, 'editorNote'), undefined, text(added));
    const found = await call('scene_signal', { ...scene, op: 'connect', ...connection });
    assert.equal(get(found, 'methodFound'), true, `the editor holds the script as written: ${text(found)}`);
    const shown = await hook(project, { op: 'tab_text', path: script });
    assert.match(
      String(get(shown, 'text')),
      /func _on_struck\(/,
      `and the tab shows it: ${JSON.stringify(shown)}`,
    );
    assert.equal(get(shown, 'unsaved'), false, JSON.stringify(shown));

    const typed = await hook(project, { op: 'tab_type', path: script });
    assert.equal(get(typed, 'unsaved'), true, `the tab holds unsaved edits: ${JSON.stringify(typed)}`);
    const over = await modify('_on_rung');
    assert.equal(get(over, 'unsavedInEditor'), true, text(over));
    assert.match(
      String(get(over, 'editorNote')),
      new RegExp(
        `^${script.replaceAll('.', '\\.')} is open in the editor's script tab with unsaved edits, and saving that tab there writes its text over what was written here`,
      ),
      text(over),
    );
    assert.equal(get(await hook(project, { op: 'tab_close', path: script }), 'closed'), true);
    assert.match(
      fileText(project, 'chime.gd'),
      /func _on_rung\(/,
      'closing the tab unsaved leaves the file as written',
    );
  } finally {
    rmSync(join(project, 'chime.gd'), { force: true });
    rmSync(join(project, 'chime.tscn'), { force: true });
    await call('editor_rescan', { projectPath: project });
  }
}

export async function testAMethodAddedToAnAnalysedTypeIsPickedUp({ call, project }: Editor): Promise<void> {
  const read = async (): Promise<unknown> => {
    await delay(2500);
    return await call('script_diagnostics', { projectPath: project, scriptPath: 'res://ringer.gd' });
  };

  const analysed = await read();
  assert.equal(
    get(analysed, 'clean'),
    true,
    `the dependent starts clean and analysed: ${JSON.stringify(analysed)}`,
  );

  const declaring = await call('script_diagnostics', {
    projectPath: project,
    scriptPath: 'res://bell.gd',
  });
  assert.equal(get(declaring, 'clean'), true, JSON.stringify(declaring));

  writeFileSync(
    join(project, 'bell.gd'),
    [
      'class_name Bell',
      'extends Node',
      '',
      'var clapper: Clapper = Clapper.new()',
      'var tolls: int = 0',
      '',
      '',
      'func toll() -> int:',
      '\ttolls += clapper.weight()',
      '\treturn tolls',
      '',
      '',
      'func silence() -> void:',
      '\ttolls = 0',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'ringer.gd'),
    [
      'class_name Ringer',
      'extends Node',
      '',
      'var bell: Bell = Bell.new()',
      '',
      '',
      'func ring_once() -> int:',
      '\treturn bell.toll()',
      '',
      '',
      'func hush() -> void:',
      '\tbell.silence()',
      '',
    ].join('\n'),
  );

  const analyserFirst = await read();
  const reloaded = await call('editor_rescan', {
    projectPath: project,
    reloadScript: 'res://bell.gd',
    listMembers: true,
  });
  assert.equal(get(reloaded, 'reloadProblem'), undefined, JSON.stringify(reloaded));
  assert.deepEqual(
    get(reloaded, 'methodsAdded'),
    ['silence'],
    `what the reload added: ${JSON.stringify(reloaded)}`,
  );
  const names = (field: string): string[] =>
    asArray(get(reloaded, field)).map((entry) => asString(entry, 'method'));

  assert.equal(
    get(analyserFirst, 'clean'),
    true,
    `the analyser should resolve the new method before any remedy: ${JSON.stringify(analyserFirst)}`,
  );
  assert.ok(
    !names('heldBeforeReload').includes('silence'),
    `while the built copy has not got it: ${names('heldBeforeReload').join(', ')}`,
  );
  assert.ok(
    names('heldBeforeReload').includes('toll'),
    'and should be a real copy of that script rather than an empty answer',
  );

  assert.ok(
    names('reloadedMethods').includes('silence'),
    `the recompiled copy should have the method added since it was built: ${names('reloadedMethods').join(', ')}`,
  );
  assert.ok(names('reloadedMethods').includes('toll'), 'and should still have the one it was built with');

  const grown = await read();
  assert.equal(
    get(grown, 'clean'),
    true,
    `a call to the new method resolves with nothing asked of the editor: ${JSON.stringify(grown)}`,
  );
  assert.equal(
    get(grown, 'contradictedByTheFile'),
    undefined,
    'and there is nothing for the contradiction check to name, because the editor kept up',
  );
}

export async function testAnEnumMemberAddedToAHeldTypeIsPickedUp({ call, project }: Editor): Promise<void> {
  const read = async (): Promise<unknown> => {
    await delay(2500);
    return await call('script_diagnostics', { projectPath: project, scriptPath: 'res://tower.gd' });
  };

  const analysed = await read();
  assert.equal(get(analysed, 'clean'), true, `the dependent starts clean: ${JSON.stringify(analysed)}`);
  const held = await call('editor_rescan', {
    projectPath: project,
    reloadScript: 'res://peal.gd',
    listMembers: true,
  });
  assert.ok(
    asArray(get(held, 'heldBeforeReload')).includes('chime'),
    `the editor should hold a built copy of Peal: ${JSON.stringify(held)}`,
  );
  assert.deepEqual(
    get(held, 'reloadedConstants'),
    ['Kind', 'Kind.LONG', 'Kind.SHORT', 'ROUNDS'],
    `and the reload names its constants, the enum's values under the enum: ${JSON.stringify(held)}`,
  );
  writeFileSync(join(project, 'knocker.gd'), 'extends Peal\n\nconst TONE: int = 3\n');
  const inherits = await call('editor_rescan', {
    projectPath: project,
    reloadScript: 'res://knocker.gd',
    listMembers: true,
  });
  assert.deepEqual(
    [get(inherits, 'reloadedConstants'), asArray(get(inherits, 'reloadedMethods')).includes('count')],
    [['Kind', 'Kind.LONG', 'Kind.SHORT', 'ROUNDS', 'TONE'], true],
    `a script's constants include those it inherits, as its methods do: ${JSON.stringify(inherits)}`,
  );
  const opened = await call('script_diagnostics', { projectPath: project, scriptPath: 'res://peal.gd' });
  assert.equal(get(opened, 'clean'), true, JSON.stringify(opened));

  writeFileSync(
    join(project, 'peal.gd'),
    PEAL_GD.join('\n')
      .replace('LONG }', 'LONG, DOUBLE }')
      .replace('const ROUNDS: int = 2', 'const ROUNDS: int = 2\nconst CHANGES: int = 5'),
  );
  writeFileSync(
    join(project, 'tower.gd'),
    TOWER_GD.join('\n').replace('Kind.LONG', 'Kind.DOUBLE').replace('Peal.ROUNDS', 'Peal.CHANGES'),
  );
  const grown = await read();
  assert.equal(
    get(grown, 'clean'),
    true,
    `the new member and constant resolve with nothing asked of the editor: ${JSON.stringify(grown)}`,
  );
  const regrown = await call('editor_rescan', { projectPath: project, reloadScript: 'res://peal.gd' });
  assert.deepEqual(
    [get(regrown, 'constantsAdded'), get(regrown, 'constantsRemoved'), get(regrown, 'reloadedConstants')],
    [['CHANGES', 'Kind.DOUBLE'], [], undefined],
    `the reload should recompile it with the new member and constant, and say only those: ${JSON.stringify(regrown)}`,
  );

  writeFileSync(
    join(project, 'tower.gd'),
    TOWER_GD.join('\n')
      .replace('Kind.LONG', 'Kind.NEVER')
      .replace('Peal.ROUNDS', 'Peal.NOWHERE')
      .replace('Peal.count()', 'Peal.nope()'),
  );
  const missing = await read();
  assert.deepEqual(
    asArray(get(missing, 'diagnostics')).map((entry) => get(entry, 'message')),
    [
      'Cannot find member "NEVER" in base "Peal.Kind".',
      'Cannot find member "NOWHERE" in base "Peal".',
      'Static function "nope()" not found in base "Peal".',
      'The method "nope()" is not present on the inferred type "Peal" (but may be present on a subtype). (Warning treated as error.)',
    ],
    `the engine words a missing enum member, constant and static function as the check reads them: ${JSON.stringify(missing)}`,
  );
  assert.equal(
    get(missing, 'contradictedByTheFile'),
    undefined,
    'and a member the file does not declare is not claimed as stale',
  );

  writeFileSync(join(project, 'tower.gd'), TOWER_GD.join('\n'));
  const towerHeld = await call('editor_rescan', {
    projectPath: project,
    reloadScript: 'res://tower.gd',
    listMembers: true,
  });
  assert.deepEqual(
    get(towerHeld, 'reloadedMethods'),
    ['counted', 'kind', 'rounds'],
    JSON.stringify(towerHeld),
  );
  writeFileSync(join(project, 'tower.gd'), `${TOWER_GD.join('\n')}\n\nfunc broken( -> int:\n\treturn 1\n`);
  const refused = await call('editor_rescan', {
    projectPath: project,
    reloadScript: 'res://tower.gd',
    listMembers: true,
  });
  assert.match(
    String(get(refused, 'reloadProblem')),
    /^res:\/\/tower\.gd did not compile: Godot answered error 43, Parse error\. The copy the editor holds was compiled again from the text it was built from, which puts it back as it was/,
    `a refused reload says why in Godot's words and that the copy is intact: ${JSON.stringify(refused)}`,
  );
  assert.deepEqual(
    get(refused, 'heldBeforeReload'),
    ['counted', 'kind', 'rounds'],
    'with the reading of the copy it kept',
  );
  assert.match(
    String(get(refused, 'reloadProblem')),
    /The editor holds none of what it is compiled against, [^.]*Peal \(res:\/\/peal\.gd\)[^.]*, so no stale copy is what it fails on\./,
    'and the class it names, which was checked and is not behind',
  );
  assert.equal(get(refused, 'reloadedMethods'), undefined, 'and nothing claimed as reloaded');

  writeFileSync(join(project, 'tower.gd'), TOWER_GD.join('\n'));
  const mended = await call('editor_rescan', {
    projectPath: project,
    reloadScript: 'res://tower.gd',
    listMembers: true,
  });
  assert.deepEqual(
    [get(mended, 'heldBeforeReload'), get(mended, 'reloadedMethods'), get(mended, 'reloadProblem')],
    [['counted', 'kind', 'rounds'], ['counted', 'kind', 'rounds'], undefined],
    `and once the file compiles the same copy reloads whole: ${JSON.stringify(mended)}`,
  );
}

export async function testAClassReloadedOnceItsBaseExistsReachesItsUsers({
  call,
  project,
  lspPort,
}: Editor): Promise<void> {
  const read = async (): Promise<unknown> => {
    await delay(2500);
    return await call('script_diagnostics', { projectPath: project, scriptPath: 'res://bench/gallery.gd' });
  };
  const messages = (answer: unknown): string[] =>
    asArray(get(answer, 'diagnostics') ?? []).map((entry) => String(get(entry, 'message')));
  const failedParse = 'Could not parse global class "Statue" from "res://bench/statue.gd".';

  mkdirSync(join(project, 'bench'), { recursive: true });
  writeFileSync(
    join(project, 'bench', 'statue.gd'),
    ['class_name Statue', 'extends Plinth', '', '', 'func height() -> int:', '\treturn 3', ''].join('\n'),
  );
  writeFileSync(
    join(project, 'bench', 'gallery.gd'),
    [
      'class_name Gallery',
      'extends Node',
      '',
      '',
      'func tallest(statue: Statue) -> int:',
      '\treturn statue.height()',
      '',
    ].join('\n'),
  );
  const hall = ['class_name Hall', 'extends Node', '', 'var centre: Statue = null', ''].join('\n');
  writeFileSync(join(project, 'bench', 'hall.gd'), hall);
  await call('project_import', { projectPath: project, op: 'refresh_classes' });
  await call('editor_rescan', { projectPath: project });
  const holder = await holdOpen(lspPort, project, join(project, 'bench', 'hall.gd'), hall);
  try {
    await caseBody();
  } finally {
    holder.destroy();
  }

  async function caseBody(): Promise<void> {
    const missing = await read();
    assert.ok(
      messages(missing).includes(failedParse),
      `with the base missing, the class does not parse: ${JSON.stringify(missing)}`,
    );

    writeFileSync(
      join(project, 'bench', 'plinth.gd'),
      ['class_name Plinth', 'extends Node', '', '', 'func base_height() -> int:', '\treturn 1', ''].join(
        '\n',
      ),
    );
    await call('project_import', { projectPath: project, op: 'refresh_classes' });
    const rescanned = await call('editor_rescan', { projectPath: project });
    assert.ok(
      asArray(get(rescanned, 'dependentsReloaded') ?? []).includes('res://bench/statue.gd'),
      `the rescan bringing the base in reloads the class that names it: ${JSON.stringify(rescanned)}`,
    );
    const registered = await read();
    assert.deepEqual(
      messages(registered),
      [],
      `and the script naming the class resolves it, with the failed parse held open: ${JSON.stringify(registered)}`,
    );

    const reloaded = await call('editor_rescan', {
      projectPath: project,
      reloadScript: 'res://bench/statue.gd',
      listMembers: true,
    });
    assert.equal(get(reloaded, 'reloadProblem'), undefined, JSON.stringify(reloaded));
    assert.ok(asArray(get(reloaded, 'reloadedMethods')).includes('height'), JSON.stringify(reloaded));
    const resolved = await read();
    assert.deepEqual(
      messages(resolved),
      [],
      `once the class is reloaded, the script naming it resolves it: ${JSON.stringify(resolved)}`,
    );
  }
  rmSync(join(project, 'bench'), { recursive: true, force: true });
  await call('project_import', { projectPath: project, op: 'refresh_classes' });
  await call('editor_rescan', { projectPath: project });
}

async function holdOpen(port: number, project: string, file: string, source: string): Promise<Socket> {
  const socket = connect(port, '127.0.0.1');
  let heard = '';
  const published = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(`the language server published nothing for ${file} within 30 s: ${heard.slice(-500)}`),
      );
    }, 30_000);
    socket.on('data', (chunk: Buffer) => {
      heard += chunk.toString('utf8');
      if (heard.includes('textDocument/publishDiagnostics')) {
        clearTimeout(timer);
        resolve();
      }
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  const send = (message: Record<string, unknown>): void => {
    const body = JSON.stringify({ jsonrpc: '2.0', ...message });
    socket.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`);
  };
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  send({
    id: 1,
    method: 'initialize',
    params: { processId: null, rootUri: pathToFileURL(project).href, capabilities: {} },
  });
  send({ method: 'initialized', params: {} });
  send({
    method: 'textDocument/didOpen',
    params: {
      textDocument: { uri: pathToFileURL(file).href, languageId: 'gdscript', version: 1, text: source },
    },
  });
  await published;
  return socket;
}

export async function testAChangedUidIsReadByTheRescan({ call, project }: Editor): Promise<void> {
  const uidOf = (name: string): string => readFileSync(join(project, `${name}.uid`), 'utf8').trim();
  const duplicateWarnings = async (): Promise<string[]> =>
    asArray(
      get(await call('project_import', { projectPath: project, op: 'refresh_uids' }), 'engine_messages') ??
        [],
    )
      .map((entry) => String(get(entry, 'text')))
      .filter((line) => line.includes('UID duplicate detected'));

  writeFileSync(join(project, 'twin_a.gd'), 'extends Node\n\n\nfunc twin() -> int:\n\treturn 1\n');
  await call('editor_rescan', { projectPath: project });
  assert.match(uidOf('twin_a.gd'), /^uid:\/\/\w+$/, 'the editor writes a UID for a new script');
  writeFileSync(join(project, 'twin_b.gd'), readFileSync(join(project, 'twin_a.gd'), 'utf8'));
  writeFileSync(join(project, 'twin_b.gd.uid'), `${uidOf('twin_a.gd')}\n`);
  const nested = join(project, 'nested_project');
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, 'project.godot'), 'config_version=5\n');
  writeFileSync(join(nested, 'twin_c.gd'), readFileSync(join(project, 'twin_a.gd'), 'utf8'));
  writeFileSync(join(nested, 'twin_c.gd.uid'), `${uidOf('twin_a.gd')}\n`);
  writeFileSync(join(nested, 'own.gd'), 'extends Node\n');
  writeFileSync(join(nested, 'own.gd.uid'), 'uid://nestedown1234\n');
  const copied = await call('editor_rescan', { projectPath: project });
  assert.ok(
    !JSON.stringify(get(copied, 'uidsReread') ?? []).includes('nested_project'),
    `a nested project's files are not read again: ${JSON.stringify(copied)}`,
  );
  assert.deepEqual(
    get(copied, 'uidsDuplicatedOnDisk'),
    [['res://twin_a.gd', 'res://twin_b.gd']],
    `two files naming one UID on disk are named: ${JSON.stringify(copied)}`,
  );
  assert.match(
    String(get(copied, 'note')),
    /twin_a\.gd and res:\/\/twin_b\.gd name one UID/,
    JSON.stringify(copied),
  );

  writeFileSync(join(project, 'twin_b.gd.uid'), 'uid://twinuid12345\n');
  writeFileSync(join(nested, 'twin_c.gd.uid'), 'uid://nestedtwin5678\n');
  const reread = await call('editor_rescan', { projectPath: project });
  assert.deepEqual(
    get(reread, 'uidsReread'),
    ['res://twin_a.gd', 'res://twin_b.gd'],
    `the rescan reads the pair again and not the nested project's file: ${JSON.stringify(reread)}`,
  );
  assert.deepEqual(
    await duplicateWarnings(),
    [],
    'and an engine reading the editor cache afterwards finds no duplicate',
  );
  const settled = await call('editor_rescan', { projectPath: project });
  assert.equal(
    get(settled, 'uidsReread'),
    undefined,
    `nothing is read again once it agrees: ${JSON.stringify(settled)}`,
  );

  writeFileSync(join(project, 'twin_b.gd.uid'), `${uidOf('twin_a.gd')}\n`);
  await call('editor_rescan', { projectPath: project });
  rmSync(join(project, 'twin_b.gd.uid'));
  const cured = await call('editor_rescan', { projectPath: project });
  assert.notEqual(
    uidOf('twin_b.gd'),
    uidOf('twin_a.gd'),
    `the editor wrote the copy a UID of its own: ${JSON.stringify(cured)}`,
  );
  assert.equal(get(cured, 'uidsDuplicatedOnDisk'), undefined, JSON.stringify(cured));
  assert.deepEqual(await duplicateWarnings(), [], 'and the duplicate is gone');

  for (const name of ['twin_a.gd', 'twin_a.gd.uid', 'twin_b.gd', 'twin_b.gd.uid']) {
    rmSync(join(project, name), { force: true });
  }
  rmSync(nested, { recursive: true, force: true });
  await call('editor_rescan', { projectPath: project });
}

export async function testAMemberRenameWaitsForTheClassesItTypesBy({
  call,
  refusal,
  project,
}: Editor): Promise<void> {
  const dir = join(project, 'gauged');
  mkdirSync(dir, { recursive: true });
  const gauge =
    'class_name Gauge\nextends RefCounted\n\nvar level: int = 0\n\n\nfunc rise() -> void:\n\tlevel += 1\n';
  const reader =
    'extends Node\n\nvar gauge: Gauge = Gauge.new()\n\n\nfunc _ready() -> void:\n\tgauge.rise()\n\tprint(gauge.level)\n';
  writeFileSync(join(dir, 'gauge.gd'), gauge);
  writeFileSync(join(dir, 'reader.gd'), reader);
  const rename = {
    op: 'rename',
    projectPath: project,
    scriptPath: 'res://gauged/gauge.gd',
    symbol: 'level',
    newName: 'height',
  };
  try {
    assert.match(
      await refusal('script_edit', rename),
      /^Nothing was renamed: Gauge is a class this project declares that the editor has not loaded, so its language server cannot tell the type of a value of it, and a use of level through one would be left as it was\. editor_rescan brings it in\. Rename after it\./,
    );
    assert.equal(readFileSync(join(dir, 'gauge.gd'), 'utf8'), gauge, 'and nothing was written');
    assert.equal(readFileSync(join(dir, 'reader.gd'), 'utf8'), reader, 'in either file');

    await call('editor_rescan', { projectPath: project });
    const renamed = await call('script_edit', rename);
    assert.equal(get(renamed, 'ok'), true, JSON.stringify(renamed));
    assert.match(
      readFileSync(join(dir, 'reader.gd'), 'utf8'),
      /print\(gauge\.height\)/,
      'the use was reached',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await call('editor_rescan', { projectPath: project });
  }
}
