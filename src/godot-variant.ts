import { errorMessage } from './errors.js';

export type GodotValue =
  null | boolean | number | string | readonly GodotValue[] | GodotDictionary | GodotOther;

interface GodotDictionary {
  readonly kind: 'dictionary';
  readonly entries: readonly (readonly [GodotValue, GodotValue])[];
}

interface GodotOther {
  readonly kind: string;
  readonly values: readonly (number | string)[];
}

const NIL = 0;
const BOOL = 1;
const INT = 2;
const FLOAT = 3;
const STRING = 4;
const ARRAY = 28;
const FLAG_64 = 1 << 16;

const MATH: Readonly<
  Record<number, { readonly name: string; readonly count: number; readonly ints?: true }>
> = {
  5: { name: 'Vector2', count: 2 },
  6: { name: 'Vector2i', count: 2, ints: true },
  7: { name: 'Rect2', count: 4 },
  8: { name: 'Rect2i', count: 4, ints: true },
  9: { name: 'Vector3', count: 3 },
  10: { name: 'Vector3i', count: 3, ints: true },
  11: { name: 'Transform2D', count: 6 },
  12: { name: 'Vector4', count: 4 },
  13: { name: 'Vector4i', count: 4, ints: true },
  14: { name: 'Plane', count: 4 },
  15: { name: 'Quaternion', count: 4 },
  16: { name: 'AABB', count: 6 },
  17: { name: 'Basis', count: 9 },
  18: { name: 'Transform3D', count: 12 },
  19: { name: 'Projection', count: 16 },
};

const PACKED_VECTORS: Readonly<Record<number, number>> = { 35: 2, 36: 3, 38: 4 };

class Reader {
  private offset = 0;
  private readonly view: DataView;

  constructor(view: DataView) {
    this.view = view;
  }

  get remaining(): number {
    return this.view.byteLength - this.offset;
  }

  private need(bytes: number): void {
    if (bytes > this.remaining) {
      throw new RangeError(
        `a value runs past the end of its message (${bytes} bytes wanted, ${this.remaining} left)`,
      );
    }
  }

  u32(): number {
    this.need(4);
    const value = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return value;
  }

  i32(): number {
    this.need(4);
    const value = this.view.getInt32(this.offset, true);
    this.offset += 4;
    return value;
  }

  i64(): number | GodotOther {
    this.need(8);
    const value = this.view.getBigInt64(this.offset, true);
    this.offset += 8;
    const near = Number(value);
    return Number.isSafeInteger(near) ? near : { kind: 'int', values: [value.toString()] };
  }

  id(): string {
    this.need(8);
    const value = this.view.getBigUint64(this.offset, true);
    this.offset += 8;
    return value.toString();
  }

  f32(): number {
    this.need(4);
    const value = this.view.getFloat32(this.offset, true);
    this.offset += 4;
    if (!Number.isFinite(value) || value === 0) {
      return value;
    }
    for (let digits = 1; digits < 9; digits += 1) {
      const shorter = Number(value.toPrecision(digits));
      if (Math.fround(shorter) === value) {
        return shorter;
      }
    }
    return value;
  }

  f64(): number {
    this.need(8);
    const value = this.view.getFloat64(this.offset, true);
    this.offset += 8;
    return value;
  }

  real(wide: boolean): number {
    return wide ? this.f64() : this.f32();
  }

  bytes(count: number): Uint8Array {
    this.need(count);
    const out = new Uint8Array(this.view.buffer, this.view.byteOffset + this.offset, count);
    this.offset += count;
    return out;
  }

  string(): string {
    const length = this.u32();
    const text = new TextDecoder().decode(this.bytes(length));
    this.bytes((4 - (length % 4)) % 4);
    return text;
  }
}

const MAX_DEPTH = 1024;

export const TYPE_NAMES: readonly string[] = [
  'Nil',
  'bool',
  'int',
  'float',
  'String',
  'Vector2',
  'Vector2i',
  'Rect2',
  'Rect2i',
  'Vector3',
  'Vector3i',
  'Transform2D',
  'Vector4',
  'Vector4i',
  'Plane',
  'Quaternion',
  'AABB',
  'Basis',
  'Transform3D',
  'Projection',
  'Color',
  'StringName',
  'NodePath',
  'RID',
  'Object',
  'Callable',
  'Signal',
  'Dictionary',
  'Array',
  'PackedByteArray',
  'PackedInt32Array',
  'PackedInt64Array',
  'PackedFloat32Array',
  'PackedFloat64Array',
  'PackedStringArray',
  'PackedVector2Array',
  'PackedVector3Array',
  'PackedColorArray',
  'PackedVector4Array',
];

