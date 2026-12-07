/**
 * Object counts by class from the engine's object snapshot (`modules/objectdb_profiler`, 4.7.2),
 * and the snapshots kept here. The game sends its deflated objects in slices. Inflated: a header
 * Dictionary, then four entries per object: id, class, properties and a collector Dictionary
 * (ref_count or node_name).
 */

import { inflateSync } from 'node:zlib';
import { declaredClasses } from './class-cache.js';
import { decodeVariant, type GodotValue } from './godot-variant.js';
import { isRecord } from './records.js';

/**
 * How many bytes each slice asks for. The game queues at most 8 MiB to send, and a small slice
 * costs only a frame more.
 */
export const SNAPSHOT_SLICE_BYTES = 64 << 10;

/**
 * The start that gives a game this server holds the debugger of. The editor plays a headless or
 * silent start itself where the project's run arguments make its games headless, and its debugger
 * is then the editor's.
 */
export const SPAWNING_START =
  'editor_run start with headless: true and any of args, engineArgs, env or savesIn. The editor cannot hand a game any of them, so this server starts it and holds its debugger, which takes the snapshot';

type ObjectKind = 'RefCounted' | 'Node' | 'Object';

interface CountedClass {
  readonly engineClass: string;
  readonly script: string | null;
  readonly kind: ObjectKind;
  readonly count: number;
}

export interface SnapshotCounts {
  readonly classes: readonly CountedClass[];
  /**
   * How many objects have a script with no file that no script in the snapshot declares as an inner
   * class. They are counted under their engine class.
   */
  readonly unnamed: number;
  readonly bytes: number;
  readonly memoryBytes?: number;
}

type Entries = readonly (readonly [GodotValue, GodotValue])[];

// A type guard, because Array.isArray does not narrow a union holding a readonly array.
function isList(value: GodotValue | undefined): value is readonly GodotValue[] {
  return Array.isArray(value);
}

function entriesOf(value: GodotValue | undefined): Entries | null {
  if (value === undefined || value === null || typeof value !== 'object' || isList(value)) {
    return null;
  }
  return value.kind === 'dictionary' && 'entries' in value ? value.entries : null;
}

function hasKey(entries: Entries, key: string): boolean {
  return entries.some(([name]) => name === key);
}

/** An object id as the game sends it, unsigned. An object's own id comes signed, a reference to it unsigned. */
function normalId(value: GodotValue | undefined): string | null {
  let raw: unknown = value;
  if (isRecordValue(value) && 'values' in value) {
    raw = value.values[0];
  }
  if (typeof raw === 'number' || typeof raw === 'bigint' || typeof raw === 'string') {
    try {
      return BigInt.asUintN(64, BigInt(raw)).toString();
    } catch {
      return null;
    }
  }
  return null;
}

function isRecordValue(
  value: GodotValue | undefined,
): value is Exclude<GodotValue, null | boolean | number | string | readonly GodotValue[]> {
  return value !== null && value !== undefined && typeof value === 'object' && !isList(value);
}

function idOf(value: GodotValue | undefined): string | null {
  return isRecordValue(value) && value.kind === 'Object' ? normalId(value) : null;
}

/** The value of the property [param name] in a property list, or undefined. */
function propertyValue(properties: GodotValue | undefined, name: string): GodotValue | undefined {
  const found = (isList(properties) ? properties : []).find((one) => isList(one) && one[0] === name);
  return isList(found) ? found[5] : undefined;
}

/**
 * The path of the script a property list names, or its object id when it has no file, as an inner
 * class's has none.
 */
function scriptOf(properties: GodotValue | undefined): { path: string | null; id: string | null } {
  const value = propertyValue(properties, 'script');
  if (typeof value === 'string') {
    return { path: value === '' ? null : value, id: null };
  }
  const id = idOf(value);
  return { path: null, id: id === '0' ? null : id };
}

interface ScriptObject {
  readonly path: string;
  readonly inner: readonly (readonly [string, string])[];
}

/** The scripts a script's constants hold by object id, as constant name and id. */
function scriptConstants(properties: readonly GodotValue[]): [string, string][] {
  const held: [string, string][] = [];
  for (const one of properties) {
    const name = isList(one) && typeof one[0] === 'string' ? one[0] : '';
    const child = isList(one) && name.startsWith('Constants/') ? idOf(one[5]) : null;
    if (child !== null) {
      held.push([name.slice('Constants/'.length), child]);
    }
  }
  return held;
}

/** Every GDScript object of the snapshot by id, with the scripts its constants hold. */
function scriptObjects(all: readonly GodotValue[]): Map<string, ScriptObject> {
  const scripts = new Map<string, ScriptObject>();
  for (let at = 1; at < all.length; at += 4) {
    const properties = all[at + 2];
    const id = normalId(all[at]);
    if (all[at + 1] !== 'GDScript' || id === null || !isList(properties)) {
      continue;
    }
    const path = propertyValue(properties, 'resource_path');
    scripts.set(id, { path: typeof path === 'string' ? path : '', inner: scriptConstants(properties) });
  }
  return scripts;
}

