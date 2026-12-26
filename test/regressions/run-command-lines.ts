import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { processTree, whyTheProcessTreeFailed } from '../../src/process-children.js';
import { asNumber, get, text } from '../support/json.js';
import { parseTextContent } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

function keeperAbove(
  tree: NonNullable<Awaited<ReturnType<typeof processTree>>>,
  game: number,
): { command: string } | undefined {
  const parent = tree.get(tree.get(game)?.parent ?? 0);
  return parent?.command.includes('keeper.js') === true ? parent : tree.get(parent?.parent ?? 0);
}

export async function testARunsEnvironmentStaysOffCommandLines(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('environment off command lines regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-environment-'));
  const secret = `not-for-command-lines-${randomUUID()}`;
  const ownValue = `only-this-run-${randomUUID()}`;
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_TEST_SECRET: secret },
  });
  let game: number;
  const met = new MetProcesses();
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Environment"\n' +
        'run/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n' +
        '\tprint("secret=", OS.get_environment("GDHARNESS_TEST_SECRET"))\n' +
        '\tprint("own=", OS.get_environment("RUN_OWN_VALUE"))\n' +
        '\tget_tree().create_timer(20.0).timeout.connect(get_tree().quit)\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    await server.initialize('regression-test');
    const started = await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: {
          projectPath: project,
          op: 'start',
          headless: true,
          runtimeWaitMs: 0,
          env: { RUN_OWN_VALUE: ownValue },
        },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const answer = parseTextContent(started);
    game = asNumber(get(answer, 'pid'));
    await met.meet(game);
    const transcript = text(get(answer, 'transcript'));

    let printed = '';
    for (let waited = 0; waited < 20_000 && !printed.includes('own='); waited += 250) {
      await delay(250);
      printed = existsSync(transcript) ? readFileSync(transcript, 'utf8') : '';
    }
    assert.match(
      printed,
      new RegExp(`secret=${secret}`),
      `the server's environment still reaches the game: ${printed}`,
    );
    assert.match(printed, new RegExp(`own=${ownValue}`), `and so does the run's own: ${printed}`);

    const tree = await processTree();
    assert.ok(
      tree !== undefined,
      `the platform should list its processes for this to prove anything: ${whyTheProcessTreeFailed() ?? 'no reason recorded'}`,
    );
    const keeper = keeperAbove(tree, game);
    assert.ok(
      keeper?.command.includes('keeper.js') === true,
      `the keeper holding the run should be listed as the game's parent, or nothing was looked at: ${keeper?.command ?? 'none'}`,
    );
    const forms = [secret, ownValue].flatMap((value) => [
      value,
      Buffer.from(value, 'utf8').toString('base64url'),
      Buffer.from(value, 'utf8').toString('base64'),
    ]);
    for (const [pid, listed] of tree) {
      for (const form of forms) {
        assert.ok(
          !listed.command.includes(form),
          `pid ${pid}'s command line should not carry an environment value: ${listed.command.slice(0, 300)}`,
        );
      }
    }
    assert.doesNotMatch(
      keeper.command,
      /[A-Za-z0-9_-]{200,}/,
      `the keeper's command line should carry no encoded payload: ${keeper.command.slice(0, 300)}`,
    );
  } finally {
    await met.end();
    await server.stop();
    sweep(project);
  }
}
