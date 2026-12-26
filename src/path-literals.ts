import { posix } from 'node:path';
import type { Script } from './class-graph.js';
import type { ProjectText } from './project-scan.js';
import { resolvedPath } from './resource-paths.js';
import { SCENE_OR_RESOURCE } from './scene-text.js';

type Spelling = 'gdscript' | 'raw' | 'text' | 'plain';

export interface Literal {
  readonly offset: number;
  readonly value: string;
  readonly spelling: Spelling;
  readonly quote: string;
  readonly prefix: string;
  readonly base: 'file' | 'root' | null;
}

const FROM_THE_ROOT =
  /(?:(?<![.\w])load|\bResourceLoader\s*\.\s*\w+|\bGD\s*\.\s*Load|\b(?:change_scene_to_file|ChangeSceneToFile))\s*(?:<[^()]*>)?\s*\(\s*[rR&^@]*$/;

const TEXT_IN_A_SCENE =
  /^(?:\s*(?:text|tooltip_text|placeholder_text|resource_name)\s*=\s*|\[node\b.*\s(?:name=|groups=\[(?:"[^"]*",\s*)*))$/;

const SEMICOLON_COMMENTS = /\/(?:project\.godot|override\.cfg)$|\.(?:tscn|escn|tres|cfg|gdextension)$/i;

function relativeBase(file: ProjectText, offset: number): Literal['base'] {
  const quoteAt = offset - 1;
  const before = file.text.slice(file.text.lastIndexOf('\n', quoteAt - 1) + 1, quoteAt);
  if (/\.import$/i.test(file.path) || (SEMICOLON_COMMENTS.test(file.path) && /^\s*;/.test(before))) {
    return null;
  }
  if (SCENE_OR_RESOURCE.test(file.path) && TEXT_IN_A_SCENE.test(before)) {
    return null;
  }
  return FROM_THE_ROOT.test(file.text.slice(Math.max(0, quoteAt - 200), quoteAt)) ? 'root' : 'file';
}

const PLAIN_STRING = /"((?:[^"\\\n]|\\.)*)"/g;

function gdscriptSpelling(prefix: string): Spelling {
  return prefix.includes('r') ? 'raw' : 'gdscript';
}

export function literalsOf(file: ProjectText, script: Script | undefined): Literal[] {
  const found: Literal[] = [];
  if (script !== undefined) {
    for (const region of script.regions) {
      if (region.kind !== 'string') {
        continue;
      }
      const literal = file.text.slice(region.start, region.end);
      const quote = /["']/.exec(literal);
      if (
        quote === null ||
        literal.startsWith('"""', quote.index) ||
        literal.startsWith("'''", quote.index)
      ) {
        continue;
      }
      const offset = region.start + quote.index + 1;
      found.push({
        offset,
        value: literal.slice(quote.index + 1, -1),
        spelling: gdscriptSpelling(literal.slice(0, quote.index)),
        quote: quote[0],
        prefix: literal.slice(0, quote.index),
        base: relativeBase(file, offset),
      });
    }
    return found;
  }
  const spelling = SEMICOLON_COMMENTS.test(file.path) ? 'text' : 'plain';
  for (const match of file.text.matchAll(PLAIN_STRING)) {
    found.push({
      offset: match.index + 1,
      value: match[1] ?? '',
      spelling,
      quote: '"',
      prefix: '',
      base: relativeBase(file, match.index + 1),
    });
  }
  return found;
}

const GDSCRIPT_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['a', '\u0007'],
  ['b', '\b'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
  ['v', '\v'],
  ["'", "'"],
  ['"', '"'],
  ['\\', '\\'],
  ['\n', ''],
]);

const TEXT_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['b', '\b'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
]);

const ESCAPE = /\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{6})|([\s\S]))/g;

const CONTROL_CHARACTER = /\p{Cc}/u;

export type Span = readonly [start: number, end: number];

interface Decoded {
  readonly text: string;
  readonly spans: readonly Span[];
}

