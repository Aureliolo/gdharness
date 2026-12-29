import { idOf, referencesIn, withSharedIds } from './scene-merge-ids.js';
import { type Block, blocksOf, type Entry, type Format } from './scene-merge-parse.js';

export interface Merged {
  readonly text: string;
  readonly conflicts: number;
}

interface Style {
  readonly eol: string;
  readonly markerSize: number;
}

interface Part {
  readonly key: string;
  readonly kind: string;
  readonly block: Block;
  readonly text: { head: string; body: string };
}

type Sides = readonly [Map<string, Block>, Map<string, Block>, Map<string, Block>];

interface Merge {
  readonly style: Style;
  readonly format: Format;
  readonly sides: Sides;
  conflicts: number;
}

function unquoted(value: string | undefined): string {
  return (value ?? '').replace(/^"|"$/g, '');
}

function nodePath(block: Block): string {
  const name = unquoted(block.attributes.get('name'));
  const parent = block.attributes.get('parent');
  if (parent === undefined) {
    return '.';
  }
  return unquoted(parent) === '.' ? name : `${unquoted(parent)}/${name}`;
}

function keyOf(block: Block, format: Format): string {
  if (format === 'settings') {
    return block.kind;
  }
  switch (block.kind) {
    case 'ext_resource':
    case 'sub_resource':
      return `${block.kind} ${idOf(block)}`;
    case 'node':
      return `node ${nodePath(block)}`;
    case 'connection':
      return JSON.stringify(['signal', 'from', 'to', 'method'].map((name) => block.attributes.get(name)));
    case 'editable':
      return `editable ${unquoted(block.attributes.get('path'))}`;
    default:
      return block.kind;
  }
}

function keyed(blocks: readonly Block[], format: Format): Map<string, Block> | null {
  const found = new Map(blocks.map((block) => [keyOf(block, format), block]));
  return found.size === blocks.length ? found : null;
}

function ended(text: string, eol: string): string {
  return text === '' || text.endsWith('\n') ? text : text + eol;
}

function conflict(merge: Merge, ours: string, theirs: string): string {
  const { eol, markerSize } = merge.style;
  merge.conflicts += 1;
  return (
    `${'<'.repeat(markerSize)} ours${eol}${ended(ours, eol)}${'='.repeat(markerSize)}${eol}` +
    `${ended(theirs, eol)}${'>'.repeat(markerSize)} theirs${eol}`
  );
}

/** Which side's value a three-way merge takes, or null where both changed it differently. */
function taken<T>(base: T, ours: T, theirs: T): 'ours' | 'theirs' | null {
  if (ours === theirs || theirs === base) {
    return 'ours';
  }
  return ours === base ? 'theirs' : null;
}

/** Ours in its own order, each of theirs' additions after what it follows there. */
function interleaved(ours: readonly string[], theirs: readonly string[]): string[] {
  const order = [...ours];
  for (const [index, key] of theirs.entries()) {
    if (order.includes(key)) {
      continue;
    }
    const before = theirs.slice(0, index).findLast((earlier) => order.includes(earlier));
    let at = before === undefined ? 0 : order.indexOf(before) + 1;
    while (at < order.length && !theirs.includes(order[at] ?? '')) {
      at += 1;
    }
    order.splice(at, 0, key);
  }
  return order;
}

function mergedEntries(merge: Merge, base: Block | undefined, ours: Block, theirs: Block): string {
  const [b, o, t] = [base, ours, theirs].map(
    (block) => new Map<string, Entry>(block?.entries.map((entry) => [entry.key, entry])),
  );
  return interleaved([...(o?.keys() ?? [])], [...(t?.keys() ?? [])])
    .map((key) => {
      const mine = o?.get(key);
      const other = t?.get(key);
      const side = taken(b?.get(key)?.text, mine?.text, other?.text);
      const chosen = side === 'theirs' ? other : mine;
      if (side === null) {
        return (mine ?? other)?.lead + conflict(merge, mine?.text ?? '', other?.text ?? '');
      }
      return chosen === undefined ? '' : chosen.lead + ended(chosen.text, merge.style.eol);
    })
    .join('');
}

function byText(one: string, other: string): number {
  return one.localeCompare(other);
}

function attributeText(block: Block | undefined): string {
  const attributes = [...(block?.attributes ?? [])].filter(([name]) => name !== 'load_steps');
  return JSON.stringify(attributes.map(([name, value]) => `${name}=${value}`).toSorted(byText));
}

