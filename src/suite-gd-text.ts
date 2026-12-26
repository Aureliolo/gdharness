import { posix } from 'node:path';
import { regionsOf } from './gdscript-regions.js';

export const STRING_ARGUMENT = /^(?:"([^"]*)"|'([^']*)')$/;

export const CONSTANT_ARGUMENT = /^[A-Za-z_]\w*$/;

export function bodyAround(text: string, declared: RegExpExecArray, at: number): string {
  const after = new RegExp(`\\n[ \\t]{0,${String(declared[1]?.length ?? 0)}}(?=\\S)`, 'g');
  after.lastIndex = at;
  return text.slice(declared.index, after.exec(text)?.index ?? text.length);
}

export function calledIn(argument: string): string | null {
  const called = /^([A-Za-z_]\w*)\(/.exec(argument);
  if (called === null) {
    return null;
  }
  let depth = 1;
  for (let index = called[0].length; index < argument.length; index += 1) {
    const character = argument[index] ?? '';
    if (character === '"' || character === "'") {
      index = stringEnd(argument, index);
    } else {
      depth = depthAfter(character, depth);
    }
    if (depth === 0) {
      return index === argument.length - 1 ? (called[1] ?? null) : null;
    }
  }
  return null;
}

export function setAgain(name: string, body: string): boolean {
  return new RegExp(`(?<!\\bvar[ \\t]+)(?<![\\w.])${name}[ \\t]*(?:[-+*/%&|^]|<<|>>)?=(?!=)`).test(body);
}

export function loopsOver(name: string, body: string): RegExpExecArray[] {
  return [
    ...body.matchAll(
      new RegExp(`^([ \\t]*)for[ \\t]+${name}\\b[^\\n]*?[ \\t]in[ \\t]+([^\\n]+?)[ \\t]*:[ \\t]*$`, 'gm'),
    ),
  ];
}

export function insideLoop(loop: RegExpExecArray, body: string, at: number): boolean {
  const start = loop.index + loop[0].length;
  return (
    at > start &&
    !new RegExp(`\\n[ \\t]{0,${String(loop[1]?.length ?? 0)}}\\S`).test(body.slice(start, at + 1))
  );
}

export function addedTo(made: string, called: string): { argument: string; at: number }[] | null {
  const returned = new Set(
    [...made.matchAll(/\breturn\b[ \t]*([^\n]*)/g)].map((found) => found[1]?.trim() ?? ''),
  );
  const [list = ''] = returned;
  if (returned.size !== 1 || !CONSTANT_ARGUMENT.test(list)) {
    return null;
  }
  const uses = [...made.matchAll(new RegExp(`(?<![\\w.])${list}\\b`, 'g'))].map((found) => ({
    before: made.slice(0, found.index),
    after: made.slice(found.index + list.length),
    end: found.index + list.length,
  }));
  const [declaring, ...others] = uses.filter(({ before }) => !/\breturn[ \t]+$/.test(before));
  if (
    declaring === undefined ||
    !/\bvar[ \t]+$/.test(declaring.before) ||
    !EMPTY_LIST.test(declaring.after)
  ) {
    return null;
  }
  const added: { argument: string; at: number }[] = [];
  for (const { after, end } of others) {
    const adding = /^\.(append|push_back|append_array)\(/.exec(after);
    if (adding === null) {
      return null;
    }
    const at = end + adding[0].length;
    const [argument = ''] = argumentsAt(made, at);
    if (adding[1] !== 'append_array') {
      added.push({ argument, at });
    } else if (!argument.startsWith(`${called}(`)) {
      return null;
    }
  }
  return added;
}

const EMPTY_LIST =
  /^[ \t]*(?::[ \t]*(?:PackedStringArray|Array(?:\[\w+\])?)[ \t]*)?:?=[ \t]*(?:\[\]|PackedStringArray\(\))[ \t]*(?:\n|$)/;

export function receiverBefore(code: string, at: number): string | null {
  let index = at - 1;
  while (code[index] === ' ' || code[index] === '\t') {
    index -= 1;
  }
  if (code[index] !== '.') {
    return null;
  }
  const end = index;
  index -= 1;
  while (index >= 0 && /\w/.test(code[index] ?? '')) {
    index -= 1;
  }
  const name = code.slice(index + 1, end);
  return /^[A-Za-z_]\w*$/.test(name) && code[index] !== '.' ? name : '';
}

export const CALLED = '()';

function openingOf(code: string, closing: number): number {
  let depth = 0;
  for (let index = closing; index >= 0; index -= 1) {
    if (code[index] === ')') {
      depth += 1;
    } else if (code[index] === '(') {
      depth -= 1;
    }
    if (depth === 0) {
      return index;
    }
  }
  return -1;
}

export function chainBefore(code: string, at: number): string[] | null {
  let index = at - 1;
  while (code[index] === ' ' || code[index] === '\t') {
    index -= 1;
  }
  const chain: string[] = [];
  while (code[index] === '.') {
    const called = code[index - 1] === ')';
    const end = called ? openingOf(code, index - 1) : index;
    index = end - 1;
    while (index >= 0 && /\w/.test(code[index] ?? '')) {
      index -= 1;
    }
    const name = code.slice(index + 1, Math.max(end, 0));
    if (!/^[A-Za-z_]\w*$/.test(name)) {
      return null;
    }
    chain.unshift(called ? `${name}${CALLED}` : name);
  }
  return chain.length > 0 ? chain : null;
}

export const FUNCTION_DECLARED = /^([ \t]*)(?:static[ \t]+)?func[ \t]+(\w+)[ \t]*\(/gm;

export function argumentsAt(text: string, at: number): string[] {
  const found: string[] = [];
  let depth = 0;
  let start = at;
  for (let index = at; index < text.length; index += 1) {
    const character = text[index] ?? '';
    if (character === '"' || character === "'") {
      index = stringEnd(text, index);
    } else if (depthAfter(character, depth) !== depth) {
      depth = depthAfter(character, depth);
    } else if (endsArgument(character, depth)) {
      found.push(text.slice(start, index).trim());
      start = index + 1;
      if (character === ')') {
        break;
      }
    }
  }
  return found.length === 1 && found[0] === '' ? [] : found;
}

function endsArgument(character: string, depth: number): boolean {
  return character === ')' || (character === ',' && depth === 0);
}

function depthAfter(character: string, depth: number): number {
  if ('([{'.includes(character)) {
    return depth + 1;
  }
  return ')]}'.includes(character) && depth > 0 ? depth - 1 : depth;
}

function stringEnd(text: string, open: number): number {
  const quote = text[open];
  for (let index = open + 1; index < text.length; index += 1) {
    if (text[index] === '\\') {
      index += 1;
    } else if (text[index] === quote) {
      return index;
    }
  }
  return text.length;
}

export function isShadowed(name: string, body: string, head: number, isParameter: boolean): boolean {
  const lambdas = [...body.slice(head).matchAll(/\bfunc\b[ \t]*\w*[ \t]*\(/g)];
  return (
    lambdas.some((lambda) =>
      argumentsAt(body, head + lambda.index + lambda[0].length).some(
        (parameter) => /^\w+/.exec(parameter)?.[0] === name,
      ),
    ) || [...body.matchAll(new RegExp(`\\bvar[ \\t]+${name}\\b`, 'g'))].length > (isParameter ? 0 : 1)
  );
}

export function resolvedFrom(path: string, named: string): string {
  return named.startsWith('res://') ? named : `res://${posix.join(posix.dirname(path.slice(6)), named)}`;
}

export function lineAt(text: string, at: number): number {
  let line = 1;
  for (let index = text.indexOf('\n'); index !== -1 && index < at; index = text.indexOf('\n', index + 1)) {
    line += 1;
  }
  return line;
}

export function uncommented(source: string): string {
  let text = '';
  for (const region of regionsOf(source)) {
    const part = source.slice(region.start, region.end);
    text += region.kind === 'comment' || region.kind === 'doc' ? part.replace(/[^\n]/g, ' ') : part;
  }
  return text;
}

export function constantsDeclared(text: string): [string, string][] {
  return [...text.matchAll(/^\s*const\s+([A-Za-z_]\w*)\s*(?::\s*\w+\s*)?:?=\s*(.+?)\s*$/gm)].map((found) => [
    found[1] ?? '',
    found[2] ?? '',
  ]);
}

export function joinedString(
  expression: string,
  named: (name: string) => string | undefined,
): string | undefined {
  const part = /\s*(?:"([^"]*)"|'([^']*)'|([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?))\s*(\+|$)/y;
  let value = '';
  for (let found = part.exec(expression); found !== null; found = part.exec(expression)) {
    const piece = found[1] ?? found[2] ?? named(found[3] ?? '');
    if (piece === undefined) {
      return undefined;
    }
    value += piece;
    if (found[4] === '') {
      return value;
    }
  }
  return undefined;
}
