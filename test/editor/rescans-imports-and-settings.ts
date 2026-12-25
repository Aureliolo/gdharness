import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { staleImports } from '../../src/import-freshness.js';
import { fileText } from '../support/editor/scene-reads.js';
import type { Editor } from '../support/editor/session.js';
import { asArray, asNumber, asString, get, text } from '../support/json.js';
import { solidPng } from '../support/png.js';
import { sweep } from '../support/sweep.js';

export async function testEditorRescan({ call, project }: Editor): Promise<void> {
  writeFileSync(join(project, 'late.gd'), 'extends Resource\n');
  await call('editor_rescan', { projectPath: project });

  const scan = get(await call('editor_status', {}), 'editor', 'scan');
  assert.equal(get(scan, 'scanning'), false, `the scan it waited for is over: ${JSON.stringify(scan)}`);
  const finishedMsAgo = get(scan, 'finishedMsAgo');
  assert.ok(
    typeof finishedMsAgo === 'number' && finishedMsAgo >= 0 && finishedMsAgo < 60_000,
    `and the editor says how long ago it finished: ${JSON.stringify(scan)}`,
  );

  const attached = await call('resource_edit', {
    projectPath: project,
    resourcePath: 'res://custom.tres',
    op: 'create',
    resourceType: 'Resource',
    script: 'res://late.gd',
  });
  assert.equal(get(attached, 'resourcePath'), 'res://custom.tres');
  assert.match(fileText(project, 'custom.tres'), /late\.gd/, 'the script should be on the resource');
}

export async function testAReimportGoesThroughTheEditor({ call, project }: Editor): Promise<void> {
  writeFileSync(join(project, 'reimport_good.png'), solidPng(40, 160, 40));
  writeFileSync(join(project, 'reimport_broken.png'), 'not an image yet');
  await call('editor_rescan', { projectPath: project });
  const failed = await call('project_import', {
    projectPath: project,
    op: 'status',
    resourcePath: 'reimport_broken.png',
  });
  assert.equal(
    get(failed, 'resources', 0, 'status'),
    'failed',
    `the scan's import should fail: ${text(failed)}`,
  );

  writeFileSync(join(project, 'reimport_broken.png'), solidPng(160, 40, 40));
  const fixed = await call('project_import', { projectPath: project, op: 'reimport' });
  assert.equal(get(fixed, 'via'), 'editor', text(fixed));
  assert.ok(
    asArray(get(fixed, 'reimported')).includes('res://reimport_broken.png'),
    `a failed import whose source was fixed should be reimported: ${text(fixed)}`,
  );

  const sidecar = fileText(project, 'reimport_good.png.import');
  const output = /^path="res:\/\/([^"]+)"/m.exec(sidecar)?.[1];
  assert.ok(output !== undefined, `the image should name its output: ${sidecar}`);
  const past = new Date(Date.now() - 60_000);
  utimesSync(join(project, output), past, past);
  const forced = await call('project_import', {
    projectPath: project,
    op: 'reimport',
    resourcePath: 'reimport_good.png',
    force: true,
  });
  assert.equal(get(forced, 'via'), 'editor', text(forced));
  assert.deepEqual(asArray(get(forced, 'reimported')), ['res://reimport_good.png'], text(forced));
  assert.ok(
    statSync(join(project, output)).mtimeMs > past.getTime() + 1000,
    `the editor should have rewritten ${output}`,
  );
}

