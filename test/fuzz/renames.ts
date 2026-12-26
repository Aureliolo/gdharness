import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
// biome-ignore lint/performance/noNamespaceImport: fast-check 5 has no default export and the properties read as fc.x
import * as fc from 'fast-check';
import type { NameTaken, RenameServices } from '../../src/rename-context.js';
import { renameSymbol } from '../../src/rename-symbol.js';
import { applyRewrites } from '../../src/rewrites.js';
import { sweep } from '../support/sweep.js';
import { filesUnder } from './zip-archives.js';

interface RenameModel {
  readonly classes: [string, string];
  method: string;
  readonly paths: [string, string];
}

const ORIGINAL_NAMES: Readonly<RenameModel> = {
  classes: ['Alpha', 'Beta'],
  method: 'attack',
  paths: ['alpha.gd', 'beta.gd'],
};

const CLASS_POOL = ['Alpha', 'Beta', 'Gamma', 'Delta'];
const METHOD_POOL = ['attack', 'strike', 'hit'];
const PATH_POOL = ['alpha.gd', 'beta.gd', 'x.gd', 'sub/y.gd'];

interface RenameStep {
  readonly kind: 'class' | 'method';
  readonly which: 0 | 1;
  readonly pick: number;
  readonly back: boolean;
  readonly move: boolean;
  readonly name: string | null;
  readonly path: string | null;
}

const renameStep: fc.Arbitrary<RenameStep> = fc.record({
  kind: fc.constantFrom('class' as const, 'class' as const, 'method' as const),
  which: fc.constantFrom(0 as const, 1 as const),
  pick: fc.nat(),
  back: fc.boolean(),
  move: fc.boolean(),
  name: fc.constant(null),
  path: fc.constant(null),
});

function renameTexts(model: RenameModel): Map<string, string> {
  const [alpha, beta] = model.classes;
  const [alphaPath, betaPath] = model.paths;
  return new Map([
    ['project.godot', 'config_version=5\n'],
    [alphaPath, `class_name ${alpha}\nextends Node\n\n\nfunc ${model.method}() -> void:\n\tpass\n`],
    [`${alphaPath}.uid`, 'uid://alpha\n'],
    [
      betaPath,
      `class_name ${beta}\nextends ${alpha}\n\nvar held: ${alpha} = null\n\n\nfunc run() -> void:\n\t${model.method}()\n\theld.${model.method}()\n`,
    ],
    [`${betaPath}.uid`, 'uid://beta\n'],
    [
      'main.tscn',
      `[gd_scene format=3]\n\n[ext_resource type="Script" path="res://${alphaPath}" id="1"]\n[ext_resource type="Script" path="res://${betaPath}" id="2"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n`,
    ],
  ]);
}

