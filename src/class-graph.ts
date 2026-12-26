import { type Occurrence, occurrencesOf } from './gdscript-occurrences.js';
import { Lines, type Region, regionsOf } from './gdscript-regions.js';
import { type ClassBody, type DeclarationKind, type ScriptShape, shapeOf } from './gdscript-shape.js';
import type { ProjectText } from './project-scan.js';
import { resolvedPath } from './resource-paths.js';

export class Script {
  readonly path: string;
  readonly text: string;
  readonly regions: Region[];
  readonly shape: ScriptShape;
  readonly lines: Lines;

  constructor(path: string, text: string) {
    this.path = path;
    this.text = text;
    this.regions = regionsOf(text);
    this.shape = shapeOf(text);
    this.lines = new Lines(text);
  }

  occurrences(name: string): Occurrence[] {
    return occurrencesOf(this.text, name, this.regions);
  }
}

export type ClassId = string;

function classId(file: string, inner: readonly string[]): ClassId {
  return `${file}#${inner.join('.')}`;
}

export function fileOf(id: ClassId): string {
  return id.slice(0, id.lastIndexOf('#'));
}

interface ClassNode {
  readonly id: ClassId;
  readonly file: string;
  readonly inner: readonly string[];
  readonly body: ClassBody;
  parent: ClassId | null;
  native: string | null;
}

export class ClassGraph {
  readonly nodes = new Map<ClassId, ClassNode>();
  readonly declared: ReadonlyMap<string, string>;
  private readonly inFile = new Map<string, ClassNode[]>();

  constructor(scripts: ReadonlyMap<string, Script>, declared: ReadonlyMap<string, string>) {
    this.declared = declared;
    for (const script of scripts.values()) {
      const held: ClassNode[] = [];
      this.inFile.set(script.path, held);
      const add = (body: ClassBody, inner: string[]): void => {
        const id = classId(script.path, inner);
        const node: ClassNode = { id, file: script.path, inner, body, parent: null, native: null };
        this.nodes.set(id, node);
        held.push(node);
        for (const child of body.inner) {
          if (child.name !== null) {
            add(child, [...inner, child.name]);
          }
        }
      };
      add(script.shape.body, []);
    }
    for (const node of this.nodes.values()) {
      const resolved = this.resolve(node, node.body.extendsAs);
      node.parent = resolved.id;
      node.native = resolved.native;
    }
  }

  private resolve(node: ClassNode, written: string | null): { id: ClassId | null; native: string | null } {
    if (written === null) {
      return { id: null, native: 'RefCounted' };
    }
    if (written.startsWith('"') || written.startsWith("'")) {
      const path = resolvedPath(written.slice(1, -1), node.file);
      const id = classId(path, []);
      return this.nodes.has(id) ? { id, native: null } : { id: null, native: null };
    }
    const [first = '', ...rest] = written.split('.');
    for (let depth = node.inner.length; depth >= 0; depth -= 1) {
      const scope = this.nodes.get(classId(node.file, node.inner.slice(0, depth)));
      if (scope?.body.inner.some((child) => child.name === first) === true) {
        const id = classId(node.file, [...node.inner.slice(0, depth), first, ...rest]);
        return this.nodes.has(id) ? { id, native: null } : { id: null, native: null };
      }
    }
    const globalFile = this.declared.get(first);
    if (globalFile !== undefined) {
      const id = classId(globalFile, rest);
      return this.nodes.has(id) ? { id, native: null } : { id: null, native: null };
    }
    return { id: null, native: rest.length === 0 ? first : null };
  }

  ancestors(id: ClassId): ClassId[] {
    const found: ClassId[] = [];
    let at = this.nodes.get(id)?.parent ?? null;
    while (at !== null && !found.includes(at)) {
      found.push(at);
      at = this.nodes.get(at)?.parent ?? null;
    }
    return found;
  }

  named(name: string): ClassId | null {
    const [first = '', ...rest] = name.split('.');
    const file = this.declared.get(first);
    const id = file === undefined ? null : classId(file, rest);
    return id !== null && this.nodes.has(id) ? id : null;
  }

  resolvedFrom(id: ClassId, name: string, kind: DeclarationKind): ClassId | null | undefined {
    const found = [id, ...this.ancestors(id)].find((one) => this.declaration(one, name)?.kind === kind);
    if (found !== undefined) {
      return found;
    }
    return this.nativeBase(id) === null ? null : undefined;
  }

  parentOf(id: ClassId): ClassId | null {
    return this.nodes.get(id)?.parent ?? null;
  }

  declaresStatic(id: ClassId, name: string): boolean {
    return (
      this.nodes
        .get(id)
        ?.body.declarations.some((one) => one.name === name && one.kind === 'func' && one.isStatic) === true
    );
  }

  nativeBase(id: ClassId): string | null {
    const chain = [id, ...this.ancestors(id)];
    return this.nodes.get(chain.at(-1) ?? id)?.native ?? null;
  }

  descendants(id: ClassId): Set<ClassId> {
    const found = new Set<ClassId>([id]);
    for (const node of this.nodes.values()) {
      if (this.ancestors(node.id).includes(id)) {
        found.add(node.id);
      }
    }
    return found;
  }

  bodyAt(file: string, offset: number): ClassId {
    let best = classId(file, []);
    let depth = 0;
    for (const node of this.inFile.get(file) ?? []) {
      if (node.inner.length > depth && node.body.start <= offset && offset <= node.body.end) {
        best = node.id;
        depth = node.inner.length;
      }
    }
    return best;
  }

  innerOf(id: ClassId, name: string): ClassId | null {
    const node = this.nodes.get(id);
    const inner = node === undefined ? null : classId(node.file, [...node.inner, name]);
    return inner !== null && this.nodes.has(inner) ? inner : null;
  }

  outerOf(id: ClassId): ClassId | null {
    const node = this.nodes.get(id);
    return node === undefined || node.inner.length === 0 ? null : classId(node.file, node.inner.slice(0, -1));
  }

  scriptAt(written: string, from: ClassId): ClassId | null {
    const id = classId(resolvedPath(written, fileOf(from)), []);
    return this.nodes.has(id) ? id : null;
  }

  declaration(id: ClassId, name: string): { kind: DeclarationKind; offset: number } | undefined {
    const found = this.nodes.get(id)?.body.declarations.find((one) => one.name === name);
    return found === undefined ? undefined : { kind: found.kind, offset: found.offset };
  }
}

export function scriptsOf(texts: readonly ProjectText[]): Map<string, Script> {
  const scripts = new Map<string, Script>();
  for (const file of texts) {
    if (/\.gd$/i.test(file.path)) {
      scripts.set(file.path, new Script(file.path, file.text));
    }
  }
  return scripts;
}

export function declaredIn(scripts: ReadonlyMap<string, Script>): Map<string, string> {
  const declared = new Map<string, string>();
  for (const script of scripts.values()) {
    if (script.shape.className !== null) {
      declared.set(script.shape.className.name, script.path);
    }
  }
  return declared;
}
