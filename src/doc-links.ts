import type { DeclarationKind } from './gdscript-source.js';

const DOC_LINK_KINDS = new Set([
  'method',
  'member',
  'signal',
  'constant',
  'enum',
  'annotation',
  'theme_item',
]);

interface DocLink {
  readonly kind: string | null;
  readonly parts: readonly string[];
  readonly index: number;
}

function docContentAt(text: string, lineStart: number): number | null {
  let at = lineStart;
  while (text[at] === ' ' || text[at] === '\t') {
    at += 1;
  }
  return text.startsWith('##', at) ? at + 2 : null;
}

function withoutReturn(text: string, end: number): number {
  return text[end - 1] === '\r' ? end - 1 : end;
}

function docBlockAt(text: string, offset: number): { joined: string; from: number[] } | null {
  const lineStartOf = (at: number): number => text.lastIndexOf('\n', at - 1) + 1;
  const contentOf = (lineStart: number): number | null => docContentAt(text, lineStart);
  let top = lineStartOf(offset);
  if (contentOf(top) === null) {
    return null;
  }
  while (top > 0 && contentOf(lineStartOf(top - 1)) !== null) {
    top = lineStartOf(top - 1);
  }
  let joined = '';
  const from: number[] = [];
  for (let line = top; ; ) {
    const content = contentOf(line);
    if (content === null) {
      break;
    }
    const nextBreak = text.indexOf('\n', line);
    const end = withoutReturn(text, nextBreak < 0 ? text.length : nextBreak);
    if (joined.length > 0) {
      joined += ' ';
      from.push(-1);
    }
    joined += text.slice(content, end);
    for (let at = content; at < end; at += 1) {
      from.push(at);
    }
    if (nextBreak < 0) {
      break;
    }
    line = nextBreak + 1;
  }
  return { joined, from };
}

export function docLinkAt(text: string, offset: number): DocLink | null {
  const block = docBlockAt(text, offset);
  const at = block?.from.indexOf(offset) ?? -1;
  if (block === null || at < 0) {
    return null;
  }
  const { joined } = block;
  const open = joined.lastIndexOf('[', at);
  const close = joined.indexOf(']', at);
  if (open < 0 || close < 0) {
    return null;
  }
  const inside = joined.slice(open + 1, close);
  if (inside.includes('[') || inside.includes(']')) {
    return null;
  }
  const match = /^\s*(?:([a-z_]+)\s+)?([\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)*)\s*$/u.exec(
    inside,
  );
  if (match === null || (match[1] !== undefined && !DOC_LINK_KINDS.has(match[1]))) {
    return null;
  }
  const path = match[2] ?? '';
  const parts = path.split('.');
  let partAt = open + 1 + inside.trimEnd().length - path.length;
  for (const [index, part] of parts.entries()) {
    if (partAt === at) {
      return { kind: match[1] ?? null, parts, index };
    }
    partAt += part.length + 1;
  }
  return null;
}

export const DOC_KIND: Readonly<Record<DeclarationKind, string | null>> = {
  func: 'method',
  var: 'member',
  signal: 'signal',
  const: 'constant',
  enumValue: 'constant',
  enum: 'enum',
  class: null,
};
