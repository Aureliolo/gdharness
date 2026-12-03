import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { HELPER_COMPILE_MS } from '../../../src/compiled-helper.js';
import { PROJECTS_FOLDER, SLOTS_VARIABLE } from '../../../src/engine-slots.js';
import { ASK_TIMEOUT_MS } from '../../../src/process-children.js';
import type { ChildProcess } from '../../../src/spawn.js';
import { spawnSyncHidden } from '../../../src/spawn.js';
import { greeting } from '../greeting.js';
import { get, text } from '../json.js';
import { isRecord, parseTextContent, textOf } from '../json-rpc.js';
import { reservePort, ServerProcess } from '../server.js';
import { sweep } from '../sweep.js';
import { type FramedPeerHandler, frameJsonRpc, withFramedPeer } from './fake-language-server.js';
import { delay } from './waiting.js';

let standInEngineBuilt: string | null = null;

/**
 * A program a server accepts as an engine without a real Godot: it prints a version for `--version`, runs a
 * script named first, and exits 1 on any other arguments. Compiled, since the locator starts a path with no shell.
 */
export function standInEngine(): string {
  if (standInEngineBuilt !== null) {
    return standInEngineBuilt;
  }
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-stand-in-engine-'));
  const source = join(directory, 'stand-in.ts');
  const program = join(directory, process.platform === 'win32' ? 'godot-stand-in.exe' : 'godot-stand-in');
  writeFileSync(
    source,
    [
      "import { existsSync } from 'node:fs';",
      "if (process.argv.includes('--version')) {",
      "  process.stdout.write('4.7.2.stable.custom_build\\n');",
      '  process.exit(0);',
      '}',
      'const script = process.argv[2];',
      "if (script !== undefined && script.endsWith('.js') && existsSync(script)) {",
      '  await import(script);',
      '} else {',
      "  process.stderr.write('stand-in engine: it runs nothing\\n');",
      '  process.exit(1);',
      '}',
      '',
    ].join('\n'),
  );
  const built = spawnSyncHidden(process.execPath, ['build', '--compile', source, '--outfile', program], {
    encoding: 'utf8',
  });
  assert.equal(built.status, 0, `the stand-in engine is compiled: ${built.stdout}${built.stderr}`);
  process.once('exit', () => {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      // A stand-in still running holds its file, so the folder is left for the temp sweep.
    }
  });
  standInEngineBuilt = program;
  return program;
}

interface PlayingEditorStage {
  readonly server: ServerProcess;
  readonly project: string;
  readonly runtimeDir: string;
  readonly adapter: number;
  readonly start: (runtimeWaitMs: number) => Promise<{ answer: unknown; waitedMs: number }>;
}

type EditorToolAnswer = (
  tool: string,
  args: Record<string, unknown>,
) => Record<string, unknown> | Promise<Record<string, unknown>>;

/**
 * This process, because the server checks that the debug adapter port the editor names is held by the editor's
 * process, and the scripted adapter is served from here.
 */
export const FAKE_EDITOR_PID = process.pid;

/**
 * A server with a fake editor on its bridge and a scripted adapter, for a project with the runtime addon on disk.
 * The addon is a stub unless [param options.realAddon], which also registers it as an autoload for [param options.engine].
 * [param answer] is the editor: it gets each tool the server invokes, and its result is sent back.
 */
