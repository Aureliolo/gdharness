import { ClassGraph, type ClassId, declaredIn, fileOf, type Script } from './class-graph.js';
import { declaredClass, type Receiver, type ReceiverDispatch, type SelfDispatch } from './gdscript-calls.js';
import { codeOf } from './gdscript-regions.js';
import type { DeclarationKind } from './gdscript-shape.js';

interface Named {
  readonly id: ClassId;
  readonly object: boolean;
  readonly exact?: boolean;
}

const SEEN_FROM_INSIDE: ReadonlySet<DeclarationKind> = new Set(['const', 'enum', 'enumValue', 'class']);

class ClassScope {
  private readonly graph: ClassGraph;
  private readonly scripts: ReadonlyMap<string, Script>;
  private readonly scopes = new Map<ClassId, readonly { readonly id: ClassId; readonly whole: boolean }[]>();
  private readonly codeLines = new Map<string, string[]>();
  private readonly lookups = new Map<string, Named | null>();
  private readonly reading = new Set<string>();

  constructor(graph: ClassGraph, scripts: ReadonlyMap<string, Script>) {
    this.graph = graph;
    this.scripts = scripts;
  }

  named(at: ClassId, receiver: Receiver): Named | null {
    let named = this.start(at, receiver);
    for (const name of receiver.start === 'name' ? receiver.names.slice(1) : receiver.names) {
      named = named === null ? null : this.member(named.id, name);
    }
    if (named === null || !receiver.made) {
      return named;
    }
    return named.object ? null : { id: named.id, object: true, exact: true };
  }

  private start(at: ClassId, receiver: Receiver): Named | null {
    if (receiver.start === 'self') {
      return { id: at, object: true };
    }
    return this.looked(at, receiver.names[0] ?? '');
  }

  private looked(at: ClassId, name: string): Named | null {
    const key = `${at}\n${name}`;
    let named = this.lookups.get(key);
    if (named === undefined) {
      named = this.lookedUp(at, name);
      this.lookups.set(key, named);
    }
    return named;
  }

  private lookedUp(at: ClassId, name: string): Named | null {
    const global = this.graph.named(name);
    const owner = this.scopeOf(at).find(({ id, whole }) => {
      const kind = this.graph.declaration(id, name)?.kind;
      return id === global || (kind !== undefined && (whole || SEEN_FROM_INSIDE.has(kind)));
    });
    if (owner === undefined || owner.id === global) {
      return global === null ? null : { id: global, object: false };
    }
    return this.declared(owner.id, name);
  }

  private member(id: ClassId, name: string): Named | null {
    const owner = [id, ...this.graph.ancestors(id)].find(
      (one) => this.graph.declaration(one, name) !== undefined,
    );
    return owner === undefined ? null : this.declared(owner, name);
  }

  private typed(at: ClassId, text: string): Named | null {
    const [first = '', ...rest] = text.split('.');
    let named = this.looked(at, first);
    for (const part of rest) {
      named = named === null || named.object ? null : this.member(named.id, part);
    }
    return named === null || named.object ? null : { id: named.id, object: true };
  }

  private declared(owner: ClassId, name: string): Named | null {
    const declared = this.graph.declaration(owner, name);
    if (declared?.kind === 'class') {
      const inner = this.graph.innerOf(owner, name);
      return inner === null ? null : { id: inner, object: false };
    }
    const script = this.scripts.get(fileOf(owner));
    const key = `${owner}:${name}`;
    if (declared === undefined || script === undefined || this.reading.has(key)) {
      return null;
    }
    if (declared.kind !== 'var' && declared.kind !== 'const') {
      return null;
    }
    this.reading.add(key);
    try {
      const line = script.lines.positionOf(declared.offset).line;
      const code = this.codeOf(script)[line] ?? '';
      const typed = declaredClass(code, name);
      if (typed !== null) {
        return this.typed(owner, typed);
      }
      return declared.kind === 'const'
        ? this.constant(owner, name, script.lines.lineAt(declared.offset), code)
        : null;
    } finally {
      this.reading.delete(key);
    }
  }

