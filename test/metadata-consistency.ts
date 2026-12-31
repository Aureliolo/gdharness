#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import process from 'node:process';
import pkg from '../package.json' with { type: 'json' };
import { withCompareCounts } from '../scripts/docs/compare-counts.js';
import { withReadmeTools } from '../scripts/docs/readme-tools.js';
import serverManifest from '../server.json' with { type: 'json' };
import { HARNESSES } from '../src/harnesses.js';
import { PROMPT_SPECS } from '../src/prompts.js';
import { RESOURCE_COUNT } from '../src/resources.js';
import { runSyncHidden } from '../src/spawn.js';
import { TOOL_SPECS } from '../src/tool-definitions.js';
import { isRecord } from './support/json-rpc.js';
import { ServerProcess, serverIdentity } from './support/server.js';

assert.equal(serverManifest.version, pkg.version, 'server.json version should match package.json');
assert.equal(
  pkg.mcpName,
  serverManifest.name,
  'package.json mcpName should be the name server.json publishes under',
);
const registryPackages: unknown = (serverManifest as { packages?: unknown }).packages;
assert.ok(
  Array.isArray(registryPackages) && registryPackages.length === 1,
  'server.json should name exactly one installable package',
);
const registryPackage: unknown = registryPackages[0];
assert.ok(isRecord(registryPackage), 'the package entry should be an object');
assert.equal(registryPackage['registryType'], 'npm', 'the package should be the npm one');
assert.equal(registryPackage['identifier'], pkg.name, 'the package should be named as package.json names it');
assert.equal(registryPackage['version'], pkg.version, 'the package version should match package.json');
assert.deepEqual(registryPackage['transport'], { type: 'stdio' }, 'the package should be a stdio server');
assert.equal(
  serverManifest.websiteUrl,
  pkg.homepage,
  'server.json website should match the package homepage',
);
assert.equal(
  serverManifest.repository.url,
  'https://github.com/Aureliolo/gdharness',
  'server.json should link to the canonical GitHub repository',
);
assert.equal(
  serverManifest.websiteUrl,
  'https://github.com/Aureliolo/gdharness#readme',
  'server.json should link to the canonical project page',
);
assert.equal(
  pkg.repository.url,
  'git+https://github.com/Aureliolo/gdharness.git',
  'package.json should link to the canonical GitHub repository',
);
assert.equal(
  serverManifest.repository.source,
  'github',
  'server.json should identify GitHub as its repository source',
);

