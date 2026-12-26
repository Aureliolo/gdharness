import { isIdentifierPart } from './gdscript-names.js';
import { codeOf, type Region, type RegionKind, regionsOf } from './gdscript-regions.js';

export interface Occurrence {
  readonly offset: number;
  readonly kind: RegionKind;
  readonly afterDot: boolean;
  readonly declaredAs: string | null;
}

const DECLARING = new Set(['var', 'const', 'func', 'signal', 'enum', 'class', 'for', 'class_name']);

export function escapedForPattern(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
}

function wholeWord(name: string, flags = 'gu'): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escapedForPattern(name)}(?![\\p{L}\\p{N}_])`, flags);
}

export function wordBefore(code: string, end: number): { word: string; start: number } {
  let last = end;
  while (last >= 0 && /\s/.test(code[last] ?? '')) {
    last -= 1;
  }
  let start = last + 1;
  while (start > 0 && isIdentifierPart(code[start - 1])) {
    start -= 1;
  }
  return { word: code.slice(start, last + 1), start };
}

function isParameterAt(code: string, back: number): boolean {
  if (code[back] !== '(' && code[back] !== ',') {
    return false;
  }
  const open = openingParenBefore(code, back);
  if (open < 0) {
    return false;
  }
  const callee = wordBefore(code, open - 1);
  return callee.word === 'func' || (callee.word !== '' && wordBefore(code, callee.start - 1).word === 'func');
}

export function openingParenBefore(code: string, back: number): number {
  let depth = 0;
  for (let open = back; open >= 0; open -= 1) {
    const at = code[open];
    if (at === ')' || at === ']' || at === '}') {
      depth += 1;
    } else if (at === '(' && depth === 0) {
      return open;
    } else if (at === '[' || at === '{') {
      if (depth === 0) {
        return -1;
      }
      depth -= 1;
    } else if (at === '(') {
      depth -= 1;
    }
  }
  return -1;
}

function codeContextOf(code: string, offset: number): Pick<Occurrence, 'afterDot' | 'declaredAs'> {
  let back = offset - 1;
  while (back >= 0 && /[\s\\]/.test(code[back] ?? '')) {
    back -= 1;
  }
  let wordStart = back + 1;
  while (wordStart > 0 && isIdentifierPart(code[wordStart - 1])) {
    wordStart -= 1;
  }
  const word = code.slice(wordStart, back + 1);
  return {
    afterDot: code[back] === '.' && code[back - 1] !== '.',
    declaredAs: DECLARING.has(word) ? word : isParameterAt(code, back) ? 'parameter' : null,
  };
}

export function occurrencesOf(
  source: string,
  name: string,
  regions: readonly Region[] = regionsOf(source),
): Occurrence[] {
  const found: Occurrence[] = [];
  let index = 0;
  let code: string | null = null;
  for (const match of source.matchAll(wholeWord(name))) {
    const offset = match.index;
    while (index < regions.length - 1 && (regions[index]?.end ?? 0) <= offset) {
      index += 1;
    }
    const kind = regions[index]?.kind ?? 'code';
    if (kind === 'code') {
      code ??= codeOf(source, regions);
      found.push({ offset, kind, ...codeContextOf(code, offset) });
    } else {
      found.push({ offset, kind, afterDot: false, declaredAs: null });
    }
  }
  return found;
}
