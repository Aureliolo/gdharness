import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { forAnswer, GameLog } from '../../src/game-log.js';
import { currentRunner, runLine } from '../../src/runner.js';
import { longerWaitNote, patienceForFrames } from '../../src/server/runtime-waits.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { readNonNegativeNumber, readPositiveNumber } from '../../src/tool-args.js';
import { argumentsOf, TOOL_SPECS } from '../../src/tool-definitions.js';
import { portKeyHeaders } from '../support/bridge-key.js';
import { greeting } from '../support/greeting.js';
import { get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { contentOf, isFeedbackBlock, isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { FAKE_EDITOR_PID } from '../support/regression/playing-editor.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testEveryTwoHundredAndFiftiethAnswerAsksForWhatIsMissing(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-feedback-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  writeFileSync(join(project, 'a.gd'), 'extends Node\n\nvar hp: int = 3\n');
  const server = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
    },
  });
  try {
    await server.initialize('regression-test');
    const counts: number[] = [];
    let last: JsonRpcMessage | null = null;
    for (let at = 1; at <= 250; at += 1) {
      last = await server.request(
        'tools/call',
        { name: 'script_info', arguments: { projectPath: project, scriptPath: 'a.gd', op: 'structure' } },
        30_000,
      );
      const content = get(last, 'result', 'content');
      counts.push(Array.isArray(content) ? content.length : 0);
    }
    assert.deepEqual([...new Set(counts.slice(0, 249))], [1], 'the first 249 answers are one block each');
    const blocks = contentOf(last) ?? [];
    assert.equal(blocks.length, 2, `the 250th has the ask after it: ${JSON.stringify(blocks)}`);
    const [answerBlock, askBlock] = blocks;
    assert.ok(askBlock !== undefined && isFeedbackBlock(askBlock), JSON.stringify(askBlock));
    assert.ok(
      answerBlock !== undefined && !isFeedbackBlock(answerBlock),
      'and the answer is not taken for it',
    );
    assert.equal(textOf(last), answerBlock.text, 'the suites read the answer without the ask');
    assert.match(
      textOf(last) ?? '',
      /^GODOT_PATH is set to .*, which does not exist\./,
      'the refusal it was',
    );
  } finally {
    await server.stop();
    sweep(project);
  }
}

export function testTheLongestWaitCanBeWaitedOut(): void {
  const flat = 10_000;
  const one = patienceForFrames(1, flat);
  assert.ok(one >= flat && one < flat * 2, `a wait of one frame is given about the usual patience: ${one}`);
  assert.ok(
    patienceForFrames(600, flat) > 30_000,
    `the longest wait is given longer than the frames take: ${patienceForFrames(600, flat)}`,
  );
  assert.ok(
    patienceForFrames(600, flat) > patienceForFrames(60, flat),
    'and a longer wait is given longer than a shorter one',
  );
}

export function testTheLongerWaitIsOneTheCallTakes(): void {
  const rendered: string[] = [];
  for (const spec of TOOL_SPECS.filter((one) => one.name.startsWith('runtime_'))) {
    for (const op of Object.keys(spec.operations ?? {})) {
      const note = longerWaitNote(spec.name, op, 10_050);
      const takes = argumentsOf(spec, op).includes('timeoutMs');
      rendered.push(`${spec.name} ${op}`);
      assert.equal(
        note === 'timeoutMs waits longer next time.',
        takes,
        `${spec.name} ${op} ${takes ? 'takes' : 'does not take'} timeoutMs, and its note says: ${note}`,
      );
      if (!takes) {
        assert.match(
          note,
          new RegExp(`^${spec.name} ${op} takes no timeoutMs: it was given 10050ms, and `),
          note,
        );
      }
    }
  }
  for (const named of [
    'runtime_wait frames',
    'runtime_wait until',
    'runtime_input click',
    'runtime_inspect tree',
  ]) {
    assert.ok(rendered.includes(named), `${named} was rendered: ${rendered.join(', ')}`);
  }
  assert.match(
    longerWaitNote('runtime_wait', 'frames', 25_000),
    /waited on in fewer frames at a time, and a game inside one long frame, such as a long _ready, answers no call however few frames are asked for\.$/,
  );
  assert.match(
    longerWaitNote('runtime_capture', 'screenshot', 10_000),
    /the wait is GDHARNESS_RUNTIME_TIMEOUT_MS, which is set in the environment the server is started with\.$/,
  );
}

