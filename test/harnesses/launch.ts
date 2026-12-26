import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, join } from 'node:path';
import process from 'node:process';
import { entryFor } from '../../src/harness-entry.js';
import { currentRunner, givenExecPath, type Runner, spawnFor } from '../../src/runner.js';
import { sweep } from '../support/sweep.js';
import { LAUNCH, project } from './rig.js';

export function testTheLaunchIsTheSameEverywhere(): void {
  assert.equal(LAUNCH.command, 'npx');
  assert.deepEqual(LAUNCH.args, ['-y', 'gdharness@9.9.9'], 'the version is pinned, never latest');
  assert.deepEqual(LAUNCH.env, {
    GODOT_PATH: '/opt/godot/godot',
    GDHARNESS_PROJECT: '/home/you/game',
  });

  const bun = spawnFor('bunx', '9.9.9', '/somewhere/bin/bun');
  assert.deepEqual(bun.args.slice(-1), ['gdharness@9.9.9'], 'the version is pinned either way');
}

export function testTheRunnerIsNamedByThePathItWasStartedThrough(): void {
  const root = project();
  try {
    const running = process.execPath;
    const name = basename(running);
    const link = join(root, '.tools', 'bun');
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(dirname(running), link, process.platform === 'win32' ? 'junction' : 'dir');
    const throughLink = join(link, name);
    assert.equal(givenExecPath(throughLink, running, root, ''), throughLink, 'the link, as it was given');
    assert.equal(
      givenExecPath(join('.tools', 'bun', name), running, root, ''),
      throughLink,
      'a relative path, read from where it ran',
    );
    const impostor = join(root, 'other');
    mkdirSync(impostor);
    writeFileSync(join(impostor, name), 'not bun');
    const bare = name.replace(/\.exe$/i, '');
    assert.equal(
      givenExecPath(bare, running, root, [impostor, link].join(delimiter)),
      throughLink,
      'found along PATH past a file of the same name that is another program',
    );
    assert.equal(
      givenExecPath(join(impostor, name), running, root, ''),
      running,
      'and another program given by path is never named for it',
    );
    assert.equal(givenExecPath('nothing-here', running, root, ''), running, 'nor a name nothing answers');
  } finally {
    sweep(root);
  }
}

export function testTheRunnerRunningUsIsNamedByItsPathRatherThanItsName(): void {
  const mine = currentRunner();
  const here = spawnFor(mine, '9.9.9', '/somewhere/bin/bun');
  assert.notEqual(here.command, mine, 'the runner running us is named by a path, not by a name');
  assert.ok(here.args.includes('gdharness@9.9.9'), 'and is still asked for the pinned version');
  if (mine === 'bunx') {
    assert.equal(here.command, '/somewhere/bin/bun');
    assert.deepEqual(here.args, ['x', '--bun', 'gdharness@9.9.9'], '`bunx` is `bun x`');
  }

  const theirs: Runner = mine === 'bunx' ? 'npx' : 'bunx';
  assert.equal(spawnFor(theirs, '9.9.9').command, theirs);
}

export function testABunEntryRunsUnderBun(): void {
  for (const spawn of [spawnFor('bunx', '9.9.9', '/somewhere/bin/bun'), spawnFor('bunx', '9.9.9')]) {
    assert.ok(
      spawn.args.includes('--bun'),
      `a bunx entry should ask for Bun's own runtime, got ${JSON.stringify(spawn)}`,
    );
  }
  assert.ok(
    !spawnFor('npx', '9.9.9').args.includes('--bun'),
    'and npx, which has no such flag, should not be handed one',
  );
}

export function testEachShapeIsWrittenAsItsHarnessReadsIt(): void {
  const plain = entryFor('plain', LAUNCH);
  assert.equal(plain['command'], 'npx');
  assert.equal(plain['type'], undefined, 'the common shape carries no type');

  const typed = entryFor('typed', LAUNCH);
  assert.equal(typed['type'], 'stdio', 'VS Code and Factory are told the transport');
  assert.equal(typed['command'], 'npx');

  const open = entryFor('opencode', LAUNCH);
  assert.equal(open['type'], 'local');
  assert.deepEqual(open['command'], ['npx', '-y', 'gdharness@9.9.9'], 'opencode takes one array');
  assert.deepEqual(open['environment'], LAUNCH.env, 'opencode calls it environment, not env');
  assert.equal(open['enabled'], true);
}
