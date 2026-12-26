import { bracketDelta, enclosingFunction, FUNC_LINE, LAMBDA_HEADER } from './gdscript-functions.js';
import { KEYWORDS, NAME } from './gdscript-names.js';
import {
  escapedForPattern,
  type Occurrence,
  occurrencesOf,
  openingParenBefore,
  wordBefore,
} from './gdscript-occurrences.js';
import { codeOf, indentOf, Lines, type Region, regionsOf } from './gdscript-regions.js';
import { type ClassBody, type DeclarationKind, type ScriptShape, shapeOf } from './gdscript-shape.js';

export interface CallSite {
  readonly line: number;
  readonly within: string | null;
  readonly called?: boolean;
  readonly access?: 'read' | 'write';
}

const ASSIGNED = /^(?:\*\*|<<|>>|[-+*/%&|^])?=(?!=)/;

function parametersOf(text: string, from: number): string[] {
  const open = text.indexOf('(', from);
  if (open === -1) {
    return [];
  }
  const names: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let at = open; at < text.length; at += 1) {
    const here = text[at];
    depth += bracketDelta(here);
    if ((here === ',' && depth === 1) || depth === 0) {
      const named = new RegExp(`^\\s*(${NAME})`, 'u').exec(text.slice(start, at));
      if (named?.[1] !== undefined) {
        names.push(named[1]);
      }
      start = at + 1;
      if (depth === 0) {
        break;
      }
    }
  }
  return names;
}

const DOTTED = `${NAME}(?:\\.${NAME})*`;

export function declaredClass(text: string, name: string): string | null {
  const word = `(?<![\\p{L}\\p{N}_.])${escapedForPattern(name)}`;
  return (
    new RegExp(`${word}\\s*:\\s*(${DOTTED})`, 'u').exec(text)?.[1] ??
    new RegExp(`${word}\\s*:=\\s*(${DOTTED})\\.new\\s*\\([^()]*\\)\\s*$`, 'u').exec(text)?.[1] ??
    null
  );
}

function localAt(lines: readonly string[], index: number, name: string): { type: string | null } | null {
  const word = escapedForPattern(name);
  const declares = new RegExp(`(?<![\\p{L}\\p{N}_.])(?:var|const)\\s+${word}(?![\\p{L}\\p{N}_])`, 'u');
  const iterates = new RegExp(`^\\s*for\\s+${word}(?![\\p{L}\\p{N}_])`, 'u');
  const local = (text: string): { type: string | null } => ({ type: declaredClass(text, name) });
  const own = lines[index] ?? '';
  const headerOnOwnLine = FUNC_LINE.exec(own) ?? LAMBDA_HEADER.exec(own);
  if (headerOnOwnLine !== null && parametersOf(own, headerOnOwnLine.index).includes(name)) {
    return local(own);
  }
  if (FUNC_LINE.test(own)) {
    return null;
  }
  let depth = indentOf(own);
  for (let at = index - 1; at >= 0; at -= 1) {
    const text = lines[at] ?? '';
    const indent = indentOf(text);
    if (text.trim() === '' || indent > depth) {
      continue;
    }
    const enclosing = indent < depth;
    depth = indent;
    const verdict = scopeVerdict(text, name, enclosing, depth === 0, { declares, iterates });
    if (verdict === 'binds') {
      return local(text);
    }
    if (verdict === 'ends') {
      return null;
    }
  }
  return null;
}

function scopeVerdict(
  text: string,
  name: string,
  enclosing: boolean,
  atTop: boolean,
  patterns: { readonly declares: RegExp; readonly iterates: RegExp },
): 'binds' | 'ends' | 'passes' {
  const named = FUNC_LINE.exec(text);
  if (named !== null) {
    return enclosing && parametersOf(text, named.index).includes(name) ? 'binds' : 'ends';
  }
  const lambda = LAMBDA_HEADER.exec(text);
  const bindsAsHeader =
    enclosing &&
    ((lambda !== null && parametersOf(text, lambda.index).includes(name)) || patterns.iterates.test(text));
  if (bindsAsHeader) {
    return 'binds';
  }
  if (atTop) {
    return 'ends';
  }
  return patterns.declares.test(text) ? 'binds' : 'passes';
}