export async function testAReimportTakesInFilesTheEditorHasNotSeen({ call, project }: Editor): Promise<void> {
  const dir = join(project, 'installed_avatars');
  mkdirSync(dir, { recursive: true });
  const sidecar = (name: string): string =>
    `[remap]\n\nimporter="texture"\ntype="CompressedTexture2D"\npath="res://.godot/imported/${name}-0.ctex"\n\n[deps]\n\nsource_file="res://installed_avatars/${name}"\n\n[params]\n\ncompress/mode=0\n`;
  for (let index = 0; index < 3; index += 1) {
    writeFileSync(join(dir, `avatar${index}.png`), solidPng(30 * index, 90, 160));
    writeFileSync(join(dir, `avatar${index}.png.import`), sidecar(`avatar${index}.png`));
  }
  for (const name of ['broken0.png', 'broken1.png']) {
    writeFileSync(join(dir, name), 'not an image');
    writeFileSync(join(dir, `${name}.import`), sidecar(name));
  }

  const reimported = await call('project_import', { projectPath: project, op: 'reimport' });
  assert.equal(get(reimported, 'via'), 'editor', text(reimported));
  const images = [0, 1, 2].map((index) => `res://installed_avatars/avatar${index}.png`);
  for (const image of images) {
    assert.ok(
      asArray(get(reimported, 'reimported')).includes(image),
      `${image} is imported though the editor had not seen it: ${text(reimported)}`,
    );
  }
  assert.deepEqual(
    asArray(get(reimported, 'importedByTheScan'))
      .map((path) => asString(path))
      .filter((path) => images.includes(path)),
    images,
    `the scan imported them, and they are named for it: ${text(reimported)}`,
  );
  const broken = asArray(get(reimported, 'notReimported')).filter((group) =>
    asArray(get(group, 'paths')).some((path) => asString(path).startsWith('res://installed_avatars/')),
  );
  assert.equal(broken.length, 1, `the two that failed for one reason are one entry: ${text(reimported)}`);
  assert.deepEqual(
    asArray(get(broken[0], 'paths'))
      .map((path) => asString(path))
      .toSorted(),
    ['res://installed_avatars/broken0.png', 'res://installed_avatars/broken1.png'],
    text(reimported),
  );
  assert.equal(get(broken[0], 'status'), 'failed', text(reimported));

  rmSync(dir, { recursive: true, force: true });
  await call('editor_rescan', { projectPath: project });
}

export async function testARunImportsThroughTheEditorFirst({ call, project }: Editor): Promise<void> {
  const status = async (): Promise<unknown> =>
    get(
      await call('project_import', {
        projectPath: project,
        op: 'status',
        resourcePath: 'pictures/stave.png',
      }),
      'resources',
      0,
    );
  assert.equal(get(await status(), 'status'), 'up_to_date', 'the editor imported it when it opened');

  writeFileSync(join(project, 'pictures', 'stave.png'), solidPng(160, 40, 40));
  assert.equal(get(await status(), 'reason'), 'the source changed after it was imported');
  const checked = await call('editor_run', { projectPath: project, op: 'check' });
  assert.ok(
    asArray(get(checked, 'importedFirst')).includes('res://pictures/stave.png'),
    `the boot check imported it first: ${text(checked)}`,
  );
  assert.equal(get(await status(), 'status'), 'up_to_date', 'and status reads it current after');
  assert.deepEqual(await staleImports(project), [], 'nothing is left behind for the next run to import');
}

export async function testAClassTheEditorCannotSee({ call, project }: Editor): Promise<void> {
  writeFileSync(join(project, 'late_class.gd'), 'class_name LateClass\nextends RefCounted\n');

  const rebuilt = await call('project_import', { projectPath: project, op: 'refresh_classes' });
  const cache = join(project, '.godot', 'global_script_class_cache.cfg');
  assert.ok(readFileSync(cache, 'utf8').includes('LateClass'), 'the cache on disk should list it');
  assert.equal(get(rebuilt, 'classesUnchecked'), undefined, `the editor answered: ${text(rebuilt)}`);
  const named = asArray(get(rebuilt, 'unseenByEditor') ?? []).map((entry) => get(entry, 'className'));
  assert.ok(
    named.length === 0 || named.join(',') === 'LateClass',
    `the only class it could be missing is the one just written: ${text(rebuilt)}`,
  );

  const seeing = await call('editor_rescan', { projectPath: project });
  assert.equal(get(seeing, 'ok'), true, `a scanned project resolves its own classes: ${text(seeing)}`);
  assert.equal(get(seeing, 'unseenByEditor'), undefined, `with nothing to name: ${text(seeing)}`);
}