export async function withAPlayingEditor(
  answer: (where: Pick<PlayingEditorStage, 'adapter' | 'project' | 'runtimeDir'>) => EditorToolAnswer,
  body: (stage: PlayingEditorStage) => Promise<void>,
  options: {
    realAddon?: boolean;
    engine?: string;
    held?: { game: ChildProcess | null };
    onAdapter?: (socket: Socket) => void;
    editorPid?: number;
    env?: Readonly<Record<string, string>>;
    playsWindowed?: boolean;
  } = {},
): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-played-over-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-played-over-rt-'));
  const port = await reservePort();
  const answerEverything: FramedPeerHandler = (message, socket) => {
    const command = String(message['command']);
    socket.write(
      frameJsonRpc({
        seq: Number(message['seq']) + 1000,
        type: 'response',
        request_seq: message['seq'],
        command,
        success: true,
        body: command === 'threads' ? { threads: [] } : {},
      }),
    );
  };
  const server = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(port),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GODOT_PATH: options.engine ?? standInEngine(),
      // The server's own account of a start, kept in its stderr so a fixture that fails on timing shows
      // where the time went.
      GDHARNESS_DEBUG: '1',
      ...options.env,
    },
  });
  const editor: { socket: WebSocket | null } = { socket: null };
  try {
    await withFramedPeer(
      answerEverything,
      async (adapter) => {
        const registered =
          options.realAddon === true
            ? '\n[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n'
            : '';
        // Headless, as the editor's games would be with these arguments, which lets a silent start be played through the editor.
        const playsHeadless =
          options.playsWindowed === true ? '' : '\n[editor]\n\nrun/main_run_args="--headless"\n';
        writeFileSync(
          join(project, 'project.godot'),
          '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Played"\n' +
            `run/main_scene="res://main.tscn"\n${registered}${playsHeadless}`,
        );
        writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
        // The wait happens only for a project that could announce, one with the addon on disk.
        const addon = join(project, 'addons', 'gdharness_runtime');
        if (options.realAddon === true) {
          cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), addon, { recursive: true });
        } else {
          mkdirSync(addon, { recursive: true });
          writeFileSync(join(addon, 'runtime_autoload.gd'), 'extends Node\n');
        }
        const initialising = Date.now();
        await server.initialize('regression-test');
        const initialised = Date.now() - initialising;

        const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
        editor.socket = socket;
        // Reject with an Error that says so: the bare event read as "[object ErrorEvent]" and hid the port
        // and what the server said.
        await new Promise<void>((settle, reject) => {
          socket.once('open', () => {
            settle();
          });
          socket.once('error', (event: { message?: string }) => {
            reject(
              new Error(
                `the fake editor could not reach the bridge on port ${port} (${event.message ?? 'no message'}), after the server took ${initialised}ms to initialise.\n${server.stderr.split('\n').slice(-40).join('\n')}`,
              ),
            );
          });
        });
        // Kept for the rest of the case: a socket error with nobody listening is thrown out of the event loop
        // and hid the failed assertion. Written to the log.
        socket.on('error', (error: Error) => {
          console.error(`the fake editor's socket: ${error.message}`);
        });
        const answers = answer({ adapter, project, runtimeDir });
        socket.on('message', (raw: Buffer) => {
          const message: unknown = JSON.parse(String(raw));
          if (!isRecord(message) || message['type'] !== 'tool_invoke') {
            return;
          }
          const asked = isRecord(message['args']) ? message['args'] : {};
          void Promise.resolve(answers(String(message['tool']), asked)).then((result) => {
            // As the addon's plugin does: an answer of ok false goes back as a failure carrying its error.
            const failed = result['ok'] === false;
            socket.send(
              JSON.stringify(
                failed
                  ? { type: 'tool_result', id: message['id'], success: false, error: String(result['error']) }
                  : { type: 'tool_result', id: message['id'], success: true, result },
              ),
            );
          });
        });
        socket.send(
          JSON.stringify(
            greeting(project, { dap_port: adapter, editor_pid: options.editorPid ?? FAKE_EDITOR_PID }),
          ),
        );
        // The server reads the editor's command line before counting it, which on a cold runner compiles the
        // process table first, then asks.
        const identifyingBudgetMs = HELPER_COMPILE_MS + ASK_TIMEOUT_MS;
        let greeted = false;
        for (let waited = 0; waited < identifyingBudgetMs && !greeted; waited += 100) {
          await delay(100);
          const seen = parseTextContent(
            await server.request('tools/call', { name: 'editor_status', arguments: {} }),
          );
          greeted = text(get(seen, 'editor', 'projectPath')) === project;
        }
        assert.ok(greeted, 'the fake editor should have been greeted, or nothing below is reached');

        // Windowed, said outright: a start on a host with no display is headless unless told otherwise,
        // and a headless start is spawned rather than played.
        const start = async (runtimeWaitMs: number): Promise<{ answer: unknown; waitedMs: number }> => {
          const began = Date.now();
          // The request outlives the wait it asks for, so a slow boot reports as not announced, not as a timeout.
          const response = await server.request(
            'tools/call',
            {
              name: 'editor_run',
              arguments: { projectPath: project, op: 'start', headless: false, runtimeWaitMs },
            },
            runtimeWaitMs + 30_000,
          );
          // A refusal is plain text, and a fixture reading fields off null learns nothing from it.
          const answered = parseTextContent(response) ?? { refused: textOf(response) };
          return { answer: answered, waitedMs: Date.now() - began };
        };
        await body({ server, project, runtimeDir, adapter, start });
      },
      options.onAdapter,
    );
  } finally {
    editor.socket?.terminate();
    await server.stop();
    await endGame(options.held?.game);
    sweep(project);
    sweep(runtimeDir);
  }
  assert.deepEqual(
    slotsLeftUnderThisProcess(),
    [],
    'a game announced under this process, so its slot was handed here and held until the whole run ended',
  );
}

/**
 * The suite's slot and project locks that name this process, removed as found, so a case that left one fails alone.
 */
function slotsLeftUnderThisProcess(): string[] {
  const slots = process.env[SLOTS_VARIABLE];
  if (slots === undefined || !existsSync(slots)) {
    return [];
  }
  const projects = join(slots, PROJECTS_FOLDER);
  return [
    ...readdirSync(slots),
    ...(existsSync(projects) ? readdirSync(projects).map((name) => join(PROJECTS_FOLDER, name)) : []),
  ]
    .filter((name) => name.endsWith('.held'))
    .filter((name) => {
      let pid: unknown;
      try {
        pid = get(JSON.parse(readFileSync(join(slots, name), 'utf8')) as unknown, 'pid');
      } catch {
        return false;
      }
      if (pid !== process.pid) {
        return false;
      }
      rmSync(join(slots, name), { force: true });
      return true;
    });
}

/** Ends [param game] and waits for it to be gone, so nothing it held open is still held. */
export async function endGame(game: ChildProcess | null | undefined): Promise<void> {
  if (game?.exitCode !== null || game.signalCode !== null) {
    return;
  }
  const gone = new Promise<void>((settle) => {
    game.once('exit', () => {
      settle();
    });
  });
  game.kill();
  await gone;
}