export async function testANoEditorRefusalSaysWhetherOneCanConnect(): Promise<void> {
  const projectPath = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-no-editor-'));
  const announced = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-no-editor-runtimes-'));
  try {
    writeFileSync(join(projectPath, 'project.godot'), 'config_version=5\n');
    await withStdioServer(
      async (call) => {
        const fromTheEditor = { op: 'get', projectPath, setting: 'application/config/name', from: 'editor' };
        const create = await call('project_settings', fromTheEditor);
        assert.match(create, /^Editor not connected/, create);

        const ask = async (): Promise<string> => await call('project_settings', fromTheEditor);
        assert.ok(
          create.startsWith(
            `Editor not connected, and no editor of this project can connect: the gdharness editor addon is not installed in ${projectPath}.`,
          ),
          create,
        );
        assert.ok(
          create.includes(
            `No gdharness tool installs the addon: run  ${runLine(currentRunner(), SERVER_VERSION, `setup "${projectPath}" --no-connect`)}  in a shell`,
          ),
          create,
        );
        assert.doesNotMatch(create, /Enable the addon under/, create);
        const settings = readFileSync(join(projectPath, 'project.godot'), 'utf8');
        const enabled = `${settings}\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n`;
        writeFileSync(join(projectPath, 'project.godot'), enabled);
        const enabledOnly = await ask();
        assert.match(enabledOnly, /addon is not installed in /, `enabled and not installed: ${enabledOnly}`);
        writeFileSync(join(projectPath, 'project.godot'), settings);
        mkdirSync(join(projectPath, 'addons', 'gdharness_editor'), { recursive: true });
        const installedOnly = await ask();
        assert.match(
          installedOnly,
          /addon is not enabled in /,
          `installed and not enabled: ${installedOnly}`,
        );
        assert.match(
          installedOnly,
          /project_settings enable_plugin with pluginName gdharness_editor enables it/,
          installedOnly,
        );
        writeFileSync(join(projectPath, 'project.godot'), enabled);
        const ready = await ask();
        assert.ok(
          ready.startsWith(
            'Editor not connected: no Godot editor with the gdharness editor addon has reached this server.',
          ),
          `a project an editor could connect from: ${ready}`,
        );
        assert.match(ready, /Open the project in the editor with editor_launch/, ready);
        assert.doesNotMatch(ready, /Enable the addon under/, ready);
      },
      { GDHARNESS_RUNTIME_DIR: announced },
    );
  } finally {
    sweep(projectPath);
    sweep(announced);
  }
}

export function testAWaitOfNothingIsAWaitOfNothing(): void {
  assert.equal(readNonNegativeNumber({ runtimeWaitMs: 0 }, 'runtimeWaitMs'), 0);
  assert.equal(readPositiveNumber({ runtimeWaitMs: 0 }, 'runtimeWaitMs'), undefined);
  assert.equal(readNonNegativeNumber({ runtimeWaitMs: 250 }, 'runtimeWaitMs'), 250);
  assert.equal(readNonNegativeNumber({ runtimeWaitMs: '250' }, 'runtimeWaitMs'), 250);
  assert.equal(readNonNegativeNumber({ runtimeWaitMs: -1 }, 'runtimeWaitMs'), undefined);
  assert.equal(readNonNegativeNumber({}, 'runtimeWaitMs'), undefined);
}

export function testAnEntryWithNoDetailDoesNotCarryAnEmptyOne(): void {
  const log = new GameLog();
  const eol = String.fromCharCode(10);
  log.append(
    'stdout',
    ['a plain line', 'ERROR: something went wrong', '   at: somewhere.gd:12', ''].join(eol),
  );
  log.finish();
  const reported = forAnswer(log.select({ severity: 'info', sinceLastCall: false, limit: 50 }).entries);
  assert.ok(reported.length >= 2, `the log should have kept what it was given: ${JSON.stringify(reported)}`);

  const plain = reported.find((entry) => entry.text === 'a plain line');
  assert.ok(plain, 'the plain line should be there');
  assert.ok(
    !Object.hasOwn(plain, 'detail'),
    `a line with nothing under it carries no detail: ${JSON.stringify(plain)}`,
  );

  const withDetail = reported.find((entry) => entry.detail !== undefined);
  assert.ok(withDetail, `an entry with detail should still carry it: ${JSON.stringify(reported)}`);
  assert.deepEqual(withDetail.detail, ['at: somewhere.gd:12']);
}