export async function testACreatedClassIsOneTheEditorSees({ call, project }: Editor): Promise<void> {
  const created = await call('script_edit', {
    projectPath: project,
    scriptPath: 'res://created_class.gd',
    op: 'create',
    className: 'CreatedClass',
    extends: 'RefCounted',
  });
  assert.deepEqual(
    [get(created, 'registered'), get(created, 'editorRescanned'), get(created, 'unseenByEditor')],
    [true, true, undefined],
    `the editor scanned for it and sees it: ${text(created)}`,
  );
  const rebuilt = await call('project_import', { projectPath: project, op: 'refresh_classes' });
  assert.equal(get(rebuilt, 'classesUnchecked'), undefined, `the editor answered: ${text(rebuilt)}`);
  assert.equal(get(rebuilt, 'unseenByEditor'), undefined, `asked again, it holds it: ${text(rebuilt)}`);
}

export async function testAScanWritesTheCacheFromTheEditor({ call, project }: Editor): Promise<void> {
  writeFileSync(join(project, 'parted.gd'), 'class_name PartedClass\nextends RefCounted\n');
  await call('project_import', { projectPath: project, op: 'refresh_classes' });
  const cache = join(project, '.godot', 'global_script_class_cache.cfg');
  assert.ok(readFileSync(cache, 'utf8').includes('PartedClass'), 'the rebuild should have listed it');

  writeFileSync(cache, 'list=[]\n');
  const scanned = await call('editor_rescan', { projectPath: project });
  assert.equal(get(scanned, 'ok'), true, `the scan should settle: ${text(scanned)}`);
  assert.ok(
    readFileSync(cache, 'utf8').includes('PartedClass'),
    "the scan should write the editor's list back over the emptied file",
  );
  assert.equal(
    get(scanned, 'unseenByEditor'),
    undefined,
    `and it holds every class it wrote: ${text(scanned)}`,
  );
}

export async function testARescanKeepsWhatTheRebuildWrote({ call, project }: Editor): Promise<void> {
  const cache = join(project, '.godot', 'global_script_class_cache.cfg');
  const crowd = join(project, 'crowd');
  mkdirSync(crowd, { recursive: true });
  for (let index = 0; index < 400; index += 1) {
    writeFileSync(join(crowd, `filler_${index}.gd`), `class_name Filler${index}\nextends RefCounted\n`);
  }
  writeFileSync(join(project, 'offered.gd'), 'class_name OfferedClass\nextends RefCounted\n');

  const rebuilt = await call('project_import', { projectPath: project, op: 'refresh_classes' });
  assert.ok(
    readFileSync(cache, 'utf8').includes('OfferedClass'),
    `the rebuild should have written it: ${text(rebuilt)}`,
  );

  const blind = asArray(get(rebuilt, 'unseenByEditor') ?? []).map((one) => asString(get(one, 'className')));
  assert.ok(
    blind.includes('OfferedClass'),
    `the editor should be blind to the new class, or this proves nothing: ${blind.length} unseen`,
  );

  const scanned = await call('editor_rescan', { projectPath: project });
  const after = readFileSync(cache, 'utf8');
  const missing = ['OfferedClass', 'Filler0', 'Filler399'].filter((name) => !after.includes(name));
  assert.deepEqual(missing, [], `the rescan must not leave the file short: ${text(scanned)}`);

  const lost = asArray(get(scanned, 'cacheLost') ?? []).map((one) => asString(one));
  if (lost.length > 0) {
    const restored = new Set(asArray(get(scanned, 'cacheRestored') ?? []).map((one) => asString(one)));
    assert.deepEqual(
      lost.filter((name) => !restored.has(name)),
      [],
      `everything it lost should be named as put back: ${text(scanned)}`,
    );
    assert.match(
      asString(get(scanned, 'note')),
      /editor_launch restart/,
      `and the editor still holding the short list should be said: ${text(scanned)}`,
    );
  }
}

