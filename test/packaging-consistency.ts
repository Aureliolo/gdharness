#!/usr/bin/env bun

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import { sharedCopies } from '../scripts/sync-shared-gd.js';
import { ADDON_FILE, PREBUILDS_FOLDER, PREBUILT_PLATFORMS } from '../src/os-lock.js';
import { spawnSyncHidden } from '../src/spawn.js';
import { asObject, get } from './support/json.js';

const root = path.join(import.meta.dirname, '..');
const archiveName = `${pkg.name}-${pkg.version}.tgz`;
const archivePath = path.join(root, 'dist', archiveName);
const checksumPath = `${archivePath}.sha256`;
const mcpbName = `${pkg.name}-${pkg.version}.mcpb`;

const addonZipName = `${pkg.name}-addons-${pkg.version}.zip`;

// GNU tar reads "C:\..." as a remote host spec, so it is handed a relative posix path.
const archiveArg = `dist/${archiveName}`;

assert.equal(
  await Bun.file(archivePath).exists(),
  true,
  `${archiveName} should exist; run bun run release:pack first`,
);
assert.equal(await Bun.file(checksumPath).exists(), true, `${archiveName}.sha256 should exist`);
assert.deepEqual(
  (await readdir(path.join(root, 'dist'))).toSorted(),
  [addonZipName, `${addonZipName}.sha256`, mcpbName, archiveName, `${archiveName}.sha256`].toSorted(),
  'release packing should remove stale version artifacts',
);

const archiveBytes = new Uint8Array(await Bun.file(archivePath).arrayBuffer());
const actualChecksum = createHash('sha256').update(archiveBytes).digest('hex');
const checksumFile = (await readFile(checksumPath, 'utf8')).trim();
assert.equal(
  checksumFile,
  `${actualChecksum}  ${archiveName}`,
  'SHA-256 sidecar should match the release archive',
);

const tarList = spawnSyncHidden('tar', ['-tzf', archiveArg], { cwd: root });
assert.equal(tarList.status, 0, tarList.stderr.toString());
const archiveEntries = tarList.stdout.toString().trim().split('\n');

// A Windows filesystem cannot hold the exec bit, so it is read from the archive.
const tarVerbose = spawnSyncHidden('tar', ['-tvzf', archiveArg], { cwd: root });
assert.equal(tarVerbose.status, 0, tarVerbose.stderr.toString());
const cliListing = tarVerbose.stdout
  .toString()
  .split('\n')
  .find((line) => line.trimEnd().endsWith('package/build/cli.js'));
assert.ok(cliListing, 'release archive should list package/build/cli.js');
assert.match(
  cliListing,
  /^-rwxr-xr-x/,
  `packed CLI should be executable without being world-writable, got: ${cliListing}`,
);
const packedFiles = new Set(archiveEntries);
assert.equal(packedFiles.size, archiveEntries.length, 'release archive should not contain duplicate paths');
assert.equal(
  archiveEntries.some((entry) => entry.startsWith('package/node_modules/')),
  false,
  'release archive should contain bundles instead of a node_modules tree',
);

const operationsModules = [
  'godot_operations.gd',
  'animation_reads.gd',
  'animation_tracks.gd',
  'audio_buses.gd',
  'class_cache.gd',
  'classdb_queries.gd',
  'declared_values.gd',
  'dependencies.gd',
  'deserialisation.gd',
  'missing_references.gd',
  'project_names.gd',
  'resource_usages.gd',
  'source_text.gd',
  'editor_tools.gd',
  'export_options.gd',
  'export_presets.gd',
  'file_walk.gd',
  'gdscript_analysis.gd',
  'gdscript_declarations.gd',
  'gdscript_members.gd',
  'gdscript_creation.gd',
  'gdscript_modification.gd',
  'import_options.gd',
  'import_status.gd',
  'importable_files.gd',
  'input_actions.gd',
  'logger.gd',
  'member_placement.gd',
  'option_fitting.gd',
  'patterns.gd',
  'picture_saves.gd',
  'plugins.gd',
  'preset_edits.gd',
  'project_config.gd',
  'project_diagnostics.gd',
  'project_file.gd',
  'project_validation.gd',
  'property_fitting.gd',
  'property_paths.gd',
  'property_values.gd',
  'reading.gd',
  'rename_checks.gd',
  'resource_files.gd',
  'resource_reads.gd',
  'same_values.gd',
  'scene_connections.gd',
  'scene_file_reads.gd',
  'scene_laying.gd',
  'scene_node_paths.gd',
  'script_check.gd',
  'serialisation.gd',
  'setting_reads.gd',
  'shader_check.gd',
  'snippet.gd',
  'value_parsing.gd',
  'value_shapes.gd',
  'watched_load.gd',
];

