import { afterHeader, bracketDelta, FUNC_LINE, LAMBDA_HEADER } from './gdscript-functions.js';
import { ANNOTATIONS, NAME } from './gdscript-names.js';
import { codeOf, indentOf } from './gdscript-regions.js';

type NoStop =
  { readonly kind: 'declaration' | 'else' } | { readonly kind: 'continuation'; readonly of: number };

function continuationLines(lines: readonly string[]): Array<number | null> {
  const inside: Array<number | null> = [];
  let depth = 0;
  let lambda = false;
  let backslash = false;
  let start = 0;
  for (const [index, text] of lines.entries()) {
    const continues = backslash || (depth > 0 && (!lambda || /^\s*[)\]}]/u.test(text)));
    inside.push(continues ? start : null);
    if (!backslash && depth === 0) {
      start = index;
    }
    const scanned = scanBrackets(text, depth, lambda);
    depth = scanned.depth;
    lambda = depth > 0 && scanned.lambda;
    backslash = text.trimEnd().endsWith('\\');
  }
  return inside;
}

function lambdaStartsAt(text: string, at: number): boolean {
  return (
    text[at] === 'f' &&
    !/[\p{L}\p{N}_]/u.test(text[at - 1] ?? '') &&
    LAMBDA_HEADER.exec(text.slice(at))?.index === 0
  );
}

function scanBrackets(text: string, depth: number, lambda: boolean): { depth: number; lambda: boolean } {
  let open = depth;
  let inLambda = lambda;
  for (let at = 0; at < text.length; at += 1) {
    open = Math.max(0, open + bracketDelta(text[at]));
    if (open > 0 && lambdaStartsAt(text, at)) {
      inLambda = true;
    }
  }
  return { depth: open, lambda: inLambda };
}

function atClassLevel(lines: readonly string[], index: number): boolean {
  let indent = indentOf(lines[index] ?? '');
  for (let at = index - 1; at >= 0 && indent > 0; at -= 1) {
    const text = lines[at] ?? '';
    if (text.trim() === '' || indentOf(text) >= indent) {
      continue;
    }
    indent = indentOf(text);
    if (FUNC_LINE.test(text) || LAMBDA_HEADER.test(text) || /^[ \t]*(?:get|set)\s*[(:]/u.test(text)) {
      return false;
    }
    if (new RegExp(`^[ \\t]*class\\s+${NAME}`, 'u').test(text)) {
      return true;
    }
  }
  return indent === 0;
}

const ANNOTATIONS_ONLY = new RegExp(`^${ANNOTATIONS}@?${NAME}?(?:\\([^)]*\\))?\\s*$`, 'u');

export function neverStopsOn(source: string, line: number, code = codeOf(source)): NoStop | null {
  const lines = code.split('\n');
  const text = lines[line - 1];
  if (text === undefined || text.trim() === '') {
    return null;
  }
  const of = continuationLines(lines)[line - 1];
  if (of !== null && of !== undefined) {
    return { kind: 'continuation', of: of + 1 };
  }
  const trimmed = text.trim();
  if (trimmed.startsWith('@') && ANNOTATIONS_ONLY.test(trimmed)) {
    return { kind: 'declaration' };
  }
  const rest = trimmed.replace(new RegExp(`^${ANNOTATIONS}`, 'u'), '');
  const word = /^(?:static\s+)?([a-z_]+)/u.exec(rest)?.[1] ?? '';
  return NO_STOP_BY_WORD.get(word)?.(rest, { code, lines, index: line - 1 }) ?? null;
}

interface NoStopContext {
  readonly code: string;
  readonly lines: readonly string[];
  readonly index: number;
}

type NoStopRule = (rest: string, context: NoStopContext) => NoStop | null;

function declarationWhen(applies: boolean): NoStop | null {
  return applies ? { kind: 'declaration' } : null;
}

const classHeadingRule: NoStopRule = (_rest, { code }) => declarationWhen(!/\b_static_init\b/u.test(code));

const classRule: NoStopRule = (rest) =>
  declarationWhen(new RegExp(`^class\\s+${NAME}[^:]*:\\s*$`, 'u').test(rest));

const funcRule: NoStopRule = (rest) => {
  if (!new RegExp(`^(?:static\\s+)?func\\s+${NAME}`, 'u').test(rest)) {
    return null;
  }
  const body = afterHeader(rest, 0);
  return declarationWhen(body === -1 || rest.slice(body).trim() === '');
};

const accessorRule: NoStopRule = (rest) => declarationWhen(/^(?:get|set\s*\([^)]*\))\s*:\s*$/u.test(rest));

const elseRule: NoStopRule = (rest) => (/^else\s*:\s*$/u.test(rest) ? { kind: 'else' } : null);

const constRule: NoStopRule = (_rest, { lines, index }) => declarationWhen(atClassLevel(lines, index));

const varRule: NoStopRule = (rest, { lines, index }) =>
  declarationWhen(
    atClassLevel(lines, index) && new RegExp(`^(?:static\\s+)?var\\s+${NAME}\\s*$`, 'u').test(rest),
  );

const NO_STOP_BY_WORD: ReadonlyMap<string, NoStopRule> = new Map([
  ['signal', () => declarationWhen(true)],
  ['enum', () => declarationWhen(true)],
  ['extends', classHeadingRule],
  ['class_name', classHeadingRule],
  ['class', classRule],
  ['func', funcRule],
  ['get', accessorRule],
  ['set', accessorRule],
  ['else', elseRule],
  ['const', constRule],
  ['var', varRule],
]);