const CONTAINER_TYPES = new WeakMap<object, string>();

export function containerTypeOf(value: GodotValue): string | undefined {
  return value !== null && typeof value === 'object' ? CONTAINER_TYPES.get(value) : undefined;
}

function packed<Element extends GodotValue>(type: number, array: Element[]): Element[] {
  CONTAINER_TYPES.set(array, TYPE_NAMES[type] ?? String(type));
  return array;
}

function containerType(reader: Reader, kind: number): string | null {
  if (kind === 1) {
    const type = reader.u32();
    return TYPE_NAMES[type] ?? String(type);
  }
  if (kind === 2 || kind === 3) {
    const named = reader.string();
    return named === 'EncodedObjectAsID' ? 'Object' : named;
  }
  return null;
}

interface Decoding {
  readonly faithful: boolean;
}

function decodeValue(reader: Reader, depth: number, how: Decoding = { faithful: false }): GodotValue {
  if (depth > MAX_DEPTH) {
    throw new RangeError('a value nests deeper than the engine allows');
  }
  const header = reader.u32();
  const type = header & 0xff;
  const wide = (header & FLAG_64) !== 0;
  const fixed = decodeMathOrVector(reader, type, wide);
  if (fixed !== undefined) {
    return fixed;
  }
  const simple = decodeSimple(reader, type, wide, how);
  if (simple !== undefined) {
    return simple;
  }
  const named = decodeNamedType(reader, type, header);
  if (named !== undefined) {
    return named;
  }
  switch (type) {
    case 27:
      return decodeDictionary(reader, header, depth, how);
    case ARRAY:
      return decodeTypedArray(reader, header, depth, how);
    case 29:
    case 30:
    case 31:
    case 32:
    case 33:
    case 34:
    case 37:
      return decodePacked(reader, type);
    default:
      throw new RangeError(`a value of type ${type}, which Godot 4.7 does not have`);
  }
}

function decodeSimple(reader: Reader, type: number, wide: boolean, how: Decoding): GodotValue | undefined {
  switch (type) {
    case NIL:
      return null;
    case BOOL:
      return reader.u32() !== 0;
    case INT:
      return wide ? reader.i64() : reader.i32();
    case FLOAT: {
      const float = wide ? reader.f64() : reader.f32();
      return how.faithful ? { kind: 'float', values: [float] } : float;
    }
    case STRING:
      return reader.string();
    case 21: {
      const name = reader.string();
      return how.faithful ? { kind: 'StringName', values: [name] } : name;
    }
    default:
      return undefined;
  }
}

function decodeNamedType(reader: Reader, type: number, header: number): GodotValue | undefined {
  switch (type) {
    case 20:
      return { kind: 'Color', values: [reader.f32(), reader.f32(), reader.f32(), reader.f32()] };
    case 22:
      return decodeNodePath(reader);
    case 23:
      return { kind: 'RID', values: [reader.id()] };
    case 24:
      if ((header & FLAG_64) === 0) {
        throw new RangeError('a full object, which this reader does not take');
      }
      return { kind: 'Object', values: [reader.id()] };
    case 25:
      return { kind: 'Callable', values: [] };
    case 26:
      return { kind: 'Signal', values: [reader.string(), reader.id()] };
    default:
      return undefined;
  }
}

function decodeMathOrVector(reader: Reader, type: number, wide: boolean): GodotValue | undefined {
  const math = MATH[type];
  if (math !== undefined) {
    return {
      kind: math.name,
      values: Array.from({ length: math.count }, () =>
        math.ints === true ? reader.i32() : reader.real(wide),
      ),
    };
  }
  const vectorWidth = PACKED_VECTORS[type];
  if (vectorWidth !== undefined) {
    const count = reader.u32();
    return packed(
      type,
      Array.from({ length: count }, () => ({
        kind: `Vector${vectorWidth}`,
        values: Array.from({ length: vectorWidth }, () => reader.real(wide)),
      })),
    );
  }
  return undefined;
}

