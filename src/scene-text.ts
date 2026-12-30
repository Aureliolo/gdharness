import { resolvedPath } from './resource-paths.js';

interface Section {
  readonly kind: string;
  readonly attributes: Map<string, { value: string; offset: number }>;
  readonly properties: { key: string; offset: number; value: string }[];
}

export function sectionsOf(text: string): Section[] {
  const sections: Section[] = [];
  let current: Section | null = null;
  const scan: BracketState = { depth: 0, inString: false };
  let offset = 0;
  for (const line of text.split('\n')) {
    const atTop = scan.depth === 0 && !scan.inString;
    const header = atTop ? /^\[([a-z_]+)(.*)\]\s*$/.exec(line.replace(/\r$/, '')) : null;
    if (header !== null) {
      current = sectionOfHeader(header, offset);
      sections.push(current);
    } else if (atTop && current !== null) {
      const property = propertyOf(line, offset);
      if (property !== null) {
        current.properties.push(property);
      }
    }
    scanBrackets(line, scan);
    if (header !== null) {
      scan.depth = 0;
    }
    offset += line.length + 1;
  }
  return sections;
}

function propertyOf(line: string, offset: number): Section['properties'][number] | null {
  const property = /^([A-Za-z_][\w/:]*) = (.*)$/.exec(line.replace(/\r$/, ''));
  return property === null ? null : { key: property[1] ?? '', offset, value: property[2] ?? '' };
}

function sectionOfHeader(header: RegExpExecArray, offset: number): Section {
  const attributes = new Map<string, { value: string; offset: number }>();
  const rest = header[2] ?? '';
  const restAt = offset + 1 + (header[1]?.length ?? 0);
  for (const attribute of rest.matchAll(
    /([a-z_]+)=("(?:[^"\\]|\\.)*"|[A-Za-z]+\("(?:[^"\\]|\\.)*"\)|[^\s\]]+)/g,
  )) {
    const raw = attribute[2] ?? '';
    const quoted = raw.startsWith('"');
    attributes.set(attribute[1] ?? '', {
      value: quoted ? raw.slice(1, -1) : raw,
      offset: restAt + attribute.index + (attribute[1]?.length ?? 0) + 1 + (quoted ? 1 : 0),
    });
  }
  return { kind: header[1] ?? '', attributes, properties: [] };
}

export interface BracketState {
  depth: number;
  inString: boolean;
}

const OPENING_BRACKETS = new Set(['[', '{', '(']);

const CLOSING_BRACKETS = new Set([']', '}', ')']);

export function scanBrackets(line: string, state: BracketState): void {
  for (let at = 0; at < line.length; at += 1) {
    const character = line.charAt(at);
    if (state.inString) {
      if (character === '\\') {
        at += 1;
      } else if (character === '"') {
        state.inString = false;
      }
    } else if (character === '"') {
      state.inString = true;
    } else if (OPENING_BRACKETS.has(character)) {
      state.depth += 1;
    } else if (CLOSING_BRACKETS.has(character)) {
      state.depth = Math.max(0, state.depth - 1);
    }
  }
}

function resourceReference(value: string): { external: boolean; id: string } | null {
  const match = /^(Ext|Sub)Resource\(\s*"([^"]*)"\s*\)$/.exec(value.trim());
  return match === null ? null : { external: match[1] === 'Ext', id: match[2] ?? '' };
}

export class SceneReader {
  private readonly cache = new Map<string, Section[]>();
  private readonly texts: ReadonlyMap<string, string>;
  private readonly uids: ReadonlyMap<string, string>;

  constructor(texts: ReadonlyMap<string, string>, uids: ReadonlyMap<string, string>) {
    this.texts = texts;
    this.uids = uids;
  }

  sections(path: string): Section[] {
    let found = this.cache.get(path);
    if (found === undefined) {
      const text = this.texts.get(path);
      found = text === undefined ? [] : sectionsOf(text);
      this.cache.set(path, found);
    }
    return found;
  }

  external(path: string, id: string): string | null {
    const entry = this.sections(path).find(
      (section) => section.kind === 'ext_resource' && section.attributes.get('id')?.value === id,
    );
    if (entry === undefined) {
      return null;
    }
    const written = entry.attributes.get('path')?.value;
    if (written !== undefined) {
      return resolvedPath(written, path);
    }
    const uid = entry.attributes.get('uid')?.value;
    return uid === undefined ? null : (this.uids.get(uid) ?? null);
  }

  scriptOf(path: string, section: Section, depth = 0): string | null {
    const script = section.properties.find((property) => property.key === 'script');
    if (script !== undefined) {
      const reference = resourceReference(script.value);
      return reference?.external === true ? this.external(path, reference.id) : null;
    }
    const instance = section.attributes.get('instance')?.value;
    const reference = instance === undefined ? null : resourceReference(instance);
    if (reference?.external !== true || depth > 8) {
      return null;
    }
    const scene = this.external(path, reference.id);
    if (scene === null) {
      return null;
    }
    const rootNode = this.sections(scene).find(
      (candidate) => candidate.kind === 'node' && !candidate.attributes.has('parent'),
    );
    return rootNode === undefined ? null : this.scriptOf(scene, rootNode, depth + 1);
  }

  nodesByPath(path: string): Map<string, Section> {
    const nodes = new Map<string, Section>();
    for (const section of this.sections(path)) {
      if (section.kind !== 'node') {
        continue;
      }
      const name = section.attributes.get('name')?.value ?? '';
      const parent = section.attributes.get('parent')?.value;
      nodes.set(parent === undefined ? '.' : parent === '.' ? name : `${parent}/${name}`, section);
    }
    return nodes;
  }
}

export const SCENE_OR_RESOURCE_EXTENSIONS = ['.tscn', '.escn', '.tres'] as const;

export const SCENE_OR_RESOURCE = new RegExp(
  `(?:${SCENE_OR_RESOURCE_EXTENSIONS.join('|').replaceAll('.', '\\.')})$`,
  'i',
);

export function reloadableInTheEditor(path: string): boolean {
  return /\.(?:tscn|tres)$/i.test(path);
}

export function sceneOrText(file: string): 'scene' | 'text' {
  return SCENE_OR_RESOURCE.test(file) ? 'scene' : 'text';
}
