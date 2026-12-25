import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const UNLISTED_OPEN_STAND_IN = fileURLToPath(import.meta.url);

const TABLE_SOURCE = [
  'export function askProcessTable(call, withinMs) { return globalThis.__standInTable(withinMs); }',
  'export function ensureProcessTable() { return Promise.resolve(null); }',
  "export function loadingTheTable() { return Promise.resolve(''); }",
  'export class ProcessTableUnbuilt extends Error {}',
].join('\n');

async function run(project: string, listingMs: number): Promise<void> {
  Bun.plugin({
    name: 'stand-in process table',
    setup(build) {
      build.onLoad({ filter: /[\\/]src[\\/]process-table\.ts$/ }, () => ({
        contents: TABLE_SOURCE,
        loader: 'js',
      }));
    },
  });
  const { WindowsAskFailure } = await import('../../src/windows-ask.js');
  Reflect.set(globalThis, '__standInTable', (withinMs: number) =>
    withinMs > listingMs
      ? Promise.resolve('')
      : Promise.reject(new WindowsAskFailure(`did not answer within ${String(withinMs)}ms`)),
  );
  const { openTheEditor } = await import('../../src/editor-open.js');
  const open = () =>
    openTheEditor(
      { projectPath: project, start: { hidden: false, silent: true, until: null } },
      join(project, 'no-such-engine'),
      'unused-holder',
    );
  process.stdout.write(JSON.stringify(await Promise.all([open(), open()])));
}

if (process.argv[1] === UNLISTED_OPEN_STAND_IN) {
  await run(process.argv[2] ?? '', Number(process.argv[3]));
}