/**
 * The inner classes the snapshot's scripts declare, by object id, each as its outer script's path
 * and the chain of inner class names, `res://gait.gd::Limb::Deep`. An outer script's constants
 * hold its inner classes, and the snapshot holds those scripts as objects of their own.
 */
function innerClassNames(all: readonly GodotValue[]): Map<string, string> {
  const scripts = scriptObjects(all);
  const names = new Map<string, string>();
  const name = (id: string, prefix: string): void => {
    for (const [child, childId] of scripts.get(id)?.inner ?? []) {
      if (scripts.get(childId)?.path === '' && !names.has(childId)) {
        names.set(childId, `${prefix}::${child}`);
        name(childId, `${prefix}::${child}`);
      }
    }
  };
  for (const [id, one] of scripts) {
    if (one.path !== '') {
      name(id, one.path);
    }
  }
  return names;
}

function kindOf(extra: Entries): ObjectKind {
  if (hasKey(extra, 'ref_count')) {
    return 'RefCounted';
  }
  return hasKey(extra, 'node_name') ? 'Node' : 'Object';
}

function resolvedScript(
  properties: GodotValue | undefined,
  inner: ReadonlyMap<string, string>,
): { path: string | null; unresolved: boolean } {
  const found = scriptOf(properties);
  const path = found.path ?? (found.id === null ? null : (inner.get(found.id) ?? null));
  return { path, unresolved: found.id !== null && path === null };
}

export function countSnapshot(compressed: Uint8Array): SnapshotCounts {
  const all = decodeVariant(inflateSync(compressed));
  if (!isList(all) || entriesOf(all[0]) === null || (all.length - 1) % 4 !== 0) {
    throw new RangeError('the snapshot is not a header followed by four entries for each object');
  }
  const counted = new Map<
    string,
    { engineClass: string; script: string | null; kind: ObjectKind; count: number }
  >();
  const inner = innerClassNames(all);
  let unnamed = 0;
  for (let at = 1; at < all.length; at += 4) {
    const engineClass = all[at + 1];
    const extra = entriesOf(all[at + 3]);
    if (typeof engineClass !== 'string' || extra === null) {
      throw new RangeError(
        `object ${(at - 1) / 4} of the snapshot is not an id, class, properties and extra`,
      );
    }
    const { path, unresolved } = resolvedScript(all[at + 2], inner);
    unnamed += unresolved ? 1 : 0;
    const key = `${engineClass}\n${path ?? ''}`;
    const one = counted.get(key) ?? { engineClass, script: path, kind: kindOf(extra), count: 0 };
    one.count += 1;
    counted.set(key, one);
  }
  const memory = entriesOf(all[0])?.find(([name]) => name === 'mem_usage')?.[1];
  return {
    classes: [...counted.values()],
    bytes: compressed.length,
    unnamed,
    ...(typeof memory === 'number' ? { memoryBytes: memory } : {}),
  };
}

export function isSnapshotCounts(value: unknown): value is SnapshotCounts {
  return (
    isRecord(value) &&
    Array.isArray(value['classes']) &&
    typeof value['bytes'] === 'number' &&
    typeof value['unnamed'] === 'number'
  );
}

interface NamedClass {
  readonly class: string;
  readonly kind: ObjectKind;
  readonly count: number;
  readonly engineClass?: string;
}

interface Totals {
  readonly objects: number;
  readonly refCounted: number;
  readonly nodes: number;
}

export interface KeptSnapshot {
  readonly id: string;
  /** Which run it came from: the address of that run's keeper, which no other run has. */
  readonly run: string;
  readonly pid: number | null;
  readonly takenAt: string;
  readonly classes: readonly NamedClass[];
  readonly totals: Totals;
  readonly unnamed: number;
  readonly bytes: number;
  readonly memoryBytes?: number;
}

function unnamedNote(counted: string): string {
  return `${counted} a script with no file that no script in the snapshot declares as an inner class, so they are counted under their native class.`;
}

/** `Gait.Limb` for an inner class of a script with a class_name, else `res://gait.gd::Limb`. */
function scriptName(script: string, names: ReadonlyMap<string, string>): string {
  const [path = script, ...chain] = script.split('::');
  const declared = names.get(path);
  if (chain.length === 0) {
    return declared ?? script;
  }
  return declared === undefined ? script : [declared, ...chain].join('.');
}

/**
 * [param counts] by the names a caller knows its classes by. The engine names a scripted object by
 * its engine class alone, so the script's class_name tells one custom Resource from another.
 */
