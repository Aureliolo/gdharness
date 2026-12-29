import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  candidates,
  configPath,
  detect,
  detectGlobal,
  displayPath,
  groupByFile,
} from '../../src/harness-detection.js';
import { HARNESSES, harnessById } from '../../src/harnesses.js';
import { sweep } from '../support/sweep.js';
import { project } from './rig.js';

export function testEveryIdIsUniqueAndFindable(): void {
  const ids = HARNESSES.map((harness) => harness.id);
  assert.equal(new Set(ids).size, ids.length, 'no harness id is listed twice');
  for (const id of ids) {
    assert.equal(harnessById(id)?.id, id, `${id} is findable by its own id`);
  }
  assert.equal(harnessById('no-such-harness'), undefined, 'an unknown id finds nothing');
}

export function testTheSharedSkillFolderIsNoAntigravityProject(): void {
  const root = project();
  try {
    mkdirSync(join(root, '.agents', 'skills'), { recursive: true });
    const ids = (): string[] => detect(root).map((harness) => harness.id);
    assert.ok(!ids().includes('antigravity'), 'the folder every skill goes to names no harness');
    writeFileSync(join(root, '.agents', 'mcp_config.json'), '{}');
    assert.ok(ids().includes('antigravity'), 'its own config file does');
  } finally {
    sweep(root);
  }
}

export function testHarnessesSharingAFileAreWrittenOnce(): void {
  const root = project();
  try {
    const groups = groupByFile(
      HARNESSES.filter((known) => known.scope === 'project'),
      root,
    );
    const paths = groups.map((group) => group.path);
    assert.equal(new Set(paths).size, paths.length, 'no file is written by two groups');

    const shared = groups.find((group) => group.path === join(root, '.mcp.json'));
    assert.ok(shared, '.mcp.json is one group');
    const names = new Set(shared.harnesses.map((harness) => harness.id));
    for (const id of ['claude-code', 'copilot-cli', 'qoder', 'command-code']) {
      assert.ok(names.has(id), `${id} reads .mcp.json and is named on that group`);
    }

    const grouped = groups.flatMap((group) => group.harnesses).length;
    assert.equal(
      grouped,
      HARNESSES.filter((known) => known.scope === 'project').length,
      'every harness is in exactly one group',
    );
  } finally {
    sweep(root);
  }
}

export function testEveryHarnessHasAReadablePathOnEveryPlatform(): void {
  for (const platform of ['win32', 'darwin', 'linux'] as const) {
    for (const harness of HARNESSES) {
      const shown = displayPath(harness, platform);
      assert.ok(shown.length > 0, `${harness.id} has a path on ${platform}`);
      assert.ok(!shown.includes('\\'), `${harness.id} shows forward slashes on ${platform}`);
      if (harness.scope === 'home') {
        assert.ok(
          shown.startsWith('~/') || shown.startsWith('%APPDATA%/'),
          `${harness.id} is shown as leaving the project on ${platform}`,
        );
      }
    }
  }
}

function makeEveryProjectHarnessPresent(root: string): void {
  for (const harness of HARNESSES.filter((known) => known.scope === 'project')) {
    const path = configPath(harness, root);
    if (dirname(path) === join(root, '.agents')) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '', 'utf8');
    } else if (dirname(path) !== root) {
      mkdirSync(dirname(path), { recursive: true });
    } else if (harness.marker !== undefined) {
      mkdirSync(join(root, harness.marker), { recursive: true });
    } else {
      writeFileSync(path, '', 'utf8');
    }
  }
}

export function testDetectionNeverReachesOutOfTheProject(): void {
  const root = project();
  try {
    makeEveryProjectHarnessPresent(root);

    const found = detect(root);
    assert.equal(
      found.length,
      HARNESSES.filter((harness) => harness.scope === 'project').length,
      'every project-scoped harness is found once its directory is there',
    );
    for (const harness of found) {
      assert.ok(
        configPath(harness, root).startsWith(root),
        `${harness.id} would be written at ${configPath(harness, root)}, outside the project`,
      );
    }

    const global = HARNESSES.filter((harness) => harness.scope === 'home');
    assert.ok(global.length > 0, 'the table has machine-wide harnesses, or this proves nothing');
    for (const harness of global) {
      assert.equal(found.includes(harness), false, `${harness.id} must never be written unasked`);
      assert.equal(
        configPath(harness, root).startsWith(root),
        false,
        `${harness.id} is only worth this test because its config is outside the project`,
      );
    }
    assert.equal(
      detectGlobal(root).every((harness) => global.includes(harness)),
      true,
    );
  } finally {
    sweep(root);
  }
}

export function testEveryManualStepIsSaidOutLoud(): void {
  const named = HARNESSES.filter((harness) => harness.manual !== undefined);
  for (const harness of named) {
    const line = harness.manual ?? '';
    assert.match(line, /^[A-Z]/, `${harness.id}: the line should read as a sentence: ${line}`);
    assert.match(line, /\.$/, `${harness.id}: and end like one: ${line}`);
    assert.ok(line.length > 20, `${harness.id}: and actually say something: ${line}`);
  }
  for (const id of ['codex', 'cursor', 'vscode', 'copilot-cli', 'warp']) {
    assert.ok(
      named.some((harness) => harness.id === id),
      `${id} makes the reader do something, and should say so`,
    );
  }
}

export function testEveryCandidateCarriesWhyItIsOffered(): void {
  const root = project();
  try {
    assert.equal(
      candidates(root).some((one) => one.reason === 'configured'),
      false,
      'an empty project has nothing configured in it',
    );

    makeEveryProjectHarnessPresent(root);

    const offered = candidates(root);
    const configured = offered.filter((one) => one.reason === 'configured');
    assert.equal(
      configured.length,
      HARNESSES.filter((harness) => harness.scope === 'project').length,
      'every project-scoped harness is offered once its directory is there',
    );
    for (const one of configured) {
      assert.ok(
        configPath(one.harness, root).startsWith(root),
        `${one.harness.id} is offered as a project write but would land outside it`,
      );
    }
    for (const one of offered.filter((candidate) => candidate.reason === 'machine-wide')) {
      assert.equal(one.harness.scope, 'home', `${one.harness.id} is only machine-wide if it has to be`);
      assert.equal(
        configPath(one.harness, root).startsWith(root),
        false,
        `${one.harness.id} is only worth asking about because its config is outside the project`,
      );
    }
  } finally {
    sweep(root);
  }
}

export function testEveryInstalledMarkerIsUnderHome(): void {
  const marked = HARNESSES.filter((harness) => harness.home !== undefined);
  assert.ok(marked.length > 0, 'some harnesses carry a home marker, or this proves nothing');
  for (const harness of marked) {
    assert.equal(harness.scope, 'project', `${harness.id} only needs a marker if it is project-scoped`);
    assert.ok(
      !(harness.home ?? '').startsWith('/'),
      `${harness.id} names a path under home, not an absolute one`,
    );
    assert.ok(!(harness.home ?? '').includes('..'), `${harness.id} does not climb out of home`);
  }
}

export function testAHarnessIsDetectedByItsOwnDirectory(): void {
  const harness = harnessById('vscode');
  assert.ok(harness, 'vscode is in the table');
  const root = project();
  try {
    assert.ok(!detect(root).includes(harness), 'an empty project detects no VS Code');
    mkdirSync(dirname(configPath(harness, root)), { recursive: true });
    assert.ok(detect(root).includes(harness), 'its directory is enough');
  } finally {
    sweep(root);
  }
}
