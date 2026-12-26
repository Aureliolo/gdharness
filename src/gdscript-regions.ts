import { isIdentifierPart, isIdentifierStart } from './gdscript-names.js';

export type RegionKind = 'code' | 'string' | 'comment' | 'doc' | 'nodePath';

export interface Region {
  readonly kind: RegionKind;
  readonly start: number;
  readonly end: number;
}

function percentIsUniqueNode(source: string, at: number): boolean {
  const next = source[at + 1];
  if (!isIdentifierStart(next) && next !== '"' && next !== "'") {
    return false;
  }
  let back = at - 1;
  while (back >= 0 && (source[back] === ' ' || source[back] === '\t')) {
    back -= 1;
  }
  const before = source[back];
  if (before === undefined || before === '\n') {
    return true;
  }
  if (endsAnOperand(before)) {
    return takesAnExpression(source.slice(wordStartAt(source, back), back + 1));
  }
  return true;
}

function endsAnOperand(character: string): boolean {
  return (
    isIdentifierPart(character) ||
    character === ')' ||
    character === ']' ||
    character === '"' ||
    character === "'"
  );
}

function wordStartAt(source: string, back: number): number {
  let wordStart = back;
  while (wordStart > 0 && isIdentifierPart(source[wordStart - 1])) {
    wordStart -= 1;
  }
  return wordStart;
}

function takesAnExpression(word: string): boolean {
  return ['return', 'and', 'or', 'not', 'in', 'is', 'as', 'if', 'elif', 'else', 'while', 'await'].includes(
    word,
  );
}

function stringEnd(source: string, at: number): number {
  const quote = source[at] ?? '"';
  const fence = source.startsWith(quote.repeat(3), at) ? quote.repeat(3) : quote;
  let end = at + fence.length;
  while (end < source.length && !source.startsWith(fence, end)) {
    end += source[end] === '\\' ? 2 : 1;
  }
  return Math.min(end + fence.length, source.length);
}

function commentRegion(source: string, at: number): Region {
  const lineEnd = source.indexOf('\n', at);
  const lineStart = source.lastIndexOf('\n', at - 1) + 1;
  const alone = source.slice(lineStart, at).trim() === '';
  return {
    kind: alone && source.startsWith('##', at) ? 'doc' : 'comment',
    start: at,
    end: lineEnd === -1 ? source.length : lineEnd,
  };
}

function stringRegion(source: string, at: number): Region {
  const prefixed =
    at > 0 && ['r', '&', '^'].includes(source[at - 1] ?? '') && !isIdentifierPart(source[at - 2]);
  const start = prefixed ? at - 1 : at;
  const dollar =
    source[start - 1] === '$' || (source[start - 1] === '%' && percentIsUniqueNode(source, start - 1));
  return {
    kind: dollar ? 'nodePath' : 'string',
    start: dollar ? start - 1 : start,
    end: stringEnd(source, at),
  };
}

function isNodePathPart(character: string | undefined): boolean {
  return isIdentifierPart(character) || character === '/' || character === '%';
}

function nodePathRegion(source: string, at: number): Region | null {
  let end = at + 1;
  while (end < source.length && isNodePathPart(source[end])) {
    end += 1;
  }
  return end > at + 1 ? { kind: 'nodePath', start: at, end } : null;
}

function regionStartingAt(source: string, at: number): Region | null {
  const here = source[at];
  if (here === '#') {
    return commentRegion(source, at);
  }
  if (here === '"' || here === "'") {
    return stringRegion(source, at);
  }
  if (here === '$' || (here === '%' && percentIsUniqueNode(source, at))) {
    return nodePathRegion(source, at);
  }
  return null;
}

function identifierEnd(source: string, at: number): number {
  let end = at;
  while (end < source.length && isIdentifierPart(source[end])) {
    end += 1;
  }
  return end;
}

export function regionsOf(source: string): Region[] {
  const regions: Region[] = [];
  let codeStart = 0;
  let at = 0;
  while (at < source.length) {
    const region = regionStartingAt(source, at);
    if (region === null) {
      at = isIdentifierStart(source[at]) ? identifierEnd(source, at) : at + 1;
      continue;
    }
    if (codeStart < region.start) {
      regions.push({ kind: 'code', start: codeStart, end: region.start });
    }
    regions.push(region);
    codeStart = region.end;
    at = region.end;
  }
  if (codeStart < source.length) {
    regions.push({ kind: 'code', start: codeStart, end: source.length });
  }
  return regions;
}

export function codeOf(source: string, regions: readonly Region[] = regionsOf(source)): string {
  let code = '';
  for (const region of regions) {
    const text = source.slice(region.start, region.end);
    code += region.kind === 'code' ? text : text.replace(/[^\n]/g, ' ');
  }
  return code;
}

export interface Position {
  readonly line: number;
  readonly character: number;
}

export class Lines {
  private readonly starts: number[] = [0];
  private readonly text: string;

  constructor(text: string) {
    this.text = text;
    for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) {
      this.starts.push(at + 1);
    }
  }

  positionOf(offset: number): Position {
    let low = 0;
    let high = this.starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if ((this.starts[middle] ?? 0) <= offset) {
        low = middle;
      } else {
        high = middle - 1;
      }
    }
    return { line: low, character: offset - (this.starts[low] ?? 0) };
  }

  offsetOf(position: Position): number | null {
    const start = this.starts[position.line];
    if (start === undefined) {
      return null;
    }
    const offset = start + position.character;
    return offset > this.text.length ? null : offset;
  }

  lineAt(offset: number): string {
    const { line } = this.positionOf(offset);
    const start = this.starts[line] ?? 0;
    const end = this.starts[line + 1] ?? this.text.length + 1;
    return this.text.slice(start, end - 1).replace(/\r$/, '');
  }
}

export function indentOf(text: string): number {
  return /^[ \t]*/.exec(text)?.[0].length ?? 0;
}
