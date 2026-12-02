#!/usr/bin/env bun

import { chmod, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ADDON_FILE, PREBUILDS_FOLDER, PREBUILT_PLATFORMS } from '../src/os-lock.js';
import { spawnSyncHidden } from '../src/spawn.js';
import { syncSharedGdscript } from './sync-shared-gd.js';

const root = path.resolve(import.meta.dirname, '..');
const sourceRoot = path.join(root, 'src');
const buildRoot = path.join(root, 'build');

async function buildBundledEntrypoint(sourceName: string, outputName: string): Promise<void> {
  const result = await Bun.build({
    entrypoints: [path.join(sourceRoot, sourceName)],
    outdir: buildRoot,
    naming: outputName,
    // Node, because `npx gdharness` is how every harness spawns a server. test/node-runtime.ts holds
    // the bundle to running under Node as well as Bun.
    target: 'node',
    format: 'esm',
    packages: 'bundle',
    minify: false,
    sourcemap: 'none',
  });

  if (result.success) return;

  for (const log of result.logs) {
    console.error(log);
  }
  throw new Error(`Bundling ${sourceName} failed`);
}

async function collectTypeScriptEntries(directory: string): Promise<string[]> {
  const entries: string[] = [];
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const itemPath = path.join(directory, item.name);
    if (item.isDirectory()) {
      entries.push(...(await collectTypeScriptEntries(itemPath)));
    } else if (item.isFile() && item.name.endsWith('.ts')) {
      entries.push(itemPath);
    }
  }
  return entries;
}

await rm(buildRoot, { recursive: true, force: true });
await mkdir(buildRoot, { recursive: true });

await buildBundledEntrypoint('cli.ts', 'cli.js');
// Its own bundle, which cli.js starts with Node, so what the server starts lives outside the
// server's process tree.
await buildBundledEntrypoint('keeper.ts', 'keeper.js');

for (const sourcePath of await collectTypeScriptEntries(sourceRoot)) {
  const relativePath = path.relative(sourceRoot, sourcePath);
  if (relativePath === 'cli.ts' || relativePath === 'keeper.ts') continue;

  const outputPath = path.join(buildRoot, relativePath.replace(/\.ts$/, '.js'));
  await mkdir(path.dirname(outputPath), { recursive: true });
  const result = spawnSyncHidden(
    process.execPath,
    [
      'build',
      sourcePath,
      `--outfile=${outputPath}`,
      '--target=bun',
      '--format=esm',
      '--sourcemap=none',
      '--no-bundle',
    ],
    { cwd: root },
  );
  if (result.status !== 0) {
    throw new Error(
      `Development module build failed for ${relativePath}:\n${result.stderr.toString().trim()}`,
    );
  }
}

// The prebuilt addon the slot locks go through, one for each platform it ships on, with its
// licence. The bundle finds it beside itself.
const addonPackage = path.join(root, 'node_modules', 'fs-native-extensions');
for (const platform of PREBUILT_PLATFORMS) {
  const target = path.join(buildRoot, PREBUILDS_FOLDER, platform);
  await mkdir(target, { recursive: true });
  await cp(path.join(addonPackage, PREBUILDS_FOLDER, platform, ADDON_FILE), path.join(target, ADDON_FILE));
}
await cp(path.join(addonPackage, 'LICENSE'), path.join(buildRoot, PREBUILDS_FOLDER, 'LICENSE'));

// The addon copies of the shared helpers are not tracked, so the bundle is whole only after this.
syncSharedGdscript(path.join(sourceRoot, 'godot'));
await cp(path.join(sourceRoot, 'godot'), path.join(buildRoot, 'godot'), { recursive: true });

// node, not bun: `npx -y gdharness@X` runs on machines that may have no Bun, and bunx runs a
// node-shebang bin under Bun anyway.
const SHEBANG = '#!/usr/bin/env node\n';

// Replaced rather than prepended: the bundler carries the entry's own shebang over, so a prepend
// leaves two.
for (const executable of ['cli.js']) {
  const executablePath = path.join(buildRoot, executable);
  const contents = await readFile(executablePath, 'utf8');
  const body = contents.startsWith('#!') ? contents.slice(contents.indexOf('\n') + 1) : contents;
  await writeFile(executablePath, `${SHEBANG}${body}`, 'utf8');
  await chmod(executablePath, 0o755);
}

console.log(`Built dependency-free gdharness bundles with Bun ${Bun.version}`);
