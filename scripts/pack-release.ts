#!/usr/bin/env bun

import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sourcePackage from '../package.json' with { type: 'json' };
import { PREBUILDS_FOLDER } from '../src/os-lock.js';
import { spawnSyncHidden } from '../src/spawn.js';
import { packAddons } from './pack-addons.js';

const root = path.resolve(import.meta.dirname, '..');
const outputDirectory = path.join(root, 'dist');
const archiveName = `${sourcePackage.name}-${sourcePackage.version}.tgz`;
const archivePath = path.join(outputDirectory, archiveName);
const checksumPath = `${archivePath}.sha256`;
const bundleName = `${sourcePackage.name}-${sourcePackage.version}.mcpb`;
const addonZipName = `${sourcePackage.name}-addons-${sourcePackage.version}.zip`;
const stagingRoot = await mkdtemp(path.join(os.tmpdir(), `${sourcePackage.name}-release-pack-`));

const releasePackage = {
  name: sourcePackage.name,
  version: sourcePackage.version,
  mcpName: sourcePackage.mcpName,
  description: sourcePackage.description,
  type: sourcePackage.type,
  bin: {
    gdharness: 'build/cli.js',
  },
  engines: sourcePackage.engines,
  license: sourcePackage.license,
  repository: sourcePackage.repository,
  homepage: sourcePackage.homepage,
  bugs: sourcePackage.bugs,
  author: sourcePackage.author,
  keywords: sourcePackage.keywords,
};

// https://github.com/modelcontextprotocol/mcpb/blob/main/MANIFEST.md
const filledByDesktop = (name: string): string => `\${${name}}`;

const bundleManifest = {
  manifest_version: '0.3',
  name: sourcePackage.name,
  display_name: 'gdharness',
  version: sourcePackage.version,
  description: sourcePackage.description,
  author: sourcePackage.author,
  homepage: sourcePackage.homepage,
  license: sourcePackage.license,
  server: {
    type: 'node',
    entry_point: 'build/cli.js',
    mcp_config: {
      command: 'node',
      args: [`${filledByDesktop('__dirname')}/build/cli.js`],
      env: {
        GDHARNESS_PROJECT: filledByDesktop('user_config.project'),
        GODOT_PATH: filledByDesktop('user_config.godot'),
      },
    },
  },
  user_config: {
    project: {
      type: 'directory',
      title: 'Godot project',
      description: 'The folder holding project.godot',
      required: true,
    },
    godot: { type: 'file', title: 'Godot', description: 'The Godot 4.7 or newer program', required: true },
  },
  compatibility: { runtimes: { node: sourcePackage.engines.node } },
};

try {
  await rm(outputDirectory, { recursive: true, force: true });
  await mkdir(outputDirectory, { recursive: true });
  await mkdir(path.join(stagingRoot, 'build'), { recursive: true });

  await Promise.all([
    ...['cli.js', 'keeper.js'].map((name) =>
      cp(path.join(root, 'build', name), path.join(stagingRoot, 'build', name)),
    ),
    cp(path.join(root, 'build', 'godot'), path.join(stagingRoot, 'build', 'godot'), { recursive: true }),
    cp(path.join(root, 'build', PREBUILDS_FOLDER), path.join(stagingRoot, 'build', PREBUILDS_FOLDER), {
      recursive: true,
    }),
    cp(path.join(root, 'README.md'), path.join(stagingRoot, 'README.md')),
    cp(path.join(root, 'LICENSE'), path.join(stagingRoot, 'LICENSE')),
    writeFile(path.join(stagingRoot, 'package.json'), `${JSON.stringify(releasePackage, null, 2)}\n`, 'utf8'),
  ]);

  // Windows cannot express a POSIX mode and would ship a world-writable executable, so it is refused.
  for (const executable of ['cli.js']) {
    const staged = path.join(stagingRoot, 'build', executable);
    await chmod(staged, 0o755);
    const mode = (await stat(staged)).mode & 0o777;
    if (mode !== 0o755) {
      throw new Error(
        `build/${executable} staged as ${mode.toString(8)} rather than 755. This platform ` +
          'cannot record POSIX modes, so the archive would ship a wrong one. Cut the release ' +
          'on Linux or macOS.',
      );
    }
  }

  const stagedArchive = path.join(stagingRoot, archiveName);
  const pack = spawnSyncHidden(
    process.execPath,
    ['pm', 'pack', '--ignore-scripts', '--filename', stagedArchive, '--quiet'],
    { cwd: stagingRoot },
  );
  if (pack.status !== 0) {
    throw new Error(`bun pm pack failed:\n${pack.stderr.toString().trim()}`);
  }

  await rename(stagedArchive, archivePath);

  // The Claude Desktop bundle: the archive's files, zipped beside a manifest.
  await writeFile(path.join(stagingRoot, 'manifest.json'), `${JSON.stringify(bundleManifest, null, 2)}\n`);
  const zip = spawnSyncHidden('zip', ['-r', '-q', '-X', path.join(outputDirectory, bundleName), '.'], {
    cwd: stagingRoot,
  });
  if (zip.status !== 0) {
    throw new Error(`zip failed:\n${zip.error?.message ?? zip.stderr.toString().trim()}`);
  }
  await packAddons(
    path.join(stagingRoot, 'build', 'godot', 'addons'),
    path.join(stagingRoot, 'LICENSE'),
    path.join(outputDirectory, addonZipName),
  );
  const archive = await readFile(archivePath);
  const checksum = createHash('sha256').update(archive).digest('hex');
  await writeFile(checksumPath, `${checksum}  ${archiveName}\n`, 'utf8');
} finally {
  await rm(stagingRoot, { recursive: true, force: true });
}

console.log(path.relative(root, archivePath));
console.log(path.relative(root, checksumPath));
console.log(path.relative(root, path.join(outputDirectory, bundleName)));
console.log(path.relative(root, path.join(outputDirectory, addonZipName)));
console.log(path.relative(root, path.join(outputDirectory, `${addonZipName}.sha256`)));
