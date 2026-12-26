import assert from 'node:assert/strict';
import { cpSync, linkSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { runningAs } from '../../src/run-record.js';
import { runHidden } from '../../src/spawn.js';
import { asNumber, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testARunCanBeStartedOnAnotherEngine(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('another engine regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-engine-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-engine-runtime-'));
  const other = join(
    mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-godot-')),
    basename(godotPath),
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  const games = new MetProcesses();
  const run = async (args: Record<string, unknown>): ReturnType<ServerProcess['request']> =>
    await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: {
          projectPath: project,
          ...(args['op'] === 'start' ? { headless: true, runtimeWaitMs: 0 } : {}),
          ...args,
        },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
  const startedOn = async (godot?: string): Promise<{ answer: unknown; line: string }> => {
    const started = await run({ op: 'start', ...(godot === undefined ? {} : { godot }) });
    const answer = parseTextContent(started);
    const pid = asNumber(get(answer, 'pid'));
    await games.meet(pid);
    const line = (await runningAs(pid))?.text ?? '';
    const stopped = parseTextContent(
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    );
    assert.equal(get(stopped, 'endedPid'), pid, `the stop ends that run: ${JSON.stringify(stopped)}`);
    return { answer, line };
  };
  try {
    try {
      linkSync(godotPath, other);
    } catch {
      cpSync(godotPath, other);
    }
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Other"\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tget_tree().create_timer(90.0).timeout.connect(get_tree().quit)\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    await server.initialize('regression-test');

    const onOther = await startedOn(other);
    assert.ok(onOther.line.includes(other), `the run's process is the other engine: ${onOther.line}`);
    const named = String(get(onOther.answer, 'engineNote'));
    assert.ok(
      /^This ran Godot \d+\.\d+/.test(named) && named.endsWith(` at ${other}, which godot names.`),
      `the answer names the engine and its version: ${named}`,
    );
    const onOwn = await startedOn();
    assert.ok(
      onOwn.line.includes(godotPath) && !onOwn.line.includes(other),
      `the next run is on the server's engine again: ${onOwn.line}`,
    );
    assert.equal(get(onOwn.answer, 'engineNote'), undefined, 'and names none');

    const check = await run({ op: 'check', godot: other });
    const checked = parseTextContent(check);
    assert.equal(get(checked, 'booted'), true, textOf(check) ?? '');
    assert.match(String(get(checked, 'engineNote')), /which godot names\.$/, 'a check names it too');

    const bare = textOf(await run({ op: 'start', godot: 'godot.exe' })) ?? '';
    assert.match(bare, /godot must be an absolute path, not "godot\.exe"/);
    const missing = join(dirname(other), 'none', basename(other));
    const absent = textOf(await run({ op: 'start', godot: missing })) ?? '';
    assert.ok(absent.includes(`godot names ${missing}, which does not exist.`), absent);
    const folder = dirname(other);
    const inFolder = textOf(await run({ op: 'start', godot: folder })) ?? '';
    assert.ok(inFolder.includes(`godot names ${folder}, which is a folder, not a program.`), inFolder);
    const printed = (await runHidden(process.execPath, ['--version'])).stdout.trim();
    const noEngine = textOf(await run({ op: 'start', godot: process.execPath })) ?? '';
    assert.ok(
      noEngine.includes(
        `godot names ${process.execPath}, which is not a Godot engine: --version printed ${JSON.stringify(printed)}.`,
      ),
      noEngine,
    );
  } finally {
    await games.end();
    await server.stop();
    sweep(project);
    sweep(runtime);
    sweep(dirname(other));
  }
}