function mergedHead(merge: Merge, base: Block | undefined, ours: Block, theirs: Block): string {
  const side = taken(attributeText(base), attributeText(ours), attributeText(theirs));
  if (side !== null) {
    return side === 'ours' ? ours.head : theirs.head;
  }
  const attributes: string[] = [];
  for (const name of interleaved([...ours.attributes.keys()], [...theirs.attributes.keys()])) {
    const mine = ours.attributes.get(name);
    const other = theirs.attributes.get(name);
    const chosen = name === 'load_steps' ? 'ours' : taken(base?.attributes.get(name), mine, other);
    if (chosen === null) {
      return conflict(merge, ours.head, theirs.head);
    }
    const value = chosen === 'ours' ? mine : other;
    if (value !== undefined) {
      attributes.push(`${name}=${value}`);
    }
  }
  return `[${[ours.kind, ...attributes].join(' ')}]${merge.style.eol}`;
}

function whole(block: Block | undefined): string {
  return block === undefined ? '' : block.head + block.entries.map((e) => e.lead + e.text).join('');
}

function content(block: Block): string {
  const entries = block.entries.map((entry) => entry.text).toSorted(byText);
  return attributeText(block) + JSON.stringify(entries);
}

function part(key: string, block: Block, head: string, body: string): Part {
  return { key, kind: block.kind, block, text: { head, body } };
}

function conflicted(merge: Merge, key: string): Part | null {
  const [, ours, theirs] = merge.sides.map((side) => side.get(key));
  const block = ours ?? theirs;
  return block === undefined ? null : part(key, block, conflict(merge, whole(ours), whole(theirs)), '');
}

/** Sections both sides may add to at once; a node or a connection added twice is two things. */
function addsUp(merge: Merge, key: string): boolean {
  return merge.format === 'settings' || ['gd_scene', 'gd_resource', 'resource'].includes(key);
}

function mergedPart(merge: Merge, key: string): Part | null {
  const [base, ours, theirs] = merge.sides.map((side) => side.get(key));
  if (ours !== undefined && theirs !== undefined) {
    if (base === undefined && !addsUp(merge, key) && content(ours) !== content(theirs)) {
      return conflicted(merge, key);
    }
    const head = mergedHead(merge, base, ours, theirs);
    return part(key, ours, head, mergedEntries(merge, base, ours, theirs));
  }
  const only = ours ?? theirs;
  if (only === undefined) {
    return null;
  }
  if (base === undefined) {
    return part(key, only, only.head, only.entries.map((e) => e.lead + e.text).join(''));
  }
  // An external resource nothing refers to any more is gone, however the other side rewrote it.
  return content(only) === content(base) || only.kind === 'ext_resource' ? null : conflicted(merge, key);
}

/** The removed nodes that something kept still hangs from, which only a person can decide. */
function neededNodes(parts: ReadonlyMap<string, Part>): string[] {
  const needed: string[] = [];
  for (const { kind, block } of parts.values()) {
    const paths =
      kind === 'node'
        ? [unquoted(block.attributes.get('parent'))]
        : kind === 'connection'
          ? [unquoted(block.attributes.get('from')), unquoted(block.attributes.get('to'))]
          : kind === 'editable'
            ? [unquoted(block.attributes.get('path'))]
            : [];
    for (const path of paths) {
      const names = path.split('/');
      needed.push(...names.map((_, index) => `node ${names.slice(0, index + 1).join('/')}`));
    }
  }
  return needed.filter((key) => !parts.has(key));
}

/** The removed resources that something kept still refers to. */
function neededResources(parts: ReadonlyMap<string, Part>): string[] {
  return [...parts.values()]
    .flatMap((one) => referencesIn(one.text.head + one.text.body))
    .map((reference) => `${reference.kind} ${reference.id}`)
    .filter((key) => !parts.has(key));
}

function restored(merge: Merge, parts: Map<string, Part>): boolean {
  let added = false;
  for (const key of neededNodes(parts)) {
    const back = parts.has(key) ? null : conflicted(merge, key);
    if (back !== null) {
      parts.set(key, back);
      added = true;
    }
  }
  for (const key of neededResources(parts)) {
    const [, ours, theirs] = merge.sides.map((side) => side.get(key));
    const block = ours ?? theirs;
    if (block !== undefined && !parts.has(key)) {
      parts.set(key, part(key, block, block.head, block.entries.map((e) => e.lead + e.text).join('')));
      added = true;
    }
  }
  return added;
}

const RANKS: Record<string, number> = {
  gd_scene: 1,
  gd_resource: 1,
  ext_resource: 2,
  sub_resource: 3,
  node: 4,
  resource: 4,
  connection: 5,
  editable: 6,
};

