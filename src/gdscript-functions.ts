import { ANNOTATIONS, NAME } from './gdscript-names.js';
import { codeOf, indentOf } from './gdscript-regions.js';

export const FUNC_LINE = new RegExp(`^[ \\t]*${ANNOTATIONS}(?:static\\s+)?func\\s+(${NAME})\\s*\\(`, 'u');

export function enclosingFunction(source: string, line: number, code = codeOf(source)): string | null {
  const lines = code.split('\n');
  const at = lines[line - 1];
  if (at === undefined) {
    return null;
  }
  const own = FUNC_LINE.exec(at);
  if (own?.[1] !== undefined) {
    return own[1];
  }
  let indent = indentOf(at);
  for (let index = line - 2; index >= 0 && indent > 0; index -= 1) {
    const text = lines[index] ?? '';
    if (text.trim() === '' || indentOf(text) >= indent) {
      continue;
    }
    indent = indentOf(text);
    const declared = FUNC_LINE.exec(text);
    if (declared?.[1] !== undefined) {
      return declared[1];
    }
  }
  return null;
}

const SUPER_CALL = /(?<![\p{L}\p{N}_.])super\s*[.(]/u;

export const LAMBDA_HEADER = new RegExp(`(?<![\\p{L}\\p{N}_])func(?:\\s+${NAME})?\\s*\\(`, 'u');

export function afterHeader(text: string, from: number): number {
  let depth = 0;
  for (let at = text.indexOf('(', from); at !== -1 && at < text.length; at += 1) {
    if (text[at] === '(') {
      depth += 1;
    } else if (text[at] === ')') {
      depth -= 1;
      if (depth === 0) {
        const colon = text.indexOf(':', at);
        return colon === -1 ? -1 : colon + 1;
      }
    }
  }
  return -1;
}

export function bracketDelta(character: string | undefined): number {
  if (character === '(' || character === '[' || character === '{') {
    return 1;
  }
  return character === ')' || character === ']' || character === '}' ? -1 : 0;
}

export function bodyCallsSuper(code: string, line: number, lambda: boolean): boolean {
  const lines = code.split('\n');
  const first = lines[line - 1];
  if (first === undefined) {
    return false;
  }
  const inline = bodyOnHeaderLine(first, lambda);
  if (inline !== null) {
    return SUPER_CALL.test(inline);
  }
  return superInBlock(lines, line - 1, indentOf(first));
}

function superInBlock(lines: readonly string[], from: number, indent: number): boolean {
  let lambdaIndent: number | null = null;
  for (let index = from; index < lines.length; index += 1) {
    const text = lines[index] ?? '';
    if (text.trim() === '') {
      continue;
    }
    const at = indentOf(text);
    if (at < indent) {
      break;
    }
    if (lambdaIndent !== null && at > lambdaIndent) {
      continue;
    }
    lambdaIndent = null;
    const inner = LAMBDA_HEADER.exec(text);
    if (SUPER_CALL.test(text.slice(0, inner?.index))) {
      return true;
    }
    if (inner !== null && headerEndsLine(text, inner.index)) {
      lambdaIndent = at;
    }
  }
  return false;
}

function bodyOnHeaderLine(first: string, lambda: boolean): string | null {
  const header = lambda ? LAMBDA_HEADER.exec(first) : FUNC_LINE.exec(first);
  if (header === null) {
    return null;
  }
  const body = afterHeader(first, header.index);
  return body !== -1 && first.slice(body).trim() !== '' ? first.slice(body) : null;
}

function headerEndsLine(text: string, from: number): boolean {
  const body = afterHeader(text, from);
  return body !== -1 && text.slice(body).trim() === '';
}
