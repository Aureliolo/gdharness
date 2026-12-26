import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { writeEditorRunNote, writeRunRecord } from '../../src/run-record.js';
import { greeting } from '../support/greeting.js';
import { get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testTheEditorsRunIsTheOneAnsweredFor(): Promise<void> {
  await pickUpAPlayedRun({ play: 3, editorPid: 4242 }, { play: 3, editorPid: 4242 });
}

export async function testANoteFromAnEarlierPlayIsNotThisOnes(): Promise<void> {
  await pickUpAPlayedRun({ play: 3, editorPid: 4242 }, { play: 4, editorPid: 4242 });
  await pickUpAPlayedRun({ play: 3, editorPid: 4242 }, { play: 3, editorPid: 5151 });
}

async function pickUpAPlayedRun(
  noted: { play: number; editorPid: number },
  playing: { play: number; editorPid: number },
): Promise<void> {
  const same = noted.play === playing.play && noted.editorPid === playing.editorPid;
  const port = await reservePort();
  const adapter = await reservePort();
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-played-runs-'));
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-played-'));
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(port), GDHARNESS_RUNTIME_DIR: runtimeDir },
  });
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    const transcript = join(runtimeDir, 'other-run.log');
    writeFileSync(transcript, 'game-b long bench\nrow 1 of the wrong table\n');
    const played = join(runtimeDir, 'runs', 'run-1.log');
    mkdirSync(join(runtimeDir, 'runs'), { recursive: true });
    writeFileSync(played, 'game-b second bench\n31 of 31 workers started\n');

    const had = process.env['GDHARNESS_RUNTIME_DIR'];
    process.env['GDHARNESS_RUNTIME_DIR'] = runtimeDir;
    try {
      writeRunRecord({
        pid: process.pid,
        transcript,
        startedAt: Date.now() - 60_000,
        startedBy: Date.now() - 60_000,
        projectPath: project,
        arguments: ['--headless'],
        command: process.execPath,
      });
      writeEditorRunNote({
        projectPath: project,
        transcript: played,
        startedAt: Date.now() - 60_000,
        play: noted,
      });
    } finally {
      if (had === undefined) {
        delete process.env['GDHARNESS_RUNTIME_DIR'];
      } else {
        process.env['GDHARNESS_RUNTIME_DIR'] = had;
      }
    }

    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });

    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const result =
        tool === 'playing_status'
          ? {
              ok: true,
              playing: true,
              scenePath: 'res://tests/bench_second.tscn',
              debugPort: adapter,
              ...playing,
            }
          : { ok: true };
      socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
    });
    socket.send(JSON.stringify(greeting(project, { dap_port: adapter })));

    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    const output = await server.request('tools/call', { name: 'editor_output', arguments: {} });
    const said = textOf(output) ?? JSON.stringify(output);
    const answer = parseTextContent(output);
    assert.equal(get(answer, 'through'), 'editor', `the run answered for is the editor's: ${said}`);
    assert.equal(get(answer, 'pid'), null, `with no pid from the other run: ${said}`);
    assert.doesNotMatch(said, /wrong table/, `nor a line of its output: ${said}`);
    if (!same) {
      assert.notEqual(
        get(answer, 'transcript'),
        played,
        `a note about another play is not this one's: ${said}`,
      );
      assert.doesNotMatch(said, /31 of 31 workers started/, `nor is that play's output: ${said}`);
      assert.doesNotMatch(text(get(answer, 'note')), /read back from its transcript/, said);
      return;
    }
    assert.equal(get(answer, 'transcript'), played, `the transcript is its own, not the other's: ${said}`);
    assert.match(text(get(answer, 'note')), /already playing this when this server reached it/, said);
    assert.match(said, /31 of 31 workers started/, `its own earlier output is read back: ${said}`);
    assert.match(text(get(answer, 'note')), /read back from its transcript/, said);

    assert.equal(get(answer, 'consoleLost'), true, `the console is named as not arriving: ${said}`);
    assert.equal(get(answer, 'clean'), undefined, `so there is no verdict to read off it: ${said}`);
    assert.match(text(get(answer, 'note')), /hole in it/, `and the log is said to have a gap: ${said}`);
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}
