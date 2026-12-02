/**
 * GDScript read as text the way its tokenizer reads it: which characters are code, string, comment, doc comment or
 * node path, and what a script declares at the top of each class body. Read without an engine, since a word in a
 * comment and the same word in code look alike to a search.
 */

/** `doc` is a `##` comment alone on its line. `nodePath` is the bare `$Path/To/Node` and `%Unique` forms, whose words are node names. */
export type RegionKind = 'code' | 'string' | 'comment' | 'doc' | 'nodePath';

export interface Region {
  readonly kind: RegionKind;
  readonly start: number;
  readonly end: number;
}

const IDENTIFIER_START = /[\p{L}_]/u;
const IDENTIFIER_PART = /[\p{L}\p{N}_]/u;

function isIdentifierStart(character: string | undefined): boolean {
  return character !== undefined && IDENTIFIER_START.test(character);
}

function isIdentifierPart(character: string | undefined): boolean {
  return character !== undefined && IDENTIFIER_PART.test(character);
}

/** The parser decides by position: before an operand `%` is the shorthand, after one the operator, so `a % Told.LOUD` is arithmetic. */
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
    // An operand ends here, unless the word is a keyword that takes an expression after it.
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
    // A single-quoted string may span lines, as GDScript reads it, so a line break does not end it.
    // Raw strings keep the backslash but still do not end at an escaped quote, so both skip two.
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
  // A prefix belongs to the literal: r for raw, & for a StringName, ^ for a NodePath.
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
      // A whole identifier is skipped at once, so a quote or `#` is never read from inside a word.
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

/** Blanked to spaces with line breaks kept, so every offset and line lines up with the original. */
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

export interface Occurrence {
  readonly offset: number;
  readonly kind: RegionKind;
  /** In code, straight after a `.`: a member of something, never a global name. */
  readonly afterDot: boolean;
  readonly declaredAs: string | null;
}

const DECLARING = new Set(['var', 'const', 'func', 'signal', 'enum', 'class', 'for', 'class_name']);

function escapedForPattern(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
}

