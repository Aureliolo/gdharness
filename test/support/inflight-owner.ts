import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnOnDesktop } from '../../src/desktop.js';

const [root, assembly, marker] = process.argv.slice(2);
if (root === undefined || assembly === undefined || marker === undefined) {
  throw new Error('the folder, the helper program and a marker are needed');
}
const scratch = join(root, 'inflight');
mkdirSync(scratch, { recursive: true });
spawnOnDesktop(
  { directory: scratch, scratch, endsWithHelper: true },
  process.execPath,
  ['-e', 'setTimeout(() => undefined, 600000)', marker],
  { stdio: ['ignore', 'ignore', 'ignore'] },
  assembly,
);
process.stdout.write('begun\n');
setInterval(() => undefined, 1000);