/** Godot reads a sub-resource and a node's parent only where they are written before their users. */
function dependenciesFirst(parts: ReadonlyMap<string, Part>, order: readonly string[]): Part[] {
  const seen = new Set<string>();
  const placed: Part[] = [];
  const place = (key: string): void => {
    const one = parts.get(key);
    if (one === undefined || seen.has(key)) {
      return;
    }
    seen.add(key);
    if (one.kind === 'sub_resource') {
      for (const reference of referencesIn(one.text.head + one.text.body)) {
        if (reference.kind === 'sub_resource') {
          place(`sub_resource ${reference.id}`);
        }
      }
    }
    if (one.kind === 'node') {
      place(`node ${unquoted(one.block.attributes.get('parent'))}`);
    }
    placed.push(one);
  };
  for (const key of order) {
    place(key);
  }
  return placed.toSorted((one, other) => (RANKS[one.kind] ?? 0) - (RANKS[other.kind] ?? 0));
}

const PACKED = new Set(['ext_resource', 'connection', 'editable']);

/** Ours' own blank lines where two blocks still meet as they did, Godot's where they are new. */
function joined(merge: Merge, parts: readonly Part[]): string {
  const { eol } = merge.style;
  const ours = [...merge.sides[1].keys()];
  return parts
    .map((one, index) => {
      const next = parts[index + 1];
      const own = merge.sides[1].get(one.key);
      const text = one.text.head + one.text.body;
      const at = ours.indexOf(one.key);
      if (own !== undefined && at >= 0 && ours[at + 1] === next?.key) {
        return text + own.tail;
      }
      const noted = one.block.tail.replace(/^[ \t]*\r?\n/gm, '');
      if (next === undefined) {
        return text + noted;
      }
      const packed = one.kind === next.kind && PACKED.has(one.kind);
      return ended(text, eol) + noted + (packed || text === '' ? '' : eol);
    })
    .join('');
}

function countedSteps(parts: readonly Part[]): Part[] {
  const resources = parts.filter((one) => one.kind === 'ext_resource' || one.kind === 'sub_resource');
  return parts.map((one) =>
    one.kind === 'gd_scene' || one.kind === 'gd_resource'
      ? part(
          one.key,
          one.block,
          one.text.head.replace(/ load_steps=\d+/, () => ` load_steps=${resources.length + 1}`),
          one.text.body,
        )
      : one,
  );
}

function comments(text: string): string {
  return (text.match(/^[ \t]*;.*$/gm) ?? []).join('\n');
}

function formatOf(path: string): Format {
  return /(?:^|\/)project\.godot$/.test(path) ? 'settings' : 'scene';
}

function sidesOf(texts: readonly [string, string, string], format: Format): Sides | null {
  const [base, ours, theirs] = texts.map((text) => blocksOf(text, format));
  if (base === null || ours === null || theirs === null) {
    return null;
  }
  if (base === undefined || ours === undefined || theirs === undefined) {
    return null;
  }
  const files: [Block[], Block[], Block[]] = [base, ours, theirs];
  const [b, o, t] = (format === 'scene' ? withSharedIds(files) : files).map((blocks) =>
    keyed(blocks, format),
  );
  return b && o && t ? [b, o, t] : null;
}

/** The three files merged by meaning, or null where one of them is not read with certainty. */
export function mergeGodotText(
  base: string,
  ours: string,
  theirs: string,
  path: string,
  markerSize: number,
): Merged | null {
  const eol = ours.includes('\r\n') ? '\r\n' : '\n';
  const oneEnding = [base, ours, theirs].every((text) =>
    eol === '\r\n' ? !/(?<!\r)\n/.test(text) : !text.includes('\r'),
  );
  const format = formatOf(path);
  const sides = oneEnding ? sidesOf([base, ours, theirs], format) : null;
  if (sides === null || (comments(theirs) !== comments(base) && comments(theirs) !== comments(ours))) {
    return null;
  }
  const merge: Merge = { style: { eol, markerSize }, format, sides, conflicts: 0 };
  const keys = interleaved([...sides[1].keys()], [...sides[2].keys()]);
  const parts = new Map<string, Part>();
  for (const key of keys) {
    const one = mergedPart(merge, key);
    if (one !== null) {
      parts.set(key, one);
    }
  }
  while (restored(merge, parts)) {
    // What a restored block refers to may have been removed with it.
  }
  if (format === 'scene' && neededResources(parts).length > 0) {
    return null;
  }
  const ordered =
    format === 'scene' ? dependenciesFirst(parts, keys) : keys.flatMap((k) => parts.get(k) ?? []);
  return { text: joined(merge, countedSteps(ordered)), conflicts: merge.conflicts };
}
