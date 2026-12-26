import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { WebSocket } from 'ws';
import { VERSION_MARKER } from '../../src/project-scan.js';
import { scriptsToDiagnose } from '../../src/server/script-diagnostics.js';
import { asArray, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { greetAsAStandInEditor } from '../support/regression/fake-editor.js';
import { withFakeLanguageServer } from '../support/regression/fake-language-server.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testDiagnosticsAnswerSeveralScripts(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-several-'));
  const outside = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-outside-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    const script = (path: string): void => {
      mkdirSync(join(project, dirname(path)), { recursive: true });
      writeFileSync(join(project, path), 'extends Node\n');
    };
    for (const path of [
      'scripts/a.gd',
      'scripts/quiet.gd',
      'scripts/sub/b.gd',
      'scripts/ignored/c.gd',
      'scripts/.hidden/d.gd',
      'ui/shop.gd',
    ]) {
      script(path);
    }
    writeFileSync(join(project, 'scripts', 'ignored', '.gdignore'), '');
    writeFileSync(join(project, 'scripts', 'notes.txt'), 'not a script\n');
    mkdirSync(join(project, 'empty'));
    script('addons/gdharness_editor/plugin.gd');
    script('addons/gdharness_editor/tools/scene_tools.gd');
    writeFileSync(join(project, 'addons', 'gdharness_editor', VERSION_MARKER), '1.0.0\n');
    script('addons/theirs/thing.gd');
    script('kit/gdharness_runtime/runtime.gd');
    writeFileSync(join(project, 'kit', 'gdharness_runtime', VERSION_MARKER), '1.0.0\n');
    script('kit/old/legacy.gd');
    writeFileSync(join(project, 'kit', 'old', '.gdignore'), '');
    script('nests/inner/x.gd');
    writeFileSync(join(project, 'nests', 'inner', 'project.godot'), 'config_version=5\n');
    writeFileSync(join(outside, 'away.gd'), 'extends Node\n');
    mkdirSync(join(project, 'links'));
    symlinkSync(join(project, 'links'), join(project, 'links', 'up'), 'junction');
    symlinkSync(outside, join(project, 'links', 'away'), 'junction');

    assert.deepEqual(
      scriptsToDiagnose(project, 'scripts/a.gd'),
      { ok: true, value: null },
      'one file is one script',
    );
    assert.deepEqual(
      scriptsToDiagnose(project, 'scripts/gone.gd'),
      { ok: true, value: null },
      'as is one not there',
    );
    assert.deepEqual(scriptsToDiagnose(project, 'res://scripts'), {
      ok: true,
      value: ['res://scripts/a.gd', 'res://scripts/quiet.gd', 'res://scripts/sub/b.gd'],
    });
    const everyScript = [
      'res://addons/theirs/thing.gd',
      'res://scripts/a.gd',
      'res://scripts/quiet.gd',
      'res://scripts/sub/b.gd',
      'res://ui/shop.gd',
    ];
    for (const root of ['res://', '.', ['res://']]) {
      assert.deepEqual(
        scriptsToDiagnose(project, root),
        { ok: true, value: everyScript },
        `${JSON.stringify(root)} names every script in the project`,
      );
    }
    assert.deepEqual(
      scriptsToDiagnose(project, 'addons/gdharness_editor'),
      {
        ok: true,
        value: [
          'res://addons/gdharness_editor/plugin.gd',
          'res://addons/gdharness_editor/tools/scene_tools.gd',
        ],
      },
      'an installed addon named is read',
    );
    assert.deepEqual(scriptsToDiagnose(project, ['ui', 'scripts/sub', 'ui/shop.gd', 'scripts/gone.gd']), {
      ok: true,
      value: ['res://ui/shop.gd', 'res://scripts/sub/b.gd', 'res://scripts/gone.gd'],
    });
    for (const [given, reason] of [
      [[], /^scriptPath is an empty list/],
      [['ui', 5], /^scriptPath\[1\] is 5, not a script or a folder/],
      [['../elsewhere'], /outside the project/],
      [['empty'], /^No \.gd script is under empty\.$/],
      [
        ['scripts/ignored'],
        /^No \.gd script is under scripts\/ignored that a folder walk takes in: scripts\/ignored holds a \.gdignore, so the engine never loads what is under it, and a script there is checked when the script is named\.$/,
      ],
      [
        ['kit', 'empty'],
        /^No \.gd script is under kit that a folder walk takes in: kit\/gdharness_runtime is an addon gdharness installed, whose scripts are checked when it is named; kit\/old holds a \.gdignore, so the engine never loads what is under it, and a script there is checked when the script is named\. No \.gd script is under empty\.$/,
      ],
      [
        ['nests'],
        /^No \.gd script is under nests that a folder walk takes in: nests\/inner holds a project\.godot of its own, so the engine never loads what is under it as part of this project, and a script there is checked when the script is named\.$/,
      ],
      [
        ['links'],
        /^No \.gd script is under links that a folder walk takes in: links\/away is a link that leads out of the project, so nothing behind it is read; links\/up is a link back up the tree or to nothing, so nothing behind it is read\.$/,
      ],
    ] as const) {
      const refused = scriptsToDiagnose(project, given);
      assert.ok(
        !refused.ok && reason.test(refused.reason),
        `${JSON.stringify(given)}: ${JSON.stringify(refused)}`,
      );
    }
    mkdirSync(join(project, 'many'));
    for (let at = 0; at < 301; at += 1) {
      writeFileSync(join(project, 'many', `s${String(at).padStart(3, '0')}.gd`), 'extends Node\n');
    }
    const many = scriptsToDiagnose(project, 'many');
    assert.equal(many.ok && many.value?.length, 301, JSON.stringify(many).slice(0, 300));

    await withFakeLanguageServer(
      (uri) => uri,
      async (lspPort) => {
        const server = new ServerProcess({
          env: {
            GDHARNESS_BRIDGE_PORT: String(await reservePort()),
            GDHARNESS_LSP_PORT: String(lspPort),
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        try {
          await server.initialize('regression-test');
          const folder = parseTextContent(
            await server.request(
              'tools/call',
              {
                name: 'script_diagnostics',
                arguments: { projectPath: project, scriptPath: ['many', 'ui/shop.gd'] },
              },
              120_000,
            ),
          );
          const nothing = asArray(get(folder, 'nothingReported'));
          assert.deepEqual(
            {
              clean: get(folder, 'clean'),
              scriptsChecked: get(folder, 'scriptsChecked'),
              errors: get(folder, 'errors'),
              scripts: get(folder, 'scripts'),
              nothingReported: nothing.length,
              first: nothing[0],
              last: nothing.at(-1),
            },
            {
              clean: true,
              scriptsChecked: 302,
              errors: 0,
              scripts: [],
              nothingReported: 302,
              first: 'res://many/s000.gd',
              last: 'res://ui/shop.gd',
            },
            JSON.stringify(folder).slice(0, 600),
          );
          assert.equal(get(folder, 'underGdignore'), undefined, 'none of these is under a .gdignore');
          for (const scriptPath of ['scripts/ignored/c.gd', ['ui/shop.gd', 'res://scripts/ignored/c.gd']]) {
            const named = parseTextContent(
              await server.request('tools/call', {
                name: 'script_diagnostics',
                arguments: { projectPath: project, scriptPath },
              }),
            );
            assert.deepEqual(
              [get(named, 'clean'), get(named, 'underGdignore')],
              [true, ['res://scripts/ignored/c.gd']],
              JSON.stringify(named),
            );
            assert.match(text(get(named, 'underGdignoreNote')), /^The engine never loads a script under/);
          }
          for (const scriptPath of ['nests/inner/x.gd', ['ui/shop.gd', 'res://nests/inner/x.gd']]) {
            const named = parseTextContent(
              await server.request('tools/call', {
                name: 'script_diagnostics',
                arguments: { projectPath: project, scriptPath },
              }),
            );
            assert.deepEqual(
              [get(named, 'inNestedProject'), get(named, 'underGdignore')],
              [['res://nests/inner/x.gd'], undefined],
              JSON.stringify(named),
            );
            assert.match(text(get(named, 'inNestedProjectNote')), /^The engine never loads a script in/);
          }
          const loaded = parseTextContent(
            await server.request('tools/call', {
              name: 'script_diagnostics',
              arguments: { projectPath: project, scriptPath: 'addons/gdharness_editor/plugin.gd' },
            }),
          );
          assert.deepEqual(
            [get(loaded, 'inNestedProject'), get(loaded, 'underGdignore')],
            [undefined, undefined],
            JSON.stringify(loaded),
          );
        } finally {
          await server.stop();
        }
      },
      undefined,
      [],
    );
    rmSync(join(project, 'many'), { recursive: true, force: true });

    await withFakeLanguageServer(
      (uri) => (uri.includes('quiet') ? null : uri),
      async (lspPort) => {
        const bridgePort = await reservePort();
        const server = new ServerProcess({
          env: {
            GDHARNESS_BRIDGE_PORT: String(bridgePort),
            GDHARNESS_LSP_PORT: String(lspPort),
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        let editor: WebSocket | null = null;
        try {
          await server.initialize('regression-test');
          editor = await greetAsAStandInEditor(server, bridgePort, project);
          const several = parseTextContent(
            await server.request(
              'tools/call',
              {
                name: 'script_diagnostics',
                arguments: { projectPath: project, scriptPath: ['scripts', 'scripts/gone.gd'] },
                _meta: { progressToken: 'several' },
              },
              60_000,
            ),
          );
          const said = JSON.stringify(several);
          assert.deepEqual(
            {
              clean: get(several, 'clean'),
              scriptsChecked: get(several, 'scriptsChecked'),
              errors: get(several, 'errors'),
              warnings: get(several, 'warnings'),
              scriptsNotRead: get(several, 'scriptsNotRead'),
              paths: asArray(get(several, 'scripts')).map((entry) => get(entry, 'scriptPath')),
              nothingReported: get(several, 'nothingReported'),
            },
            {
              clean: false,
              scriptsChecked: 4,
              errors: 2,
              warnings: 0,
              scriptsNotRead: 2,
              paths: [
                'res://scripts/a.gd',
                'res://scripts/quiet.gd',
                'res://scripts/sub/b.gd',
                'res://scripts/gone.gd',
              ],
              nothingReported: [],
            },
            said,
          );
          const [first, quiet, , gone] = asArray(get(several, 'scripts'));
          assert.deepEqual(
            {
              clean: get(first, 'clean'),
              errors: get(first, 'errors'),
              diagnostics: asArray(get(first, 'diagnostics')).length,
            },
            { clean: false, errors: 1, diagnostics: 1 },
            `each script in the shape one is answered in: ${said}`,
          );
          assert.match(text(get(quiet, 'error')), /published no diagnostics/, said);
          assert.match(text(get(gone, 'error')), /does not exist/, said);
          assert.deepEqual(
            server.notifications
              .filter((message) => message.method === 'notifications/progress')
              .map((message) => get(message.params, 'message')),
            [
              '1 of 4: res://scripts/a.gd',
              '2 of 4: res://scripts/quiet.gd',
              '3 of 4: res://scripts/sub/b.gd',
              '4 of 4: res://scripts/gone.gd',
            ],
            'told as each script is asked about',
          );

          const one = parseTextContent(
            await server.request('tools/call', {
              name: 'script_diagnostics',
              arguments: { projectPath: project, scriptPath: 'ui/shop.gd' },
            }),
          );
          assert.deepEqual(
            { scriptPath: get(one, 'scriptPath'), errors: get(one, 'errors'), scripts: get(one, 'scripts') },
            { scriptPath: 'ui/shop.gd', errors: 1, scripts: undefined },
            JSON.stringify(one),
          );
        } finally {
          editor?.close();
          await server.stop();
        }
      },
    );

    const closed = new ServerProcess({
      env: {
        GDHARNESS_BRIDGE_PORT: String(await reservePort()),
        GDHARNESS_LSP_PORT: String(await reservePort()),
        GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
      },
    });
    try {
      await closed.initialize('regression-test');
      const refused =
        textOf(
          await closed.request(
            'tools/call',
            {
              name: 'script_diagnostics',
              arguments: { projectPath: project, scriptPath: ['scripts', 'ui'] },
            },
            60_000,
          ),
        ) ?? '';
      assert.match(
        refused,
        /^Diagnostics unavailable: Godot LSP is unavailable on port \d+.* No headless engine could compile the scripts instead: .*gdharness-no-such-godot/s,
        refused,
      );
      assert.doesNotMatch(refused, /"scripts"/, refused);
    } finally {
      await closed.stop();
    }
  } finally {
    sweep(project);
    sweep(outside);
  }
}

export async function testDiagnosticsKeepAHiddenEditorOpen(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-use-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  writeFileSync(join(project, 'a.gd'), 'extends Node\n');
  try {
    await withFakeLanguageServer(
      (uri) => uri,
      async (lspPort) => {
        const bridgePort = await reservePort();
        const server = new ServerProcess({
          env: {
            GDHARNESS_BRIDGE_PORT: String(bridgePort),
            GDHARNESS_LSP_PORT: String(lspPort),
            GDHARNESS_ACTIVITY_MS: '200',
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        let editor: WebSocket | null = null;
        try {
          await server.initialize('regression-test');
          editor = await greetAsAStandInEditor(server, bridgePort, project);
          await delay(1000);
          const heard: unknown[] = [];
          editor.on('message', (raw: Buffer) => {
            heard.push(get(JSON.parse(String(raw)), 'type'));
          });
          await server.request('tools/call', { name: 'project_info', arguments: { projectPath: project } });
          await delay(1000);
          assert.ok(!heard.includes('activity'), 'a call that never asks the editor is not told of');
          const read = parseTextContent(
            await server.request('tools/call', {
              name: 'script_diagnostics',
              arguments: { projectPath: project, scriptPath: 'a.gd' },
            }),
          );
          assert.equal(get(read, 'errors'), 1, JSON.stringify(read));
          for (let waited = 0; waited < 10_000 && !heard.includes('activity'); waited += 100) {
            await delay(100);
          }
          assert.ok(heard.includes('activity'), 'the editor hears that its language server was used');
        } finally {
          editor?.close();
          await server.stop();
        }
      },
    );
  } finally {
    sweep(project);
  }
}
