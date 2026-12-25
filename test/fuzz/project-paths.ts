import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
// biome-ignore lint/performance/noNamespaceImport: fast-check 5 has no default export and the properties read as fc.x
import * as fc from 'fast-check';
import { isWithinRoot, resolveWithinProject } from '../../src/paths.js';

const WINDOWS = process.platform === 'win32';

const projectRoot = resolve(tmpdir(), 'gdharness-fuzz-project');

const pathFragment = fc.constantFrom(
  '..',
  '.',
  '',
  '/',
  '\\',
  'res://',
  'C:',
  'D:/',
  '//host/share',
  'file://',
  'user://',
  'scenes',
  'main.tscn',
  '..config',
  ' ',
  '\0',
  'é',
);

const candidatePath = fc.oneof(
  fc.string({ unit: 'binary', maxLength: 60 }),
  fc.array(pathFragment, { maxLength: 8 }).map((fragments) => fragments.join('')),
);

export async function anyPathIsJudgedWithoutThrowing(): Promise<void> {
  await fc.assert(
    fc.property(candidatePath, (path) => {
      const judged = resolveWithinProject(projectRoot, path);
      if (!judged.ok) {
        assert.notEqual(judged.reason, '');
        return;
      }

      assert.ok(!path.includes('\0'));
      assert.ok(judged.absolutePath.startsWith(`${projectRoot}${sep}`));
      assert.ok(isWithinRoot(projectRoot, judged.absolutePath));
      assert.equal(resolve(projectRoot, judged.relativePath), judged.absolutePath);
      assert.ok(!judged.relativePath.startsWith('/'));
      assert.ok(!judged.relativePath.endsWith('/'));
      if (WINDOWS) assert.ok(!judged.relativePath.includes('\\'));
      for (const segment of judged.relativePath.split('/')) {
        assert.ok(segment !== '' && segment !== '.' && segment !== '..');
      }
    }),
    { numRuns: 2000 },
  );
}

const segmentName = fc.oneof(
  fc.stringMatching(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,7}$/),
  fc.constantFrom('..config', '.hidden', 'archive..old.gd', '...'),
);

export async function segmentsAreJudgedByWhereTheyLand(): Promise<void> {
  await fc.assert(
    fc.property(
      fc.array(fc.oneof(segmentName, fc.constant('..')), { minLength: 1, maxLength: 8 }),
      fc.boolean(),
      (segments, prefixed) => {
        const landed: string[] = [];
        let escaped = false;
        for (const segment of segments) {
          if (segment !== '..') {
            landed.push(segment);
          } else if (landed.length === 0) {
            escaped = true;
            break;
          } else {
            landed.pop();
          }
        }

        const judged = resolveWithinProject(projectRoot, `${prefixed ? 'res://' : ''}${segments.join('/')}`);
        if (escaped) {
          assert.ok(!judged.ok);
          assert.match(judged.reason, /outside the project directory/);
        } else if (landed.length === 0) {
          assert.ok(!judged.ok);
          assert.match(judged.reason, /project directory itself/);
        } else {
          assert.ok(judged.ok, judged.ok ? '' : judged.reason);
          assert.equal(judged.relativePath, landed.join('/'));
          assert.equal(judged.absolutePath, join(projectRoot, ...landed));
        }
      },
    ),
    { numRuns: 1000 },
  );
}

export async function absoluteFormsAreRefusedEverywhere(): Promise<void> {
  const forms = [
    '/etc/passwd',
    '\\x',
    '//host/share/x',
    '\\\\host\\share\\x',
    'file:///x',
    'user://x',
    'uid://abc',
    'res:///x',
    'C:/x',
    'C:\\x',
    'c:/x',
    'C:x',
    'D:/x',
    'script.gd:hidden',
  ];

  await fc.assert(
    fc.property(fc.constantFrom(...forms), fc.constantFrom('', '/scenes/main.tscn', '/..'), (form, tail) => {
      assert.ok(!resolveWithinProject(projectRoot, `${form}${tail}`).ok);
    }),
  );
}
