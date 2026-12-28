import assert from 'node:assert/strict';
import { serviceDidNotAnswer } from '../../scripts/audit-production.js';
import { onlyTheVersionChanged } from '../../scripts/release-diff.js';
import { counterpart, pullRequestNumbers, shipsToUsers } from '../../scripts/release-notes.js';

export function testChangelogReach(): void {
  const installed: string[][] = [
    ['src/server.ts'],
    ['src/godot/addons/gdharness_runtime/runtime_queries.gd'],
    ['package.json', 'bun.lock'],
    ['README.md'],
    ['LICENSE'],
    ['scripts/build-release.ts'],
    ['src/junit.ts', 'test/regressions.ts'],
  ];
  for (const files of installed) {
    assert.equal(shipsToUsers(files), true, `${files.join(', ')} reaches an installed copy`);
  }

  const repositoryOnly: string[][] = [
    ['test/regressions.ts'],
    ['test/support/server.ts'],
    ['AGENTS.md'],
    ['.github/workflows/ci.yml'],
    ['.github/CONTRIBUTING.md'],
    ['docs/architecture.md'],
    ['scripts/install-godot.ts'],
    ['biome.json', 'tsconfig.json'],
  ];
  for (const files of repositoryOnly) {
    assert.equal(shipsToUsers(files), false, `${files.join(', ')} stays in the repository`);
  }

  assert.equal(shipsToUsers(['package.json', 'server.json']), true);

  assert.deepEqual(pullRequestNumbers(['A thing that happened (#274)', 'Another (#275)']), [274, 275]);
  assert.deepEqual(pullRequestNumbers(['Body lines mention (#99) but the subject does not\n\n(#98)']), []);
  assert.deepEqual(pullRequestNumbers([]), []);

  const history = [
    { sha: 'c3', message: 'Fix a thing (#1200)' },
    { sha: 'c2', message: 'Release v1.3.6 (#1195)\n\nThe body.' },
    { sha: 'c1', message: 'Release v1.3.6 (#1195)' },
    { sha: 'c0', message: 'Unrelated\n\nRelease v1.3.6 (#1195)' },
  ];
  assert.equal(counterpart('Release v1.3.6 (#1195)', history), 'c2');
  assert.equal(counterpart('Release v1.3.5 (#1190)', history), undefined);
  assert.equal(counterpart('Release v1.3.6 (#1195)', history.slice(3)), undefined);
}

export function testAnAuditThatCouldNotAskIsNotAnAuditThatPassed(): void {
  assert.equal(
    serviceDidNotAnswer('error: POST https://registry.npmjs.org/-/npm/v1/security/advisories/bulk - 503'),
    true,
    'the 503 that stopped a build is an outage',
  );
  for (const transport of [
    'error: POST https://registry.npmjs.org/-/npm/v1/security/advisories/bulk - 429',
    'error: connect ECONNREFUSED 104.16.0.35:443',
    'error: fetch failed',
    'error: socket hang up',
  ]) {
    assert.equal(serviceDidNotAnswer(transport), true, `${transport} is the service, not the tree`);
  }

  const finding = [
    'bun audit v1.4.2 (744846f84)',
    '',
    'some-package  1.502.0',
    'Severity: high - Prototype Pollution in some-package',
    'https://github.com/advisories/GHSA-p6mc-m468-83gg',
    '',
    '1 vulnerability (1 high)',
  ].join('\n');
  assert.equal(
    serviceDidNotAnswer(finding),
    false,
    'a reported vulnerability is the audit working, and retrying it would be waiting out a real finding',
  );
}

export function testAReleaseIsNothingButItsVersion(): void {
  const parent: Record<string, string> = {
    'package.json': '{ "version": "1.2.3", "dependencies": { "a": "4.0.0" } }\n',
    'server.json': '{ "version": "1.2.3", "packages": [{ "version": "1.2.3" }] }\n',
    'README.md': 'Run `npx -y gdharness@1.2.3 setup`.\n',
  };
  const release = Object.fromEntries(
    Object.entries(parent).map(([file, text]) => [file, text.replaceAll('1.2.3', '1.2.4')]),
  );
  const judged = (changed: Record<string, string>): boolean => {
    const head = { ...parent, ...changed };
    return onlyTheVersionChanged(
      Object.keys(head).filter((file) => head[file] !== parent[file]),
      (file) => parent[file] ?? '',
      (file) => head[file] ?? '',
    );
  };

  assert.equal(judged(release), true, 'a version bump');
  assert.equal(
    judged({ ...release, 'README.md': `${release['README.md']}Another line.\n` }),
    false,
    'a README line beside the version',
  );
  assert.equal(
    judged({ ...release, 'package.json': release['package.json']?.replace('4.0.0', '4.0.1') ?? '' }),
    false,
    'a dependency beside the version',
  );
  assert.equal(judged({ ...release, 'src/cli.ts': 'changed\n' }), false, 'a file a release does not write');
}