for (const requiredFile of [
  'package/package.json',
  'package/build/cli.js',
  'package/build/keeper.js',
  `package/build/${PREBUILDS_FOLDER}/LICENSE`,
  ...PREBUILT_PLATFORMS.map((platform) => `package/build/${PREBUILDS_FOLDER}/${platform}/${ADDON_FILE}`),
  ...operationsModules.map((module) => `package/build/godot/operations/${module}`),
  'package/build/godot/addons/auto_reload/plugin.cfg',
  'package/build/godot/addons/gdharness_editor/plugin.cfg',
  'package/build/godot/addons/gdharness_runtime/runtime_autoload.gd',
  'package/build/godot/shipped/runtime.tscn',
  'package/build/godot/loader/loader.gd',
  'package/README.md',
  'package/LICENSE',
]) {
  assert.ok(packedFiles.has(requiredFile), `release archive should include ${requiredFile}`);
}

const addonScripts: string[] = [];
const walkAddons = async (directory: string): Promise<void> => {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const here = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await walkAddons(here);
    } else if (entry.name.endsWith('.gd')) {
      addonScripts.push(path.relative(path.join(root, 'src', 'godot'), here).replaceAll('\\', '/'));
    }
  }
};
await walkAddons(path.join(root, 'src', 'godot', 'addons'));
assert.ok(addonScripts.length >= 38, `only ${addonScripts.length} addon scripts were found to check`);
for (const script of addonScripts) {
  assert.ok(
    packedFiles.has(`package/build/godot/${script}`),
    `release archive should include the addon script ${script}`,
  );
}

for (const { copy } of sharedCopies()) {
  const packed = `package/build/${copy.replaceAll('\\', '/').replace(/^src\//, '')}`;
  assert.ok(packedFiles.has(packed), `release archive should include the helper copy ${packed}`);
  assert.ok(packedFiles.has(`${packed}.uid`), `release archive should include ${packed}.uid`);
}

const packedOperations = archiveEntries
  .filter((entry) => entry.startsWith('package/build/godot/operations/') && entry.endsWith('.gd'))
  .map((entry) => entry.slice('package/build/godot/operations/'.length))
  .toSorted();
assert.deepEqual(
  packedOperations,
  operationsModules.toSorted(),
  'the packed operations directory should be exactly the modules listed here',
);

const packedAddonScripts = archiveEntries.filter(
  (entry) =>
    (entry.startsWith('package/build/godot/addons/') || entry.startsWith('package/build/godot/loader/')) &&
    entry.endsWith('.gd'),
);
assert.ok(packedAddonScripts.length > 0, 'release archive should contain addon scripts to check');
assert.deepEqual(
  packedAddonScripts.filter((entry) => !packedFiles.has(`${entry}.uid`)),
  [],
  'every packed addon script should carry the .uid that fixes its identity',
);

for (const forbiddenFile of [
  'package/src/cli.ts',
  'package/build/godot-bridge.js',
  'package/scripts/build-release.ts',
  'package/test/smoke.ts',
]) {
  assert.equal(packedFiles.has(forbiddenFile), false, `release archive should exclude ${forbiddenFile}`);
}

