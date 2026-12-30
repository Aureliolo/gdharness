import { type Block, headOf } from './scene-merge-parse.js';

type Kind = 'ext_resource' | 'sub_resource';

const CALLS: Record<Kind, string> = { ext_resource: 'ExtResource', sub_resource: 'SubResource' };

const STRING_OR_REFERENCE = /(Ext|Sub)Resource\(\s*"([^"]*)"\s*\)|"(?:[^"\\]|\\.)*"/g;

export function referencesIn(text: string): { kind: Kind; id: string }[] {
  return [...text.matchAll(STRING_OR_REFERENCE)].flatMap((match) =>
    match[1] === undefined
      ? []
      : [{ kind: match[1] === 'Ext' ? 'ext_resource' : 'sub_resource', id: match[2] ?? '' }],
  );
}

export function idOf(block: Block): string {
  return (block.attributes.get('id') ?? '').replaceAll('"', '');
}

type Renames = Record<Kind, Map<string, string>>;

function renamed(block: Block, renames: Renames): Block {
  const rewrite = (text: string): string =>
    text.replace(STRING_OR_REFERENCE, (all, short: string | undefined, id: string) => {
      const kind = short === 'Ext' ? 'ext_resource' : 'sub_resource';
      const to = short === undefined ? undefined : renames[kind].get(id);
      return to === undefined ? all : `${CALLS[kind]}("${to}")`;
    });
  let head = rewrite(block.head);
  if (block.kind === 'ext_resource' || block.kind === 'sub_resource') {
    const to = renames[block.kind].get(idOf(block));
    if (to !== undefined) {
      head = head.replace(` id="${idOf(block)}"`, () => ` id="${to}"`);
    }
  }
  return {
    ...block,
    ...(head === '' ? {} : headOf(head, 'scene')),
    entries: block.entries.map((entry) => ({ ...entry, text: rewrite(entry.text) })),
  };
}

function sameFile(one: Block, other: Block): boolean {
  const uid = one.attributes.get('uid');
  return uid !== undefined && uid === other.attributes.get('uid')
    ? true
    : one.attributes.get('path') === other.attributes.get('path');
}

function body(block: Block): string {
  return block.head + block.entries.map((entry) => entry.text).join('');
}

function sameInBase(kind: Kind, base: Block, side: Block): boolean {
  return kind === 'ext_resource'
    ? sameFile(base, side)
    : idOf(base) === idOf(side) && base.attributes.get('type') === side.attributes.get('type');
}

function sameWhenAdded(kind: Kind, one: Block, other: Block): boolean {
  return kind === 'ext_resource' ? sameFile(one, other) : body(one) === body(other);
}

interface Resource {
  base?: Block;
  ours?: Block;
  theirs?: Block;
}

function paired(kind: Kind, base: readonly Block[], ours: readonly Block[], theirs: readonly Block[]) {
  const found: Resource[] = base.map((block) => ({ base: block }));
  for (const side of ['ours', 'theirs'] as const) {
    for (const block of side === 'ours' ? ours : theirs) {
      const match =
        found.find(
          (one) => one.base !== undefined && one[side] === undefined && sameInBase(kind, one.base, block),
        ) ??
        found.find(
          (one) =>
            one.base === undefined &&
            one[side] === undefined &&
            one.ours !== undefined &&
            sameWhenAdded(kind, one.ours, block),
        );
      if (match === undefined) {
        found.push({ [side]: block });
      } else {
        match[side] = block;
      }
    }
  }
  return found;
}

function freeId(wanted: string, taken: ReadonlySet<string>): string {
  let id = wanted;
  for (let next = 2; taken.has(id); next += 1) {
    id = `${wanted}_${next}`;
  }
  return id;
}

function renamesFor(kind: Kind, files: readonly Block[][], renames: readonly Renames[]): void {
  const [base = [], ours = [], theirs = []] = files.map((blocks) =>
    blocks.filter((block) => block.kind === kind),
  );
  const taken = new Set(ours.map(idOf));
  for (const resource of paired(kind, base, ours, theirs)) {
    let id = resource.ours === undefined ? '' : idOf(resource.ours);
    if (resource.ours === undefined) {
      const first = resource.base ?? resource.theirs;
      id = freeId(first === undefined ? '' : idOf(first), taken);
      taken.add(id);
    }
    for (const [side, block] of [resource.base, resource.ours, resource.theirs].entries()) {
      if (block !== undefined && idOf(block) !== id) {
        renames[side]?.[kind].set(idOf(block), id);
      }
    }
  }
}

/** Gives one resource one id in all three files, and two resources two, keeping ours. */
export function withSharedIds(files: readonly [Block[], Block[], Block[]]): [Block[], Block[], Block[]] {
  const renames: [Renames, Renames, Renames] = [
    { ext_resource: new Map(), sub_resource: new Map() },
    { ext_resource: new Map(), sub_resource: new Map() },
    { ext_resource: new Map(), sub_resource: new Map() },
  ];
  renamesFor('ext_resource', files, renames);
  renamesFor('sub_resource', files, renames);
  const [base, ours, theirs] = files;
  return [
    base.map((block) => renamed(block, renames[0])),
    ours.map((block) => renamed(block, renames[1])),
    theirs.map((block) => renamed(block, renames[2])),
  ];
}
