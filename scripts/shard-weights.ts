import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { spawnSyncHidden } from '../src/spawn.js';

const TABLE = join(import.meta.dirname, '..', 'test', 'support', 'shards.ts');
const SMALLEST = 5;

function gh(args: readonly string[]): string {
  const ran = spawnSyncHidden('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (ran.status !== 0) {
    throw new Error(`gh ${args.join(' ')} failed: ${ran.stderr.trim()}`);
  }
  return ran.stdout;
}

function tookIn(logs: readonly string[]): Map<string, number> {
  const took = new Map<string, number>();
  for (const log of logs) {
    for (const [, name = '', seconds = '0'] of log.matchAll(/\s(test\w+) took ([\d.]+)s/gu)) {
      took.set(name, Math.max(took.get(name) ?? 0, Number(seconds)));
    }
  }
  return took;
}

function rewritten(source: string, took: ReadonlyMap<string, number>): string {
  const block = /^export const REGRESSION_SECONDS[^{]*\{\n([\s\S]*?)\n\};/mu.exec(source);
  if (block === null) {
    throw new Error(`${TABLE} has no weights table.`);
  }
  const lines = [...took]
    .map(([name, seconds]) => ({ name, seconds: Math.round(seconds) }))
    .filter(({ seconds }) => seconds >= SMALLEST)
    .toSorted((a, b) => b.seconds - a.seconds || a.name.localeCompare(b.name))
    .map(({ name, seconds }) => `  ${name}: ${String(seconds)},`);
  return source.replace(
    block[0],
    () => `export const REGRESSION_SECONDS: Readonly<Record<string, number>> = {\n${lines.join('\n')}\n};`,
  );
}

if (import.meta.main) {
  const runs = process.argv.slice(2);
  if (runs.length === 0 || runs.some((run) => !/^\d+$/u.test(run))) {
    console.error('Give the CI run ids: bun scripts/shard-weights.ts <run id> [<run id> ...]');
    process.exit(2);
  }
  const jobs = runs.flatMap((run) => {
    const parts = gh([
      'api',
      `repos/Aureliolo/gdharness/actions/runs/${run}/jobs?per_page=100`,
      '--paginate',
      '--jq',
      '.jobs[] | select(.conclusion == "success" or .conclusion == "failure") | select(.name | test("regressions [0-9]+/")) | .id',
    ])
      .split('\n')
      .filter((line) => line !== '');
    if (parts.length === 0) {
      throw new Error(`Run ${run} ran no regression parts.`);
    }
    return parts;
  });
  const logs = jobs.map((id) =>
    gh(['api', '--allow-escape-sequences', `repos/Aureliolo/gdharness/actions/jobs/${id}/logs`]),
  );
  const before = readFileSync(TABLE, 'utf8');
  const after = rewritten(before, tookIn(logs));
  writeFileSync(TABLE, after);
  console.log(
    after === before ? 'No weight changed.' : `Wrote the weights from ${String(logs.length)} jobs.`,
  );
}
