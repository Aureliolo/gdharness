import { declaredClassOf, eachScript } from './class-declarations.js';
import { codeOf } from './gdscript-regions.js';
import { owned } from './log-read.js';

export const EXIT_LEAK =
  /ObjectDB instances? (?:was |were )?leaked at exit|resources? still in use at exit|Pages in use exist at exit|RIDs? of type ["'][^"']+["'] (?:was|were) leaked/;

export const WALK_BEGAN = "gdharness: the engine's shutdown began clearing scripts";
export const WALK_ENDED = "gdharness: the engine's shutdown cleared every script";

export function walkStoppedPartWay(lines: Iterable<string>): boolean {
  const walk = new WalkRead();
  for (const line of lines) {
    walk.take(line);
  }
  return walk.result();
}

export class WalkRead {
  private began = false;
  private ended = false;

  take(line: string): void {
    this.ended ||= line.includes(WALK_ENDED);
    this.began ||= line.includes(WALK_BEGAN);
  }

  result(): boolean {
    return !this.ended && this.began;
  }
}

const LEAKED_INSTANCE = /^Leaked instance: (\w+):/;

const LOAD_TOKEN_LEAK = /^(?:ERROR|WARNING): 1 ObjectDB instance was leaked at exit/;

export function withoutLoadToken(leaks: readonly string[], lines: Iterable<string>): string[] {
  for (const line of lines) {
    const named = LEAKED_INSTANCE.exec(line.trim())?.[1];
    if (named !== undefined && named !== 'RefCounted') {
      return [...leaks];
    }
  }
  return leaks.filter((leak) => !LOAD_TOKEN_LEAK.test(leak));
}
const STILL_IN_USE = /^Resource still in use: (.+?) \(\w+\)$/;
const IN_USE_NAMED = 8;
const REFCOUNTED_HELD =
  'A RefCounted alive at exit is held by a cycle of references (two holding each other, or one ' +
  'holding a lambda that captures it) or by an Object never freed, rather than by a node left out ' +
  'of the tree. A WeakRef on one side of the cycle, or clearing the reference once done, frees it.';

export function heldAtExit(lines: Iterable<string>): string | undefined {
  const held = new HeldAtExitRead();
  for (const line of lines) {
    held.take(line);
  }
  return held.result();
}

export class HeldAtExitRead {
  private readonly objects = new Map<string, number>();
  private readonly own: string[] = [];
  private readonly addons: string[] = [];
  private inUse = 0;

  take(line: string): void {
    const object = LEAKED_INSTANCE.exec(line.trim())?.[1];
    if (object !== undefined) {
      this.objects.set(object, (this.objects.get(object) ?? 0) + 1);
    }
    const resource = STILL_IN_USE.exec(line.trim())?.[1];
    if (resource !== undefined) {
      this.inUse += 1;
      const list = resource.startsWith('res://addons/') ? this.addons : this.own;
      if (list.length < IN_USE_NAMED) {
        list.push(owned(resource));
      }
    }
  }

  result(): string | undefined {
    return heldSaid(this.objects, [...this.own, ...this.addons], this.inUse);
  }
}

function heldSaid(
  objects: ReadonlyMap<string, number>,
  ownFirst: readonly string[],
  inUse: number,
): string | undefined {
  if (objects.size === 0 && inUse === 0) {
    return undefined;
  }
  const counted = [...objects].toSorted(([a, many], [b, more]) => more - many || a.localeCompare(b));
  const objectsSaid = counted.map(([name, many]) => `${String(many)} ${name}`);
  const named = ownFirst.slice(0, IN_USE_NAMED);
  const more = inUse - named.length;
  const parts = [
    objectsSaid.length === 0 ? undefined : `objects left alive: ${objectsSaid.join(', ')}`,
    named.length === 0
      ? undefined
      : `resources still in use: ${named.join(', ')}${more > 0 ? `, and ${String(more)} more` : ''}`,
  ].filter((part) => part !== undefined);
  return `The engine named them: ${parts.join('; ')}.${objects.has('RefCounted') ? ` ${REFCOUNTED_HELD}` : ''}`;
}

export const WALK_STOPPED_SENTENCE =
  "The engine's shutdown stopped part way through its scripts (godot#117991, fixed in 4.8 by " +
  'godot#120976), so it reported as leaked at exit what it never got to free, and the report is the ' +
  "engine's rather than the run's. gdharness holds every script loaded from a file past that walk, " +
  'which keeps it whole, so this one stopped on a script it could not hold, such as one made in code. ' +
  "A leak of the run's own is not told apart in such a run.";

export interface SelfTypedExport {
  readonly script: string;
  readonly className: string;
  readonly property: string;
}

const NAME = '[\\p{L}_][\\p{L}\\p{N}_]*';
const INNER = '(?:"[^"\\n]*"|[^()"])*';
const ARGUMENTS = `\\((?:"[^"\\n]*"|[^()"]|\\((?:"[^"\\n]*"|[^()"]|\\(${INNER}\\))*\\))*\\)`;
const EXPORTED = new RegExp(
  `@export(?!_(?:group|subgroup|category)\\b)\\w*(?:${ARGUMENTS})?\\s+(?:@${NAME}(?:${ARGUMENTS})?\\s+)*` +
    `(?:static\\s+)?var\\s+(${NAME})\\s*:\\s*(?:Array|Dictionary)\\s*\\[([^\\]]*)\\]`,
  'gu',
);

const TYPED_COLLECTION = /(?:Array|Dictionary)\s*\[/;

export function selfTypedExports(sources: Iterable<readonly [string, string]>): SelfTypedExport[] {
  const found: SelfTypedExport[] = [];
  for (const [script, source] of sources) {
    const className = declaredClassOf(source);
    if (className === null || !source.includes('@export') || !TYPED_COLLECTION.test(source)) {
      continue;
    }
    for (const match of codeOf(source).matchAll(EXPORTED)) {
      const types = (match[2] ?? '').split(',').map((type) => type.trim());
      if (types.includes(className)) {
        found.push({ script, className, property: match[1] ?? '' });
      }
    }
  }
  return found.toSorted((a, b) => (a.script < b.script ? -1 : a.script > b.script ? 1 : 0));
}

export function projectSelfTypedExports(projectPath: string): SelfTypedExport[] {
  const sources: [string, string][] = [];
  eachScript(projectPath, (script, source) => {
    sources.push([script, source]);
  });
  return selfTypedExports(sources);
}

export function selfTypedSentence(found: readonly SelfTypedExport[]): string | undefined {
  if (found.length === 0) {
    return undefined;
  }
  const listed = found.map((one) => `${one.script} (${one.className}.${one.property})`);
  const named = listed.length === 1 ? listed[0] : `${listed.slice(0, -1).join(', ')} and ${listed.at(-1)}`;
  const one = found.length === 1;
  return (
    `Godot never frees a script exporting an array or dictionary typed with its own class once a run ` +
    `has loaded it, and reports it as leaked at exit: ${named} ${one ? 'does' : 'do'}, so a run loading ` +
    `${one ? 'it' : 'one'} ends with this report whatever else it frees. Typed with a class it extends ` +
    `instead, as Array[Resource], ${one ? 'it is' : 'each is'} freed.`
  );
}
