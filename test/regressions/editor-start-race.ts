import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { howTheEditorEnded } from '../../src/editor-end.js';
import { editorExitPath, editorLogPath, readEditorLogNote } from '../../src/editor-log.js';
import { exitCodeText } from '../../src/engine-run.js';
import { diedAsItStarted, linesAsPrinted } from '../../src/start-race.js';
import { bridgeKeyHeaders } from '../support/bridge-key.js';
import { crashingEngine, ENGINE_BANNER_LINE } from '../support/crashing-engine.js';
import { greeting } from '../support/greeting.js';
import { asNumber, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { startsNoted } from '../support/regression/stand-in-engines.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

const HIDDEN_EDITOR_START = '-e --headless';

async function aCallWaitingOnAStandInEditor(
  scratch: string,
  env: Record<string, string>,
  asked = true,
): Promise<{
  answer: string;
  tookMs: number;
  opened: number;
  project: string;
  marker: string;
  port: number;
  server: ServerProcess;
  again: () => Promise<string>;
  stop: () => Promise<void>;
}> {
  const port = await reservePort();
  const project = join(scratch, 'project');
  const marker = join(scratch, 'marker');
  mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="StandIn"\n\n[editor_plugins]\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
  );
  const server = new ServerProcess({
    env: {
      GODOT_PATH: await crashingEngine(),
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(port),
      GDHARNESS_RUNTIME_DIR: join(scratch, 'runtime'),
      GDHARNESS_EDITOR_RESTART_TIMEOUT_MS: '4000',
      GDH_CRASH_MARKER: marker,
      GDH_CRASH_WHEN: HIDDEN_EDITOR_START,
      GDH_CRASH_AFTER_MS: '1500',
      ...env,
    },
  });
  await server.initialize('regression-test');
  const opened = parseTextContent(
    await server.request('tools/call', {
      name: 'editor_launch',
      arguments: { op: 'open', projectPath: project, hidden: true },
    }),
  );
  const rebind = async (): Promise<string> =>
    textOf(
      await server.request('tools/call', { name: 'editor_launch', arguments: { op: 'rebind' } }, 60_000),
    ) ?? '';
  const began = performance.now();
  const answer = asked ? await rebind() : '';
  return {
    answer,
    tookMs: performance.now() - began,
    opened: asNumber(get(opened, 'pid'), 'pid'),
    project,
    marker,
    port,
    server,
    again: rebind,
    stop: async () => {
      await server.stop();
    },
  };
}

export async function testTheRefusalForAnEditorThatWentNamesItsStatusAndOutput(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const cases: ReadonlyArray<readonly [Record<string, string>, RegExp]> = [
    [
      { GDH_SILENT: '1', GDH_CRASH_STATUS: '3' },
      /exited without reaching the bridge: exit code 3, and it printed nothing\./,
    ],
    [
      { GDH_CRASH_STATUS: '3221225477' },
      /exited without reaching the bridge: exit code 0xC0000005, .*, and it printed only its banner\./,
    ],
    [
      { GDH_CHATTY: '1' },
      /exited without reaching the bridge: exit code 0xC06D007F, .*, and it printed 2 lines, the last "ready"\./,
    ],
  ];
  for (const [env, expected] of cases) {
    const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-editor-end-'));
    try {
      const waited = await aCallWaitingOnAStandInEditor(scratch, env);
      try {
        assert.match(waited.answer, expected, `${JSON.stringify(env)}: ${waited.answer}`);
        assert.equal(
          startsNoted(waited.marker, HIDDEN_EDITOR_START),
          1,
          'it died some other way than the race',
        );
        const later = await waited.again();
        assert.match(
          later,
          /^Editor not connected: no Godot editor .* The editor this server opened on .*, pid \d+, exited before it connected: exit code /,
          later,
        );
      } finally {
        await waited.stop();
      }
    } finally {
      sweep(scratch);
    }
  }
}

export async function testACallWaitingForAnEditorThatDiesAfterItsBannerOpensItAgain(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-editor-again-'));
  const met = new MetProcesses();
  try {
    const waited = await aCallWaitingOnAStandInEditor(scratch, {
      GDH_HOLD: '1',
      GDHARNESS_EDITOR_RESTART_TIMEOUT_MS: '8000',
    });
    try {
      const lives = readEditorLogNote(waited.project)?.pid;
      assert.ok(lives !== undefined, 'the second editor is the one the console names');
      await met.meet(lives);
      assert.deepEqual(
        [lives === waited.opened, startsNoted(waited.marker, HIDDEN_EDITOR_START)],
        [false, 2],
        waited.answer,
      );
      assert.ok(
        waited.answer.startsWith(
          `Editor not connected: the editor this server opened on ${waited.project}, pid ${lives}, is still running`,
        ),
        `the call waited for the editor that lives and named it: ${waited.answer}`,
      );
    } finally {
      await waited.stop();
    }
  } finally {
    await met.end();
    sweep(scratch);
  }
}