export async function testARescanDropsAClassWhoseScriptIsGone({ call, project }: Editor): Promise<void> {
  const cache = join(project, '.godot', 'global_script_class_cache.cfg');
  const ui = join(project, 'ui');
  mkdirSync(ui, { recursive: true });
  writeFileSync(join(ui, 'pace.gd'), 'class_name Pace\nextends RefCounted\n');
  writeFileSync(
    join(ui, 'settings.gd'),
    'class_name Settings\nextends RefCounted\n\nenum Pace { SLOW, FAST }\n',
  );
  const picked = await call('editor_rescan', { projectPath: project });
  assert.ok(
    readFileSync(cache, 'utf8').includes('"Pace"'),
    `the editor should hold Pace first: ${text(picked)}`,
  );
  // Reloading the editor addon's tool executor script while it served a call took a Linux editor down,
  // so the addons' own scripts are never reloaded by a rescan.
  assert.deepEqual(
    asArray(get(picked, 'dependentsReloaded') ?? [])
      .map((one) => asString(one))
      .filter((path) => path.startsWith('res://addons/gdharness_')),
    [],
    `a rescan reloads none of the addons' own scripts: ${text(picked)}`,
  );

  writeFileSync(join(ui, 'tempo.gd'), 'class_name Tempo\nextends RefCounted\n');
  rmSync(join(ui, 'pace.gd'));
  if (existsSync(join(ui, 'pace.gd.uid'))) {
    renameSync(join(ui, 'pace.gd.uid'), join(ui, 'tempo.gd.uid'));
  }

  const scanned = await call('editor_rescan', { projectPath: project });
  const after = readFileSync(cache, 'utf8');
  assert.ok(after.includes('"Tempo"'), `the new class is in the cache: ${text(scanned)}`);
  assert.ok(
    !after.includes('res://ui/pace.gd'),
    `and the old path is not, whatever the editor still holds: ${text(scanned)}\n${after}`,
  );
  for (const [, path] of after.matchAll(/"path":\s*"res:\/\/([^"]+)"/g)) {
    assert.ok(existsSync(join(project, path ?? '')), `every cached path exists: res://${path}`);
  }
  assert.deepEqual(
    asArray(get(scanned, 'cacheDropped') ?? []).map((one) => asString(one)),
    ['Pace'],
    `the answer names what it dropped: ${text(scanned)}`,
  );
  assert.match(
    asString(get(scanned, 'note')),
    /editor_launch restart/,
    `and says the editor still holds it: ${text(scanned)}`,
  );
  assert.equal(get(scanned, 'ok'), true, `the cache is right when the call comes back: ${text(scanned)}`);

  const checked = await call('editor_run', { projectPath: project, op: 'check' });
  assert.equal(
    get(checked, 'exitCode'),
    0,
    `an engine reading the cache after the scan runs: ${text(checked)}`,
  );
  assert.ok(asNumber(get(checked, 'frames')) >= 1, `and draws frames: ${text(checked)}`);
  const parseFailures = asArray(get(checked, 'entries')).filter((entry) =>
    asString(get(entry, 'text')).includes('Could not parse global class'),
  );
  assert.deepEqual(parseFailures, [], `with no ghost class to fail parsing on: ${text(checked)}`);
}

