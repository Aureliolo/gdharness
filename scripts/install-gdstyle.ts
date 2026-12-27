import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { toolHome } from '../src/cache-home.js';
import { extract, releaseAsset } from './install-godot.js';

const REPOSITORY = 'atelico/gdstyle';
// renovate: datasource=github-releases depName=atelico/gdstyle
export const GDSTYLE_VERSION = 'v0.8.1';

const ASSETS: Record<string, { asset: string; digest: string }> = {
  'win32-x64': {
    asset: 'gdstyle-x86_64-pc-windows-msvc.zip',
    digest: 'aa30707c4d667d329e92bdeef70092583210c41e63b5eb9a76a996f21abec536',
  },
  'linux-x64': {
    asset: 'gdstyle-x86_64-unknown-linux-gnu.tar.gz',
    digest: '1557ea564190eac2b46867114af3a6c481a4d436f6d3939b0299e8463f8293d3',
  },
  'darwin-x64': {
    asset: 'gdstyle-x86_64-apple-darwin.tar.gz',
    digest: '474c533a538f755f3aaeebd1eb2d9694cd0957a6e5d7472787371f198a111978',
  },
  'darwin-arm64': {
    asset: 'gdstyle-aarch64-apple-darwin.tar.gz',
    digest: '009c77ee0adad8d7717dbb782dca69c034198a06a71ea275697cfca3989167a7',
  },
};

export function gdstylePath(): string {
  const root = toolHome(`gdstyle-${GDSTYLE_VERSION}`);
  return join(root, process.platform === 'win32' ? 'gdstyle.exe' : 'gdstyle');
}

function fromTar(archive: Buffer, name: string): Buffer {
  for (let at = 0; at + 512 <= archive.length; ) {
    const header = archive.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) {
      break;
    }
    const entry = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
    const size = Number.parseInt(header.subarray(124, 136).toString('utf8').replace(/\0.*$/s, '').trim(), 8);
    const type = String.fromCharCode(header[156] ?? 0);
    const body = at + 512;
    if ((type === '0' || type === '\0') && entry.replace(/^\.\//, '') === name) {
      return Buffer.from(archive.subarray(body, body + size));
    }
    at = body + Math.ceil(size / 512) * 512;
  }
  throw new Error(`The archive holds no ${name}.`);
}

async function main(): Promise<void> {
  const platform = `${process.platform}-${process.arch}`;
  const pinned = ASSETS[platform];
  if (pinned === undefined) {
    throw new Error(`gdstyle ${GDSTYLE_VERSION} has no release for ${platform}.`);
  }
  const target = gdstylePath();
  const root = dirname(target);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });

  const archive = await releaseAsset(REPOSITORY, GDSTYLE_VERSION, pinned.asset);
  const digest = createHash('sha256').update(archive).digest('hex');
  if (digest !== pinned.digest) {
    throw new Error(
      [
        `${pinned.asset} of gdstyle ${GDSTYLE_VERSION} is not the archive this repository pins.`,
        `  expected ${pinned.digest}`,
        `  received ${digest}`,
      ].join('\n'),
    );
  }
  if (pinned.asset.endsWith('.zip')) {
    extract(archive, root);
  } else {
    writeFileSync(target, fromTar(gunzipSync(archive), 'gdstyle'));
    chmodSync(target, 0o755);
  }
  if (!existsSync(target)) {
    throw new Error(`${pinned.asset} holds no ${target}.`);
  }

  const githubPath = process.env['GITHUB_PATH'];
  if (githubPath) {
    appendFileSync(githubPath, `${root}\n`);
  }
  console.log(`gdstyle ${GDSTYLE_VERSION} installed at ${target}`);
}

if (import.meta.main) {
  await main();
}
