import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
// biome-ignore lint/performance/noNamespaceImport: fast-check 5 has no default export and the properties read as fc.x
import * as fc from 'fast-check';
import { VERSION_MARKER } from '../../src/project-walk.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { ADDONS, installAddons, installedEditorDigest, installedRuntimeDigest } from '../../src/setup.js';
import { sweep } from '../support/sweep.js';

type InstallFailure =
  | { readonly at: 'none' }
  | { readonly at: 'missing' | 'version'; readonly addon: number }
  | { readonly at: 'digest'; readonly addon: 0 | 1 };

const MARKINGS = ['plugin.cfg', 'runtime_autoload.gd', 'plugin.cfg', 'share.gd'];

function fakePackage(root: string, content: string, failure: InstallFailure): string {
  const from = join(root, `package-${content}-${failure.at}`);
  for (const [index, name] of ADDONS.entries()) {
    if (failure.at === 'missing' && failure.addon === index) {
      continue;
    }
    mkdirSync(join(from, name, 'inner'), { recursive: true });
    writeFileSync(join(from, name, MARKINGS[index] ?? ''), `${name} ${content}`);
    writeFileSync(join(from, name, 'inner', 'file.gd'), `${content} ${name}`);
    if (failure.at === 'version' && failure.addon === index) {
      mkdirSync(join(from, name, VERSION_MARKER));
    }
  }
  if (failure.at === 'digest') {
    mkdirSync(join(from, failure.addon === 0 ? ADDONS[0] : 'gdharness_runtime', '.gdharness-digest'));
  }
  return from;
}

function treeOf(folder: string): string[] {
  if (!existsSync(folder)) {
    return ['(absent)'];
  }
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return entry.isDirectory()
        ? `d ${relative(folder, path)}`
        : `f ${relative(folder, path)} ${readFileSync(path, 'utf8')}`;
    })
    .toSorted();
}

export async function aFailedInstallLeavesTheProjectAsItWas(): Promise<void> {
  const failures = fc.oneof(
    fc.constant<InstallFailure>({ at: 'none' }),
    fc.record({
      at: fc.constantFrom('missing' as const, 'version' as const),
      addon: fc.integer({ min: 0, max: 3 }),
    }),
    fc.record({ at: fc.constant('digest' as const), addon: fc.constantFrom<0 | 1>(0, 1) }),
  );
  await fc.assert(
    fc.property(
      fc.boolean(),
      fc.boolean(),
      failures,
      fc.option(fc.record({ addon: fc.integer({ min: 0, max: 3 }), partial: fc.boolean() }), {
        nil: undefined,
      }),
      (earlier, hadAddonsFolder, failure, killed) => {
        const root = mkdtempSync(join(tmpdir(), 'gdharness-fuzz-install-'));
        try {
          const project = join(root, 'project');
          mkdirSync(project);
          if (hadAddonsFolder) {
            mkdirSync(join(project, 'addons', 'other'), { recursive: true });
          }
          if (earlier) {
            installAddons(project, fakePackage(root, 'old', { at: 'none' }));
          }
          const before = treeOf(join(project, 'addons'));
          if (earlier && killed !== undefined) {
            killAnInstallAt(project, killed.addon, killed.partial);
          }
          const from = fakePackage(root, 'new', failure);
          if (failure.at === 'none') {
            const installed = installAddons(project, from);
            assert.deepEqual(
              installed.map((addon) => [addon.name, addon.replaced]),
              ADDONS.map((name) => [name, earlier]),
            );
            for (const name of ADDONS) {
              assert.equal(
                readFileSync(join(project, 'addons', name, VERSION_MARKER), 'utf8').trim(),
                SERVER_VERSION,
              );
            }
            assert.notEqual(installedEditorDigest(project), null);
            assert.notEqual(installedRuntimeDigest(project), null);
          } else {
            assert.throws(() => installAddons(project, from));
            assert.deepEqual(
              treeOf(join(project, 'addons')),
              before,
              'the addons are as the failed install found them',
            );
          }
          assert.equal(existsSync(join(project, 'addons', '.gdharness-previous')), false);
          assert.equal(existsSync(join(project, 'addons', '.gdharness-replaced')), false);
        } finally {
          sweep(root);
        }
      },
    ),
    { numRuns: 25 },
  );
}

export async function aWholeInstallOutlivesItsCutShortCleanup(): Promise<void> {
  await fc.assert(
    fc.property(fc.integer({ min: 0, max: ADDONS.length }), (reached) => {
      const root = mkdtempSync(join(tmpdir(), 'gdharness-fuzz-cleanup-'));
      try {
        const project = join(root, 'project');
        mkdirSync(project);
        installAddons(project, fakePackage(root, 'old', { at: 'none' }));
        const replaced = join(root, 'replaced');
        cpSync(join(project, 'addons'), replaced, { recursive: true });
        installAddons(project, fakePackage(root, 'new', { at: 'none' }));
        const whole = treeOf(join(project, 'addons'));
        for (const name of ADDONS.slice(reached)) {
          cpSync(join(replaced, name), join(project, 'addons', '.gdharness-replaced', name), {
            recursive: true,
          });
        }
        assert.throws(() =>
          installAddons(project, fakePackage(root, 'refused', { at: 'missing', addon: 0 })),
        );
        assert.deepEqual(treeOf(join(project, 'addons')), whole, 'the whole install is kept');
      } finally {
        sweep(root);
      }
    }),
    { numRuns: 10 },
  );
}

function killAnInstallAt(project: string, addon: number, partial: boolean): void {
  const name = ADDONS[addon] ?? ADDONS[0];
  const addons = join(project, 'addons');
  mkdirSync(join(addons, '.gdharness-previous'), { recursive: true });
  renameSync(join(addons, name), join(addons, '.gdharness-previous', name));
  if (partial) {
    mkdirSync(join(addons, name));
    writeFileSync(join(addons, name, 'half.gd'), 'half');
  }
}