assert.match(pkg.description, /godot/i, 'package description should say what the harness is for');

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const claimed = (pattern: RegExp, what: string): number => {
  const found = pattern.exec(readme);
  assert.ok(found?.[1], `the README should still state ${what}`);
  return Number(found[1]);
};
assert.equal(
  claimed(/\|\s*(\d+) tools named/, 'how many tools there are'),
  TOOL_SPECS.length,
  'the README tool count should match the tools the server answers',
);
assert.equal(
  claimed(/, (\d+) `godot:\/\/` resources/, 'how many resources there are'),
  RESOURCE_COUNT,
  'the README resource count should match the resources the server serves',
);
assert.equal(
  claimed(/resources and (\d+) prompts/, 'how many prompts there are'),
  PROMPT_SPECS.length,
  'the README prompt count should match the prompts the server offers',
);
assert.equal(
  claimed(/\|\s*Harnesses\s*\|\s*(\d+),/, 'how many harnesses it knows'),
  HARNESSES.length,
  'the README harness count should match the harness table',
);
assert.equal(
  `>=${claimed(/Node (\d+) or newer/, 'the Node version it needs')}.0.0`,
  pkg.engines.node,
  'the README Node version should be the one package.json will refuse an install under',
);
const ciWorkflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
assert.equal(
  `>=${/node-version: ([\d.]+)/.exec(ciWorkflow)?.[1]}`,
  pkg.engines.node,
  'CI should run the built server on the oldest Node package.json promises',
);
assert.equal(
  `>=${claimed(/Runs under Bun ([\d.]+)/, 'the Bun version it runs under')}.0`,
  pkg.engines.bun,
  'the README Bun version should be the one package.json names',
);
assert.equal(
  withReadmeTools(readme),
  readme,
  'the README tool list is stale: run bun scripts/docs/readme-tools.ts',
);
const compare = readFileSync(new URL('../docs/compare.md', import.meta.url), 'utf8');
assert.equal(
  withCompareCounts(compare),
  compare,
  'the counts in docs/compare.md are stale: run bun scripts/docs/compare-counts.ts',
);
const WRITTEN_COUNTS: readonly [string, RegExp, number][] = [
  [
    'docs/install.md',
    /The (\w+) addons land in/,
    readdirSync(new URL('../src/godot/addons', import.meta.url)).length,
  ],
  [
    'docs/what-install-writes.md',
    /read by all but (\w+) harnesses/,
    HARNESSES.filter((harness) => harness.skills !== undefined && !harness.skills.shared).length,
  ],
  [
    'docs/what-install-writes.md',
    /a copy for each of the (\w+) that do not/,
    HARNESSES.filter((harness) => harness.skills !== undefined && !harness.skills.shared).length,
  ],
];
const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
for (const [file, pattern, actual] of WRITTEN_COUNTS) {
  const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const found = pattern.exec(text);
  assert.ok(found?.[1], `${file} should still make the claim ${pattern.source} is about`);
  assert.equal(
    found[1],
    NUMBER_WORDS[actual] ?? String(actual),
    `${file} states a count the repository no longer has`,
  );
}
const addonCount = readdirSync(new URL('../src/godot/addons', import.meta.url)).length;
const addonCounts = [
  'README.md',
  ...['docs', 'src', 'scripts', '.github'].flatMap((root) =>
    readdirSync(new URL(`../${root}`, import.meta.url), { recursive: true })
      .map((path) => `${root}/${String(path).replaceAll('\\', '/')}`)
      .filter((path) => /\.(md|ts|gd)$/.test(path)),
  ),
].flatMap((file) =>
  [...readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').matchAll(/\b(\w+) (?:Godot )?addons\b/gi)]
    .filter((found) => NUMBER_WORDS.includes((found[1] ?? '').toLowerCase()))
    .map((found) => ({ file, word: (found[1] ?? '').toLowerCase() })),
);
assert.ok(
  addonCounts.length >= 6,
  `the addons are counted in words in the skill, the install guide, the agent page and the site: ${JSON.stringify(addonCounts)}`,
);
for (const { file, word } of addonCounts) {
  assert.equal(word, NUMBER_WORDS[addonCount], `${file} counts the addons as ${word}`);
}

assert.match(
  serverManifest.description,
  /godot/i,
  'server manifest description should say what the harness is for',
);
assert.ok(
  serverManifest.description.length <= 100,
  'server.json description must satisfy the MCP schema 100-character limit',
);

const versionOutput = runSyncHidden(process.execPath, ['./build/cli.js', 'version'], {
  cwd: process.cwd(),
  encoding: 'utf8',
}).trim();
assert.equal(
  versionOutput,
  `${pkg.name} v${pkg.version}`,
  'CLI version output should stay in sync with package.json',
);

{
  const server = new ServerProcess({ entry: './build/cli.js' });
  try {
    const init = await server.initialize('metadata-test');
    assert.equal(init.error, undefined, `the opening failed: ${JSON.stringify(init.error)}`);
    const identity = serverIdentity(init);
    assert.equal(identity['name'], pkg.name, 'the opening should report package-aligned server name');
    assert.equal(
      identity['version'],
      pkg.version,
      'the opening should report package-aligned server version',
    );
    const result = isRecord(init.result) ? init.result : {};
    const capabilities = isRecord(result['capabilities']) ? result['capabilities'] : {};
    const tools = isRecord(capabilities['tools']) ? capabilities['tools'] : {};
    assert.equal(tools['listChanged'], undefined, 'the opening should not advertise a changing tool list');
  } finally {
    await server.stop();
  }
}
