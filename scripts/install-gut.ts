import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { toolHome } from '../src/cache-home.js';
import { download, extract } from './install-godot.js';

const REPOSITORY = 'bitwes/Gut';
// renovate: datasource=github-tags depName=bitwes/Gut
const VERSION = 'v9.7.1';
const COMMIT = 'aeb5d4f3f7f0a6c9b5e178876d6c99b791fda605';
const DIGEST = '840382c1f3170ad9f039f4bbbcf94c922547792ea290227ec09c7b509e899d58';

async function main(): Promise<void> {
  const root = toolHome(`gut-${COMMIT}`);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });

  const archive = await download(`https://codeload.github.com/${REPOSITORY}/zip/${COMMIT}`);
  const digest = createHash('sha256').update(archive).digest('hex');
  if (digest !== DIGEST) {
    throw new Error(
      [
        `GUT ${COMMIT} is not the archive this repository pins.`,
        `  expected ${DIGEST}`,
        `  received ${digest}`,
      ].join('\n'),
    );
  }
  extract(archive, root);

  const addon = join(root, `Gut-${COMMIT}`, 'addons', 'gut');
  if (!existsSync(join(addon, 'gut_loader.gd'))) {
    throw new Error(`${addon} holds no gut_loader.gd.`);
  }

  const githubEnv = process.env['GITHUB_ENV'];
  if (githubEnv) {
    appendFileSync(githubEnv, `GUT_PATH=${addon}\n`);
  }
  console.log(`GUT ${VERSION} (${COMMIT}) installed at ${addon}`);
}

await main();
