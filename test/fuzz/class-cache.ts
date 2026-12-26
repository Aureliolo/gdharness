import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
// biome-ignore lint/performance/noNamespaceImport: fast-check 5 has no default export and the properties read as fc.x
import * as fc from 'fast-check';
import { declaredClasses, declaredClassLines } from '../../src/class-declarations.js';
import { filesUnder, inTemp } from './zip-archives.js';

type ClassBase = { kind: 'none' } | { kind: 'engine' } | { kind: 'class' | 'path'; of: number };

interface ClassScript {
  exists: boolean;
  folder: string;
  name: string | null;
  base: ClassBase;
  nameFirst: boolean;
}

interface ClassStep {
  readonly kind: 'name' | 'base' | 'move' | 'delete' | 'create';
  readonly slot: number;
  readonly name: string | null;
  readonly base: ClassBase;
  readonly folder: string;
}

const classStep: fc.Arbitrary<ClassStep> = fc.record({
  kind: fc.constantFrom(
    'name' as const,
    'base' as const,
    'base' as const,
    'move' as const,
    'delete' as const,
    'create' as const,
  ),
  slot: fc.integer({ min: 0, max: 3 }),
  name: fc.constantFrom(null, 'Alpha', 'Beta', 'Gamma', 'Delta'),
  base: fc.oneof(
    fc.constant<ClassBase>({ kind: 'none' }),
    fc.constant<ClassBase>({ kind: 'engine' }),
    fc.record({
      kind: fc.constantFrom('class' as const, 'path' as const),
      of: fc.integer({ min: 0, max: 3 }),
    }),
  ),
  folder: fc.constantFrom('', 'a/', 'b/c/', 'C/', '_d/', 'd9/', 'd10/'),
});

function classPathOf(scripts: readonly ClassScript[], slot: number): string {
  return `res://${scripts[slot]?.folder ?? ''}s${String(slot)}.gd`;
}

function classSource(scripts: readonly ClassScript[], slot: number): string {
  const script = scripts[slot];
  assert.ok(script !== undefined);
  const base = script.base;
  const extending =
    base.kind === 'none'
      ? []
      : [
          base.kind === 'engine'
            ? 'extends Node'
            : base.kind === 'class'
              ? `extends ${scripts[base.of]?.name ?? 'Node'}`
              : `extends "${classPathOf(scripts, base.of)}"`,
        ];
  const named = script.name === null ? [] : [`class_name ${script.name}`];
  return `${[...(script.nameFirst ? [...named, ...extending] : [...extending, ...named]), 'var x := 1'].join('\n')}\n`;
}

function classBaseOf(scripts: readonly ClassScript[], slot: number, seen: readonly number[]): string {
  const base = scripts[slot]?.base ?? { kind: 'none' as const };
  if (base.kind === 'none') {
    return 'RefCounted';
  }
  if (base.kind === 'engine') {
    return 'Node';
  }
  if (base.kind === 'class') {
    return scripts[base.of]?.name ?? 'Node';
  }
  const target = scripts[base.of];
  if (target?.exists !== true) {
    return `"${classPathOf(scripts, base.of)}"`;
  }
  if (target.name !== null) {
    return target.name;
  }
  return seen.includes(base.of)
    ? `"${classPathOf(scripts, base.of)}"`
    : classBaseOf(scripts, base.of, [...seen, base.of]);
}

function applyClassStep(scripts: ClassScript[], step: ClassStep): void {
  const script = scripts[step.slot];
  assert.ok(script !== undefined);
  const taken = scripts.some((other) => other !== script && other.exists && other.name === step.name);
  if (step.kind === 'create') {
    script.exists = true;
  } else if (step.kind === 'delete') {
    script.exists = false;
  } else if (script.exists && step.kind === 'name' && (step.name === null || !taken)) {
    script.name = step.name;
    script.nameFirst = step.slot % 2 === 0;
  } else if (script.exists && step.kind === 'base') {
    script.base = step.base;
  } else if (script.exists && step.kind === 'move') {
    script.folder = step.folder;
  }
}

function writeClassScripts(root: string, scripts: readonly ClassScript[]): void {
  const wanted = new Map(
    scripts.flatMap((script, slot) =>
      script.exists
        ? [[join(root, classPathOf(scripts, slot).slice('res://'.length)), classSource(scripts, slot)]]
        : [],
    ),
  );
  for (const path of filesUnder(root)) {
    if (path.endsWith('.gd') && !wanted.has(path)) {
      rmSync(path);
    }
  }
  for (const [path, text] of wanted) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
}

function editorNameOrder(a: string, b: string): number {
  const key = (name: string): string =>
    `${name.startsWith('_') ? '0' : '1'}${name.toLowerCase().replace(/\d+/g, (digits) => digits.padStart(6, '0'))}`;
  return key(a) < key(b) ? -1 : 1;
}

function scanOrder(a: string, b: string): number {
  const left = a.split('/');
  const right = b.split('/');
  const at = left.findIndex((part, index) => part !== right[index]);
  const leftIsFolder = at < left.length - 1;
  if (leftIsFolder !== at < right.length - 1) {
    return leftIsFolder ? -1 : 1;
  }
  return editorNameOrder(left[at] ?? '', right[at] ?? '');
}

function theScanHoldsTheClasses(root: string, scripts: readonly ClassScript[], when: string): void {
  const declared = new Map<string, string>();
  const lines = new Map<string, { path: string; extends: string }>();
  const named = scripts
    .flatMap((script, slot) => (script.exists && script.name !== null ? [{ name: script.name, slot }] : []))
    .toSorted((a, b) => scanOrder(classPathOf(scripts, a.slot), classPathOf(scripts, b.slot)));
  for (const { name, slot } of named) {
    declared.set(name, classPathOf(scripts, slot));
    lines.set(name, { path: classPathOf(scripts, slot), extends: classBaseOf(scripts, slot, [slot]) });
  }
  assert.deepEqual(declaredClasses(root), declared, `${when}: the classes and where they are`);
  assert.deepEqual(
    new Map(
      [...declaredClassLines(root)].map(([name, line]) => [name, { path: line.path, extends: line.extends }]),
    ),
    lines,
    `${when}: what each class extends`,
  );
}

export async function theClassesFollowEveryChangeOfTheScripts(): Promise<void> {
  await fc.assert(
    fc.property(fc.array(classStep, { maxLength: 16, size: 'max' }), (steps) => {
      inTemp((root) => {
        writeFileSync(join(root, 'project.godot'), 'config_version=5\n');
        const scripts: ClassScript[] = [0, 1, 2, 3].map(() => ({
          exists: true,
          folder: '',
          name: null,
          base: { kind: 'none' },
          nameFirst: true,
        }));
        for (const step of steps) {
          applyClassStep(scripts, step);
          writeClassScripts(root, scripts);
          theScanHoldsTheClasses(root, scripts, JSON.stringify(step));
        }
      });
    }),
    { numRuns: 60 },
  );
}