function skippedBack(code: string, from: number): number {
  let at = from;
  while (at >= 0 && /[\s\\]/.test(code[at] ?? '')) {
    at -= 1;
  }
  return at;
}

function constructedBefore(code: string, close: number): number | null {
  const open = openingParenBefore(code, close - 1);
  if (open < 0) {
    return null;
  }
  const callee = wordBefore(code, open - 1);
  const dot = skippedBack(code, callee.start - 1);
  return callee.word === 'new' && code[dot] === '.' ? skippedBack(code, dot - 1) : null;
}

function receiverPathBefore(code: string, offset: number): { names: string[]; made: boolean } | null {
  let at = skippedBack(code, offset - 1);
  if (code[at] !== '.') {
    return null;
  }
  at = skippedBack(code, at - 1);
  const made = code[at] === ')';
  if (made) {
    const before = constructedBefore(code, at);
    if (before === null) {
      return null;
    }
    at = before;
  }
  const names: string[] = [];
  for (;;) {
    const { word, start } = wordBefore(code, at);
    if (!/^[\p{L}_]/u.test(word)) {
      return null;
    }
    names.unshift(word);
    const before = skippedBack(code, start - 1);
    if (code[before] !== '.' || code[before - 1] === '.') {
      return opensReceiver(code[before], word) ? { names, made } : null;
    }
    at = skippedBack(code, before - 1);
  }
}

function opensReceiver(before: string | undefined, word: string): boolean {
  if (before === '$' || before === '%') {
    return false;
  }
  return !KEYWORDS.has(word) || word === 'self' || word === 'super';
}

export interface Receiver {
  readonly start: 'self' | 'name';
  readonly names: readonly string[];
  readonly made: boolean;
}

const MEMBER_KINDS: ReadonlySet<DeclarationKind> = new Set(['var', 'const', 'signal', 'enum', 'enumValue']);

function bodyHolding(body: ClassBody, offset: number): ClassBody {
  const inner = body.inner.find((one) => one.start <= offset && offset <= one.end);
  return inner === undefined ? body : bodyHolding(inner, offset);
}

export function callSitesOf(
  source: string,
  name: string,
  property = false,
  dispatch: { readonly onSelf?: SelfDispatch; readonly onReceiver?: ReceiverDispatch } = {},
  read?: { readonly regions: Region[]; readonly shape: ScriptShape; readonly lines: Lines },
): CallSite[] {
  const regions = read?.regions ?? regionsOf(source);
  const code = codeOf(source, regions);
  const codeLines = code.split('\n');
  const lines = read?.lines ?? new Lines(source);
  const shape = read?.shape ?? shapeOf(source);
  let locals: ReadonlySet<string> | null = null;
  const scan: CallScan = {
    source,
    name,
    property,
    code,
    codeLines,
    lines,
    shape,
    accessors: property ? accessorsIn(codeLines, lines, name, shape.body) : [],
    onSelf: dispatch.onSelf ?? (() => true),
    onReceiver: dispatch.onReceiver ?? (() => true),
    readsReceivers: dispatch.onSelf !== undefined || dispatch.onReceiver !== undefined,
    locals: () => {
      locals ??= localNamesOf(code, lines, shape.body);
      return locals;
    },
  };
  return occurrencesOf(source, name, regions)
    .filter((one) => one.kind === 'code' && one.declaredAs === null)
    .filter((one) => isCallSiteKept(scan, one))
    .map((one) => callSiteAt(scan, one));
}

export type SelfDispatch = (offset: number, how: 'bare' | 'self' | 'super') => boolean;

export type ReceiverDispatch = (offset: number, receiver: Receiver) => boolean;

interface CallScan {
  readonly source: string;
  readonly name: string;
  readonly property: boolean;
  readonly code: string;
  readonly codeLines: readonly string[];
  readonly lines: Lines;
  readonly shape: ScriptShape;
  readonly accessors: readonly (readonly [number, number])[];
  readonly onSelf: SelfDispatch;
  readonly onReceiver: ReceiverDispatch;
  readonly readsReceivers: boolean;
  readonly locals: () => ReadonlySet<string>;
}

