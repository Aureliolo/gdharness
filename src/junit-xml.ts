export class MalformedReportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MalformedReportError';
  }
}

export interface XmlElement {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: XmlElement[];
  text: string;
}

const ENTITIES: Readonly<Record<string, string>> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decoded(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, entity: string) => {
    if (entity.startsWith('#')) {
      const code = entity.startsWith('#x')
        ? Number.parseInt(entity.slice(2), 16)
        : Number.parseInt(entity.slice(1), 10);
      if (!Number.isInteger(code) || code > 0x10ffff) {
        throw new MalformedReportError(`Not a character: ${whole}`);
      }
      return String.fromCodePoint(code);
    }
    const named = ENTITIES[entity];
    if (named === undefined) {
      throw new MalformedReportError(`Unknown entity ${whole}`);
    }
    return named;
  });
}

const ATTRIBUTE = /\s*([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;

function tagEnd(source: string, from: number): number {
  let quote: string | null = null;
  for (let at = from + 1; at < source.length; at += 1) {
    const character = source[at];
    if (quote !== null) {
      if (character === quote) {
        quote = null;
      }
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '>') {
      return at;
    }
  }
  return -1;
}

function positionPast(source: string, at: number, terminator: string, problem: string): number {
  const end = source.indexOf(terminator, at);
  if (end === -1) {
    throw new MalformedReportError(problem);
  }
  return end + terminator.length;
}

function skipNonElement(source: string, at: number, into: XmlElement): number | null {
  if (source.startsWith('<![CDATA[', at)) {
    const after = positionPast(source, at, ']]>', 'CDATA that never ends');
    into.text += source.slice(at + '<![CDATA['.length, after - ']]>'.length);
    return after;
  }
  if (source.startsWith('<!--', at)) {
    return positionPast(source, at, '-->', 'A comment that never ends');
  }
  if (source.startsWith('<?', at) || source.startsWith('<!', at)) {
    return positionPast(source, at, '>', 'A declaration that never ends');
  }
  return null;
}

function attributesOf(body: string, tag: string, nameLength: number): Record<string, string> {
  const attributes: Record<string, string> = {};
  let read = nameLength;
  ATTRIBUTE.lastIndex = read;
  let attribute = ATTRIBUTE.exec(body);
  while (attribute) {
    attributes[attribute[1] ?? ''] = decoded(attribute[2] ?? attribute[3] ?? '');
    read = ATTRIBUTE.lastIndex;
    attribute = ATTRIBUTE.exec(body);
  }
  if (body.slice(read).trim() !== '') {
    throw new MalformedReportError(`Unreadable attributes in <${tag}>`);
  }
  return attributes;
}

function elementOpenedBy(tag: string): XmlElement {
  const body = tag.endsWith('/') ? tag.slice(0, -1) : tag;
  const nameMatch = /^([^\s/>]+)/.exec(body);
  if (!nameMatch?.[1]) {
    throw new MalformedReportError(`A tag with no name: <${tag}>`);
  }
  const attributes = attributesOf(body, tag, nameMatch[0].length);
  return { name: nameMatch[1], attributes, children: [], text: '' };
}

function closeElement(tag: string, open: XmlElement[]): void {
  const closing = tag.slice(1).trim();
  const element = open.at(-1) ?? { name: '' };
  if (open.length === 1 || element.name !== closing) {
    throw new MalformedReportError(`</${closing}> closes <${element.name || 'nothing'}>`);
  }
  open.pop();
}

export function parseXml(source: string): XmlElement {
  const root: XmlElement = { name: '', attributes: {}, children: [], text: '' };
  const open: XmlElement[] = [root];
  let at = 0;

  const current = (): XmlElement => open.at(-1) ?? root;

  while (at < source.length) {
    const next = source.indexOf('<', at);
    current().text += decoded(source.slice(at, next === -1 ? source.length : next));
    if (next === -1) {
      break;
    }
    at = next;

    const after = skipNonElement(source, at, current());
    if (after !== null) {
      at = after;
      continue;
    }

    const end = tagEnd(source, at);
    if (end === -1) {
      throw new MalformedReportError('A tag that never ends');
    }
    const tag = source.slice(at + 1, end);
    at = end + 1;

    if (tag.startsWith('/')) {
      closeElement(tag, open);
      continue;
    }

    const element = elementOpenedBy(tag);
    current().children.push(element);
    if (!tag.endsWith('/')) {
      open.push(element);
    }
  }

  if (open.length !== 1) {
    throw new MalformedReportError(`<${current().name}> is never closed`);
  }
  return root;
}
