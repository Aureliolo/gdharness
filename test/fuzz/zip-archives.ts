import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// biome-ignore lint/performance/noNamespaceImport: fast-check 5 has no default export and the properties read as fc.x
import * as fc from 'fast-check';
import { extract } from '../../scripts/install-godot.js';
import { sweep } from '../support/sweep.js';
import { buildZip, DEFLATED, STORED, type ZipEntrySpec } from '../support/zip.js';

const WINDOWS = process.platform === 'win32';

const DEVICE_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
]);

const plainName = fc.stringMatching(/^[a-z]{1,4}$/).filter((name) => !DEVICE_NAMES.has(name));
const directoryNames = fc.array(plainName, { maxLength: 2 });

const fileEntry: fc.Arbitrary<ZipEntrySpec> = fc
  .tuple(
    directoryNames,
    plainName,
    fc.string({ unit: 'binary', maxLength: 300 }),
    fc.constantFrom(STORED, DEFLATED),
  )
  .map(([dirs, name, contents, method]) => ({ name: [...dirs, `${name}.txt`].join('/'), contents, method }));
const directoryEntry: fc.Arbitrary<ZipEntrySpec> = fc
  .array(plainName, { minLength: 1, maxLength: 2 })
  .map((dirs) => ({ name: `${dirs.join('/')}/` }));
const archiveEntries = fc.uniqueArray(fc.oneof(fileEntry, directoryEntry), {
  selector: (entry) => entry.name,
  maxLength: 6,
});

export function inTemp(work: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'gdharness-fuzz-zip-'));
  try {
    work(dir);
  } finally {
    sweep(dir);
  }
}

export function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

export async function archivesRoundTrip(): Promise<void> {
  await fc.assert(
    fc.property(archiveEntries, (entries) => {
      inTemp((dir) => {
        extract(buildZip(entries), dir);
        for (const entry of entries) {
          if (entry.name.endsWith('/')) {
            assert.ok(statSync(join(dir, entry.name)).isDirectory());
          } else {
            assert.deepEqual(readFileSync(join(dir, entry.name)), Buffer.from(entry.contents ?? '', 'utf8'));
          }
        }
        assert.equal(filesUnder(dir).length, entries.filter((entry) => !entry.name.endsWith('/')).length);
      });
    }),
  );
}

export async function hostileEntriesWriteNothing(): Promise<void> {
  const names = ['../x', 'a/../../x', '/x', '//host/share/x', '.', './', '', 'x/..', 'a\0b.txt'];
  if (WINDOWS) names.push('\\x', 'D:/x', 'D:\\x', '\\\\host\\share\\x');

  await fc.assert(
    fc.property(archiveEntries, fc.constantFrom(...names), fc.nat(), (entries, hostile, at) => {
      const position = at % (entries.length + 1);
      const spliced = [
        ...entries.slice(0, position),
        { name: hostile, contents: 'never written' },
        ...entries.slice(position),
      ];
      inTemp((dir) => {
        assert.throws(() => {
          extract(buildZip(spliced), dir);
        }, /outside the install directory|names the install directory itself|null byte/);
        assert.deepEqual(readdirSync(dir), []);
      });
    }),
  );
}

export async function bytesThatAreNotAnArchiveWriteNothing(): Promise<void> {
  await fc.assert(
    fc.property(fc.uint8Array({ maxLength: 512 }), (bytes) => {
      inTemp((dir) => {
        assert.throws(() => {
          extract(Buffer.from(bytes), dir);
        }, Error);
        assert.deepEqual(readdirSync(dir), []);
      });
    }),
    { numRuns: 300 },
  );
}

export async function damagedArchivesFailCleanly(): Promise<void> {
  await fc.assert(
    fc.property(
      archiveEntries,
      fc.array(fc.tuple(fc.nat(), fc.integer({ min: 0, max: 255 })), { minLength: 1, maxLength: 4 }),
      (entries, damage) => {
        const zip = buildZip(entries);
        for (const [at, byte] of damage) zip[at % zip.length] = byte;
        inTemp((dir) => {
          try {
            extract(zip, dir);
          } catch (error) {
            assert.ok(error instanceof Error, `a damaged archive threw ${String(error)}`);
          }
        });
      },
    ),
  );
}
