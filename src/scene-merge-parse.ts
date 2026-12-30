import { type BracketState, scanBrackets } from './scene-text.js';

export interface Entry {
  readonly key: string;
  readonly lead: string;
  readonly text: string;
}

export interface Block {
  readonly kind: string;
  readonly head: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly entries: readonly Entry[];
  readonly tail: string;
}

export type Format = 'scene' | 'settings';

const SCENE_KINDS = new Set(['ext_resource', 'sub_resource', 'resource', 'node', 'connection', 'editable']);

const PROPERTY = /^("(?:[^"\\]|\\.)*"|[^\s="[\]{}();][^=]*?) ?= ?(?=\S)/;

const BLANK_OR_COMMENT = /^\s*(?:;.*)?$/;

/** The lines from `at` that close every bracket and string the first one opens, or null. */
function statement(lines: readonly string[], at: number): { text: string; next: number } | null {
  const scan: BracketState = { depth: 0, inString: false };
  let text = '';
  for (let index = at; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    text += line;
    scanBrackets(line, scan);
    if (scan.depth === 0 && !scan.inString) {
      return { text, next: index + 1 };
    }
  }
  return null;
}

function valueEnd(text: string, from: number): number {
  const scan: BracketState = { depth: 0, inString: false };
  let at = from;
  while (at < text.length) {
    const character = text.charAt(at);
    if (scan.depth === 0 && !scan.inString && /\s/.test(character)) {
      break;
    }
    const taken = scan.inString && character === '\\' ? 2 : 1;
    scanBrackets(text.slice(at, at + taken), scan);
    at += taken;
  }
  return at;
}

function attributesOf(inner: string): Map<string, string> | null {
  const attributes = new Map<string, string>();
  let rest = inner.trim();
  while (rest !== '') {
    const name = /^([a-z_0-9]+)=\s*/.exec(rest);
    if (name === null) {
      return null;
    }
    const end = valueEnd(rest, name[0].length);
    attributes.set(name[1] ?? '', rest.slice(name[0].length, end));
    rest = rest.slice(end).trim();
  }
  return attributes;
}

export function headOf(text: string, format: Format): Pick<Block, 'kind' | 'head' | 'attributes'> | null {
  const trimmed = text.trimEnd();
  if (!trimmed.endsWith(']')) {
    return null;
  }
  const inner = trimmed.slice(1, -1);
  if (format === 'settings') {
    return { kind: inner, head: text, attributes: new Map() };
  }
  const kind = /^[a-z_]+/.exec(inner)?.[0] ?? '';
  const attributes = attributesOf(inner.slice(kind.length));
  return attributes === null ? null : { kind, head: text, attributes };
}

interface Open {
  kind: string;
  head: string;
  attributes: ReadonlyMap<string, string>;
  entries: Entry[];
  tail: string;
}

function startsAsExpected(blocks: readonly Block[]): boolean {
  const [preamble, first] = blocks;
  if (preamble === undefined || first === undefined || preamble.entries.length > 0) {
    return false;
  }
  const format = first.attributes.get('format');
  return (
    (first.kind === 'gd_scene' || first.kind === 'gd_resource') &&
    (format === '3' || format === '4') &&
    blocks.slice(2).every((block) => SCENE_KINDS.has(block.kind))
  );
}

/** Takes the statement that starts at `line` into the blocks, saying whether it is understood. */
function took(blocks: Open[], line: string, text: string, format: Format): boolean {
  if (line.startsWith('[')) {
    const head = headOf(text, format);
    if (head !== null) {
      blocks.push({ ...head, entries: [], tail: '' });
    }
    return head !== null;
  }
  const key = PROPERTY.exec(line)?.[1];
  const current = blocks.at(-1);
  if (key === undefined || current === undefined) {
    return false;
  }
  current.entries.push({ key, lead: current.tail, text });
  current.tail = '';
  return true;
}

/** A file as blocks whose text joins back to it, or null where any line is not understood. */
export function blocksOf(text: string, format: Format): Block[] | null {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const blocks: Open[] = [{ kind: '', head: '', attributes: new Map(), entries: [], tail: '' }];
  let at = 0;
  while (at < lines.length) {
    const line = lines[at] ?? '';
    const current = blocks.at(-1);
    if (current !== undefined && BLANK_OR_COMMENT.test(line.trimEnd())) {
      current.tail += line;
      at += 1;
      continue;
    }
    const whole = statement(lines, at);
    if (whole === null || !took(blocks, line, whole.text, format)) {
      return null;
    }
    at = whole.next;
  }
  return format === 'settings' || startsAsExpected(blocks) ? blocks : null;
}
