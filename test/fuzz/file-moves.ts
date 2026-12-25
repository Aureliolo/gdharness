import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
// biome-ignore lint/performance/noNamespaceImport: fast-check 5 has no default export and the properties read as fc.x
import * as fc from 'fast-check';
import { applyFileMove, planFileMove } from '../../src/file-move.js';
import { filesUnder, inTemp } from './zip-archives.js';

interface ProjectFile {
  readonly name: string;
  readonly head: string;
  readonly refs: readonly number[];
  readonly sidecars: readonly string[];
  at: string;
  extra: string;
}

interface MoveStep {
  readonly kind: 'move' | 'onto' | 'back' | 'raced';
  readonly file: number;
  readonly folder: string;
  readonly alternative: boolean;
  readonly other: number;
}

const moveStep: fc.Arbitrary<MoveStep> = fc.record({
  kind: fc.constantFrom('move' as const, 'move' as const, 'onto' as const, 'back' as const, 'raced' as const),
  file: fc.integer({ min: 0, max: 3 }),
  folder: fc.constantFrom('', 'a/', 'b/c/', 'a/'),
  alternative: fc.boolean(),
  other: fc.integer({ min: 0, max: 3 }),
});

function newProjectFiles(): ProjectFile[] {
  return [
    {
      name: 'main.tscn',
      head: '[gd_scene format=3]\n',
      refs: [1, 2, 3],
      sidecars: [],
      at: 'main.tscn',
      extra: '',
    },
    { name: 's.gd', head: 'extends Node\n', refs: [2, 3], sidecars: ['.uid'], at: 's.gd', extra: '' },
    { name: 'u.gd', head: 'extends RefCounted\n', refs: [], sidecars: ['.uid'], at: 'u.gd', extra: '' },
    { name: 'icon.png', head: 'PNG', refs: [], sidecars: ['.import', '.uid'], at: 'icon.png', extra: '' },
  ];
}

function renderProjectFile(files: readonly ProjectFile[], file: ProjectFile): string {
  const lines = file.refs.map((ref) => {
    const path = `res://${files[ref]?.at ?? ''}`;
    return file.name.endsWith('.gd')
      ? `const R${String(ref)} = preload("${path}")`
      : `[ext_resource path="${path}" id="${String(ref)}"]`;
  });
  return `${file.head}${lines.join('\n')}\n${file.extra}`;
}

function writeModelProject(root: string, files: readonly ProjectFile[]): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'project.godot'), 'config_version=5\n');
  for (const file of files) {
    writeFileSync(join(root, file.at), renderProjectFile(files, file));
    for (const sidecar of file.sidecars) {
      writeFileSync(join(root, `${file.at}${sidecar}`), `sidecar of ${file.name}\n`);
    }
  }
}

function expectedProject(root: string, files: readonly ProjectFile[]): Map<string, string> {
  const expected = new Map<string, string>([[join(root, 'project.godot'), 'config_version=5\n']]);
  for (const file of files) {
    expected.set(join(root, file.at), renderProjectFile(files, file));
    for (const sidecar of file.sidecars) {
      expected.set(join(root, `${file.at}${sidecar}`), `sidecar of ${file.name}\n`);
    }
  }
  return expected;
}

function projectOnDisk(root: string): Map<string, string> {
  return new Map(filesUnder(root).map((path) => [path, readFileSync(path, 'utf8')]));
}

function holdsTheModel(root: string, files: readonly ProjectFile[], when: string): void {
  const found = projectOnDisk(root);
  const wanted = expectedProject(root, files);
  assert.deepEqual(
    [...found.keys()].toSorted(),
    [...wanted.keys()].toSorted(),
    `${when}: every file is at one path, each with its sidecars, and none is left staged`,
  );
  for (const [path, text] of wanted) {
    assert.equal(found.get(path), text, `${when}: ${relative(root, path)}`);
  }
}

function moveTarget(files: readonly ProjectFile[], step: MoveStep, original: readonly string[]): string {
  const file = files[step.file];
  assert.ok(file !== undefined);
  if (step.kind === 'back') {
    return original[step.file] ?? file.at;
  }
  if (step.kind === 'onto') {
    return files[step.other]?.at ?? file.at;
  }
  const base = step.alternative ? `renamed${file.name.slice(file.name.lastIndexOf('.'))}` : file.name;
  return `${step.folder}${base}`;
}

function aMoveIsAllowed(files: readonly ProjectFile[], file: ProjectFile, target: string): boolean {
  return files.every((other) => other.at !== target) && target !== file.at;
}

function racedMove(root: string, files: ProjectFile[], step: MoveStep, target: string): void {
  const file = files[step.file];
  const edited = files[step.other];
  assert.ok(file !== undefined && edited !== undefined);
  const outcome = planFileMove(root, join(root, file.at), join(root, target));
  assert.ok(outcome.ok);
  appendFileSync(join(root, edited.at), '# edited\n');
  edited.extra += '# edited\n';
  const rewritten = files.some((other) => other === edited && other.refs.includes(step.file));
  if (rewritten) {
    assert.throws(() => {
      applyFileMove(outcome);
    }, /changed on disk/);
    return;
  }
  applyFileMove(outcome);
  file.at = target;
}

function applyMoveStep(
  root: string,
  files: ProjectFile[],
  step: MoveStep,
  original: readonly string[],
): void {
  const file = files[step.file];
  assert.ok(file !== undefined);
  const target = moveTarget(files, step, original);
  const allowed = aMoveIsAllowed(files, file, target);
  if (step.kind === 'raced' && allowed) {
    racedMove(root, files, step, target);
    return;
  }
  const outcome = planFileMove(root, join(root, file.at), join(root, target));
  assert.equal(outcome.ok, allowed, `${file.at} to ${target}: ${outcome.ok ? 'allowed' : outcome.reason}`);
  if (outcome.ok) {
    applyFileMove(outcome);
    file.at = target;
  }
}

export async function aMoveLeavesEveryFileAtOnePath(): Promise<void> {
  await fc.assert(
    fc.property(fc.array(moveStep, { maxLength: 14, size: 'max' }), (steps) => {
      inTemp((root) => {
        const files = newProjectFiles();
        const original = files.map((file) => file.at);
        writeModelProject(root, files);
        holdsTheModel(root, files, 'start');
        for (const step of steps) {
          applyMoveStep(root, files, step, original);
          holdsTheModel(root, files, JSON.stringify(step));
        }
      });
    }),
    { numRuns: 40 },
  );
}