function writeTexts(root: string, texts: ReadonlyMap<string, string>): void {
  for (const [path, text] of texts) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

function readTexts(root: string): Map<string, string> {
  return new Map(
    filesUnder(root).map((path) => [relative(root, path).split(sep).join('/'), readFileSync(path, 'utf8')]),
  );
}

interface Located {
  readonly file: string;
  readonly line: number;
  readonly character: number;
}

function wordsResolvedByName(root: string): Pick<RenameServices, 'references' | 'definitions'> {
  const places = (text: string, position: { line: number; character: number }, only: RegExp): Located[] => {
    const line = text.split('\n')[position.line] ?? '';
    const word = /[A-Za-z_]\w*/g;
    let name = '';
    for (let found = word.exec(line); found !== null; found = word.exec(line)) {
      if (found.index <= position.character && position.character <= found.index + found[0].length) {
        name = found[0];
      }
    }
    const asWord = new RegExp(`\\b${name}\\b`, 'g');
    return filesUnder(root)
      .filter((file) => file.endsWith('.gd'))
      .flatMap((file) =>
        readFileSync(file, 'utf8')
          .split('\n')
          .flatMap((source, lineNumber) =>
            [...source.matchAll(asWord)]
              .filter((hit) => only.test(source.slice(0, hit.index)))
              .map((hit) => ({ file, line: lineNumber, character: hit.index })),
          ),
      );
  };
  return {
    references: async (_file, text, position) => await Promise.resolve(places(text, position, /^/)),
    definitions: async (_file, text, position) => await Promise.resolve(places(text, position, /func\s+$/)),
  };
}

function nothingTaken(names: readonly string[]): Promise<Record<string, NameTaken>> {
  return Promise.resolve(Object.fromEntries(names.map((name) => [name, { as: [], declaredBy: null }])));
}

interface Renaming {
  readonly symbol: string;
  readonly newName: string;
  readonly script: number;
  readonly to: string | null;
  readonly allowed: boolean;
}

function planRenaming(model: RenameModel, step: RenameStep): Renaming | null {
  const script = step.kind === 'class' ? step.which : 0;
  const pick = (pool: readonly string[]): string => pool[step.pick % pool.length] ?? '';
  const original = step.kind === 'class' ? ORIGINAL_NAMES.classes[step.which] : ORIGINAL_NAMES.method;
  const symbol = step.kind === 'class' ? model.classes[step.which] : model.method;
  const newName =
    step.name ?? (step.back ? original : pick(step.kind === 'class' ? CLASS_POOL : METHOD_POOL));
  const target = step.path ?? (step.back ? ORIGINAL_NAMES.paths[script] : pick(PATH_POOL));
  const to = step.kind === 'class' && step.move && target !== model.paths[script] ? target : null;
  if (newName === symbol) {
    return null;
  }
  const nameFree = step.kind === 'method' || !model.classes.includes(newName);
  const placeFree = to === null || !model.paths.includes(to);
  return { symbol, newName, script, to, allowed: nameFree && placeFree };
}

async function applyRenameStep(root: string, model: RenameModel, step: RenameStep): Promise<void> {
  const renaming = planRenaming(model, step);
  if (renaming === null) {
    return;
  }
  const { symbol, newName, script, to, allowed } = renaming;
  const outcome = await renameSymbol(
    {
      projectPath: root,
      scriptPath: join(root, model.paths[script] ?? ''),
      symbol,
      newName,
      newScriptPath: to === null ? null : join(root, to),
    },
    { namesTaken: nothingTaken, ...wordsResolvedByName(root) },
  );
  assert.equal(outcome.ok, allowed, `${symbol} to ${newName}: ${outcome.ok ? 'allowed' : outcome.reason}`);
  if (!outcome.ok) {
    return;
  }
  applyRewrites(outcome.rewrites);
  if (step.kind === 'class') {
    model.classes[step.which] = newName;
  } else {
    model.method = newName;
  }
  if (to !== null) {
    model.paths[script] = to;
  }
}

function theProjectHoldsTheRenames(root: string, model: RenameModel, when: string): void {
  const found = readTexts(root);
  const wanted = renameTexts(model);
  assert.deepEqual([...found.keys()].toSorted(), [...wanted.keys()].toSorted(), `${when}: the files`);
  for (const [path, text] of wanted) {
    assert.equal(found.get(path), text, `${when}: ${path}`);
  }
}

const RENAMES_BACK: readonly RenameStep[] = [
  { kind: 'class', which: 0, pick: 0, back: false, move: true, name: 'Park0', path: 'park0.gd' },
  { kind: 'class', which: 1, pick: 0, back: false, move: true, name: 'Park1', path: 'park1.gd' },
  { kind: 'class', which: 0, pick: 0, back: true, move: true, name: null, path: null },
  { kind: 'class', which: 1, pick: 0, back: true, move: true, name: null, path: null },
  { kind: 'method', which: 0, pick: 0, back: true, move: false, name: null, path: null },
];

export async function aSequenceOfRenamesKeepsEveryReference(): Promise<void> {
  await fc.assert(
    fc.property(fc.array(renameStep, { maxLength: 10, size: 'max' }), async (steps) => {
      const root = mkdtempSync(join(tmpdir(), 'gdharness-fuzz-rename-'));
      try {
        const model: RenameModel = {
          classes: [...ORIGINAL_NAMES.classes],
          method: ORIGINAL_NAMES.method,
          paths: [...ORIGINAL_NAMES.paths],
        };
        writeTexts(root, renameTexts(model));
        const original = readTexts(root);
        for (const step of steps) {
          await applyRenameStep(root, model, step);
          theProjectHoldsTheRenames(root, model, JSON.stringify(step));
        }
        for (const step of RENAMES_BACK) {
          await applyRenameStep(root, model, step);
        }
        assert.deepEqual(readTexts(root), original, 'every rename back restores the original bytes');
      } finally {
        sweep(root);
      }
    }),
    { numRuns: 25 },
  );
}
