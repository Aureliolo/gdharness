import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asArray, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { solidPng } from '../support/png.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testTheUidOfAResourceIsWhatItsFileHolds(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('uid regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-uid-'));
  const server = new ServerProcess({ env: { GODOT_PATH: godotPath } });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Uid"\n',
    );
    writeFileSync(join(project, 'tool.gd'), 'extends Node\n');
    writeFileSync(join(project, 'tool.gd.uid'), 'uid://btoolsidecar\n');
    writeFileSync(join(project, 'icon.png'), solidPng(40, 160, 40));
    writeFileSync(
      join(project, 'level.tscn'),
      '[gd_scene format=3 uid="uid://blevelheader"]\n\n[node name="Level" type="Node"]\n',
    );
    await server.initialize('regression-test');
    const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
      parseTextContent(
        await server.request(
          'tools/call',
          { name, arguments: { projectPath: project, ...args } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
    const imported = await call('project_import', { op: 'reimport' });
    assert.deepEqual(asArray(get(imported, 'reimported')), ['res://icon.png'], JSON.stringify(imported));

    const script = await call('project_import', { op: 'uid', resourcePath: 'res://tool.gd' });
    assert.equal(get(script, 'uid'), 'uid://btoolsidecar', JSON.stringify(script));
    assert.equal(get(script, 'from'), 'res://tool.gd.uid', JSON.stringify(script));

    const sidecar = readFileSync(join(project, 'icon.png.import'), 'utf8');
    const fromImport = /^uid="(uid:\/\/[^"]+)"/m.exec(sidecar)?.[1];
    assert.ok(fromImport !== undefined, `the import should have written a uid: ${sidecar}`);
    const image = await call('project_import', { op: 'uid', resourcePath: 'icon.png' });
    assert.equal(get(image, 'uid'), fromImport, JSON.stringify(image));
    assert.equal(get(image, 'from'), 'res://icon.png.import', JSON.stringify(image));

    const scene = await call('project_import', { op: 'uid', resourcePath: 'res://level.tscn' });
    assert.equal(get(scene, 'uid'), 'uid://blevelheader', JSON.stringify(scene));
  } finally {
    await server.stop();
    sweep(project);
  }
}

