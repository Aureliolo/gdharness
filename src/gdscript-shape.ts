import { ANNOTATIONS, NAME } from './gdscript-names.js';
import { codeOf, indentOf, regionsOf } from './gdscript-regions.js';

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
    state.extendsAs = extendsOn(reader, member);
  }
  const declared = DECLARATION_LINE.exec(member.text);
  if (declared !== null) {
    state.index = readDeclaration(reader, state, member, declared, indent);
    return;
  }
  if (/^enum\s*\{/u.test(member.text)) {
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
    if (state.openEnum !== null) {
      state.openEnum = continueEnum(state.openEnum, line.text, state.declarations);
      state.index += 1;
    } else if (line.text.trim() === '' || line.indent > indent || line.continued) {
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
    depth = OPENS_OR_CLOSES.test(text) ? Math.max(0, depth + bracketsOpenedBy(text)) : depth;
    joined = text.includes('\\') && endsInBackslash(text);
  }
  const reader: ShapeReader = { source, code, lines, className: null };
  const { body } = parseBody(reader, null, null, 0, 0, 0);
  return { className: reader.className, body };
}

function bracketsOpenedBy(text: string): number {
  let open = 0;
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    if (code === 40 || code === 91 || code === 123) {
      open += 1;
    } else if (code === 41 || code === 93 || code === 125) {
      open -= 1;
    }
  }
  return open;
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