export async function testTheClassCheckKnowsWhichProjectItIsAbout({ call, project }: Editor): Promise<void> {
  const elsewhere = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-'));
  try {
    writeFileSync(join(elsewhere, 'project.godot'), 'config_version=5\n');
    writeFileSync(join(elsewhere, 'stranger.gd'), 'class_name Stranger\nextends RefCounted\n');

    const rebuilt = await call('project_import', { projectPath: elsewhere, op: 'refresh_classes' });
    assert.equal(get(rebuilt, 'unseenByEditor'), undefined, `Stranger is not unseen: ${text(rebuilt)}`);
    assert.match(
      String(get(rebuilt, 'classesUnchecked')),
      /open on .*not this one/,
      `the answer should say it did not check, and why: ${text(rebuilt)}`,
    );
    assert.notEqual(project, elsewhere, 'the two projects have to be two projects');
  } finally {
    sweep(elsewhere);
  }
}

export async function testAPresetAddedBesideTheEditorIsNoted({ call, project }: Editor): Promise<void> {
  const presets = join(project, 'export_presets.cfg');
  assert.equal(existsSync(presets), false, 'the fixture project starts with no presets');
  try {
    const added = await call('project_export', {
      projectPath: project,
      op: 'add_preset',
      preset: 'Beside',
      platform: 'Linux',
      outputPath: 'build/beside.x86_64',
    });
    assert.deepEqual(
      [get(added, 'preset'), get(added, 'runnable'), get(added, 'export_path')],
      ['Beside', true, 'build/beside.x86_64'],
      JSON.stringify(added),
    );
    assert.match(
      asString(get(added, 'editorNote')),
      /^The editor open on this project read export_presets\.cfg when it started and does not list this preset/,
      JSON.stringify(added),
    );
    assert.match(readFileSync(presets, 'utf8'), /name="Beside"/);
  } finally {
    rmSync(presets, { force: true });
  }
}