export async function testAReimportOfOneStaleFileStartsOneStatusEngineEachSide(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('reimport engine count regression skipped (Godot not found)');
    return;
  }

  const project = mkdtempSync(join(tmpdir(), 'gdharness-reimport-starts-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Starts"\n',
    );
    writeFileSync(join(project, 'hero.png'), solidPng(40, 40, 160));
    writeFileSync(join(project, 'villain.png'), solidPng(160, 160, 40));

    const server = new ServerProcess({ env: { GODOT_PATH: godotPath, GDHARNESS_DEBUG: '1' } });
    try {
      await server.initialize('regression-test');
      const reimportHero = async (): Promise<unknown> =>
        parseTextContent(
          await server.request(
            'tools/call',
            {
              name: 'project_import',
              arguments: { projectPath: project, op: 'reimport', resourcePath: 'hero.png' },
            },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
      const statusStarts = (): number => server.stderr.split('Running get_import_status in ').length - 1;

      const one = await reimportHero();
      assert.deepEqual(asArray(get(one, 'reimported')), ['res://hero.png'], JSON.stringify(one));
      assert.deepEqual(get(one, 'alsoImported'), ['res://villain.png'], JSON.stringify(one));
      assert.equal(statusStarts(), 2, 'one status engine each side of the import');

      const current = await reimportHero();
      assert.equal(get(current, 'note'), 'res://hero.png is current. Pass force to reimport it anyway.');
      assert.equal(statusStarts(), 3, 'a current file takes one engine');
    } finally {
      await server.stop();
    }
  } finally {
    sweep(project);
  }
}

export async function testAReimportReimportsThroughTheEngine(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('reimport regression skipped (Godot not found)');
    return;
  }

  const project = mkdtempSync(join(tmpdir(), 'gdharness-reimport-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Reimport"\n',
    );
    writeFileSync(join(project, 'good.png'), solidPng(40, 160, 40));
    writeFileSync(join(project, 'broken.png'), 'not an image yet');

    const server = new ServerProcess({ env: { GODOT_PATH: godotPath } });
    try {
      await server.initialize('regression-test');
      const call = async (args: Record<string, unknown>): Promise<unknown> =>
        parseTextContent(
          await server.request(
            'tools/call',
            { name: 'project_import', arguments: { projectPath: project, ...args } },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
      const outputOf = (resource: string): string => {
        const sidecar = readFileSync(join(project, `${resource}.import`), 'utf8');
        const path = /^path="res:\/\/([^"]+)"/m.exec(sidecar)?.[1];
        assert.ok(path !== undefined, `${resource} should name its output: ${sidecar}`);
        return join(project, path);
      };

      const first = await call({ op: 'reimport' });
      assert.equal(get(first, 'via'), 'engine', JSON.stringify(first));
      assert.deepEqual(asArray(get(first, 'reimported')), ['res://good.png'], JSON.stringify(first));
      assert.equal(
        get(first, 'notReimported', 0, 'status'),
        'failed',
        `the image that is not one should be reported failed: ${JSON.stringify(first)}`,
      );

      writeFileSync(join(project, 'broken.png'), solidPng(160, 40, 40));
      const fixed = await call({ op: 'reimport' });
      assert.deepEqual(
        asArray(get(fixed, 'reimported')),
        ['res://broken.png'],
        `a failed import whose source was fixed should be reimported: ${JSON.stringify(fixed)}`,
      );
      assert.deepEqual(asArray(get(fixed, 'notReimported')), [], JSON.stringify(fixed));
      assert.deepEqual(get(fixed, 'missingSource'), [], JSON.stringify(fixed));

      writeFileSync(join(project, 'gone.png.import'), '[remap]\n\nimporter="texture"\n');
      try {
        const orphaned = await call({ op: 'reimport' });
        assert.deepEqual(asArray(get(orphaned, 'reimported')), [], JSON.stringify(orphaned));
        assert.match(String(get(orphaned, 'note')), /Nothing needed reimporting/, JSON.stringify(orphaned));
        assert.deepEqual(
          get(orphaned, 'missingSource'),
          ['res://gone.png'],
          `a sourceless sidecar is named on a reimport with nothing to do: ${JSON.stringify(orphaned)}`,
        );
      } finally {
        rmSync(join(project, 'gone.png.import'), { force: true });
      }

      await assertAForcedReimportOfACurrentResourceRewritesItsOutput(project, call, outputOf('good.png'));

      writeFileSync(join(project, 'hero.png'), solidPng(40, 40, 160));
      writeFileSync(join(project, 'villain.png'), solidPng(160, 160, 40));
      const one = await call({ op: 'reimport', resourcePath: 'hero.png' });
      assert.deepEqual(asArray(get(one, 'reimported')), ['res://hero.png'], JSON.stringify(one));
      assert.deepEqual(get(one, 'alsoImported'), ['res://villain.png'], JSON.stringify(one));
      writeFileSync(join(project, 'lone.png'), solidPng(90, 90, 90));
      const alone = await call({ op: 'reimport', resourcePath: 'lone.png' });
      assert.deepEqual(asArray(get(alone, 'reimported')), ['res://lone.png'], JSON.stringify(alone));
      assert.equal(get(alone, 'alsoImported'), undefined, JSON.stringify(alone));
      assert.equal(get(one, 'wroteInProject'), undefined, JSON.stringify(one));

      writeFileSync(join(project, 'glyphs.png'), solidPng(200, 200, 200));
      writeFileSync(join(project, 'strings.csv'), 'keys,en,de\nGREETING,Hello,Hallo\n');
      const translated = await call({ op: 'reimport', resourcePath: 'strings.csv' });
      assert.deepEqual(
        asArray(get(translated, 'reimported')),
        ['res://strings.csv'],
        JSON.stringify(translated),
      );
      assert.deepEqual(
        get(translated, 'wroteInProject'),
        { 'res://strings.csv': ['res://strings.en.translation', 'res://strings.de.translation'] },
        `the translations the import wrote are named: ${JSON.stringify(translated)}`,
      );
      for (const made of ['strings.en.translation', 'strings.de.translation']) {
        assert.ok(existsSync(join(project, made)), `and ${made} is there`);
      }

      const set = await call({
        op: 'set_options',
        resourcePath: 'good.png',
        options: { 'compress/mode': 1 },
      });
      assert.deepEqual(asArray(get(set, 'updated_options')), ['compress/mode'], JSON.stringify(set));
      assert.deepEqual(asArray(get(set, 'reimport', 'reimported')), ['res://good.png'], JSON.stringify(set));
      const kept = readFileSync(join(project, 'good.png.import'), 'utf8');
      assert.match(kept, /^compress\/mode=1$/m, `the import should keep the option it was given:\n${kept}`);
      const again = await call({
        op: 'set_options',
        resourcePath: 'good.png',
        options: { 'compress/mode': 1 },
      });
      assert.deepEqual(
        [get(again, 'updated_options'), get(again, 'unchanged_options'), get(again, 'reimport')],
        [[], ['compress/mode'], undefined],
        JSON.stringify(again),
      );
      assert.equal(
        get(again, 'note'),
        'Not reimported: every option given already held that value, so the import file was not written.',
      );
      assert.equal(readFileSync(join(project, 'good.png.import'), 'utf8'), kept);

      const unknownOption = await server.request(
        'tools/call',
        {
          name: 'project_import',
          arguments: {
            projectPath: project,
            op: 'set_options',
            resourcePath: 'good.png',
            options: { filter: 0, 'compress/mode': 0 },
          },
        },
        ENGINE_CALL_TIMEOUT_MS,
      );
      const refusedText = textOf(unknownOption) ?? '';
      assert.equal(get(unknownOption, 'result', 'isError'), true, refusedText);
      assert.match(
        refusedText,
        /^filter is not an option of this resource's importer: the reimport left it out of the import file, so it changed nothing\. compress\/mode was applied\. Its options are: [^.]*compress\/mode[^.]*\./,
        refusedText,
      );
      const after = readFileSync(join(project, 'good.png.import'), 'utf8');
      assert.match(after, /^compress\/mode=0$/m, `the real option was applied:\n${after}`);
      assert.doesNotMatch(after, /^filter=/m, `and the import file holds no filter:\n${after}`);
      const unjudged = await call({
        op: 'set_options',
        resourcePath: 'good.png',
        options: { filter: 0, 'compress/mode': 1 },
        reimport: false,
      });
      assert.equal(
        get(unjudged, 'note'),
        'Not reimported: the editor imports it with these options on its next scan, or project_import reimport does now. filter was not in the import file before, so only that reimport can tell whether the importer has it: one it lacks is dropped from the file then, and the reimport through set_options says which.',
        JSON.stringify(unjudged),
      );
      assert.deepEqual(
        get(unjudged, 'changed', 'compress/mode'),
        { was: 0, now: 1 },
        JSON.stringify(unjudged),
      );

      const said = async (args: Record<string, unknown>): Promise<string> =>
        textOf(
          await server.request(
            'tools/call',
            { name: 'project_import', arguments: { projectPath: project, ...args } },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        ) ?? '';
      const sidecar = (): string => readFileSync(join(project, 'good.png.import'), 'utf8');
      const misplaced = await said({
        op: 'set_options',
        resourcePath: 'good.png',
        options: { importer: 'image' },
      });
      assert.match(
        misplaced,
        /importer is not an import option, and the import file's params hold only those\. importer switches the importer the file is imported with/,
        misplaced,
      );
      assert.doesNotMatch(sidecar(), /^importer="image"$/m, sidecar());
      const lacked = await said({ op: 'set_options', resourcePath: 'good.png', importer: 'nonsense' });
      assert.match(
        lacked,
        /^The engine has no importer nonsense for res:\/\/good\.png, so it imported the file with texture instead\. The import file was put back as it was, on texture, and imported again\./,
        lacked,
      );
      assert.match(sidecar(), /^importer="texture"$/m, sidecar());
      assert.match(
        sidecar(),
        /^compress\/mode=1$/m,
        `the options cleared for the switch came back:\n${sidecar()}`,
      );
      const switched = await call({ op: 'set_options', resourcePath: 'good.png', importer: 'image' });
      assert.deepEqual(get(switched, 'importer'), { was: 'texture', now: 'image' }, JSON.stringify(switched));
      assert.match(sidecar(), /^importer="image"\ntype="Image"$/m, sidecar());
      assert.doesNotMatch(
        sidecar(),
        /^compress\/mode=/m,
        `the texture's options went with it:\n${sidecar()}`,
      );
      const fellBack = await said({ op: 'set_options', resourcePath: 'good.png', importer: 'nonsense' });
      assert.match(
        fellBack,
        /^The engine has no importer nonsense for res:\/\/good\.png, so it imported the file with texture instead\. The import file was put back as it was, on image, and imported again\./,
        fellBack,
      );
      assert.match(sidecar(), /^importer="image"$/m, sidecar());
      assert.equal(
        get(await call({ op: 'options', resourcePath: 'good.png' }), 'remap', 'importer'),
        'image',
      );
      writeFileSync(
        join(project, 'loads.gd'),
        'extends SceneTree\n\nfunc _init() -> void:\n\tprint(load("res://good.png").get_class())\n\tquit()\n',
      );
      const loaded = spawnSyncHidden(godotPath, ['--headless', '--path', project, '-s', 'res://loads.gd'], {
        encoding: 'utf8',
        timeout: 120_000,
      });
      assert.match(loaded.stdout, /^Image$/m, `${loaded.stdout}\n${loaded.stderr}`);
      const back = await call({
        op: 'set_options',
        resourcePath: 'good.png',
        importer: 'texture',
        options: { 'compress/mode': 1 },
      });
      assert.deepEqual(get(back, 'changed'), { 'compress/mode': { now: 1 } }, JSON.stringify(back));

      writeFileSync(join(project, 'plain.tres'), '[gd_resource type="SystemFont" format=3]\n\n[resource]\n');
      const glyphs = (): string => readFileSync(join(project, 'glyphs.png.import'), 'utf8');
      const unloaded = await said({
        op: 'set_options',
        resourcePath: 'glyphs.png',
        importer: 'font_data_image',
        options: { fallbacks: ['res://gone.tres'] },
      });
      assert.match(
        unloaded,
        /fallbacks names res:\/\/gone\.tres, which does not load as a resource/,
        unloaded,
      );
      const fallBackTo = async (fallback: unknown): Promise<void> => {
        await call({
          op: 'set_options',
          resourcePath: 'glyphs.png',
          importer: 'font_data_image',
          options: { fallbacks: [fallback] },
        });
        assert.match(glyphs(), /^fallbacks=\[Resource\("res:\/\/plain\.tres"\)\]$/m, glyphs());
      };
      await fallBackTo('res://plain.tres');
      await call({ op: 'set_options', resourcePath: 'glyphs.png', options: { fallbacks: [] } });
      await fallBackTo({ _type: 'Resource', path: 'res://plain.tres' });
      writeFileSync(
        join(project, 'falls.gd'),
        'extends SceneTree\n\nfunc _init() -> void:\n\tvar font: Font = load("res://glyphs.png")\n' +
          '\tprint(font.fallbacks[0].get_class())\n\tquit()\n',
      );
      const fell = spawnSyncHidden(godotPath, ['--headless', '--path', project, '-s', 'res://falls.gd'], {
        encoding: 'utf8',
        timeout: 120_000,
      });
      assert.match(fell.stdout, /^SystemFont$/m, `${fell.stdout}\n${fell.stderr}`);

      writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
      const scene = await server.request(
        'tools/call',
        {
          name: 'project_import',
          arguments: { projectPath: project, op: 'reimport', resourcePath: 'main.tscn' },
        },
        ENGINE_CALL_TIMEOUT_MS,
      );
      assert.match(
        textOf(scene) ?? '',
        /res:\/\/main\.tscn is not something the engine imports: the engine loads \.tscn files as they are/,
        String(textOf(scene)),
      );
    } finally {
      await server.stop();
    }
  } finally {
    sweep(project);
  }
}

async function assertAForcedReimportOfACurrentResourceRewritesItsOutput(
  project: string,
  call: (args: Record<string, unknown>) => Promise<unknown>,
  goodOutput: string,
): Promise<void> {
  for (const cached of [true, false]) {
    if (!cached) {
      const editorDir = join(project, '.godot', 'editor');
      const caches = readdirSync(editorDir).filter((name) => name.startsWith('filesystem_cache'));
      assert.ok(
        caches.length > 0,
        `the pass should have written the cache: ${readdirSync(editorDir).join(', ')}`,
      );
      for (const cache of caches) {
        rmSync(join(editorDir, cache));
      }
    }
    const past = new Date(Date.now() - 60_000);
    utimesSync(goodOutput, past, past);
    const forced = await call({ op: 'reimport', resourcePath: 'good.png', force: true });
    assert.deepEqual(
      asArray(get(forced, 'reimported')),
      ['res://good.png'],
      `a current resource reimported with force (cache ${cached}): ${JSON.stringify(forced)}`,
    );
    assert.equal(
      get(forced, 'missingSource'),
      undefined,
      `one resourcePath walks nothing else, so it says nothing of the rest: ${JSON.stringify(forced)}`,
    );
    assert.ok(
      statSync(goodOutput).mtimeMs > past.getTime() + 1000,
      `the import should have rewritten ${goodOutput} (cache ${cached})`,
    );
  }
}
