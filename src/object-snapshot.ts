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
   * How many objects have a script with no file, such as an inner class's. The game names that
   * script by an id alone, so they are counted under their engine class, as the editor's ObjectDB
   * Profiler does.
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

function idOf(value: GodotValue | undefined): string | null {
  if (value === null || value === undefined || typeof value !== 'object' || isList(value)) {
    return null;
  }
  const first = value.kind === 'Object' && 'values' in value ? value.values[0] : undefined;
  return typeof first === 'string' ? first : null;
}

/**
 * The path of the script a property list names, or null. A script without a file, such as an inner
 * class's, is sent as an object id, which names nothing on its own.
 */
function scriptOf(properties: GodotValue | undefined): { path: string | null; unnamed: boolean } {
  for (const property of isList(properties) ? properties : []) {
    if (isList(property) && property[0] === 'script') {
      const value = property[5];
      if (typeof value === 'string') {
        return { path: value === '' ? null : value, unnamed: false };
      }
      const id = idOf(value);
      return { path: null, unnamed: id !== null && id !== '0' };
    }
  }
  return { path: null, unnamed: false };
}

function kindOf(extra: Entries): ObjectKind {
  if (hasKey(extra, 'ref_count')) {
    return 'RefCounted';
  }
  return hasKey(extra, 'node_name') ? 'Node' : 'Object';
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
  let unnamed = 0;
  for (let at = 1; at < all.length; at += 4) {
    const engineClass = all[at + 1];
    const extra = entriesOf(all[at + 3]);
    if (typeof engineClass !== 'string' || extra === null) {
      throw new RangeError(
        `object ${(at - 1) / 4} of the snapshot is not an id, class, properties and extra`,
      );
    }
    const script = scriptOf(all[at + 2]);
    unnamed += script.unnamed ? 1 : 0;
    const key = `${engineClass}\n${script.path ?? ''}`;
    const one = counted.get(key) ?? { engineClass, script: script.path, kind: kindOf(extra), count: 0 };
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
  return `${counted} a script with no file, such as an inner class's, which the game names only by an id, so they are counted under their native class.`;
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
    const name = one.script === null ? one.engineClass : (names.get(one.script) ?? one.script);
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