function decodeNodePath(reader: Reader): GodotValue {
  const first = reader.u32();
  if ((first & 0x80000000) === 0) {
    throw new RangeError('a node path in the format before 3.0');
  }
  const names = first & 0x7fffffff;
  let subnames = reader.u32();
  const flags = reader.u32();
  if ((flags & 2) !== 0) {
    subnames += 1;
  }
  const named = Array.from({ length: names }, () => reader.string());
  const sub = Array.from({ length: subnames }, () => reader.string());
  const path = `${(flags & 1) !== 0 ? '/' : ''}${named.join('/')}${sub.map((one) => `:${one}`).join('')}`;
  return { kind: 'NodePath', values: [path] };
}

function decodeDictionary(reader: Reader, header: number, depth: number, how: Decoding): GodotValue {
  const keys = containerType(reader, (header >> 16) & 0b11);
  const values = containerType(reader, (header >> 18) & 0b11);
  const count = reader.u32() & 0x7fffffff;
  const entries: [GodotValue, GodotValue][] = [];
  for (let index = 0; index < count; index += 1) {
    const key = decodeValue(reader, depth + 1, how);
    entries.push([key, decodeValue(reader, depth + 1, how)]);
  }
  const dictionary: GodotDictionary = { kind: 'dictionary', entries };
  if (keys !== null || values !== null) {
    CONTAINER_TYPES.set(dictionary, `Dictionary[${keys ?? 'Variant'}, ${values ?? 'Variant'}]`);
  }
  return dictionary;
}

function decodeTypedArray(reader: Reader, header: number, depth: number, how: Decoding): GodotValue {
  const element = containerType(reader, (header >> 16) & 0b11);
  const count = reader.u32() & 0x7fffffff;
  const array = Array.from({ length: count }, () => decodeValue(reader, depth + 1, how));
  if (element !== null) {
    CONTAINER_TYPES.set(array, `Array[${element}]`);
  }
  return array;
}

function decodePacked(reader: Reader, type: number): GodotValue {
  switch (type) {
    case 29: {
      const count = reader.u32();
      const bytes = [...reader.bytes(count)];
      reader.bytes((4 - (count % 4)) % 4);
      return packed(type, bytes);
    }
    case 30:
      return packed(
        type,
        Array.from({ length: reader.u32() }, () => reader.i32()),
      );
    case 31:
      return packed(
        type,
        Array.from({ length: reader.u32() }, () => reader.i64()),
      );
    case 32:
      return packed(
        type,
        Array.from({ length: reader.u32() }, () => reader.f32()),
      );
    case 33:
      return packed(
        type,
        Array.from({ length: reader.u32() }, () => reader.f64()),
      );
    case 34:
      return packed(
        type,
        Array.from({ length: reader.u32() }, () => reader.string().replace(/\0$/, '')),
      );
    default:
      return packed(
        type,
        Array.from({ length: reader.u32() }, () => ({
          kind: 'Color',
          values: [reader.f32(), reader.f32(), reader.f32(), reader.f32()],
        })),
      );
  }
}