const extractionRoot = await mkdtemp(path.join(os.tmpdir(), 'gdharness-packaging-'));
try {
  const extract = spawnSyncHidden('tar', ['-xzf', archiveArg, '-C', extractionRoot], { cwd: root });
  assert.equal(extract.status, 0, extract.stderr.toString());

  const packedRoot = path.join(extractionRoot, 'package');

  // Bun reads a file with a `// @bun` pragma as Latin-1, so non-ASCII arrives as several characters.
  const bundles = (await readdir(path.join(packedRoot, 'build'), { recursive: true })).filter((entry) =>
    entry.endsWith('.js'),
  );
  assert.ok(
    bundles.includes('cli.js') && bundles.includes('keeper.js'),
    `the bundles were walked: ${bundles.length}`,
  );
  for (const bundle of bundles) {
    const bytes = await readFile(path.join(packedRoot, 'build', bundle));
    if (!/^\/\/ @bun/m.test(bytes.subarray(0, 200).toString('latin1'))) {
      continue;
    }
    const beyond = bytes.findIndex((byte) => byte > 0x7f);
    assert.equal(
      beyond,
      -1,
      `build/${bundle} carries Bun's pragma and a byte past ASCII at ${beyond}, which Bun reads as Latin-1`,
    );
  }

  const packedPackage: unknown = JSON.parse(await readFile(path.join(packedRoot, 'package.json'), 'utf8'));
  assert.equal(
    get(packedPackage, 'mcpName'),
    pkg.mcpName,
    'packed package should carry the mcpName the registry verifies ownership with',
  );
  assert.deepEqual(
    get(packedPackage, 'dependencies') ?? {},
    {},
    'packed runtime should not fetch dependencies',
  );
  assert.deepEqual(
    get(packedPackage, 'peerDependencies') ?? {},
    {},
    'packed runtime should not fetch peer dependencies',
  );
  assert.deepEqual(
    get(packedPackage, 'optionalDependencies') ?? {},
    {},
    'packed runtime should not fetch optional dependencies',
  );
  assert.equal(
    get(packedPackage, 'devDependencies'),
    undefined,
    'packed runtime should not include development dependencies',
  );
  assert.equal(
    get(packedPackage, 'scripts', 'prepare'),
    undefined,
    'packed package should not require prepare',
  );
  assert.equal(
    get(packedPackage, 'scripts', 'postinstall'),
    undefined,
    'packed package should not require postinstall',
  );

  const scriptCommands = Object.values(asObject(get(packedPackage, 'scripts') ?? {}, 'packed scripts')).join(
    '\n',
  );
  assert.doesNotMatch(
    scriptCommands,
    /\b(?:npm|npx)\b/,
    'packed scripts should use Bun, not npm or npx commands',
  );

  const cliPath = path.join(packedRoot, 'build', 'cli.js');
  for (const executable of ['cli.js']) {
    const bundle = await readFile(path.join(packedRoot, 'build', executable), 'utf8');
    assert.ok(
      bundle.startsWith('#!/usr/bin/env node\n'),
      `packed ${executable} should start under the runtime npx is, got ${bundle.slice(0, 40)}`,
    );
  }
  for (const bundleName of ['cli.js', 'keeper.js']) {
    const bundle = await readFile(path.join(packedRoot, 'build', bundleName), 'utf8');
    const externalPackageImport =
      /(?:from\s+|import\()["'](?:@modelcontextprotocol|fs-extra)(?:[/"'])/.exec(bundle)?.[0] ?? null;
    assert.equal(
      externalPackageImport,
      null,
      `${bundleName} should not import a package that is absent from the release manifest`,
    );
  }

  await chmod(cliPath, 0o755);
  const cli = spawnSyncHidden(process.execPath, [cliPath, 'version'], { cwd: packedRoot });
  assert.equal(cli.status, 0, cli.stderr.toString());
  assert.equal(
    cli.stdout.toString().trim(),
    `${pkg.name} v${pkg.version}`,
    'packed bin should report the archive version',
  );
} finally {
  await rm(extractionRoot, { recursive: true, force: true });
}

console.log(`Bun release archive verified: dist/${archiveName}`);

const bundled = (...args: string[]): string => {
  const ran = spawnSyncHidden('unzip', [...args], { cwd: root });
  assert.equal(ran.status, 0, ran.stderr.toString());
  return ran.stdout.toString();
};
const bundleManifest: unknown = JSON.parse(bundled('-p', `dist/${mcpbName}`, 'manifest.json'));
assert.equal(get(bundleManifest, 'version'), pkg.version, 'the bundle carries the release version');
const bundleFiles = new Set(bundled('-Z1', `dist/${mcpbName}`).split('\n'));
for (const needed of [
  'package.json',
  String(get(bundleManifest, 'server', 'entry_point')),
  'build/keeper.js',
]) {
  assert.ok(bundleFiles.has(needed), `the bundle should hold ${needed}`);
}

const addonZip = await readFile(path.join(root, 'dist', addonZipName));
assert.equal(
  (await readFile(path.join(root, 'dist', `${addonZipName}.sha256`), 'utf8')).trim(),
  `${createHash('sha256').update(addonZip).digest('hex')}  ${addonZipName}`,
  'SHA-256 sidecar should match the addon zip',
);
const stamped = ['auto_reload', 'gdharness_editor', 'gdharness_runtime', 'gdharness_tests'];
assert.deepEqual(
  bundled('-Z1', `dist/${addonZipName}`).trim().split('\n').toSorted(),
  [
    ...archiveEntries
      .filter((entry) => entry.startsWith('package/build/godot/addons/') && !entry.endsWith('/'))
      .map((entry) => entry.slice('package/build/godot/'.length)),
    ...stamped.map((addon) => `addons/${addon}/.gdharness-version`),
    'addons/gdharness_editor/.gdharness-digest',
    'addons/gdharness_runtime/.gdharness-digest',
    'addons/gdharness_editor/LICENSE',
    'addons/gdharness_editor/README.md',
  ].toSorted(),
  "the addon zip should hold the package's addons, their marks, the licence and the README",
);
for (const addon of stamped) {
  assert.equal(
    bundled('-p', `dist/${addonZipName}`, `addons/${addon}/.gdharness-version`).trim(),
    pkg.version,
    `${addon} in the addon zip carries the release version`,
  );
}
