import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { containedEngine } from '../support/contained-engine.js';
import { asArray, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { contentOf, parseTextContent, textOf } from '../support/json-rpc.js';
import { solidPng } from '../support/png.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testASelfContainedEngineKeepsItsTemplates(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('self-contained templates regression skipped (Godot not found)');
    return;
  }
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-contained-'));
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-contained-project-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-contained-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Contained"\n',
  );
  const server = new ServerProcess({
    env: {
      GODOT_PATH: containedEngine(godotPath, home),
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const call = async (args: Record<string, unknown>): Promise<unknown> =>
    parseTextContent(
      await server.request(
        'tools/call',
        { name: 'project_export', arguments: { projectPath: project, ...args } },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    );
  try {
    await server.initialize('contained');
    const added = await call({ op: 'add_preset', preset: 'Penguin', platform: 'Linux' });
    const templates = text(get(added, 'templates'));
    assert.ok(
      resolve(templates).startsWith(resolve(home, 'editor_data', 'export_templates')),
      `the templates are looked for beside the engine: ${JSON.stringify(added)}`,
    );
    assert.equal(get(added, 'templates_installed'), false, JSON.stringify(added));

    mkdirSync(templates, { recursive: true });
    writeFileSync(join(templates, 'windows_release_x86_64.exe'), '');
    const windowsOnly = await call({ op: 'list' });
    assert.deepEqual(
      [get(windowsOnly, 'templates'), get(windowsOnly, 'presets', 0, 'templates_installed')],
      [templates, false],
      `the Windows templates are not the Linux ones: ${JSON.stringify(windowsOnly)}`,
    );
    writeFileSync(join(templates, 'linux_release.x86_64'), '');
    const both = await call({ op: 'list' });
    assert.equal(get(both, 'presets', 0, 'templates_installed'), true, JSON.stringify(both));
  } finally {
    await server.stop();
    sweep(project, runtimeDir, home);
  }
}

export async function testAnAddedPresetExports(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('added preset regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-add-preset-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-add-preset-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Preset"\nrun/main_scene="res://main.tscn"\n',
  );
  writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const call = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'project_export', arguments: { projectPath: project, ...args } },
      300_000,
    );
  try {
    await server.initialize('add-preset');
    const before =
      textOf(await call({ op: 'run', preset: 'Penguin', outputPath: 'build/game.x86_64' })) ?? '';
    assert.match(before, /project_export add_preset writes one/, before);

    const added = parseTextContent(
      await call({
        op: 'add_preset',
        preset: 'Penguin',
        platform: 'Linux',
        outputPath: 'res://build/game.x86_64',
      }),
    );
    assert.deepEqual(
      [
        get(added, 'preset'),
        get(added, 'platform'),
        get(added, 'runnable'),
        get(added, 'export_path'),
        get(added, 'editorNote'),
      ],
      ['Penguin', 'Linux', true, 'build/game.x86_64', undefined],
      `no editor is open, so none is warned about: ${JSON.stringify(added)}`,
    );
    const outside =
      textOf(await call({ op: 'add_preset', preset: 'Out', platform: 'Linux', outputPath: '../out.bin' })) ??
      '';
    assert.match(outside, /resolves outside the project directory/, outside);
    assert.match(
      outside,
      /Give outputPath inside the project, relative to it, such as "build\/game\.exe"/,
      outside,
    );
    const listed = parseTextContent(await call({ op: 'list' }));
    assert.deepEqual(
      asArray(get(listed, 'presets'), 'presets').map((preset) => get(preset, 'name')),
      ['Penguin'],
      `the refused preset was not written: ${JSON.stringify(listed)}`,
    );

    const exported = await call({ op: 'run', preset: 'Penguin', outputPath: 'build/game.x86_64' });
    const blocks = contentOf(exported) ?? [];
    const verdict = blocks
      .map((block) => {
        try {
          return JSON.parse(block.text ?? '') as unknown;
        } catch {
          return undefined;
        }
      })
      .find((parsed) => get(parsed, 'exported') !== undefined);
    const shown = JSON.stringify(exported);
    if (get(added, 'templates_installed') === true) {
      assert.equal(
        get(verdict, 'exported'),
        true,
        `templates are installed, so the export is made: ${shown}`,
      );
      assert.ok(existsSync(join(project, 'build', 'game.x86_64')), shown);
      assert.ok(existsSync(join(project, 'build', 'game.pck')), shown);
      assert.deepEqual(get(verdict, 'alsoWritten'), ['build/game.pck'], shown);
      const again = await call({ op: 'run', preset: 'Penguin', outputPath: 'build/game.x86_64' });
      assert.deepEqual(
        get(parseTextContent(again), 'alsoWritten'),
        ['build/game.pck'],
        `a second export rewrites the pack and says so: ${JSON.stringify(again)}`,
      );
    } else {
      assert.equal(get(verdict, 'exported'), false, shown);
      assert.match(
        shown,
        /No export template found at the expected path:[^\]]*linux_release\.x86_64/,
        `with no templates, the export fails for want of them, and says which: ${shown}`,
      );
      assert.match(
        text(get(added, 'templates_note')),
        /No Linux export templates for this engine are at /,
        shown,
      );
    }
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}

export async function testAnOldPresetFileKeepsThePresetItRuns(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('old preset file regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-old-presets-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-old-presets-rt-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n\n[application]\n\nconfig/name="Old"\n');
  const preset = (index: number, name: string, runnable: boolean): string =>
    `[preset.${String(index)}]\n\nname="${name}"\nplatform="Linux"\nrunnable=${String(runnable)}\n` +
    `dedicated_server=false\ncustom_features=""\nexport_filter="all_resources"\ninclude_filter=""\n` +
    `exclude_filter=""\nexport_path=""\n\n[preset.${String(index)}.options]\n\n`;
  writeFileSync(join(project, 'export_presets.cfg'), preset(0, 'Old', true) + preset(1, 'Spare', false));
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const call = async (args: Record<string, unknown>): Promise<unknown> =>
    parseTextContent(
      await server.request(
        'tools/call',
        { name: 'project_export', arguments: { projectPath: project, ...args } },
        300_000,
      ),
    );
  const file = (): string => readFileSync(join(project, 'export_presets.cfg'), 'utf8');
  const runs = async (): Promise<unknown[]> =>
    asArray(get(await call({ op: 'list' }), 'presets')).map((one) => [
      get(one, 'name'),
      get(one, 'runnable'),
    ]);
  try {
    await server.initialize('old-presets');
    const added = await call({ op: 'add_preset', preset: 'New', platform: 'Linux' });
    assert.equal(get(added, 'runnable'), false, `Linux already runs Old: ${JSON.stringify(added)}`);
    assert.doesNotMatch(file(), /Linux="New"/, file());
    assert.deepEqual(
      await runs(),
      [
        ['Old', true],
        ['Spare', false],
        ['New', false],
      ],
      file(),
    );

    const removed = await call({ op: 'remove_preset', preset: 'Old' });
    assert.deepEqual(
      [get(removed, 'runnableNow'), get(removed, 'presets')],
      ['Spare', ['Spare', 'New']],
      `the next preset of the platform becomes the one it runs: ${JSON.stringify(removed)}`,
    );
    assert.match(file(), /\[runnable_presets\]\s*\n\s*Linux="Spare"/, file());
    assert.deepEqual(
      await runs(),
      [
        ['Spare', true],
        ['New', false],
      ],
      file(),
    );
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}

export async function testAPresetIsSetRemovedAndPacked(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('preset options regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-set-preset-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-set-preset-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Presets"\nrun/main_scene="res://main.tscn"\n',
  );
  writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  writeFileSync(join(project, 'notes.txt'), 'kept out\n');
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const call = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'project_export', arguments: { projectPath: project, ...args } },
      300_000,
    );
  const set = async (args: Record<string, unknown>): Promise<unknown> =>
    parseTextContent(await call({ op: 'set_preset', ...args }));
  const refused = async (args: Record<string, unknown>): Promise<string> => textOf(await call(args)) ?? '';
  const file = (): string => readFileSync(join(project, 'export_presets.cfg'), 'utf8');
  const credentials = (): string => readFileSync(join(project, '.godot', 'export_credentials.cfg'), 'utf8');
  try {
    await server.initialize('set-preset');
    for (const [preset, platform] of [
      ['Penguin', 'Linux'],
      ['Tux', 'Linux'],
      ['Win', 'Windows Desktop'],
      ['Droid', 'Android'],
    ]) {
      await call({ op: 'add_preset', preset, platform });
    }
    assert.match(
      file(),
      /\[preset\.0\.options\][^[]*binary_format\/architecture="x86_64"[^[]*custom_template\/debug=""/,
      `a new preset holds every option it shows at its default, as the editor writes one: ${file()}`,
    );
    assert.match(file(), /\[preset\.3\.options\][^[]*gradle_build\/use_gradle_build=false/, file());
    assert.doesNotMatch(file(), /keystore\/release_password/, file());

    const options = await set({
      preset: 'Penguin',
      outputPath: 'res://build/p.x86_64',
      options: { 'binary_format/embed_pck': true, 'binary_format/architecture': 'arm64' },
    });
    assert.deepEqual(
      get(options, 'changed'),
      {
        export_path: { before: '', now: 'build/p.x86_64' },
        'binary_format/embed_pck': { before: false, now: true },
        'binary_format/architecture': { before: 'x86_64', now: 'arm64' },
      },
      `each change is answered with what it held before, the defaults among them: ${JSON.stringify(options)}`,
    );
    assert.equal(get(options, 'saved'), true, `a write says it saved: ${JSON.stringify(options)}`);
    assert.match(file(), /\[preset\.0\.options\][^[]*binary_format\/embed_pck=true/, file());
    assert.match(file(), /\[preset\.0\.options\][^[]*binary_format\/architecture="arm64"/, file());

    const hidden = await refused({
      op: 'set_preset',
      preset: 'Win',
      options: { 'codesign/identity': 'ABC' },
    });
    assert.ok(
      hidden.startsWith(
        'A Windows Desktop preset lists codesign/identity only while codesign/enable is true, as the Export dialog shows it, and this one would not: give codesign/enable true in the same call, or set it first.',
      ),
      `an option hidden while what shows it is off is refused naming what shows it: ${hidden}`,
    );
    const signed = await set({
      preset: 'Win',
      options: {
        'codesign/enable': true,
        'codesign/identity': 'ABC',
        'codesign/password': 'pw-kept-out',
        'application/icon': 'res://nope.ico',
        'debug/export_console_wrapper': 'No',
      },
    });
    assert.deepEqual(
      get(signed, 'changed', 'debug/export_console_wrapper'),
      { before: 1, now: 0 },
      `an enum is given by the name the dialog shows and written as its number: ${JSON.stringify(signed)}`,
    );
    assert.deepEqual(
      [
        get(signed, 'changed', 'codesign/identity'),
        get(signed, 'changed', 'codesign/password'),
        get(signed, 'missing_files'),
      ],
      [{ secret: true }, { secret: true }, ['res://nope.ico']],
      `an option codesign/enable shows is taken beside it, a secret's value is not answered, and a missing file is named: ${JSON.stringify(signed)}`,
    );
    assert.ok(!JSON.stringify(signed).includes('pw-kept-out'), JSON.stringify(signed));
    const secretNote = get(signed, 'secretNote');
    assert.match(
      typeof secretNote === 'string' ? secretNote : '',
      /^codesign\/identity and codesign\/password are secret, so they are written to res:\/\/\.godot\/export_credentials\.cfg,/,
      JSON.stringify(signed),
    );
    assert.ok(!file().includes('pw-kept-out'), `the secret stays out of export_presets.cfg: ${file()}`);
    assert.match(credentials(), /\[preset\.2\.options\][^[]*codesign\/password="pw-kept-out"/, credentials());
    const shown = await set({ preset: 'Win', options: { 'codesign/timestamp_server_url': 'http://t.test' } });
    assert.equal(
      get(shown, 'changed', 'codesign/timestamp_server_url', 'now'),
      'http://t.test',
      `an option shown by what the preset already holds is taken alone: ${JSON.stringify(shown)}`,
    );
    const signing = file();
    const turnedOff = await refused({
      op: 'set_preset',
      preset: 'Win',
      options: { 'codesign/enable': false, 'codesign/identity': 'XYZ' },
    });
    assert.ok(
      turnedOff.startsWith(
        'A Windows Desktop preset lists codesign/identity only while codesign/enable is true',
      ),
      `a call that hides an option it also sets is refused naming what shows it: ${turnedOff}`,
    );
    assert.equal(file(), signing, 'and nothing is written');

    const warned = async (preset: string): Promise<unknown[]> => {
      const validated = parseTextContent(
        await server.request(
          'tools/call',
          { name: 'project_info', arguments: { projectPath: project, include: ['validation'], preset } },
          300_000,
        ),
      );
      return asArray(get(validated, 'validation', 'warnings'))
        .filter((warning) => get(warning, 'check') === 'export_preset_files')
        .map((warning) => get(warning, 'message'));
    };
    assert.deepEqual(await warned('Win'), [
      'The preset Win names files that are not there: application/icon: res://nope.ico',
    ]);
    const keyed = await set({
      preset: 'Droid',
      options: { 'keystore/release': 'res://keys/none.keystore', 'keystore/release_password': 'droid-pw' },
    });
    assert.deepEqual(
      [get(keyed, 'secretsNamingNoFile'), get(keyed, 'missing_files')],
      [['keystore/release'], undefined],
      `a secret naming no file is named by its option: ${JSON.stringify(keyed)}`,
    );
    assert.ok(
      !JSON.stringify(keyed).includes('none.keystore'),
      `and its path is not answered: ${JSON.stringify(keyed)}`,
    );
    assert.deepEqual(await warned('Droid'), [
      'The preset Droid names files that are not there: keystore/release (a secret, so its path is left out)',
    ]);

    const written = file();
    for (const [args, expected] of [
      [
        { preset: 'Penguin', options: { 'binary_format/embed_pk': true } },
        'A Linux preset has no option binary_format/embed_pk. The nearest it has are binary_format/embed_pck',
      ],
      [
        { preset: 'Penguin', options: { 'application/icon': 'res://icon.svg' } },
        'A Linux preset has no option application/icon',
      ],
      [
        { preset: 'Penguin', options: { 'binary_format/architecture': 'mips' } },
        'binary_format/architecture is one of x86_64, x86_32, arm64',
      ],
      [
        { preset: 'Penguin', options: { 'binary_format/embed_pck': 'yes' } },
        'binary_format/embed_pck is true or false, not "yes".',
      ],
      [
        { preset: 'Penguin', options: { 'binary_format/embed_pck': 1.5 } },
        'binary_format/embed_pck is true or false, not 1.5.',
      ],
      [
        { preset: 'Penguin', exportFilter: 'scenes', files: ['res://notes.txt'] },
        'export_filter scenes lists scenes, and res://notes.txt is not one',
      ],
      [
        { preset: 'Penguin', exportFilter: 'resources', files: ['res://gone.tres'] },
        'res://gone.tres is not in the project',
      ],
      [
        { preset: 'Penguin', files: ['res://main.tscn'] },
        'this one exports all_resources: give exportFilter too',
      ],
      [{ preset: 'Penguin', exportFilter: 'scenes' }, 'it lists none: give them in files'],
      [{ preset: 'Pengin', excludeFilter: '*.txt' }, 'There is no export preset Pengin. The nearest it has'],
    ] as const) {
      const said = await refused({ op: 'set_preset', ...args });
      assert.ok(said.includes(expected), `${JSON.stringify(args)} is refused: ${said}`);
      assert.equal(file(), written, `and nothing was written for ${JSON.stringify(args)}`);
    }
    const one = await refused({
      op: 'set_preset',
      preset: 'Penguin',
      options: { 'binary_format/embed_pck': 1 },
    });
    assert.match(one, /binary_format\/embed_pck is true or false, not 1\.(?!\d)/, one);

    const filtered = await set({
      preset: 'Penguin',
      exportFilter: 'scenes',
      files: ['main.tscn', 'res://main.tscn'],
      excludeFilter: '*.txt',
    });
    assert.deepEqual(
      get(filtered, 'changed', 'export_files'),
      { before: null, now: ['res://main.tscn'] },
      JSON.stringify(filtered),
    );
    assert.match(file(), /export_filter="scenes"/, file());
    assert.match(file(), /export_files=PackedStringArray\("res:\/\/main\.tscn"\)/, file());
    assert.match(file(), /exclude_filter="\*\.txt"/, file());

    const template = `${project.replaceAll('\\', '/')}/no-such-template.zip`;
    const tux = await set({
      preset: 'Tux',
      options: { 'binary_format/embed_pck': true, 'custom_template/release': template },
    });
    assert.deepEqual(
      [get(tux, 'changed', 'custom_template/release', 'now'), get(tux, 'missing_files')],
      [template, [template]],
      `a custom template, listed only behind Advanced Options, is taken, and a missing one named: ${JSON.stringify(tux)}`,
    );
    const held = file();
    const heldSince = statSync(join(project, 'export_presets.cfg')).mtimeMs;
    const again = await set({
      preset: 'Tux',
      excludeFilter: '',
      options: { 'binary_format/embed_pck': true },
    });
    assert.deepEqual(
      [get(again, 'changed'), get(again, 'unchanged'), get(again, 'saved')],
      [{}, ['exclude_filter', 'binary_format/embed_pck'], false],
      `a value already held is no change: ${JSON.stringify(again)}`,
    );
    assert.equal(file(), held, 'and the file is left alone');
    assert.equal(
      statSync(join(project, 'export_presets.cfg')).mtimeMs,
      heldSince,
      'not even saved again, which an editor watching the file would take for a change',
    );
    const removed = parseTextContent(await call({ op: 'remove_preset', preset: 'Penguin' }));
    assert.deepEqual(
      [get(removed, 'removed'), get(removed, 'runnableNow'), get(removed, 'presets')],
      ['Penguin', 'Tux', ['Tux', 'Win', 'Droid']],
      `the next preset of the platform becomes the one it runs: ${JSON.stringify(removed)}`,
    );
    assert.match(file(), /\[preset\.0\]\s*\n\s*name="Tux"/, file());
    assert.match(
      file(),
      /\[preset\.0\.options\][^[]*binary_format\/embed_pck=true/,
      `Tux keeps its options: ${file()}`,
    );
    assert.match(file(), /\[preset\.1\]\s*\n\s*name="Win"/, file());
    assert.match(file(), /\[preset\.2\]\s*\n\s*name="Droid"/, file());
    assert.doesNotMatch(file(), /\[preset\.3/, file());
    assert.match(file(), /Linux="Tux"/, file());
    assert.match(
      credentials(),
      /\[preset\.1\.options\][^[]*codesign\/password="pw-kept-out"/,
      `Win's secrets move down with it: ${credentials()}`,
    );
    assert.match(
      credentials(),
      /\[preset\.2\.options\][^[]*keystore\/release_password="droid-pw"/,
      credentials(),
    );
    assert.doesNotMatch(credentials(), /\[preset\.3/, credentials());
    const listed = parseTextContent(await call({ op: 'list' }));
    assert.deepEqual(
      asArray(get(listed, 'presets')).map((preset) => [get(preset, 'name'), get(preset, 'runnable')]),
      [
        ['Tux', true],
        ['Win', true],
        ['Droid', true],
      ],
      JSON.stringify(listed),
    );

    const pack = parseTextContent(
      await call({ op: 'run', preset: 'Tux', outputPath: 'build/tux.pck', pack: true }),
    );
    assert.deepEqual(
      [get(pack, 'exported'), get(pack, 'pack'), get(pack, 'debug')],
      [true, true, false],
      `a pack needs no templates: ${JSON.stringify(pack)}`,
    );
    assert.equal(
      readFileSync(join(project, 'build', 'tux.pck'))
        .subarray(0, 4)
        .toString('latin1'),
      'GDPC',
      'and the file written is a pack',
    );
    assert.equal(
      get(pack, 'bytes'),
      statSync(join(project, 'build', 'tux.pck')).size,
      `its size is the file's: ${JSON.stringify(pack)}`,
    );
    writeFileSync(join(project, 'dot.png'), solidPng(40, 160, 40));
    const withNew = parseTextContent(
      await call({ op: 'run', preset: 'Tux', outputPath: 'build/tux.pck', pack: true }),
    );
    assert.deepEqual(
      [get(withNew, 'exported'), get(withNew, 'importedFirst')],
      [true, ['res://dot.png']],
      JSON.stringify(withNew),
    );
    const dotSidecar = join(project, 'dot.png.import');
    writeFileSync(
      dotSidecar,
      readFileSync(dotSidecar, 'utf8')
        .replace(/^path=.*\r?\n/m, '')
        .replace(/\[deps\][\s\S]*?(?=\r?\n\[|$)/, ''),
    );
    assert.doesNotMatch(readFileSync(dotSidecar, 'utf8'), /^path=/m, 'the sidecar names no output');
    for (const name of readdirSync(join(project, '.godot', 'editor'))) {
      if (name.startsWith('filesystem_cache')) {
        rmSync(join(project, '.godot', 'editor', name));
      }
    }
    const unnamed = parseTextContent(
      await call({ op: 'run', preset: 'Tux', outputPath: 'build/tux.pck', pack: true }),
    );
    assert.deepEqual(
      [get(unnamed, 'exported'), get(unnamed, 'importedFirst')],
      [true, ['res://dot.png']],
      JSON.stringify(unnamed),
    );
    assert.match(readFileSync(dotSidecar, 'utf8'), /^path="res:\/\/\.godot\/imported\/dot\.png-/m);
    assert.match(
      await refused({ op: 'run', preset: 'Tux', outputPath: 'build/tux.pck', pack: true, debug: true }),
      /^A pack is exported as a release/,
    );
    assert.match(
      await refused({ op: 'run', preset: 'Tux', outputPath: 'build/tux.x86_64', pack: true }),
      /^A pack is written as a \.pck or a \.zip, and build\/tux\.x86_64 is neither/,
    );
    assert.match(
      await refused({ op: 'run', preset: 'Tux', outputPath: 'fresh/a/tux.pck', pack: true, debug: true }),
      /^A pack is exported as a release/,
    );
    assert.match(
      await refused({ op: 'run', preset: 'Tux', outputPath: 'fresh/b/tux.x86_64', pack: true }),
      /^A pack is written as a \.pck or a \.zip/,
    );
    assert.equal(existsSync(join(project, 'fresh')), false, 'neither refusal left a folder');
    const made = parseTextContent(
      await call({ op: 'run', preset: 'Tux', outputPath: 'made/new/tux.pck', pack: true }),
    );
    assert.equal(get(made, 'exported'), true, JSON.stringify(made));
    assert.ok(existsSync(join(project, 'made', 'new', 'tux.pck')), 'an accepted run makes its folder');

    const last = parseTextContent(await call({ op: 'remove_preset', preset: 'Droid' }));
    assert.deepEqual(
      [get(last, 'runnableNow'), get(last, 'presets')],
      [null, ['Tux', 'Win']],
      `a platform's last preset leaves it nothing to run: ${JSON.stringify(last)}`,
    );
    assert.doesNotMatch(credentials(), /keystore/, `its secrets go with it: ${credentials()}`);
    assert.match(credentials(), /codesign\/password="pw-kept-out"/, `and Win's stay: ${credentials()}`);
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}