function namedClasses(counts: SnapshotCounts, projectPath: string): NamedClass[] {
  const names = new Map<string, string>();
  if (projectPath !== '') {
    for (const [name, script] of declaredClasses(projectPath)) {
      names.set(script, name);
    }
  }
  const named = new Map<string, NamedClass>();
  for (const one of counts.classes) {
    const name = one.script === null ? one.engineClass : scriptName(one.script, names);
    const before = named.get(name);
    named.set(name, {
      class: name,
      kind: one.kind,
      count: (before?.count ?? 0) + one.count,
      ...(one.script === null ? {} : { engineClass: one.engineClass }),
    });
  }
  return [...named.values()].toSorted((a, b) => b.count - a.count || a.class.localeCompare(b.class));
}

function totalsOf(classes: readonly NamedClass[]): Totals {
  const sum = (kind?: ObjectKind): number =>
    classes.filter((one) => kind === undefined || one.kind === kind).reduce((all, one) => all + one.count, 0);
  return { objects: sum(), refCounted: sum('RefCounted'), nodes: sum('Node') };
}

export interface DiffRefusal {
  readonly refused: string;
  readonly solutions: readonly string[];
}

const TAKE_ONE = 'debug_objects snapshot takes a snapshot of the running game and names its id';

export class SnapshotStore {
  private readonly kept = new Map<string, KeptSnapshot>();
  private taken = 0;

  keep(run: string, pid: number | null, counts: SnapshotCounts, projectPath: string): KeptSnapshot {
    this.taken += 1;
    const classes = namedClasses(counts, projectPath);
    const snapshot: KeptSnapshot = {
      id: `s${this.taken}`,
      run,
      pid,
      takenAt: new Date().toISOString(),
      classes,
      totals: totalsOf(classes),
      unnamed: counts.unnamed,
      bytes: counts.bytes,
      ...(counts.memoryBytes === undefined ? {} : { memoryBytes: counts.memoryBytes }),
    };
    this.kept.set(snapshot.id, snapshot);
    return snapshot;
  }

  find(id: string): KeptSnapshot | DiffRefusal {
    const found = this.kept.get(id);
    if (found !== undefined) {
      return found;
    }
    const held = [...this.kept.keys()];
    return {
      refused: `No snapshot is kept as ${JSON.stringify(id)}. ${
        held.length === 0
          ? 'None has been taken since this server started.'
          : `The ones kept are ${held.join(', ')}.`
      }`,
      solutions: [TAKE_ONE],
    };
  }
}

export function mismatchedRuns(before: KeptSnapshot, after: KeptSnapshot): DiffRefusal | null {
  if (before.run === after.run) {
    return null;
  }
  return {
    refused: `${before.id} was taken in an earlier run of the game than ${after.id}${
      before.pid === null || after.pid === null ? '' : ` (process ${before.pid}, then ${after.pid})`
    }. Each run makes its objects afresh, so counts from two runs do not show what one action kept.`,
    solutions: [`${TAKE_ONE}. Take one before the action and one after it, in the same run`],
  };
}

export function snapshotAnswer(snapshot: KeptSnapshot): Record<string, unknown> {
  return {
    snapshot: snapshot.id,
    pid: snapshot.pid,
    takenAt: snapshot.takenAt,
    ...snapshot.totals,
    bytes: snapshot.bytes,
    ...(snapshot.memoryBytes === undefined ? {} : { memoryBytes: snapshot.memoryBytes }),
    classes: snapshot.classes,
    ...(snapshot.unnamed === 0
      ? {}
      : {
          note: unnamedNote(snapshot.unnamed === 1 ? '1 object has' : `${snapshot.unnamed} objects have`),
        }),
  };
}

export function diffAnswer(before: KeptSnapshot, after: KeptSnapshot): Record<string, unknown> {
  const was = new Map(before.classes.map((one) => [one.class, one]));
  const now = new Map(after.classes.map((one) => [one.class, one]));
  const changed = [...new Set([...was.keys(), ...now.keys()])]
    .map((name) => {
      const then = was.get(name)?.count ?? 0;
      const later = now.get(name)?.count ?? 0;
      const kind = now.get(name)?.kind ?? was.get(name)?.kind ?? 'Object';
      return { class: name, kind, before: then, after: later, change: later - then };
    })
    .filter((one) => one.change !== 0)
    .toSorted((a, b) => Math.abs(b.change) - Math.abs(a.change) || a.class.localeCompare(b.class));
  const move = (field: keyof Totals): Record<string, number> => ({
    before: before.totals[field],
    after: after.totals[field],
    change: after.totals[field] - before.totals[field],
  });
  return {
    before: before.id,
    after: after.id,
    objects: move('objects'),
    refCounted: move('refCounted'),
    nodes: move('nodes'),
    changed,
    unchangedClasses: new Set([...was.keys(), ...now.keys()]).size - changed.length,
    ...(before.unnamed === 0 && after.unnamed === 0
      ? {}
      : {
          note: unnamedNote(
            `Objects of ${before.id} (${before.unnamed}) and of ${after.id} (${after.unnamed}) have`,
          ),
        }),
  };
}