export async function testAnEditorThatConnectedAndWentIsNotSaidToHaveGoneBeforeConnecting(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-editor-connected-'));
  writeFileSync(join(scratch, 'marker'), '');
  const met = new MetProcesses();
  let socket: WebSocket | null = null;
  try {
    const waited = await aCallWaitingOnAStandInEditor(scratch, { GDH_HOLD: '1' }, false);
    try {
      await met.meet(waited.opened);
      socket = new WebSocket(
        `ws://127.0.0.1:${waited.port}/godot`,
        bridgeKeyHeaders(waited.project, waited.port),
      );
      const dialled = socket;
      await new Promise<void>((settle, reject) => {
        dialled.once('open', () => {
          settle();
        });
        dialled.once('error', reject);
      });
      socket.send(JSON.stringify(greeting(waited.project, { editor_pid: waited.opened })));
      const connected = async (): Promise<unknown> =>
        get(
          parseTextContent(
            await waited.server.request('tools/call', { name: 'editor_status', arguments: {} }),
          ),
          'editor',
          'connected',
        );
      for (let waits = 0; waits < 100 && (await connected()) !== true; waits += 1) {
        await delay(100);
      }
      assert.equal(await connected(), true, 'the editor connected');
      process.kill(waited.opened);
      socket.close();
      for (let waits = 0; waits < 100 && (await connected()) !== false; waits += 1) {
        await delay(100);
      }
      const refused = await waited.again();
      assert.match(
        refused,
        /^Editor not connected: no Godot editor .* has reached this server\. The editor this server opened on .*, pid \d+, connected and has since exited: exit code /,
        refused,
      );
      assert.doesNotMatch(refused, /before it connected/, refused);
    } finally {
      socket?.close();
      await waited.stop();
    }
  } finally {
    await met.end();
    sweep(scratch);
  }
}

export async function testARefusalWaitsForTheExitNoteOfAnEditorThatJustWent(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const lateMs = 1000;
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-editor-late-note-'));
  writeFileSync(join(scratch, 'marker'), '');
  const met = new MetProcesses();
  try {
    const waited = await aCallWaitingOnAStandInEditor(scratch, { GDH_HOLD: '1' }, false);
    try {
      await met.meet(waited.opened);
      process.kill(waited.opened);
      const note = editorExitPath(waited.project);
      for (let waits = 0; waits < 200 && !existsSync(note); waits += 1) {
        await delay(100);
      }
      assert.ok(existsSync(note), 'the keeper noted the end, so it writes no second note');
      rmSync(note);
      const asked = waited.again();
      await delay(lateMs);
      writeFileSync(note, `${String(waited.opened)} 3`);
      const late = await asked;
      assert.match(late, /exited before it connected: exit code 3, /, late);
      rmSync(note);
      const never = await waited.again();
      assert.match(never, /exited before it connected: its exit status was not recorded, /, never);
    } finally {
      await waited.stop();
    }
  } finally {
    await met.end();
    sweep(scratch);
  }
}

export async function testAWaitingCallIsNotHeldPastItsDeadlineByARetry(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const deadlineMs = 2500;
  const slackMs = 1500;
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-editor-deadline-'));
  try {
    const waited = await aCallWaitingOnAStandInEditor(scratch, {
      GDHARNESS_EDITOR_RESTART_TIMEOUT_MS: String(deadlineMs),
      GDH_CRASH_AFTER_MS: '2000',
      GDH_HOLD: '1',
    });
    try {
      assert.match(
        waited.answer,
        /exited without reaching the bridge: exit code 0xC06D007F, .*, and it printed only its banner\./,
        'too little time was left to open it again, so the refusal names the status',
      );
      assert.equal(startsNoted(waited.marker, HIDDEN_EDITOR_START), 1, 'and it was not opened again');
      assert.ok(
        waited.tookMs < deadlineMs + slackMs,
        `the call took ${Math.round(waited.tookMs)}ms against a deadline of ${deadlineMs}ms`,
      );
    } finally {
      await waited.stop();
    }
  } finally {
    sweep(scratch);
  }
}

export function testTheWordsForAnEditorsEndAgreeWithTheRuleAndTheNoteNamesItsPid(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-editor-words-'));
  try {
    mkdirSync(join(project, '.godot'), { recursive: true });
    const status = 0xc0000005;
    const settle = (console: string | null, pid: number, noted: string | null): [string, boolean] => {
      rmSync(editorLogPath(project), { force: true });
      rmSync(editorExitPath(project), { force: true });
      if (console !== null) {
        writeFileSync(editorLogPath(project), console);
      }
      if (noted !== null) {
        writeFileSync(editorExitPath(project), noted);
      }
      const printed = console === null ? [] : linesAsPrinted(console);
      return [howTheEditorEnded(project, pid), diedAsItStarted(status, printed)];
    };
    assert.deepEqual(
      [settle('\n\n', 7, `7 ${status}`), settle('', 7, `7 ${status}`), settle(null, 7, `7 ${status}`)],
      [
        [`${exitCodeText(status)}, and it printed only blank lines`, false],
        [`${exitCodeText(status)}, and it printed nothing`, true],
        [`${exitCodeText(status)}, and it wrote no console`, true],
      ],
      'blank lines are output to the rule and to the words, and an empty console is neither',
    );
    assert.deepEqual(
      [
        settle(ENGINE_BANNER_LINE, 8, '9 3')[0],
        settle(ENGINE_BANNER_LINE, 8, '8 3')[0],
        settle(ENGINE_BANNER_LINE, 8, null)[0],
      ],
      [
        'its exit status was not recorded, and it printed only its banner',
        'exit code 3, and it printed only its banner',
        'its exit status was not recorded, and it printed only its banner',
      ],
      'a note left by another pid is not this editor’s',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}