const DECLARED_IN_BODY = new RegExp(`(?<![\\p{L}\\p{N}_.])(var|const|for)\\s+(${NAME})`, 'gu');

const FUNC_WORD = /(?<![\p{L}\p{N}_.])func(?![\p{L}\p{N}_])/gu;

const SET_PARAMETER = new RegExp(`(?<![\\p{L}\\p{N}_.])set\\s*\\(\\s*(${NAME})`, 'gu');

function localNamesOf(code: string, lines: Lines, body: ClassBody): Set<string> {
  const members = new Set<string>();
  const addMembers = (one: ClassBody): void => {
    for (const declared of one.declarations) {
      if (declared.kind === 'var' || declared.kind === 'const') {
        members.add(`${lines.positionOf(declared.offset).line}:${declared.name}`);
      }
    }
    for (const nested of one.inner) {
      addMembers(nested);
    }
  };
  addMembers(body);
  const names = new Set<string>();
  for (const match of code.matchAll(DECLARED_IN_BODY)) {
    const name = match[2] ?? '';
    if (match[1] === 'for' || !members.has(`${lines.positionOf(match.index).line}:${name}`)) {
      names.add(name);
    }
  }
  for (const match of code.matchAll(FUNC_WORD)) {
    for (const name of parametersOf(code, match.index)) {
      names.add(name);
    }
  }
  for (const match of code.matchAll(SET_PARAMETER)) {
    names.add(match[1] ?? '');
  }
  return names;
}

function blockUnder(codeLines: readonly string[], declared: number): readonly [number, number] {
  const indent = (codeLines[declared] ?? '').search(/\S|$/);
  let last = declared;
  for (let index = declared + 1; index < codeLines.length; index += 1) {
    const text = codeLines[index] ?? '';
    if (text.trim() === '') {
      continue;
    }
    if (text.search(/\S/) <= indent) {
      break;
    }
    last = index;
  }
  return [declared, last];
}

function accessorsIn(
  codeLines: readonly string[],
  lines: Lines,
  name: string,
  body: ClassBody,
): (readonly [number, number])[] {
  return [
    ...body.declarations
      .filter((one) => one.kind === 'var' && one.name === name)
      .map((one) => blockUnder(codeLines, lines.positionOf(one.offset).line)),
    ...body.inner.flatMap((inner) => accessorsIn(codeLines, lines, name, inner)),
  ];
}

function isMemberUseKept(scan: CallScan, offset: number): boolean {
  const path = scan.readsReceivers ? receiverPathBefore(scan.code, offset) : null;
  if (path === null) {
    return true;
  }
  const { names, made } = path;
  const [first = '', ...rest] = names;
  if (first === 'self' || first === 'super') {
    return rest.length === 0 && !made
      ? scan.onSelf(offset, first)
      : scan.onReceiver(offset, { start: 'self', names: rest, made });
  }
  return scan.locals().has(first) || scan.onReceiver(offset, { start: 'name', names, made });
}

function isBareFunctionUse(scan: CallScan, offset: number, index: number): boolean {
  if (localAt(scan.codeLines, index, scan.name) !== null) {
    return false;
  }
  return !bodyHolding(scan.shape.body, offset).declarations.some(
    (declared) =>
      declared.name === scan.name &&
      MEMBER_KINDS.has(declared.kind) &&
      !(scan.property && declared.kind === 'var'),
  );
}

function isCallSiteKept(scan: CallScan, one: Occurrence): boolean {
  const index = scan.lines.positionOf(one.offset).line;
  if (!one.afterDot && scan.accessors.some(([declared, last]) => index > declared && index <= last)) {
    return false;
  }
  if (!one.afterDot) {
    return isBareFunctionUse(scan, one.offset, index) && scan.onSelf(one.offset, 'bare');
  }
  return isMemberUseKept(scan, one.offset);
}

function callSiteAt(scan: CallScan, one: Occurrence): CallSite {
  const line = scan.lines.positionOf(one.offset).line + 1;
  const after = scan.code.slice(one.offset + scan.name.length).trimStart();
  const within = enclosingFunction(scan.source, line, scan.code);
  return scan.property
    ? { line, within, access: ASSIGNED.test(after) ? 'write' : 'read' }
    : { line, within, called: after.startsWith('(') };
}
