import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alive } from '../../../src/alive.js';
import { SLOT_COUNT_VARIABLE } from '../../../src/engine-slots.js';
import { descendantsIn, processTree, whyTheProcessTreeFailed } from '../../../src/process-children.js';
import { RUNTIME_PROTOCOL } from '../../../src/runtime-client.js';
import { SERVER_VERSION } from '../../../src/server-version.js';
import { RUNTIME_AUTOLOAD, RUNTIME_SCRIPT, shippedRuntimeDigest } from '../../../src/setup.js';
import type { ChildProcess } from '../../../src/spawn.js';
import { spawnHidden } from '../../../src/spawn.js';
import { get } from '../json.js';
import { textOf } from '../json-rpc.js';
import type { ServerProcess } from '../server.js';
import { slotCountForEngines } from '../slots.js';
import { sweep } from '../sweep.js';
import { frameJsonRpc } from './fake-language-server.js';
import { ENGINE_CALL_TIMEOUT_MS } from './played-games.js';
import { FAKE_EDITOR_PID, withAPlayingEditor } from './playing-editor.js';
import { resolveGodotPath } from './scene-projects.js';

export function jsonOf(answer: string, what: string): unknown {
  try {
    return JSON.parse(answer);
  } catch {
    return assert.fail(`${what} answered text rather than JSON: ${answer}`);
  }
}

export async function killTheTree(root: number): Promise<void> {
  const tree = await processTree();
  assert.ok(
    tree !== undefined,
    `the platform should list its processes for this to prove anything: ${whyTheProcessTreeFailed() ?? 'no reason recorded'}`,
  );
  for (const pid of [...descendantsIn(tree, root), root]) {
    try {
      process.kill(pid);
    } catch {
      // Already gone.
    }
  }
}

export function announceAPlayedGame(game: ChildProcess, runtimeDir: string, project: string): void {
  writeFileSync(
    join(runtimeDir, `runtime-${String(game.pid)}.json`),
    JSON.stringify({
      protocol: RUNTIME_PROTOCOL,
      pid: game.pid,
      port: 51_996,
      address: '127.0.0.1',
      project: { name: 'Played', path: project },
      addon_version: SERVER_VERSION,
      addon_digest: shippedRuntimeDigest(),
      editor_pid: FAKE_EDITOR_PID,
    }),
    'utf8',
  );
}

interface AnotherProjectsEditor {
  playing: boolean;
  readonly asked: string[];
  readonly calls: { readonly tool: string; readonly args: Record<string, unknown> }[];
}

interface AnotherProjectsEditorStage {
  readonly server: ServerProcess;
  readonly editorProject: string;
  readonly otherProject: string;
  readonly editor: AnotherProjectsEditor;
  readonly call: (name: string, args: Record<string, unknown>) => Promise<string>;
  readonly startOther: (extra?: Record<string, unknown>) => Promise<unknown>;
  readonly runtimeDir: string;
}

export async function withAnEditorOfAnotherProject(
  options: {
    playing?: boolean;
    playsWindowed?: boolean;
    runtimeAddon?: boolean;
    announced?: boolean;
    stoppedInTheEditor?: boolean;
    slots?: number;
  },
  body: (stage: AnotherProjectsEditorStage) => Promise<void>,
): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('start beside another project’s editor regression skipped (Godot not found)');
    return;
  }
  const other = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-beside-editor-'));
  const slotFolder =
    options.slots === undefined
      ? null
      : mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-beside-editor-slots-'));
  const games: number[] = [];
  const editor: AnotherProjectsEditor = { playing: false, asked: [], calls: [] };
  const registered =
    options.runtimeAddon === true
      ? `\n[autoload]\n\n${RUNTIME_AUTOLOAD.name}="*res://${RUNTIME_SCRIPT}"\n`
      : '';
  writeFileSync(
    join(other, 'project.godot'),
    `; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Beside"\nrun/main_scene="res://main.tscn"\n${registered}\n[editor]\n\nrun/main_run_args="--headless"\n`,
  );
  writeFileSync(join(other, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  if (options.runtimeAddon === true) {
    cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(other, 'addons', 'gdharness_runtime'), {
      recursive: true,
    });
  }
  try {
    await withAPlayingEditor(
      ({ adapter }) =>
        (tool, args) => {
          editor.asked.push(tool);
          editor.calls.push({ tool, args });
          if (tool === 'play_scene') {
            editor.playing = true;
          }
          if (tool === 'stop_playing') {
            const wasPlaying = editor.playing;
            editor.playing = false;
            return { ok: true, wasPlaying, playing: false };
          }
          return { ok: true, playing: editor.playing, scenePath: 'res://main.tscn', debugPort: adapter };
        },
      async ({ server, project, runtimeDir }) => {
        const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
          const response = await server.request(
            'tools/call',
            { name, arguments: args },
            ENGINE_CALL_TIMEOUT_MS,
          );
          return textOf(response) ?? JSON.stringify(response);
        };
        if (options.announced === true) {
          const game = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
            stdio: 'ignore',
          });
          if (game.pid !== undefined) {
            games.push(game.pid);
          }
          announceAPlayedGame(game, runtimeDir, project);
        }
        const startOther = async (extra: Record<string, unknown> = {}): Promise<unknown> => {
          const started = jsonOf(
            await call('editor_run', {
              projectPath: other,
              op: 'start',
              headless: true,
              runtimeWaitMs: 0,
              ...extra,
            }),
            'editor_run start naming the second project',
          );
          const pid = get(started, 'pid');
          if (typeof pid === 'number') {
            games.push(pid);
          }
          return started;
        };
        editor.playing = options.playing === true;
        await body({
          server,
          editorProject: project,
          otherProject: other,
          editor,
          call,
          startOther,
          runtimeDir,
        });
      },
      {
        engine: godotPath,
        ...(options.playsWindowed === true ? { playsWindowed: true } : {}),
        ...(slotFolder === null
          ?
            { env: { [SLOT_COUNT_VARIABLE]: slotCountForEngines(2) } }
          : {
              env: {
                GODOT_ENGINE_SLOTS: slotFolder,
                GODOT_ENGINE_SLOT_COUNT: String(options.slots),
              },
            }),
        ...(options.stoppedInTheEditor === true
          ? {
              onAdapter: (socket: Socket) => {
                socket.write(
                  frameJsonRpc({
                    seq: 1,
                    type: 'event',
                    event: 'stopped',
                    body: { reason: 'breakpoint', threadId: 1 },
                  }),
                );
              },
            }
          : {}),
      },
    );
  } finally {
    for (const pid of games) {
      if (alive(pid)) {
        await killTheTree(pid);
      }
    }
    sweep(other);
    if (slotFolder !== null) {
      sweep(slotFolder);
    }
  }
}