export function decodeVariant(bytes: Uint8Array, faithful = false): GodotValue {
  const reader = new Reader(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  const value = decodeValue(reader, 0, { faithful });
  if (reader.remaining !== 0) {
    throw new RangeError(`${reader.remaining} bytes left over after the value`);
  }
  return value;
}

export type SentValue = null | boolean | number | bigint | string | readonly SentValue[];

function pushU32(out: number[], value: number): void {
  out.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
}

function encodeInt(out: number[], value: bigint): void {
  if (value < -(2n ** 63n) || value >= 2n ** 63n) {
    throw new RangeError(`${value} does not fit a 64-bit int`);
  }
  const view = new DataView(new ArrayBuffer(8));
  if (value >= -0x80000000n && value <= 0x7fffffffn) {
    pushU32(out, INT);
    view.setInt32(0, Number(value), true);
    out.push(...new Uint8Array(view.buffer, 0, 4));
  } else {
    pushU32(out, INT | FLAG_64);
    view.setBigInt64(0, value, true);
    out.push(...new Uint8Array(view.buffer));
  }
}

function encodeNumber(out: number[], value: number): void {
  if (Number.isSafeInteger(value) && !Object.is(value, -0)) {
    encodeInt(out, BigInt(value));
  } else {
    const view = new DataView(new ArrayBuffer(8));
    pushU32(out, FLOAT | FLAG_64);
    view.setFloat64(0, value, true);
    out.push(...new Uint8Array(view.buffer));
  }
}

function encodeString(out: number[], value: string): void {
  const bytes = new TextEncoder().encode(value);
  pushU32(out, STRING);
  pushU32(out, bytes.length);
  out.push(...bytes, ...Array.from({ length: (4 - (bytes.length % 4)) % 4 }, () => 0));
}

function encodeInto(out: number[], value: SentValue): void {
  if (value === null) {
    pushU32(out, NIL);
  } else if (typeof value === 'boolean') {
    pushU32(out, BOOL);
    pushU32(out, value ? 1 : 0);
  } else if (typeof value === 'number') {
    encodeNumber(out, value);
  } else if (typeof value === 'bigint') {
    encodeInt(out, value);
  } else if (typeof value === 'string') {
    encodeString(out, value);
  } else {
    pushU32(out, ARRAY);
    pushU32(out, value.length);
    for (const element of value) {
      encodeInto(out, element);
    }
  }
}

function encodeVariant(value: SentValue): Uint8Array {
  const out: number[] = [];
  encodeInto(out, value);
  return Uint8Array.from(out);
}

export const MAIN_THREAD = 1;

export function framedCommand(message: string, data: readonly SentValue[], thread = MAIN_THREAD): Uint8Array {
  const body = encodeVariant([message, thread, data]);
  const framed = new Uint8Array(body.length + 4);
  new DataView(framed.buffer).setUint32(0, body.length, true);
  framed.set(body, 4);
  return framed;
}

export type DebuggerMessage =
  | { readonly message: string; readonly thread: number; readonly data: readonly GodotValue[] }
  | { readonly unreadable: string };

const MOST_MESSAGE_BYTES = (8 << 20) + 4;

export class DebuggerStream {
  private pending = new Uint8Array(0);
  private lost: string | null = null;

  push(chunk: Uint8Array): DebuggerMessage[] {
    if (this.lost !== null) {
      throw new RangeError(this.lost);
    }
    const joined = new Uint8Array(this.pending.length + chunk.length);
    joined.set(this.pending, 0);
    joined.set(chunk, this.pending.length);
    const out: DebuggerMessage[] = [];
    let at = 0;
    while (joined.length - at >= 4) {
      const length = new DataView(joined.buffer, joined.byteOffset + at, 4).getUint32(0, true);
      if (length > MOST_MESSAGE_BYTES) {
        this.lost = `a message of ${length} bytes, more than the engine sends`;
        this.pending = new Uint8Array(0);
        return out;
      }
      if (joined.length - at - 4 < length) {
        break;
      }
      out.push(readMessage(joined.subarray(at + 4, at + 4 + length)));
      at += 4 + length;
    }
    this.pending = joined.slice(at);
    return out;
  }
}

const SHOWN_VALUES: ReadonlySet<string> = new Set(['stack_frame_var', 'evaluation_return']);

function readMessage(body: Uint8Array): DebuggerMessage {
  let value: GodotValue;
  try {
    value = decodeVariant(body);
  } catch (error) {
    return { unreadable: errorMessage(error) };
  }
  if (!Array.isArray(value) || value.length !== 3) {
    return { unreadable: 'a message that is not [message, thread, data]' };
  }
  const [message, thread, data] = value as readonly GodotValue[];
  if (typeof message !== 'string' || typeof thread !== 'number' || !Array.isArray(data)) {
    return { unreadable: 'a message whose name, thread or data is the wrong type' };
  }
  const shown = SHOWN_VALUES.has(message) ? decodeVariant(body, true) : null;
  if (Array.isArray(shown)) {
    const [, , values] = shown as readonly GodotValue[];
    if (Array.isArray(values)) {
      return { message, thread, data: values as readonly GodotValue[] };
    }
  }
  return { message, thread, data: data as readonly GodotValue[] };
}
