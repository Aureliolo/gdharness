import { fileURLToPath } from 'node:url';

export const ONE_SAMPLE_STAND_IN = fileURLToPath(import.meta.url);

const TABLE_SOURCE = 'export function askProcessTable(call) { return globalThis.__standInTable(call); }';

async function run(): Promise<void> {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  Bun.plugin({
    name: 'stand-in process table',
    setup(build) {
      build.onLoad({ filter: /[\\/]src[\\/]process-table\.ts$/ }, () => ({
        contents: TABLE_SOURCE,
        loader: 'js',
      }));
    },
  });
  const asked: string[] = [];
  Reflect.set(globalThis, '__standInTable', (call: string): Promise<string> => {
    asked.push(call);
    return Promise.resolve(call.startsWith('HeldBy(') ? '11 2048 1.5 \n12 4096 2.5 13\n' : '');
  });

  const { sampled, watching } = await import('../../src/engine-spent.js');
  watching(11, true);
  watching(12, true);
  const sample = await sampled();
  process.stdout.write(
    JSON.stringify({ asked, processors: [...(sample.processors ?? [])], memory: [...(sample.memory ?? [])] }),
  );
}

if (process.argv[1] === ONE_SAMPLE_STAND_IN) {
  await run();
}
