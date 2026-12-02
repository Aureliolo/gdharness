/**
 * Installs the pinned gdUnit4 for the engine fixtures and says where it landed.
 *
 * Pinned as the engine is: one commit, one digest, a hard failure on anything else. It exports
 * GDUNIT4_PATH, the addon directory to copy in as addons/gdUnit4. Renovate cannot compute the digest.
 */

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { toolHome } from '../src/cache-home.js';
import { download, extract } from './install-godot.js';

const REPOSITORY = 'godot-gdunit-labs/gdUnit4';
// renovate: datasource=github-tags depName=godot-gdunit-labs/gdUnit4
const VERSION = 'v6.2.3';
// Below master, whose session finds a case by id itself: the games run a gdUnit4 that lists them.
const COMMIT = 'f2e4f8679ebd28e27ef523a4fb7b09e8337bfce9';
const DIGEST = '0c0da9141049a79314c43d404b73d25ef6277daface95964495b8a4e2243492b';

async function main(): Promise<void> {
  const root = toolHome(`gdunit4-${COMMIT}`);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });

  // codeload, because github.com's archive address answered 502 to 504 while codeload served the bytes.
  const archive = await download(`https://codeload.github.com/${REPOSITORY}/zip/${COMMIT}`);
  const digest = createHash('sha256').update(archive).digest('hex');
  if (digest !== DIGEST) {
    throw new Error(
      [
        `gdUnit4 ${COMMIT} is not the archive this repository pins.`,
        `  expected ${DIGEST}`,
        `  received ${digest}`,
      ].join('\n'),
    );
  }
  extract(archive, root);

  const addon = join(root, `gdUnit4-${COMMIT}`, 'addons', 'gdUnit4');
  if (!existsSync(join(addon, 'bin', 'GdUnitCmdTool.gd'))) {
    throw new Error(`${addon} holds no GdUnitCmdTool.gd.`);
  }

  const githubEnv = process.env['GITHUB_ENV'];
  if (githubEnv) {
    appendFileSync(githubEnv, `GDUNIT4_PATH=${addon}\n`);
  }
  console.log(`gdUnit4 ${VERSION} (${COMMIT}) installed at ${addon}`);
}

await main();