  private constant(owner: ClassId, name: string, text: string, code: string): Named | null {
    const value = (line: string): string =>
      new RegExp(`(?<![\\p{L}\\p{N}_.])${name}\\s*:?=\\s*(.*)$`, 'u').exec(line)?.[1] ?? '';
    const loaded = /^preload\s*\(\s*(["'])(.+?)\1\s*\)/u.exec(value(text))?.[2];
    if (loaded !== undefined) {
      const id = this.graph.scriptAt(loaded, owner);
      return id === null ? null : { id, object: false };
    }
    const alias = /^([\p{L}_][\p{L}\p{N}_]*(?:\s*\.\s*[\p{L}_][\p{L}\p{N}_]*)*)\s*$/u.exec(value(code))?.[1];
    const named = alias === undefined ? null : this.typed(owner, alias.replace(/\s/g, ''));
    return named === null ? null : { id: named.id, object: false };
  }

  private codeOf(script: Script): string[] {
    let lines = this.codeLines.get(script.path);
    if (lines === undefined) {
      lines = codeOf(script.text, script.regions).split('\n');
      this.codeLines.set(script.path, lines);
    }
    return lines;
  }

  private scopeOf(at: ClassId): readonly { readonly id: ClassId; readonly whole: boolean }[] {
    const cached = this.scopes.get(at);
    if (cached !== undefined) {
      return cached;
    }
    const chain = new Set([at, ...this.graph.ancestors(at)]);
    const found: { id: ClassId; whole: boolean }[] = [];
    const visit = (id: ClassId | null): void => {
      if (id === null || found.some((one) => one.id === id)) {
        return;
      }
      found.push({ id, whole: chain.has(id) });
      visit(this.graph.parentOf(id));
      visit(this.graph.outerOf(id));
    };
    visit(at);
    this.scopes.set(at, found);
    return found;
  }
}

interface ScriptDispatch {
  readonly onSelf?: SelfDispatch;
  readonly onReceiver?: ReceiverDispatch;
}

class Dispatch {
  private readonly above = new Set<ClassId>();
  private readonly graph: ClassGraph;
  private readonly target: ClassId;
  private readonly reached: ClassId;
  private readonly name: string;
  private readonly kind: DeclarationKind;

  constructor(graph: ClassGraph, target: ClassId, reached: ClassId, name: string, kind: DeclarationKind) {
    this.graph = graph;
    this.target = target;
    this.reached = reached;
    this.name = name;
    this.kind = kind;
    for (const id of graph.nodes.keys()) {
      if (graph.resolvedFrom(id, name, kind) === reached) {
        for (const one of [id, ...graph.ancestors(id)]) {
          this.above.add(one);
        }
      }
    }
  }

  forScript(script: string, scope: ClassScope): ScriptDispatch {
    return {
      onSelf: (offset, how) => this.reaches(this.graph.bodyAt(script, offset), how),
      onReceiver: (offset, receiver) => {
        const named = scope.named(this.graph.bodyAt(script, offset), receiver);
        return named === null || this.from(named.id, !named.object || named.exact === true);
      },
    };
  }

  private reaches(at: ClassId, how: 'bare' | 'self' | 'super'): boolean {
    if (how === 'super') {
      const parent = this.graph.parentOf(at);
      return parent === null ? this.graph.nativeBase(at) === null : this.from(parent, true);
    }
    const resolved = this.graph.resolvedFrom(at, this.name, this.kind);
    const bound =
      how === 'bare' && typeof resolved === 'string' && this.graph.declaresStatic(resolved, this.name);
    return this.from(at, bound);
  }

  private from(at: ClassId, bound: boolean): boolean {
    const own = this.graph.resolvedFrom(at, this.name, this.kind);
    if (own === null) {
      return true;
    }
    if (bound) {
      return own === this.reached;
    }
    return this.above.has(at) || this.graph.nativeBase(this.target) === null;
  }
}

function related(graph: ClassGraph, one: ClassId, other: ClassId): boolean {
  return (
    one === other ||
    graph.ancestors(one).includes(other) ||
    graph.ancestors(other).includes(one) ||
    graph.nativeBase(one) === null ||
    graph.nativeBase(other) === null
  );
}

export function dispatchOf(
  scripts: ReadonlyMap<string, Script>,
  asked: string | null,
  name: string,
  rowsSayProperty: boolean,
): { property: boolean; forScript: (script: string) => ScriptDispatch } {
  if (asked === null) {
    return { property: rowsSayProperty, forScript: () => ({}) };
  }
  const graph = new ClassGraph(scripts, declaredIn(scripts));
  const scope = new ClassScope(graph, scripts);
  const target = graph.named(asked);
  const declaredVar =
    target !== null &&
    typeof graph.resolvedFrom(target, name, 'var') === 'string' &&
    typeof graph.resolvedFrom(target, name, 'func') !== 'string';
  const property = rowsSayProperty || declaredVar;
  const kind: DeclarationKind = property ? 'var' : 'func';
  const reached = target === null ? null : graph.resolvedFrom(target, name, kind);
  if (target === null || reached === null || reached === undefined) {
    const onReceiver =
      (script: string): ReceiverDispatch =>
      (offset, receiver) => {
        const named = scope.named(graph.bodyAt(script, offset), receiver);
        return named === null || (target !== null && related(graph, named.id, target));
      };
    return { property, forScript: (script) => ({ onReceiver: onReceiver(script) }) };
  }
  const dispatch = new Dispatch(graph, target, reached, name, kind);
  return { property, forScript: (script) => dispatch.forScript(script, scope) };
}
