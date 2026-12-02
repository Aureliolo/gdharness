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
import { PROJECTS_FOLDER, SLOTS_VARIABLE } from '../../../src/engine-slots.js';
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
 * A program a server accepts as an engine without a real Godot. It prints a Godot version for
 * `--version`. A script named first is run, which is how a fixture holds a process open. Any other
 * arguments end it with exit 1 at once, as a program that does not know the engine's flags would.
 * Compiled once per run into the OS temp folder, because the locator starts
 * a path with no shell and a script would not start.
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

/** What a fixture is handed by `withAPlayingEditor`. */
interface PlayingEditorStage {
  readonly server: ServerProcess;
  readonly project: string;
  readonly runtimeDir: string;
  /** The port the scripted adapter serves, which the editor greeted the server with. */
  readonly adapter: number;
  /** One `editor_run start` through the editor, timed. */
  readonly start: (runtimeWaitMs: number) => Promise<{ answer: unknown; waitedMs: number }>;
}

/** How a fake editor answers one tool call: the result, at once or after a wait. */
type EditorToolAnswer = (
  tool: string,
  args: Record<string, unknown>,
) => Record<string, unknown> | Promise<Record<string, unknown>>;

/**
 * The process id the fake editor greets the server with, which its games would announce. This
 * process, because the server checks that the debug adapter port the editor names is held by the
 * editor it is talking to, and the scripted adapter is served from here.
 */
export const FAKE_EDITOR_PID = process.pid;

/**
 * A server with a fake editor on its bridge and a scripted adapter that answers everything, for
 * a project with the runtime addon on disk, so a start waits for an announcement, and nothing
 * running to make one unless the fixture writes it into `runtimeDir` itself.
 *
 * The editor is a socket, because what these fixtures measure is which source an answer is taken
 * from and how long it waits, and a real editor can only be made to play a game that dies by being
 * given one. [param answer] is the editor: it is handed each tool the server invokes and its
 * result is sent back, so a fixture decides what the editor says it is playing, and when.
 *
 * The addon on disk is a stub unless [param options.realAddon] asks for the one this repository
 * ships, which is what says whether games of the project announce the editor that played them.
 * With it the addon is registered as the project's autoload too, so a real engine given the
 * project by [param options.engine] runs it and announces. [param options.held] is the game the
 * fake editor started, ended before the project is removed: a real engine keeps files open inside
 * it, and a case that failed before its own stop left the directory behind on Windows.
 * [param options.onAdapter] is handed each connection the server makes to the scripted adapter,
 * for a fixture that sends events down it. [param options.editorPid] is the process the editor
 * says it is, this one unless a fixture wants the adapter to be somebody else's. [param options.env]
 * is added to the server's environment, for a fixture about a default the environment sets. The
 * editor plays headless unless [param options.playsWindowed] says it plays a window, which is what
 * sends a silent windowed start, and a headless one, to be started by the server instead.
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
      // The server's own account of a start, kept in its stderr for the fixture that fails on
      // how long one took: without it a start that sat nine seconds on a played game left
      // nothing behind to say where the time went.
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
        // The games here run headless, as the editor's would with these arguments, which is also
        // what lets a silent start be played through the editor.
        const playsHeadless =
          options.playsWindowed === true ? '' : '\n[editor]\n\nrun/main_run_args="--headless"\n';
        writeFileSync(
          join(project, 'project.godot'),
          '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Played"\n' +
            `run/main_scene="res://main.tscn"\n${registered}${playsHeadless}`,
        );
        writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
        // The wait only happens for a project that could announce, which is one with the addon on
        // disk. A stub, unless the fixture wants the real one run by a real engine.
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
        // A failure to reach the bridge rejects with an Error that says so. Rejected with the bare
        // event, it was reported as "[object ErrorEvent]" after two minutes on the Linux leg, twice,
        // with nothing naming the port, the server's answer or what the server said meanwhile.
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
        // Kept for the rest of the case: a socket error with nobody listening is thrown out of the
        // event loop, and one raised as the server goes down after a failed assertion was reported
        // as "[object ErrorEvent]" in place of the assertion. Written to the log, so it is not lost.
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
        let greeted = false;
        for (let waited = 0; waited < 10_000 && !greeted; waited += 100) {
          await delay(100);
          const seen = parseTextContent(
            await server.request('tools/call', { name: 'editor_status', arguments: {} }),
          );
          greeted = text(get(seen, 'editor', 'projectPath')) === project;
        }
        assert.ok(greeted, 'the fake editor should have been greeted, or nothing below is reached');

        // Windowed, said outright: a start on a host with no display is headless unless told
        // otherwise, and a headless start is spawned rather than played, which is a different case.
        const start = async (runtimeWaitMs: number): Promise<{ answer: unknown; waitedMs: number }> => {
          const began = Date.now();
          // The request outlives the wait it asks for, so a game that boots slowly is reported as
          // one that has not announced rather than as a request that timed out.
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
 * The suite's slot and project locks that name this process, each removed as it is found, so a case
 * that left one fails alone rather than every later case that waits on it.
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

/** Ends [param game] and waits for it to have gone, so nothing it held open is still held. */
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
