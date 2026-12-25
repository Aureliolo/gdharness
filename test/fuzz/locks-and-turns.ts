import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
// biome-ignore lint/performance/noNamespaceImport: fast-check 5 has no default export and the properties read as fc.x
import * as fc from 'fast-check';
import { keepPipelineCache } from '../../src/pipeline-cache.js';
import { isRecord } from '../../src/records.js';
import { spawnHidden } from '../../src/spawn.js';
import { inTurnFor, tryTake } from '../../src/write-turns.js';
import { sweep } from '../support/sweep.js';

interface Writer {
  readonly file: 0 | 1;
  readonly holdMs: number;
  readonly fails: boolean;
}

export async function writersTakeTurnsInTheOrderTheyAsked(): Promise<void> {
  await fc.assert(
    fc.property(
      fc.array(
        fc.record({
          file: fc.constantFrom<0 | 1>(0, 1),
          holdMs: fc.constantFrom(0, 0, 1, 3, 130),
          fails: fc.boolean(),
        }),
        { minLength: 1, maxLength: 7 },
      ),
      async (writers: readonly Writer[]) => {
        const project = mkdtempSync(join(tmpdir(), 'gdharness-fuzz-turns-'));
        try {
          const files = [join(project, 'a.tscn'), join(project, 'b.tscn')];
          const events: string[] = [];
          const asked = writers.map((writer, index) =>
            inTurnFor(project, files[writer.file] ?? '', async () => {
              events.push(`start ${String(index)}`);
              await new Promise((done) => {
                setTimeout(done, writer.holdMs);
              });
              events.push(`end ${String(index)}`);
              if (writer.fails) {
                throw new Error(`writer ${String(index)} failed`);
              }
              return index;
            }).then(
              (value) => ({ value }),
              (error: unknown) => ({ error }),
            ),
          );
          const answers = await Promise.all(asked);
          for (const file of [0, 1] as const) {
            const mine = writers.flatMap((writer, index) => (writer.file === file ? [index] : []));
            const seen = events.filter((event) => mine.includes(Number(event.split(' ')[1])));
            assert.deepEqual(
              seen,
              mine.flatMap((index) => [`start ${String(index)}`, `end ${String(index)}`]),
              `writers to file ${String(file)} ran one at a time, in the order asked`,
            );
          }
          for (const [index, answer] of answers.entries()) {
            assert.ok(
              writers[index]?.fails === true ? 'error' in answer : 'value' in answer,
              'each outcome is its own',
            );
          }
          assert.deepEqual(
            readdirSync(join(project, '.godot', 'gdharness-writes')),
            [],
            'every lock was given back',
          );
        } finally {
          sweep(project);
        }
      },
    ),
    { numRuns: 12 },
  );
}

export async function theLargerKeptCacheSurvivesConcurrentKeeps(): Promise<void> {
  const child = resolve(import.meta.dir, '..', 'support', 'keep-cache.ts');
  await fc.assert(
    fc.property(fc.array(fc.integer({ min: 2, max: 80 }), { minLength: 2, maxLength: 4 }), async (counts) => {
      const root = mkdtempSync(join(tmpdir(), 'gdharness-fuzz-keep-'));
      try {
        const home = join(root, 'home');
        const project = join(root, 'project');
        mkdirSync(project);
        const start = join(root, 'start');
        const first = join(root, 'user-first', 'Godot', 'app_userdata', 'game', 'shader_cache');
        mkdirSync(first, { recursive: true });
        writeFileSync(join(first, '0.bin'), 'x'.repeat(100));
        await keepPipelineCache(join(root, 'user-first'), project, process.execPath, home);
        const keptFolder = join(home, 'pipeline-caches', readdirSync(join(home, 'pipeline-caches'))[0] ?? '');
        writeFileSync(`${keptFolder}.lock`, '0');
        const longAgo = new Date(Date.now() - 3_600_000);
        utimesSync(`${keptFolder}.lock`, longAgo, longAgo);
        const exits = counts.map((files, index) => {
          const folder = join(root, `user-${String(index)}`, 'Godot', 'app_userdata', 'game', 'shader_cache');
          mkdirSync(folder, { recursive: true });
          for (let file = 0; file < files; file += 1) {
            writeFileSync(join(folder, `${String(file)}.bin`), 'x'.repeat(100));
          }
          const run = spawnHidden(
            process.execPath,
            [child, join(root, `user-${String(index)}`), project, process.execPath, home, start],
            { stdio: 'ignore' },
          );
          return new Promise<number | null>((done) => {
            run.once('exit', done);
          });
        });
        writeFileSync(start, '');
        assert.deepEqual(
          await Promise.all(exits),
          counts.map(() => 0),
        );
        const kept = readdirSync(join(home, 'pipeline-caches'));
        assert.deepEqual(
          kept.length,
          1,
          `one kept cache and nothing left building or locked: ${kept.join(' ')}`,
        );
        const folder = join(home, 'pipeline-caches', kept[0] ?? '');
        const record: unknown = JSON.parse(readFileSync(join(folder, 'kept.json'), 'utf8'));
        assert.ok(isRecord(record));
        assert.equal(record['bytes'], Math.max(...counts) * 100);
        assert.equal(readdirSync(join(folder, 'shader_cache')).length, Math.max(...counts));
      } finally {
        sweep(root);
      }
    }),
    { numRuns: 5 },
  );
}

export async function exactlyOneTakerHoldsAStaleLock(): Promise<void> {
  await fc.assert(
    fc.property(
      fc.integer({ min: 2, max: 6 }),
      fc.constantFrom('unwritten', 'deadHolder'),
      async (takers, kind) => {
        const root = mkdtempSync(join(tmpdir(), 'gdharness-fuzz-take-'));
        try {
          const lock = join(root, 'held.lock');
          writeFileSync(lock, kind === 'unwritten' ? '0' : JSON.stringify({ pid: 2 ** 31 - 1, started: 1 }));
          const longAgo = new Date(Date.now() - 3_600_000);
          utimesSync(lock, longAgo, longAgo);
          const holders = Array.from(
            { length: takers },
            (_, index) => `{"pid":${String(process.pid)},"n":${String(index)}}`,
          );
          const got = await Promise.all(holders.map((holder) => tryTake(lock, holder, new Map())));
          assert.equal(got.filter(Boolean).length, 1, `${String(takers)} takers of a lock held by ${kind}`);
          assert.equal(readFileSync(lock, 'utf8'), holders[got.indexOf(true)]);
          assert.equal(existsSync(`${lock}.steal`), false, 'the steal file is given back');
        } finally {
          sweep(root);
        }
      },
    ),
    { numRuns: 30 },
  );
}
