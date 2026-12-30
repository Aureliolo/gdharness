interface CsParam {
  readonly name: string;
  readonly type: string;
  readonly default: string | null;
}

interface CsMember {
  readonly name: string;
  readonly line: number;
  readonly [field: string]: unknown;
}

export interface CsType {
  readonly name: string;
  readonly line: number;
  readonly kind: string;
  readonly extends: string;
  readonly is_abstract: boolean;
  readonly global_class: boolean;
  readonly body: { readonly open: number; readonly close: number } | null;
  readonly signals: CsMember[];
  readonly variables: CsMember[];
  readonly functions: CsMember[];
  readonly constants: CsMember[];
  readonly enums: CsMember[];
  readonly inner_classes: CsType[];
}

interface Source {
  readonly text: string;
  readonly code: string;
}

const LITERAL_OR_COMMENT =
  /\/\/[^\n]*|\/\*[\s\S]*?\*\/|("{3,})[\s\S]*?\1|(?:\$@|@\$|@)"(?:[^"]|"")*"|\$?"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])+'/g;
const DIRECTIVE = /^[ \t]*#[^\n]*/gm;

// Comments and literals become filler of the same length, so offsets and lines hold in both texts.
function masked(text: string): Source {
  const filled = (found: string, filler: string): string => found.replace(/[^\r\n]/g, filler);
  const code = text
    .replace(LITERAL_OR_COMMENT, (found) => filled(found, found.startsWith('/') ? ' ' : '_'))
    .replace(DIRECTIVE, (found) => filled(found, ' '));
  return { text, code };
}

function lineAt(source: Source, offset: number): number {
  return source.code.slice(0, offset).split('\n').length;
}

const OPENERS = '([{';
const CLOSERS = ')]}';

function closing(code: string, open: number): number {
  let depth = 0;
  for (let at = open; at < code.length; at += 1) {
    const char = code[at] ?? '';
    if (OPENERS.includes(char)) {
      depth += 1;
    } else if (CLOSERS.includes(char)) {
      depth -= 1;
      if (depth === 0) {
        return at;
      }
    }
  }
  return code.length;
}

interface Chunk {
  readonly start: number;
  readonly headEnd: number;
  readonly end: number;
  readonly body: { readonly open: number; readonly close: number } | null;
}

function assigns(code: string, at: number): boolean {
  return (
    code[at] === '=' &&
    !'=!<>'.includes(code[at - 1] ?? '') &&
    code[at + 1] !== '=' &&
    !/\boperator\s*$/.test(code.slice(Math.max(0, at - 16), at))
  );
}

// One declaration: it ends at a ; or, when nothing was assigned before it, at its block.
function chunkFrom(code: string, start: number, stop: number): Chunk {
  let assigned = -1;
  let end = stop;
  for (let at = start; at < end; at += 1) {
    const char = code[at] ?? '';
    if (char === ';') {
      end = at + 1;
      break;
    }
    if (char === '{' && assigned < 0) {
      const close = closing(code, at);
      return { start, headEnd: at, end: afterBlock(code, close + 1), body: { open: at, close } };
    }
    if (OPENERS.includes(char)) {
      at = closing(code, at);
    } else if (assigned < 0 && assigns(code, at)) {
      assigned = at;
    }
  }
  const last = code[end - 1] === ';' ? end - 1 : end;
  return { start, headEnd: assigned < 0 ? last : assigned, end, body: null };
}

function afterBlock(code: string, at: number): number {
  const initialised = /^\s*=[^;]*;|^\s*;/.exec(code.slice(at));
  return at + (initialised?.[0].length ?? 0);
}

function chunks(code: string, from: number, to: number): Chunk[] {
  const found: Chunk[] = [];
  let at = from;
  while (at < to) {
    const next = code.slice(at, to).search(/\S/);
    if (next < 0) {
      break;
    }
    const chunk = chunkFrom(code, at + next, to);
    found.push(chunk);
    at = chunk.end;
  }
  return found;
}

interface Declaration {
  readonly attributes: string;
  readonly modifiers: readonly string[];
  readonly head: string;
  readonly headAt: number;
  readonly chunk: Chunk;
}

const MODIFIER =
  /^(public|private|protected|internal|static|readonly|abstract|virtual|override|sealed|partial|async|extern|unsafe|new|required|volatile)\s+/;

function declarationOf(source: Source, chunk: Chunk): Declaration {
  const { code, text } = source;
  let at = chunk.start;
  let attributes = '';
  while (code[at] === '[') {
    const close = closing(code, at);
    attributes += text.slice(at, close + 1);
    at = close + 1;
    at += code.slice(at).search(/\S|$/);
  }
  const modifiers: string[] = [];
  for (let found = MODIFIER.exec(code.slice(at, chunk.headEnd)); found !== null; ) {
    modifiers.push(found[1] ?? '');
    at += found[0].length;
    found = MODIFIER.exec(code.slice(at, chunk.headEnd));
  }
  return {
    attributes,
    modifiers,
    head: code.slice(at, chunk.headEnd).trimEnd(),
    headAt: at,
    chunk,
  };
}

function hasAttribute(declaration: Declaration, name: string): boolean {
  return new RegExp(`[\\[,]\\s*(?:Godot\\.)?${name}(?:Attribute)?\\b`).test(declaration.attributes);
}

function splitTopLevel(code: string): [from: number, to: number][] {
  const parts: [number, number][] = [];
  let from = 0;
  let depth = 0;
  for (let at = 0; at < code.length; at += 1) {
    const char = code[at] ?? '';
    if (OPENERS.includes(char) || char === '<') {
      depth += 1;
    } else if (CLOSERS.includes(char) || char === '>') {
      depth -= 1;
    } else if (char === ',' && depth <= 0) {
      parts.push([from, at]);
      from = at + 1;
      depth = 0;
    }
  }
  parts.push([from, code.length]);
  return parts.filter(([start, end]) => code.slice(start, end).trim() !== '');
}

function paramsIn(source: Source, open: number, close: number): CsParam[] {
  const code = source.code.slice(open + 1, close);
  return splitTopLevel(code).map(([from, to]) => {
    const whole = source.text.slice(open + 1 + from, open + 1 + to);
    const equals = code.slice(from, to).indexOf('=');
    const declared = (equals < 0 ? whole : whole.slice(0, equals)).replace(/\[[^\]]*\]/g, '').trim();
    const name = /@?\w+$/.exec(declared)?.[0] ?? '';
    return {
      name,
      type: declared.slice(0, declared.length - name.length).trim(),
      default: equals < 0 ? null : whole.slice(equals + 1).trim(),
    };
  });
}

const TYPE_HEAD = /^(class|struct|interface|enum|record(?:\s+class|\s+struct)?)\s+(\w+)/;

function typeFrom(source: Source, declaration: Declaration): CsType | null {
  const found = TYPE_HEAD.exec(declaration.head);
  if (found === null) {
    return null;
  }
  const bases = /:\s*([\w.]+(?:<[^>]*>)?)/.exec(declaration.head.replace(/\bwhere\b[\s\S]*$/, ''));
  const type: CsType = {
    name: found[2] ?? '',
    line: lineAt(source, declaration.headAt),
    kind: found[1] ?? '',
    extends: bases?.[1] ?? '',
    is_abstract: declaration.modifiers.includes('abstract'),
    global_class: hasAttribute(declaration, 'GlobalClass'),
    body: declaration.chunk.body,
    signals: [],
    variables: [],
    functions: [],
    constants: [],
    enums: [],
    inner_classes: [],
  };
  if (type.body !== null && type.kind !== 'enum') {
    for (const chunk of chunks(source.code, type.body.open + 1, type.body.close)) {
      addMember(source, type, declarationOf(source, chunk));
    }
  }
  return type;
}

function enumFrom(source: Source, type: CsType): CsMember {
  const { open = 0, close = 0 } = type.body ?? {};
  const code = source.code.slice(open + 1, close);
  const values = splitTopLevel(code).map(([from, to]) =>
    source.text
      .slice(open + 1 + from, open + 1 + to)
      .replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '')
      .trim(),
  );
  return { name: type.name, values, line: type.line };
}

function addType(source: Source, owner: CsType, declaration: Declaration): boolean {
  const inner = typeFrom(source, declaration);
  if (inner === null) {
    return false;
  }
  if (inner.kind === 'enum') {
    owner.enums.push(enumFrom(source, inner));
  } else {
    owner.inner_classes.push(inner);
  }
  return true;
}

// The method's name and opening bracket, unless the bracket opens a tuple type.
const CALLABLE = /^(?!\()[^(]*?\b(\w+)\s*(?:<[^()]*>)?\s*\(/;

function addCallable(source: Source, owner: CsType, declaration: Declaration): boolean {
  const found = CALLABLE.exec(declaration.head);
  if (found === null) {
    return false;
  }
  const name = found[1] ?? '';
  const open = declaration.headAt + found[0].length - 1;
  const params = paramsIn(source, open, closing(source.code, open));
  const line = lineAt(source, declaration.headAt);
  const before = found[0].slice(0, found[0].lastIndexOf(name)).trim();
  if (before.startsWith('delegate ')) {
    if (hasAttribute(declaration, 'Signal')) {
      owner.signals.push({ name: name.replace(/EventHandler$/, ''), params, line });
    }
  } else if (before !== '' && !/\b(operator|implicit|explicit)\b/.test(before)) {
    owner.functions.push({
      name,
      params,
      return_type: before,
      is_static: declaration.modifiers.includes('static'),
      line,
    });
  }
  return true;
}

// Each name a declaration gives, with its own value: "float a = 1, b".
function declarators(source: Source, declaration: Declaration): { named: string; value: string | null }[] {
  const { headAt, head, chunk } = declaration;
  const end =
    chunk.body === null ? chunk.end - (source.code[chunk.end - 1] === ';' ? 1 : 0) : headAt + head.length;
  const code = source.code.slice(headAt, end);
  return splitTopLevel(code).map(([from, to]) => {
    const part = code.slice(from, to);
    const equals = Array.from({ length: part.length }, (_, at) => at).find((at) => assigns(part, at)) ?? -1;
    const named = part.slice(0, equals < 0 ? part.length : equals).trim();
    const value =
      equals < 0 || part[equals + 1] === '>'
        ? null
        : source.text.slice(headAt + from + equals + 1, headAt + to).trim();
    return { named, value };
  });
}

function addVariables(source: Source, owner: CsType, declaration: Declaration): void {
  const [first, ...rest] = declarators(source, declaration);
  const constant = first?.named.startsWith('const ') === true;
  const typed = /^(?:const\s+)?([\s\S]*?)\s+(@?\w+)$/.exec(first?.named ?? '');
  if (first === undefined || typed === null || first.named.startsWith('event ')) {
    return;
  }
  const type = typed[1] ?? '';
  const line = lineAt(source, declaration.headAt);
  for (const { named: name, value } of [{ named: typed[2] ?? '', value: first.value }, ...rest]) {
    if (constant) {
      owner.constants.push({ name, type, value, line });
    } else {
      owner.variables.push({
        name,
        type,
        ...(value === null ? {} : { default_value: value }),
        is_export: hasAttribute(declaration, 'Export'),
        is_static: declaration.modifiers.includes('static'),
        line,
      });
    }
  }
}

function addMember(source: Source, owner: CsType, declaration: Declaration): void {
  if (addType(source, owner, declaration) || addCallable(source, owner, declaration)) {
    return;
  }
  addVariables(source, owner, declaration);
}

function typesIn(source: Source, from: number, to: number): CsType[] {
  return chunks(source.code, from, to).flatMap((chunk) => {
    const declaration = declarationOf(source, chunk);
    if (declaration.head.startsWith('namespace ') && chunk.body !== null) {
      return typesIn(source, chunk.body.open + 1, chunk.body.close);
    }
    const type = typeFrom(source, declaration);
    return type === null || type.kind === 'enum' ? [] : [type];
  });
}

// Godot attaches the class named as the file is.
export function scriptClassOf(text: string, fileName: string): CsType | null {
  const source = masked(text);
  const types = typesIn(source, 0, source.code.length);
  return types.find((type) => type.name === fileName) ?? types[0] ?? null;
}