export async function testAServerThatDiesMidCallSaysHowItEnded(): Promise<void> {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-server-death-'));
  const entry = join(dir, 'silent.js');
  writeFileSync(entry, 'setInterval(() => {}, 1000);\n');
  const server = new ServerProcess({ entry });
  try {
    const pid = server.child.pid;
    assert.ok(pid !== undefined, 'the stand-in server starts');
    const rejection = async (call: Promise<unknown>): Promise<string> => {
      try {
        await call;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      return 'it answered';
    };
    const ending = '(exit code -?\\d+|killed by signal [A-Z0-9]+)';
    const midCall = rejection(server.request('tools/list', {}, 60_000));
    process.kill(pid);
    const said = await midCall;
    assert.match(said, new RegExp(`^Server exited before answering, ${ending}\\.\\n`), said);
    const after = await rejection(server.request('tools/list'));
    assert.match(
      after,
      new RegExp(`^Server already exited, ${ending}, so it cannot send tools/list\\.\\n`),
      after,
    );
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function testAnAnswerTooLargeToSendIsWrittenToAFile(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
  const open = mkdtempSync(join(tmpdir(), 'gdharness-large-answer-'));
  writeFileSync(join(open, 'project.godot'), 'config_version=5\n');
  let editor: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`, portKeyHeaders(port));
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    const large = 'x'.repeat(5_000_000);
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const args = message['args'];
      const whole = isRecord(args) && (args['node_path'] ?? args['nodePath']) === '.';
      socket.send(
        JSON.stringify({
          type: 'tool_result',
          id: message['id'],
          success: true,
          result: { ok: true, small: whole ? 'kept' : 'small', large: whole ? large : 'short' },
        }),
      );
    });
    socket.send(JSON.stringify(greeting(open, { editor_pid: FAKE_EDITOR_PID })));
    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = parseTextContent(
        await server.request('tools/call', { name: 'editor_status', arguments: {} }),
      );
      knows =
        text(get(status, 'editor', 'projectPath')) === open && get(status, 'editor', 'connected') === true;
    }
    assert.ok(knows, 'the fixture editor should have told the server its project, or this proves nothing');

    const call = (nodePath: string) =>
      server.request('tools/call', {
        name: 'scene_node',
        arguments: { op: 'get', projectPath: open, scenePath: 'res://main.tscn', nodePath },
      });
    const ordinary = parseTextContent(await call('Ordinary'));
    assert.deepEqual(
      [get(ordinary, 'small'), get(ordinary, 'large'), get(ordinary, 'answerTooLarge')],
      ['small', 'short', undefined],
      JSON.stringify(ordinary),
    );

    const answered = await call('.');
    const sent = JSON.stringify(answered).length;
    assert.ok(sent < 100_000, `the answer sent is small: ${sent} characters`);
    const answer = parseTextContent(answered);
    assert.equal(get(answer, 'small'), 'kept', `the short fields are kept: ${JSON.stringify(answer)}`);
    assert.equal(get(answer, 'large'), undefined, 'and the long one is not');
    assert.deepEqual(get(answer, 'answerTooLarge', 'leftOut'), ['large'], JSON.stringify(answer));
    const savedAt = get(answer, 'answerTooLarge', 'savedAt');
    assert.ok(Array.isArray(savedAt) && savedAt.length === 1, JSON.stringify(answer));
    const whole: unknown = JSON.parse(readFileSync(String(savedAt[0]), 'utf8'));
    assert.deepEqual(
      [get(whole, 'small'), text(get(whole, 'large')).length],
      ['kept', large.length],
      'the file holds the whole answer',
    );
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(open);
  }
}
