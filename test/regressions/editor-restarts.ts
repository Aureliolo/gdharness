import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { alive } from '../../src/alive.js';
import { editorRestartTimeoutMs } from '../../src/editor-open.js';
import { restartNotePath } from '../../src/restart-note.js';
import { spawnHidden } from '../../src/spawn.js';
import { toolSpec } from '../../src/tool-definitions.js';
import { bridgeKeyHeaders, portKeyHeaders } from '../support/bridge-key.js';
import { greeting } from '../support/greeting.js';
import { get } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAnEditorAServerOpenedIsStartedAgain(): Promise<void> {
  for (const opened of [true, false]) {
    await restartAnEditorOpenedByAServerOrNot(opened);
  }
}

async function restartAnEditorOpenedByAServerOrNot(opened: boolean): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(port),
      GODOT_PATH: join(tmpdir(), 'gdharness-no-such-engine'),
    },
  });
  let editor: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    const opening = new WebSocket(`ws://127.0.0.1:${port}/godot`, portKeyHeaders(port));
    editor = opening;
    await new Promise<void>((settle, reject) => {
      opening.once('open', () => {
        settle();
      });
      opening.once('error', reject);
    });

    const asked: string[] = [];
    opening.on('message', (data: Buffer) => {
      const message: unknown = JSON.parse(data.toString('utf8'));
      const tool = get(message, 'tool');
      if (get(message, 'type') === 'tool_invoke' && typeof tool === 'string') {
        asked.push(tool);
      }
    });
    opening.send(JSON.stringify(greeting(process.cwd(), { opened_by_a_server: opened, hidden: false })));

    const greeted = await readTheGreetingOfTheFakeEditor(server);
    assert.ok(greeted, 'the server should read the greeting the editor sent');
    assert.equal(greeted['openedByAServer'], opened, 'and take the editor at its word about it');

    if (!opened) {
      await assertAHiddenRestartOfAnEditorOpenedByHandIsRefused(server, asked);
    }

    const restart = server
      .request('tools/call', { name: 'editor_launch', arguments: { op: 'restart' } }, 20_000)
      .catch(() => null);

    if (opened) {
      assert.match(
        textOf(await restart) ?? '',
        /GODOT_PATH is set to .*gdharness-no-such-engine, which does not exist/,
        'an editor a server opened is started again, so it is the engine that stops it, and the refusal names the path this fixture set',
      );
      assert.equal(asked.includes('restart_editor'), false, 'and it is never asked to restart itself');
      return;
    }

    let sent = false;
    for (let waited = 0; waited < 10_000 && !sent; waited += 100) {
      await delay(100);
      sent = asked.includes('restart_editor');
    }
    assert.ok(sent, 'an editor opened by hand is asked to restart itself');
    assert.equal(asked.includes('quit_editor'), false, 'and is never asked to go');
  } finally {
    editor?.terminate();
    await server.stop();
  }
}

async function readTheGreetingOfTheFakeEditor(
  server: ServerProcess,
): Promise<Record<string, unknown> | null> {
  for (let waited = 0; waited < 10_000; waited += 100) {
    const status = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }, 20_000),
    );
    const said = isRecord(status) ? status['editor'] : null;
    if (isRecord(said) && typeof said['projectPath'] === 'string') {
      return said;
    }
    await delay(100);
  }
  return null;
}

async function assertAHiddenRestartOfAnEditorOpenedByHandIsRefused(
  server: ServerProcess,
  asked: readonly string[],
): Promise<void> {
  const hidden =
    textOf(
      await server
        .request('tools/call', { name: 'editor_launch', arguments: { op: 'restart', hidden: true } }, 5_000)
        .catch(() => null),
    ) ?? 'no answer: the restart went ahead';
  assert.match(
    hidden,
    /opened by hand, and restarts itself as it was, so it cannot come back hidden/,
    hidden,
  );
  assert.equal(asked.includes('restart_editor'), false, 'and the editor was asked nothing');
}

interface RestartOfAStandIn {
  readonly answer: string;
  readonly asked: readonly string[];
  readonly status: Record<string, unknown>;
}