function escapedChars(
  [, short, long, other]: readonly (string | undefined)[],
  escapes: ReadonlyMap<string, string>,
  spelling: Spelling,
): string | null {
  const hex = short ?? long;
  if (hex !== undefined) {
    const point = Number.parseInt(hex, 16);
    return point > 0x10ffff ? null : String.fromCodePoint(point);
  }
  const char = other ?? '';
  const known = escapes.get(char);
  return /[uU]/.test(char) || (known === undefined && spelling !== 'text') ? null : (known ?? char);
}

function decodedValue(value: string, spelling: Spelling): Decoded | null {
  const spans: Span[] = [];
  let text = '';
  const copy = (from: number, to: number): void => {
    text += value.slice(from, to);
    for (let at = from; at < to; at += 1) {
      spans.push([at, at + 1]);
    }
  };
  if (spelling === 'raw' || spelling === 'plain') {
    copy(0, value.length);
    return { text, spans };
  }
  const escapes = spelling === 'gdscript' ? GDSCRIPT_ESCAPES : TEXT_ESCAPES;
  let done = 0;
  for (const match of value.matchAll(ESCAPE)) {
    const chars = escapedChars(match, escapes, spelling);
    if (chars === null) {
      return null;
    }
    copy(done, match.index);
    done = match.index + match[0].length;
    text += chars;
    for (let unit = 0; unit < chars.length; unit += 1) {
      spans.push([match.index, done]);
    }
  }
  copy(done, value.length);
  return { text, spans };
}

export interface Reading {
  readonly autoload: string;
  readonly text: string;
  readonly spans: readonly Span[];
  readonly read: string;
}

export function readingOf(literal: Literal): Reading | null {
  const autoload = literal.value.startsWith('*') ? '*' : '';
  const decoded = decodedValue(literal.value.slice(autoload.length), literal.spelling);
  if (decoded === null || CONTROL_CHARACTER.test(decoded.text)) {
    return null;
  }
  const { text, spans } = decoded;
  return { autoload, text, spans, read: literal.spelling === 'plain' ? text : text.replaceAll('\\', '/') };
}

function readWithAnEscape(written: string): boolean {
  return written.replaceAll('\\\\', '').includes('\\');
}

function targetOf(literal: Literal, from: string, projectPath: string | undefined): string | null {
  const read = readingOf(literal)?.read;
  if (read === undefined || read === '') {
    return null;
  }
  if (read.startsWith('res://')) {
    return resolvedPath(read, from);
  }
  if (read.startsWith('uid://')) {
    return null;
  }
  const disk = diskPlace(read, projectPath);
  if (disk !== null) {
    return disk.target;
  }
  const plain = literal.spelling === 'plain';
  if (literal.base === null || (plain && readWithAnEscape(read))) {
    return null;
  }
  const target = resolvedPath(read, literal.base === 'root' ? 'res://_' : from);
  return target.startsWith('res://..') ? null : target;
}

interface DiskPlace {
  readonly target: string | null;
  readonly root: number;
}

const ABSOLUTE_PATH = /^\/|:\//;

export function diskPlace(read: string, projectPath: string | undefined): DiskPlace | null {
  if (!ABSOLUTE_PATH.test(read)) {
    return null;
  }
  const outside = { target: null, root: 0 };
  if (projectPath === undefined) {
    return outside;
  }
  const folder = projectPath.replaceAll('\\', '/').replace(/\/+$/, '');
  const head = read.slice(0, folder.length);
  const same = process.platform === 'win32' ? head.toLowerCase() === folder.toLowerCase() : head === folder;
  const inside = same ? /^\/+([^/].*)$/s.exec(read.slice(folder.length)) : null;
  const body = inside?.[1];
  return body === undefined
    ? outside
    : { target: `res://${posix.normalize(body)}`, root: read.length - body.length };
}

export function literalTargets(
  texts: readonly ProjectText[],
  scripts: ReadonlyMap<string, Script>,
  projectPath?: string,
): Set<string> {
  const targets = new Set<string>();
  for (const file of texts) {
    for (const literal of literalsOf(file, scripts.get(file.path))) {
      const target = targetOf(literal, file.path, projectPath);
      if (target !== null) {
        targets.add(target);
      }
    }
  }
  return targets;
}
