import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { editorLogPath } from '../../src/editor-log.js';
import { VERSION_MARKER } from '../../src/project-scan.js';
import { currentRunner, runLine } from '../../src/runner.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { shippedEditorDigest, shippedRuntimeDigest } from '../../src/setup.js';
import { bridgeKeyHeaders } from '../support/bridge-key.js';
import { greeting } from '../support/greeting.js';
import { assertHolds, get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAnEditorOfAnotherReleaseIsAskedNothing(): Promise<void> {
  const version = SERVER_VERSION.replaceAll('.', '\\.');
  const upgrade = runLine(currentRunner(), SERVER_VERSION, 'upgrade');
  await anAddonLackingAnOp(
    { addon_version: '1.0.0', addon_digest: 'another' },
    async (read, _, call, invoked, server) => {
      assert.match(
        read,
        new RegExp(
          `^The editor is running the 1\\.0\\.0 addon while this server ships ${version}, so this server asks it nothing but to quit:`,
        ),
        read,
      );
      assert.ok(read.includes(upgrade), `with the command that brings it into step: ${read}`);
      const modified = await call({ op: 'modify', properties: {} });
      assert.match(
        modified,
        /^The editor is running the 1\.0\.0 addon/,
        `an op it has is refused too: ${modified}`,
      );
      const status: unknown = JSON.parse(await call(null));
      assert.equal(get(status, 'editor', 'addonIsStale'), true, JSON.stringify(status));
      assert.match(
        text(get(status, 'editor', 'staleNote')),
        /asks it nothing but to quit/,
        JSON.stringify(status),
      );
      assert.deepEqual(invoked, [], 'and nothing was sent to the editor');
      const closed = textOf(
        await server.request('tools/call', { name: 'editor_launch', arguments: { op: 'close' } }),
      );
      assert.deepEqual(invoked, ['quit_editor'], `the close is the one call it is sent: ${String(closed)}`);
    },
  );
  await anAddonLackingAnOp({ syncs_breakpoints: undefined }, (read, _, __, invoked) => {
    assert.match(
      read,
      new RegExp(
        `^The editor is running a different build of the ${version} addon from the one this server ships`,
      ),
      `a greeting short of a field is another release's: ${read}`,
    );
    assert.deepEqual(invoked, []);
  });
}

export async function testAWriteBesideAnEditorOfAnotherReleaseIsSaidToBeWritten(): Promise<void> {
  if (!resolveGodotPath()) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('write beside another release skipped (Godot not found)');
    return;
  }
  await anAddonLackingAnOp(
    { addon_version: '1.0.0', addon_digest: 'another' },
    async (_, project, __, invoked, server) => {
      const ask = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
        const answered = await server.request(
          'tools/call',
          { name, arguments: name === 'editor_status' ? args : { projectPath: project, ...args } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        assert.notEqual(get(answered, 'result', 'isError'), true, textOf(answered) ?? '');
        return parseTextContent(answered);
      };
      writeFileSync(join(project, 'hero.gd'), 'class_name Hero\nextends Node\n');
      writeFileSync(join(project, 'user.gd'), 'extends Node\n\nvar hero: Hero\n');
      const renamed = await ask('script_edit', {
        op: 'rename',
        scriptPath: 'hero.gd',
        symbol: 'Hero',
        newName: 'Champion',
      });
      const shown = JSON.stringify(renamed);
      assert.deepEqual([get(renamed, 'written'), get(renamed, 'ok')], [true, false], shown);
      assert.match(
        readFileSync(join(project, 'user.gd'), 'utf8'),
        /var hero: Champion/,
        'the files are written',
      );
      assert.match(
        text(get(renamed, 'editor', 'rescanRefused')),
        /^The editor is running the 1\.0\.0 addon/,
        shown,
      );
      assert.match(text(get(renamed, 'note')), /The rename itself is done/, shown);
      assert.match(text(get(renamed, 'note')), /did not take the written files/, shown);

      writeFileSync(join(project, 'item.tres'), '[gd_resource type="Resource" format=3]\n');
      const moved = await ask('resource_edit', {
        op: 'move',
        resourcePath: 'res://item.tres',
        newPath: 'res://kept/item.tres',
      });
      const movedShown = JSON.stringify(moved);
      assert.deepEqual([get(moved, 'written'), get(moved, 'ok')], [true, false], movedShown);
      assert.ok(existsSync(join(project, 'kept', 'item.tres')), 'the file is where it was moved');
      assert.match(
        text(get(moved, 'editor', 'rescanRefused')),
        /^The editor is running the 1\.0\.0 addon/,
        movedShown,
      );
      assert.match(text(get(moved, 'note')), /The move itself is done/, movedShown);
      assert.deepEqual(invoked, [], 'and the editor was sent nothing');
    },
  );
}

export async function testACurrentAddonLackingAnOpSaysAScriptFailedToLoad(): Promise<void> {
  await anAddonLackingAnOp({}, async (read, project, call, invoked) => {
    assert.match(
      read,
      new RegExp(
        `^The editor's gdharness addon is this ${SERVER_VERSION.replaceAll('.', '\\.')} server's own and still has no resource_edit read, so a script of the addon failed to load in this editor`,
      ),
      read,
    );
    assert.ok(read.includes(editorLogPath(project)), `it names the log to read: ${read}`);
    assert.doesNotMatch(read, /older than|editor_launch restart/, read);
    assert.ok(invoked.includes('read_resource'), `the editor was asked: ${invoked.join(', ')}`);
    const modified = await call({ op: 'modify', properties: {} });
    assertHolds(modified, { ok: true });
    const refused = await call({ op: 'modify', properties: { nonesuch: 1 } });
    assert.match(
      refused,
      /^The editor answered resource_edit modify with an error: Theme has no property nonesuch/,
      refused,
    );
  });
}

async function anAddonLackingAnOp(
  overrides: Readonly<Record<string, unknown>>,
  judge: (
    read: string,
    project: string,
    call: (args: Record<string, unknown> | null) => Promise<string>,
    invoked: readonly string[],
    server: ServerProcess,
  ) => void | Promise<void>,
): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-old-addon-'));
  writeFileSync(join(project, 'project.godot'), '; Engine configuration file.\nconfig_version=5\n');
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(port), GDHARNESS_PROJECT: project },
  });
  let editor: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`, bridgeKeyHeaders(project, port));
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    const invoked: string[] = [];
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (isRecord(message) && message['type'] === 'tool_invoke') {
        invoked.push(String(message['tool']));
        const known = message['tool'] === 'modify_resource';
        const refused = known && JSON.stringify(message['args']).includes('nonesuch');
        socket.send(
          JSON.stringify(
            known && !refused
              ? { type: 'tool_result', id: message['id'], success: true, result: { ok: true } }
              : {
                  type: 'tool_result',
                  id: message['id'],
                  success: false,
                  error: refused
                    ? 'Theme has no property nonesuch'
                    : `Unknown tool: ${String(message['tool'])}`,
                },
          ),
        );
      }
    });
    const version = overrides['addon_version'] ?? SERVER_VERSION;
    socket.send(JSON.stringify(greeting(project, { opened_by_a_server: true, ...overrides })));
    let greeted = false;
    for (let waited = 0; waited < 10_000 && !greeted; waited += 100) {
      await delay(100);
      const now = parseTextContent(
        await server.request('tools/call', { name: 'editor_status', arguments: {} }),
      );
      greeted = get(now, 'editor', 'addonVersion') === version;
    }
    assert.ok(greeted, 'the fake editor should have been greeted');
    invoked.length = 0;

    const call = async (args: Record<string, unknown> | null): Promise<string> =>
      textOf(
        await server.request(
          'tools/call',
          args === null
            ? { name: 'editor_status', arguments: {} }
            : {
                name: 'resource_edit',
                arguments: { projectPath: project, resourcePath: 'res://ui.tres', ...args },
              },
        ),
      ) ?? '';
    await judge(await call({ op: 'read' }), project, call, invoked, server);
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

export async function testAnOpenRefusesAnotherReleasesAddon(): Promise<void> {
  const projectPath = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-addon-'));
  const announced = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-addon-runtimes-'));
  const addon = join(projectPath, 'addons', 'gdharness_editor');
  try {
    writeFileSync(
      join(projectPath, 'project.godot'),
      'config_version=5\n\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
    );
    mkdirSync(addon, { recursive: true });
    const mark = (version: string, digest: string): void => {
      writeFileSync(join(addon, VERSION_MARKER), `${version}\n`);
      writeFileSync(join(addon, '.gdharness-digest'), `${digest}\n`);
    };
    const engine = join(projectPath, 'no-godot.exe');
    await withStdioServer(
      async (call) => {
        const open = async (): Promise<string> =>
          await call('editor_launch', { op: 'open', projectPath, hidden: true });

        mark('0.0.1', '0'.repeat(64));
        const older = await open();
        assert.ok(
          older.startsWith(
            `${projectPath} holds the 0.0.1 editor addon while this server ships ${SERVER_VERSION}, so an editor opened on it would be asked nothing but to quit.`,
          ),
          older,
        );
        assert.ok(
          older.includes(
            `Run  ${runLine(currentRunner(), SERVER_VERSION, `upgrade "${projectPath}"`)}  in a shell`,
          ),
          older,
        );

        mark('99.0.0', '0'.repeat(64));
        const newer = await open();
        assert.match(newer, /holds the 99\.0\.0 editor addon while this server ships /, newer);
        assert.ok(newer.includes('reconnect it in your harness so it spawns 99.0.0'), newer);
        assert.doesNotMatch(newer, /upgrade/, newer);

        mark(SERVER_VERSION, '0'.repeat(64));
        const rebuilt = await open();
        assert.match(
          rebuilt,
          /holds a different build of the editor addon from the one this \S+ server ships/,
          rebuilt,
        );

        mark(SERVER_VERSION, shippedEditorDigest());
        const own = await open();
        assert.doesNotMatch(own, /asked nothing but to quit/, own);
        assert.ok(own.includes(engine), `refused at the engine instead: ${own}`);
      },
      { GDHARNESS_RUNTIME_DIR: announced, GODOT_PATH: engine },
    );
  } finally {
    sweep(projectPath);
    sweep(announced);
  }
}

export async function testAStartRefusesAnotherReleasesRuntimeAddon(): Promise<void> {
  const projectPath = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-runtime-'));
  const announced = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-runtime-runtimes-'));
  const addon = join(projectPath, 'addons', 'gdharness_runtime');
  try {
    writeFileSync(
      join(projectPath, 'project.godot'),
      'config_version=5\n\n[application]\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(join(projectPath, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    mkdirSync(addon, { recursive: true });
    const mark = (version: string, digest: string): void => {
      writeFileSync(join(addon, VERSION_MARKER), `${version}\n`);
      writeFileSync(join(addon, '.gdharness-digest'), `${digest}\n`);
    };
    const engine = join(projectPath, 'no-godot.exe');
    await withStdioServer(
      async (call) => {
        const start = async (): Promise<string> =>
          await call('editor_run', { op: 'start', projectPath, headless: true });

        mark('0.0.1', '0'.repeat(64));
        const older = await start();
        assert.ok(
          older.startsWith(
            `${projectPath} holds the 0.0.1 runtime addon while this server ships ${SERVER_VERSION}, so a game started on it would be asked nothing.`,
          ),
          older,
        );
        assert.ok(
          older.includes(
            `upgrade "${projectPath}"  in a shell, which installs this server's addons, then start again`,
          ),
          older,
        );

        mark('99.0.0', '0'.repeat(64));
        const newer = await start();
        assert.ok(newer.includes('reconnect it in your harness so it spawns 99.0.0'), newer);

        mark(SERVER_VERSION, shippedRuntimeDigest());
        const own = await start();
        assert.doesNotMatch(own, /would be asked nothing/, own);
        assert.ok(own.includes(engine), `refused at the engine instead: ${own}`);
      },
      { GDHARNESS_RUNTIME_DIR: announced, GODOT_PATH: engine },
    );
  } finally {
    sweep(projectPath);
    sweep(announced);
  }
}