async function restartAStandIn(
  saying: Record<string, unknown>,
  args: Record<string, unknown>,
): Promise<RestartOfAStandIn> {
  const port = await reservePort();
  const server = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(port),
      GODOT_PATH: join(tmpdir(), 'gdharness-no-such-engine'),
    },
  });
  let editor: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    const opening = new WebSocket(`ws://127.0.0.1:${port}/godot`, portKeyHeaders(port));
    editor = opening;
    await new Promise<void>((settle, reject) => {
      opening.once('open', () => {
        settle();
      });
      opening.once('error', reject);
    });
    const asked: string[] = [];
    opening.on('message', (data: Buffer) => {
      const message: unknown = JSON.parse(data.toString('utf8'));
      const tool = get(message, 'tool');
      if (get(message, 'type') === 'tool_invoke' && typeof tool === 'string') {
        asked.push(tool);
      }
    });
    opening.send(JSON.stringify(greeting(process.cwd(), saying)));
    const status = await readTheGreetingOfTheFakeEditor(server);
    assert.ok(status, 'the server should read the greeting the editor sent');

    const replied: { text: string | null } = { text: null };
    server
      .request('tools/call', { name: 'editor_launch', arguments: { op: 'restart', ...args } }, 20_000)
      .then((reply) => {
        replied.text = textOf(reply) ?? '';
      })
      .catch(() => null);
    for (
      let waited = 0;
      waited < 10_000 && replied.text === null && !asked.includes('restart_editor');
      waited += 100
    ) {
      await delay(100);
    }
    return { answer: replied.text ?? 'no answer: the restart went ahead', asked, status };
  } finally {
    editor?.terminate();
    await server.stop();
  }
}

export async function testAnEditorWithNoWindowIsNotRestartedIntoOne(): Promise<void> {
  const { answer, asked, status } = await restartAStandIn({ hidden: true }, {});
  assert.match(answer, /runs headless or hidden and was not opened by this server/, answer);
  assert.match(answer, /would put one on the desktop/, answer);
  assert.match(answer, /editor_launch close/, 'the steps that work are named');
  assert.match(answer, /editor_launch open with hidden: true/, answer);
  assert.equal(asked.includes('restart_editor'), false, 'and the editor was asked nothing');
  assert.equal(status['connected'], true, 'and it is left connected');
}

export async function testAHiddenRestartOfAnEditorWithNoWindowIsRefusedTruly(): Promise<void> {
  const { answer, asked } = await restartAStandIn({ hidden: true }, { hidden: true });
  assert.match(answer, /restarts itself with a window, so it cannot come back hidden/, answer);
  assert.doesNotMatch(answer, /as it was|opened by hand/, 'a window is not how it was');
  assert.equal(asked.includes('restart_editor'), false, 'and the editor was asked nothing');
}

export async function testAnEditorWithNoWindowRestartsWhenAWindowIsAskedFor(): Promise<void> {
  const { asked, answer } = await restartAStandIn({ hidden: true }, { hidden: false });
  assert.ok(asked.includes('restart_editor'), `the editor is asked to restart itself: ${answer}`);
}

export async function testAnEditorOpenedByHandWithAWindowRestartsAsItWas(): Promise<void> {
  const plain = await restartAStandIn({ hidden: false }, {});
  assert.ok(plain.asked.includes('restart_editor'), `asked to restart itself: ${plain.answer}`);
  const wanting = await restartAStandIn({ hidden: false }, { hidden: true });
  assert.match(wanting.answer, /opened by hand, and restarts itself as it was/, wanting.answer);
  assert.equal(wanting.asked.includes('restart_editor'), false);
}

export async function testAnEditorAServerOpenedIsNotJudgedByItsWindow(): Promise<void> {
  for (const hidden of [true, false]) {
    const { answer, asked } = await restartAStandIn({ hidden, opened_by_a_server: true }, {});
    assert.match(answer, /GODOT_PATH is set to .*gdharness-no-such-engine/, answer);
    assert.equal(
      asked.includes('restart_editor'),
      false,
      `hidden ${String(hidden)}: never asked to restart itself`,
    );
  }
}

export async function testAnEditorStartedByAHiddenEditorIsHiddenToo(): Promise<void> {
  const { answer, asked } = await restartAStandIn({ hidden: true, started_by_an_editor: true }, {});
  assert.match(answer, /runs headless or hidden and was not opened by this server/, answer);
  assert.equal(asked.includes('restart_editor'), false, 'and the editor was asked nothing');
}