export async function testASettingReadFromTheEditor({ call, refusal, project }: Editor): Promise<void> {
  const named = 'application/config/description';
  const written = 'what only the file says';
  const read = async (from?: 'editor'): Promise<string> =>
    asString(
      get(
        await call('project_settings', {
          projectPath: project,
          op: 'get',
          setting: named,
          ...(from === undefined ? {} : { from }),
        }),
        'value',
      ),
    );

  const before = await call('project_settings', {
    projectPath: project,
    op: 'get',
    setting: named,
    from: 'editor',
  });
  assert.equal(get(before, 'exists'), true, `the editor should hold the setting: ${text(before)}`);
  assert.equal(asString(get(before, 'value')), '', `and it opened with nothing in it: ${text(before)}`);

  const file = join(project, 'project.godot');
  const original = readFileSync(file, 'utf8');
  assert.match(
    original,
    /^\[application\]$/m,
    'the fixture project has an application section to write into',
  );
  writeFileSync(
    file,
    original.replace(/^\[application\]$/m, `[application]\n\nconfig/description="${written}"`),
  );
  assert.equal(await read(), written, 'disk reads the file');
  assert.equal(await read('editor'), '', 'the editor answers with what it is holding');

  const through = 'written through the tool';
  const set = await call('project_settings', {
    projectPath: project,
    op: 'set',
    setting: named,
    value: through,
  });
  assert.ok(
    asArray(get(set, 'editorAdopted')).includes(named),
    `the editor should take the write: ${text(set)}`,
  );
  assert.equal(await read(), through, 'the write reaches the file');
  assert.equal(await read('editor'), through, 'and the editor holds it too');

  const putBack = readFileSync(file, 'utf8').replace(
    /^config\/description=.*$/m,
    `config/description="${written}"`,
  );
  writeFileSync(file, putBack);
  assert.equal(await read('editor'), through, 'the editor still holds the later value');
  const again = await call('project_settings', {
    projectPath: project,
    op: 'set',
    setting: named,
    value: written,
  });
  assert.equal(readFileSync(file, 'utf8'), putBack, `the file already held it: ${text(again)}`);
  assert.ok(
    asArray(get(again, 'editorAdopted') ?? []).includes(named),
    `the editor is told though the file did not change: ${text(again)}`,
  );
  assert.equal(await read('editor'), written, 'and holds the value the file holds');

  const action = await call('project_settings', {
    projectPath: project,
    op: 'add_input_action',
    actionName: 'gdharness_adopted',
    events: [{ type: 'key', keycode: 'J' }],
  });
  assert.ok(asArray(get(action, 'editorAdopted')).includes('input/gdharness_adopted'), text(action));
  const held = await call('project_settings', {
    projectPath: project,
    op: 'get',
    setting: 'input/gdharness_adopted',
    from: 'editor',
  });
  assert.equal(get(held, 'exists'), true, `the editor should hold the new action: ${text(held)}`);
  const width = await call('project_settings', {
    projectPath: project,
    op: 'get',
    setting: 'display/window/size/viewport_width',
    from: 'editor',
  });
  assert.equal(
    typeof get(width, 'at_default'),
    'boolean',
    `the editor should say at_default: ${text(width)}`,
  );
  const laid = join(project, 'override.cfg');
  writeFileSync(laid, '[display]\n\nwindow/size/viewport_width=1234\n');
  try {
    const overridden = await call('project_settings', {
      projectPath: project,
      op: 'get',
      setting: 'display/window/size/viewport_width',
      from: 'editor',
    });
    assert.deepEqual(
      [get(overridden, 'value'), get(overridden, 'overridden_in')],
      [get(width, 'value'), { file: 'res://override.cfg', value: 1234 }],
      `the editor's value, and what a run reads from the file: ${text(overridden)}`,
    );
  } finally {
    rmSync(laid, { force: true });
  }
  const mobile = await call('project_settings', {
    projectPath: project,
    op: 'get',
    setting: 'display/window/size/viewport_width.mobile',
    from: 'editor',
  });
  assert.deepEqual(
    [get(mobile, 'exists'), get(mobile, 'override_of'), get(mobile, 'holds')],
    [false, 'display/window/size/viewport_width', get(width, 'value')],
    `an override the project does not set reads as its base: ${text(mobile)}`,
  );

  writeFileSync(join(project, 'adopted_autoload.gd'), 'extends Node\n');
  const autoload = 'autoload/AdoptedAutoload';
  await call('project_settings', {
    projectPath: project,
    op: 'add_autoload',
    name: 'AdoptedAutoload',
    path: 'res://adopted_autoload.gd',
  });
  const registered = await call('project_settings', {
    projectPath: project,
    op: 'get',
    setting: autoload,
    from: 'editor',
  });
  assert.equal(get(registered, 'exists'), true, `the editor should hold the autoload: ${text(registered)}`);
  await call('project_settings', { projectPath: project, op: 'remove_autoload', name: 'AdoptedAutoload' });
  const gone = await call('project_settings', {
    projectPath: project,
    op: 'get',
    setting: autoload,
    from: 'editor',
  });
  assert.equal(get(gone, 'exists'), false, `the editor should let the removed autoload go: ${text(gone)}`);

  const family = await call('project_settings', {
    projectPath: project,
    op: 'get',
    prefix: 'debug/gdscript/warnings/',
    from: 'editor',
  });
  const settings = asArray(get(family, 'settings') ?? []);
  assert.ok(settings.length > 40, `the editor should list the whole family: ${settings.length}`);
  const kinds = new Set(settings.map((one) => asString(get(one, 'type'))));
  assert.ok(kinds.has('int'), `the levels are ints: ${[...kinds].join(', ')}`);
  assert.ok(kinds.has('bool'), `and enable is not: ${[...kinds].join(', ')}`);

  const refused = await refusal('project_settings', {
    projectPath: project,
    op: 'set',
    setting: named,
    value: 'x',
    from: 'editor',
  });
  assert.match(refused, /does not take from/, `a write has no editor reading to choose: ${refused}`);
}
