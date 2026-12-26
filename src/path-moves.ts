import type { Script } from './class-graph.js';
import { Lines } from './gdscript-regions.js';
import { diskPlace, type Literal, literalsOf, type Reading, readingOf, type Span } from './path-literals.js';
import type { ProjectText } from './project-scan.js';
import type { Edit, Mention, MentionKind, Plan } from './rename-plan.js';
import { relativeTo, resolvedPath } from './resource-paths.js';
import { sceneOrText } from './scene-text.js';

interface MoveArguments {
  readonly projectPath: string;
  readonly texts: readonly ProjectText[];
  readonly scripts: ReadonlyMap<string, Script>;
  readonly moves: ReadonlyMap<string, string>;
  readonly named: readonly string[];
  readonly exists: (path: string) => boolean;
}

export function planMove(args: MoveArguments, plan: Plan): Plan {
  const { texts, scripts, moves, named, exists, projectPath } = args;
  const edits = [...plan.edits];
  const mentions = [...plan.mentions];
  const editedAt = new Set(edits.map((one) => `${one.file}:${one.offset}`));
  const add = (file: string, offset: number, length: number, replacement: string): void => {
    if (!editedAt.has(`${file}:${offset}`)) {
      editedAt.add(`${file}:${offset}`);
      edits.push({ file, offset, length, replacement, kind: 'path' });
    }
  };
  for (const file of texts) {
    const script = scripts.get(file.path);
    const goesTo = moves.get(file.path);
    for (const literal of literalsOf(file, script)) {
      const moved = movedLiteral(literal, { from: file.path, goesTo, moves, exists, projectPath });
      if (moved !== null) {
        add(file.path, moved.offset, moved.length, moved.replacement);
      }
    }
    mentionNamedPaths(file, script, named, edits, mentions);
  }
  return {
    edits: edits.toSorted((a, b) => a.file.localeCompare(b.file) || a.offset - b.offset),
    mentions: mentions.toSorted((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
  };
}

function mentionNamedPaths(
  file: ProjectText,
  script: Script | undefined,
  named: readonly string[],
  edits: readonly Edit[],
  mentions: Mention[],
): void {
  const lines = script?.lines ?? new Lines(file.text);
  for (const path of named) {
    for (const { pattern, why } of namedSpellings(path)) {
      for (const match of file.text.matchAll(pattern)) {
        const offset = match.index;
        if (isEdited(edits, file.path, offset)) {
          continue;
        }
        mentions.push({
          file: file.path,
          line: lines.positionOf(offset).line + 1,
          kind: mentionKindAt(script, file.path, offset),
          text: lines.lineAt(offset).trim(),
          why,
        });
      }
    }
  }
}

interface MoveContext {
  readonly from: string;
  readonly goesTo: string | undefined;
  readonly moves: ReadonlyMap<string, string>;
  readonly exists: (path: string) => boolean;
  readonly projectPath: string;
}

interface MovedPlace {
  readonly path: string;
  readonly root: number;
}

function movedPlace(read: string, base: Literal['base'], context: MoveContext): MovedPlace | null {
  const { from, goesTo, moves, exists, projectPath } = context;
  if (read.startsWith('res://')) {
    const path = movedPath(read, base, from, goesTo, moves, exists);
    return path === null ? null : { path, root: 'res://'.length };
  }
  const disk = diskPlace(read, projectPath);
  if (disk !== null) {
    const path = disk.target === null ? undefined : moves.get(disk.target);
    return path === undefined ? null : { path, root: disk.root };
  }
  const path = movedPath(read, base, from, goesTo, moves, exists);
  return path === null ? null : { path, root: 0 };
}

function movedLiteral(literal: Literal, context: MoveContext): TextChange | null {
  const reading = readingOf(literal);
  if (reading === null || reading.read === '' || reading.read.startsWith('uid://')) {
    return null;
  }
  const moved = movedPlace(reading.read, literal.base, context);
  if (moved === null || moved.path === reading.read) {
    return null;
  }
  return spelledAs(moved, reading, literal);
}

interface Segment {
  readonly name: string;
  readonly separator: string;
  readonly start: number;
}

function segmentsOf(text: string, plain: boolean): Segment[] {
  const pattern = plain ? /([^/]*)(\/*)/g : /([^\\/]*)([\\/]*)/g;
  return [...text.matchAll(pattern)]
    .filter((one) => one[0] !== '')
    .map((one) => ({ name: one[1] ?? '', separator: one[2] ?? '', start: one.index }));
}

function mostUsed(runs: readonly string[]): string | null {
  const counts = new Map<string, number>();
  for (const run of runs.filter((one) => one !== '')) {
    counts.set(run, (counts.get(run) ?? 0) + 1);
  }
  let best: string | null = null;
  for (const [run, count] of counts) {
    if (best === null || count > (counts.get(best) ?? 0)) {
      best = run;
    }
  }
  return best;
}

interface Splice {
  readonly start: number;
  readonly end: number;
  readonly middle: string;
}

function sharedParts(own: readonly Segment[], names: readonly string[]): { head: number; tail: number } {
  const room = Math.min(own.length, names.length);
  let head = 0;
  while (head < room - 1 && own[head]?.name === names[head]) {
    head += 1;
  }
  let tail = 0;
  while (
    own.at(-1)?.separator === '' &&
    tail < room - head &&
    own.at(-1 - tail)?.name === names.at(-1 - tail)
  ) {
    tail += 1;
  }
  return { head, tail };
}

function splice(body: string, root: number, original: Reading, plain: boolean): Splice {
  const own = segmentsOf(original.text.slice(root), plain);
  const names = body.split('/');
  const { head, tail } = sharedParts(own, names);
  const changed = own.slice(head, own.length - tail);
  const separator =
    mostUsed(changed.map((one) => one.separator)) ?? mostUsed(own.map((one) => one.separator)) ?? '/';
  const fresh = names.slice(head, names.length - tail);
  const middle = fresh
    .map((name, at) => (at < fresh.length - 1 || tail > 0 ? name + separator : name))
    .join('');
  const from = root + (own[head]?.start ?? 0);
  const to = tail > 0 ? root + (own.at(-tail)?.start ?? 0) : original.text.length;
  const at = (index: number): Span => original.spans[index] ?? [original.text.length, original.text.length];
  const start = from === to ? (from === 0 ? 0 : at(from - 1)[1]) : at(from)[0];
  return { start, end: from === to ? start : at(to - 1)[1], middle };
}

interface TextChange {
  readonly offset: number;
  readonly length: number;
  readonly replacement: string;
}

function escapedIn(text: string, quote: string): string {
  return text.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`);
}

function spelledAs(moved: MovedPlace, original: Reading, literal: Literal): TextChange {
  const body = moved.path.startsWith('res://') ? moved.path.slice('res://'.length) : moved.path;
  const plain = literal.spelling === 'plain';
  const { autoload } = original;
  const value = literal.value.slice(autoload.length);
  const { start, end, middle } = splice(body, moved.root, original, plain);
  const inPlace = (inner: string): TextChange => ({
    offset: literal.offset + autoload.length,
    length: value.length,
    replacement: value.slice(0, start) + inner + value.slice(end),
  });
  if (plain || (literal.spelling === 'raw' && !middle.includes(literal.quote))) {
    return inPlace(middle);
  }
  if (literal.spelling !== 'raw') {
    return inPlace(escapedIn(middle, literal.quote));
  }
  const whole = value.slice(0, start) + middle + value.slice(end);
  const other = literal.quote === '"' ? "'" : '"';
  const switched = !whole.includes(other);
  const quote = switched ? other : literal.quote;
  return {
    offset: literal.offset - 1 - literal.prefix.length,
    length: literal.prefix.length + 1 + autoload.length + value.length + 1,
    replacement:
      (switched ? literal.prefix : literal.prefix.replaceAll('r', '')) +
      quote +
      autoload +
      (switched ? whole : escapedIn(whole, quote)) +
      quote,
  };
}

function movedPath(
  read: string,
  base: Literal['base'],
  from: string,
  goesTo: string | undefined,
  moves: ReadonlyMap<string, string>,
  exists: (path: string) => boolean,
): string | null {
  const isAbsolute = read.startsWith('res://');
  if (!isAbsolute && base === null) {
    return null;
  }
  const fromRoot = base === 'root' && !isAbsolute;
  const target = resolvedPath(read, fromRoot ? 'res://_' : from);
  const targetGoesTo = moves.get(target);
  if (targetGoesTo !== undefined) {
    if (fromRoot) {
      return targetGoesTo.slice('res://'.length);
    }
    return isAbsolute ? targetGoesTo : relativeTo(targetGoesTo, goesTo ?? from);
  }
  if (goesTo !== undefined && !isAbsolute && !fromRoot && /\.[a-z0-9]+$/i.test(read) && exists(target)) {
    return relativeTo(target, goesTo);
  }
  return null;
}

function escapedForPattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

function namedSpellings(path: string): { pattern: RegExp; why: string }[] {
  const after = String.raw`(?![\w-]|\.\w)`;
  const spellings = [
    {
      pattern: new RegExp(`${escapedForPattern(path)}${after}`, 'g'),
      why: `names ${path} outside a string the engine reads as a path`,
    },
  ];
  const fromRoot = path.startsWith('res://') ? path.slice('res://'.length) : '';
  if (fromRoot !== '') {
    spellings.push({
      pattern: new RegExp(`(?<![\\w./-])${escapedForPattern(fromRoot)}${after}`, 'g'),
      why: `names ${path} as ${fromRoot}, a path from the project's root without res://, which the engine does not read as one`,
    });
  }
  return spellings;
}

function isEdited(edits: readonly Edit[], file: string, offset: number): boolean {
  return edits.some((one) => one.file === file && one.offset <= offset && offset < one.offset + one.length);
}

function mentionKindAt(script: Script | undefined, file: string, offset: number): MentionKind {
  const region = script?.regions.find((one) => one.start <= offset && offset < one.end);
  return region !== undefined ? region.kind : sceneOrText(file);
}