export async function testARestartFollowsTheHiddenEditorStatusReports(): Promise<void> {
  for (const hidden of [true, false]) {
    const { status, asked } = await restartAStandIn({ hidden }, {});
    assert.equal(status['hidden'], hidden, JSON.stringify(status));
    assert.equal(asked.includes('restart_editor'), !hidden, `hidden ${String(hidden)}`);
  }
}

export async function testAnEditorThatNeverSaidItHasNoWindowIsNotRestarted(): Promise<void> {
  const unsaid = await restartAStandIn({ hidden: undefined }, {});
  assert.match(unsaid.answer, /did not say whether it has a window/, unsaid.answer);
  assert.equal(unsaid.asked.includes('restart_editor'), false, 'it was asked nothing');
  const accepted = await restartAStandIn({ hidden: undefined }, { hidden: false });
  assert.ok(accepted.asked.includes('restart_editor'), 'and hidden: false accepts a window');
}

export function testTheLaunchDescriptionSaysWhatARestartOfAnotherEditorDoes(): void {
  assert.match(
    toolSpec('editor_launch')?.answer ?? '',
    /One opened by hand restarts itself and comes back with a window, so one with no window is refused unless hidden: false accepts one\./,
  );
}

export async function testARestartWaitsForTheOldEditorToGo(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-slow-exit-'));
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="SlowExit"\n',
  );
  const lingering = spawnHidden(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], {
    detached: true,
    stdio: 'ignore',
  });
  const port = await reservePort();
  const server = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(port),
      GDHARNESS_PROJECT: project,
      GODOT_PATH: standInEngine(),
      GDHARNESS_EDITOR_RESTART_TIMEOUT_MS: '2000',
    },
  });
  let editor: WebSocket | null = null;
  try {
    const pid = lingering.pid ?? 0;
    assert.ok(pid > 0 && alive(pid), 'the fixture needs a live process for the old editor');
    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`, bridgeKeyHeaders(project, port));
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    const asked: string[] = [];
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (isRecord(message) && message['type'] === 'tool_invoke') {
        asked.push(String(message['tool']));
        socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result: {} }));
      }
    });
    socket.send(JSON.stringify(greeting(project, { editor_pid: pid, opened_by_a_server: true })));
    let greeted = false;
    for (let waited = 0; waited < 10_000 && !greeted; waited += 100) {
      await delay(100);
      const now = parseTextContent(
        await server.request('tools/call', { name: 'editor_status', arguments: {} }),
      );
      greeted = get(now, 'editor', 'editorPid') === pid;
    }
    assert.ok(greeted, 'the fake editor should have been greeted');

    const answer =
      textOf(
        await server
          .request('tools/call', { name: 'editor_launch', arguments: { op: 'restart' } }, 30_000)
          .catch(() => null),
      ) ?? 'no answer';
    assert.ok(asked.includes('quit_editor'), `the editor was asked to go: ${asked.join(', ')}`);
    assert.match(
      answer,
      new RegExp(`pid ${pid} is still running after 2s, so no replacement was started`),
      `a restart whose old editor stays is not carried on with: ${answer}`,
    );
    assert.equal(existsSync(restartNotePath(project)), false, 'and the restart, answered, owes nothing');
  } finally {
    editor?.terminate();
    await server.stop();
    lingering.kill();
    sweep(project);
  }
}

export function testTheRestartTimeoutReadsWholeDigitsOnly(): void {
  const name = 'GDHARNESS_EDITOR_RESTART_TIMEOUT_MS';
  const before = process.env[name];
  try {
    for (const [value, wanted] of [
      ['120000', 120_000],
      [' 5000 ', 5000],
      ['1e5', 90_000],
      ['120_000', 90_000],
      ['90s', 90_000],
      ['2.5e5', 90_000],
      ['0', 90_000],
      ['-5', 90_000],
      ['banana', 90_000],
      ['99999999999999999999', 90_000],
    ] as const) {
      process.env[name] = value;
      assert.equal(editorRestartTimeoutMs(), wanted, value);
    }
    delete process.env[name];
    assert.equal(editorRestartTimeoutMs(), 90_000);
  } finally {
    if (before === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = before;
    }
  }
}