function wholeWord(name: string, flags = 'gu'): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escapedForPattern(name)}(?![\\p{L}\\p{N}_])`, flags);
}

function wordBefore(code: string, end: number): { word: string; start: number } {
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

/** In `func h(Foe: int)` or a lambda's `func(Foe)`, a name after the `(` or `,` of a parameter list opens a parameter. */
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

function openingParenBefore(code: string, back: number): number {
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
  // What comes before a name is read off the code alone, comments and strings blanked: read off
  // the text, a full stop ending a comment line makes a class used at the start of the next line
  // read as a member after a dot.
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

export type DeclarationKind = 'func' | 'var' | 'const' | 'signal' | 'enum' | 'class' | 'enumValue';

interface Declaration {
  readonly name: string;
  readonly kind: DeclarationKind;
  readonly offset: number;
  readonly isStatic: boolean;
}

export interface ClassBody {
  readonly name: string | null;
  readonly extendsAs: string | null;
  readonly declarations: Declaration[];
  readonly inner: ClassBody[];
  readonly start: number;
  readonly end: number;
}

export interface ScriptShape {
  readonly className: { readonly name: string; readonly offset: number } | null;
  readonly body: ClassBody;
}

const NAME = '[\\p{L}_][\\p{L}\\p{N}_]*';
const ANNOTATIONS = '(?:@[\\p{L}_][\\p{L}\\p{N}_]*(?:\\([^)]*\\))?\\s+)*';
const DECLARATION_KEYWORDS = [
  'func',
  'var',
  'const',
  'signal',
  'enum',
  'class',
] as const satisfies readonly DeclarationKind[];
const DECLARATION_LINE = new RegExp(
  `^(${ANNOTATIONS})(static\\s+)?(${DECLARATION_KEYWORDS.join('|')})\\s+(${NAME})`,
  'u',
);
const CLASS_NAME_LINE = new RegExp(`^${ANNOTATIONS}class_name\\s+(${NAME})`, 'u');
const EXTENDS_LINE = new RegExp(`^${ANNOTATIONS}(?:class_name\\s+${NAME}\\s+)?extends\\s`, 'u');
const EXTENDS_CLAUSE = /\bextends(?=\s)/u;

function extendsTarget(source: string, code: string, after: number): string | null {
  // Skipped in the original text, since in the code a quoted path is blanked to the same spaces.
  let from = after;
  while (source[from] === ' ' || source[from] === '\t') {
    from += 1;
  }
  const quote = source[from];
  if (quote === '"' || quote === "'") {
    const end = source.indexOf(quote, from + 1);
    return end === -1 ? null : source.slice(from, end + 1);
  }
  const dotted = new RegExp(`^${NAME}(?:\\.${NAME})*`, 'u').exec(code.slice(from));
  return dotted?.[0] ?? null;
}

interface SourceLine {
  readonly start: number;
  readonly text: string;
  readonly indent: number;
  readonly continued: boolean;
}

interface ShapeReader {
  readonly source: string;
  readonly code: string;
  readonly lines: readonly SourceLine[];
  className: ScriptShape['className'];
}

interface BodyState {
  readonly declarations: Declaration[];
  readonly inner: ClassBody[];
  openEnum: { from: number; text: string } | null;
  index: number;
  extendsAs: string | null;
}

interface MemberLine {
  readonly line: SourceLine;
  readonly text: string;
  readonly at: number;
}

function settleEnum(
  open: { from: number; text: string },
  declarations: Declaration[],
): BodyState['openEnum'] {
  if (!open.text.includes('}')) {
    return open;
  }
  collectEnumValues(open.text, open.from, declarations);
  return null;
}

function continueEnum(
  open: { from: number; text: string },
  lineText: string,
  declarations: Declaration[],
): BodyState['openEnum'] {
  open.text += `\n${lineText}`;
  return settleEnum(open, declarations);
}

function startEnum(member: MemberLine, brace: number, declarations: Declaration[]): BodyState['openEnum'] {
  return settleEnum({ from: member.at + brace, text: member.text.slice(brace) }, declarations);
}

/** The first extends clause wins, and the class_name of the last line naming one. */
function readHeaderLine(reader: ShapeReader, member: MemberLine, extendsAs: string | null): string | null {
  const { text, at } = member;
  const named = CLASS_NAME_LINE.exec(text);
  if (named?.[1] !== undefined) {
    reader.className = { name: named[1], offset: at + named[0].length - named[1].length };
  }
  if (extendsAs !== null || !(EXTENDS_LINE.test(text) || named !== null)) {
    return extendsAs;
  }
  return extendsOn(reader, member);
}

function extendsOn(reader: ShapeReader, member: MemberLine): string | null {
  const clause = EXTENDS_CLAUSE.exec(member.text);
  return clause === null
    ? null
    : extendsTarget(reader.source, reader.code, member.at + clause.index + clause[0].length);
}

function readInnerClass(
  reader: ShapeReader,
  state: BodyState,
  member: MemberLine,
  declared: RegExpExecArray,
  name: string,
  indent: number,
): number {
  const [whole] = declared;
  const clause = EXTENDS_CLAUSE.exec(member.text.slice(whole.length));
  const innerExtends =
    clause === null
      ? null
      : extendsTarget(reader.source, reader.code, member.at + whole.length + clause.index + clause[0].length);
  const childIndent =
    reader.lines.slice(state.index + 1).find((next) => next.text.trim() !== '')?.indent ?? indent + 1;
  if (childIndent > indent) {
    const parsed = parseBody(reader, name, innerExtends, state.index + 1, childIndent, member.line.start);
    state.inner.push(parsed.body);
    return parsed.next;
  }
  state.inner.push({
    name,
    extendsAs: innerExtends,
    declarations: [],
    inner: [],
    start: member.line.start,
    end: member.line.start + member.line.text.length,
  });
  return state.index + 1;
}

function readDeclaration(
  reader: ShapeReader,
  state: BodyState,
  member: MemberLine,
  declared: RegExpExecArray,
  indent: number,
): number {
  const [whole, , isStatic, keyword, name] = declared;
  const kind = DECLARATION_KEYWORDS.find((one) => one === keyword);
  if (kind === undefined || name === undefined) {
    return state.index + 1;
  }
  const offset = member.at + whole.length - name.length;
  state.declarations.push({ name, kind, offset, isStatic: isStatic !== undefined });
  if (kind === 'class') {
    return readInnerClass(reader, state, member, declared, name, indent);
  }
  const brace = member.text.indexOf('{');
  if (kind === 'enum' && brace !== -1) {
    state.openEnum = startEnum(member, brace, state.declarations);
  }
  return state.index + 1;
}

function readMemberLine(
  reader: ShapeReader,
  state: BodyState,
  line: SourceLine,
  isScriptBody: boolean,
  indent: number,
): void {
  const member: MemberLine = { line, text: line.text.slice(line.indent), at: line.start + line.indent };
  if (isScriptBody) {
    state.extendsAs = readHeaderLine(reader, member, state.extendsAs);
  } else if (state.extendsAs === null && EXTENDS_LINE.test(member.text)) {
    // An inner class may name its base on the line after its own, as `extends Base`.
    state.extendsAs = extendsOn(reader, member);
  }
  const declared = DECLARATION_LINE.exec(member.text);
  if (declared !== null) {
    state.index = readDeclaration(reader, state, member, declared, indent);
    return;
  }
  if (/^enum\s*\{/u.test(member.text)) {
    // An unnamed enum's values are constants of the class itself.
    state.openEnum = startEnum(member, member.text.indexOf('{'), state.declarations);
  }
  state.index += 1;
}

function parseBody(
  reader: ShapeReader,
  name: string | null,
  extendsAs: string | null,
  from: number,
  indent: number,
  bodyStart: number,
): { body: ClassBody; next: number } {
  const state: BodyState = { declarations: [], inner: [], openEnum: null, index: from, extendsAs };
  while (state.index < reader.lines.length) {
    const line = reader.lines[state.index];
    if (line === undefined) {
      break;
    }
    // Before blank lines are passed over, because the enum's text has to keep every line for its
    // offsets to stay those of the file.
    if (state.openEnum !== null) {
      state.openEnum = continueEnum(state.openEnum, line.text, state.declarations);
      state.index += 1;
    } else if (line.text.trim() === '' || line.indent > indent || line.continued) {
      // A line carrying on the one above belongs to it, wherever it is indented.
      state.index += 1;
    } else if (line.indent < indent) {
      break;
    } else {
      readMemberLine(reader, state, line, name === null, indent);
    }
  }
  const last = reader.lines[state.index - 1];
  return {
    body: {
      name,
      extendsAs: state.extendsAs,
      declarations: state.declarations,
      inner: state.inner,
      start: bodyStart,
      end: last === undefined ? bodyStart : last.start + last.text.length,
    },
    next: state.index,
  };
}

const OPENS_OR_CLOSES = /[()[\]{}]/u;

function endsInBackslash(text: string): boolean {
  let at = text.length - 1;
  while (at >= 0 && (text[at] === ' ' || text[at] === '\t' || text[at] === '\r')) {
    at -= 1;
  }
  return text[at] === '\\';
}

export function shapeOf(source: string): ScriptShape {
  const code = codeOf(source, regionsOf(source));
  const lines: SourceLine[] = [];
  let start = 0;
  let depth = 0;
  let joined = false;
  for (const text of code.split('\n')) {
    lines.push({ start, text, indent: indentOf(text), continued: depth > 0 || joined });
    start += text.length + 1;
    // Most lines hold no bracket and no backslash, and the native searches pass them at once.
    depth = OPENS_OR_CLOSES.test(text) ? Math.max(0, depth + bracketsOpenedBy(text)) : depth;
    joined = text.includes('\\') && endsInBackslash(text);
  }
  const reader: ShapeReader = { source, code, lines, className: null };
  const { body } = parseBody(reader, null, null, 0, 0, 0);
  return { className: reader.className, body };
}

const FUNC_LINE = new RegExp(`^[ \\t]*${ANNOTATIONS}(?:static\\s+)?func\\s+(${NAME})\\s*\\(`, 'u');

function indentOf(text: string): number {
  return /^[ \t]*/.exec(text)?.[0].length ?? 0;
}

/**
 * Found by walking up to each line indented less than the last, so a lambda's own `func(` line is passed through.
 * Read off the code, so a line of a multi-line string beginning `func` is not a declaration.
 */
export function enclosingFunction(source: string, line: number, code = codeOf(source)): string | null {
  const lines = code.split('\n');
  const at = lines[line - 1];
  if (at === undefined) {
    return null;
  }
  // A function written on one line holds what is on that line.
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
const LAMBDA_HEADER = new RegExp(`(?<![\\p{L}\\p{N}_])func(?:\\s+${NAME})?\\s*\\(`, 'u');

/** -1 when the header does not end there. */
function afterHeader(text: string, from: number): number {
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

type NoStop =
  | { readonly kind: 'declaration' | 'else' }
  | { readonly kind: 'continuation'; readonly of: number };

/**
 * Per zero-based line, the line of the statement it continues, or null where it continues none. A lambda inside
 * brackets has statements of its own on the lines after it, so from one onwards only a closing bracket continues.
 */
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

function bracketDelta(character: string | undefined): number {
  if (character === '(' || character === '[' || character === '{') {
    return 1;
  }
  return character === ')' || character === ']' || character === '}' ? -1 : 0;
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

/** False wherever that cannot be told, since it only ever leads to a refusal. */
function atClassLevel(lines: readonly string[], index: number): boolean {
  let indent = indentOf(lines[index] ?? '');
  for (let at = index - 1; at >= 0 && indent > 0; at -= 1) {
    const text = lines[at] ?? '';
    if (text.trim() === '' || indentOf(text) >= indent) {
      continue;
    }
    indent = indentOf(text);
    // A property's get and set are function bodies too.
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

/**
 * Godot's compiler marks the line each statement starts on, each match branch and each typed or valued member
 * variable, and a breakpoint stops only on a marked line (gdscript_compiler.cpp). A function header, an else, a
 * declaration and later lines of a statement are never marked.
 */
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
  /** Zero-based. */
  readonly index: number;
}

type NoStopRule = (rest: string, context: NoStopContext) => NoStop | null;

function declarationWhen(applies: boolean): NoStop | null {
  return applies ? { kind: 'declaration' } : null;
}

// The class's own line is marked for a call of _static_init.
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

// A property's get or set header, which no call ends with a colon alone on its line.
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

/**
 * [param code] is as `codeOf` gives it, so `super` in a comment or string is not read. [param lambda] picks between
 * a named function and a lambda starting on the same line, since both are recorded there.
 */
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
    // A lambda's code is its own row: what comes before its header is this function's.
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

export interface CallSite {
  /** One-based. */
  readonly line: number;
  readonly within: string | null;
  /** True when called there, false when named without a call, as a Callable passed on. Absent for a property. */
  readonly called?: boolean;
  /** For a property: whether the place assigns it, which runs its set block, or reads it. */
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

/**
 * Both `: Class` and `:= Class.new()` make the variable typed, so the engine refuses any value outside that class
 * and those below it. Null for anything else: an untyped variable may later hold anything.
 */
export function declaredClass(text: string, name: string): string | null {
  const word = `(?<![\\p{L}\\p{N}_.])${escapedForPattern(name)}`;
  return (
    new RegExp(`${word}\\s*:\\s*(${DOTTED})`, 'u').exec(text)?.[1] ??
    new RegExp(`${word}\\s*:=\\s*(${DOTTED})\\.new\\s*\\([^()]*\\)\\s*$`, 'u').exec(text)?.[1] ??
    null
  );
}

/**
 * A local is a parameter of the function or a lambda around it, a `for` variable, a `var` or `const` declared earlier
 * in a still open block, or a `var` a match pattern binds. Walked upwards: a line indented less is a block holding
 * this one, a line at the same depth an earlier statement of it, and deeper lines belong to closed blocks.
 */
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

function bracketsOpenedBy(text: string): number {
  let open = 0;
  for (let at = 0; at < text.length; at += 1) {
    // Read as character codes, since every script line passes through here: ( [ { and ) ] }.
    const code = text.charCodeAt(at);
    if (code === 40 || code === 91 || code === 123) {
      open += 1;
    } else if (code === 41 || code === 93 || code === 125) {
      open -= 1;
    }
  }
  return open;
}

/** [param enclosing] is whether the line holds the asked-about line in a block, [param atTop] whether it is at a class's own level. */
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

/** Null for any other call, whose result the text gives no class. */
function constructedBefore(code: string, close: number): number | null {
  const open = openingParenBefore(code, close - 1);
  if (open < 0) {
    return null;
  }
  const callee = wordBefore(code, open - 1);
  const dot = skippedBack(code, callee.start - 1);
  return callee.word === 'new' && code[dot] === '.' ? skippedBack(code, dot - 1) : null;
}

/** Null where the receiver is a call's result, an index, a node path or a literal, whose class the text does not give. */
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

/** A node path's `$` or `%` cannot start a receiver, nor any keyword but `self` and `super`, which a blanked string leaves. */
function opensReceiver(before: string | undefined, word: string): boolean {
  if (before === '$' || before === '%') {
    return false;
  }
  return !KEYWORDS.has(word) || word === 'self' || word === 'super';
}

/** What a member use is written on: `self`, or a name looked up from its class, then the names after and whether the path ends in `.new()`. */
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

/**
 * Comments, strings, locals and the class's own members of that name are not found. With [param property] the name is
 * a variable's, whose set block's own `sinks = value` is no place that sets it. `onSelf` and `onReceiver` say whether a
 * bare, self, super or class-typed use can reach it: a bare `_settle()` in an unrelated class is its own. Unclassed kept.
 */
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
  /** Every name the script declares as a local anywhere, worked out the first time it is asked for. */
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

/** A receiver whose first name the script declares as a local anywhere may be that local, so it is kept. */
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

function collectEnumValues(text: string, from: number, into: Declaration[]): void {
  const close = text.indexOf('}');
  const inside = text.slice(1, close === -1 ? text.length : close);
  for (const match of inside.matchAll(new RegExp(`(^|,)\\s*(${NAME})`, 'gu'))) {
    const valueName = match[2];
    if (valueName === undefined) {
      continue;
    }
    const offset = from + 1 + match.index + match[0].length - valueName.length;
    into.push({ name: valueName, kind: 'enumValue', offset, isStatic: true });
  }
}

const KEYWORDS: ReadonlySet<string> = new Set([
  'and',
  'as',
  'assert',
  'await',
  'break',
  'breakpoint',
  'class',
  'class_name',
  'const',
  'continue',
  'elif',
  'else',
  'enum',
  'extends',
  'false',
  'for',
  'func',
  'if',
  'in',
  'is',
  'match',
  'namespace',
  'not',
  'null',
  'or',
  'pass',
  'preload',
  'return',
  'self',
  'signal',
  'static',
  'super',
  'trait',
  'true',
  'var',
  'void',
  'when',
  'while',
  'yield',
  'INF',
  'NAN',
  'PI',
  'TAU',
]);

export function isIdentifier(name: string): boolean {
  return new RegExp(`^${NAME}$`, 'u').test(name) && !KEYWORDS.has(name);
}
