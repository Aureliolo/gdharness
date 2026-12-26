import { containerTypeOf, type GodotValue, TYPE_NAMES } from './godot-variant.js';

export interface DebugFrame {
  readonly id: number;
  readonly name: string;
  readonly line: number;
  readonly script: string;
}

interface DebugVariable {
  readonly name: string;
  readonly value: string;
  readonly type: string;
}

export interface DebugScope {
  readonly name: 'Locals' | 'Members' | 'Globals';
  readonly variables: readonly DebugVariable[];
}

export const SCOPES: readonly DebugScope['name'][] = ['Locals', 'Members', 'Globals'];

const ELEMENTS_SHOWN = 20;

export function isList(value: GodotValue): value is readonly GodotValue[] {
  return Array.isArray(value);
}

function shownFloat(float: number): string {
  if (Number.isNaN(float)) {
    return 'nan';
  }
  if (!Number.isFinite(float)) {
    return float > 0 ? 'inf' : '-inf';
  }
  if (Object.is(float, -0)) {
    return '-0.0';
  }
  const text = String(float);
  return Number.isInteger(float) && !text.includes('e') ? `${text}.0` : text;
}

export function shownValue(value: GodotValue, typeHint = '', inside = false): string {
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'string') {
    return inside ? JSON.stringify(value) : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (isList(value)) {
    return shownList(value, inside);
  }
  if (value.kind === 'dictionary' && 'entries' in value) {
    return shownDictionary(value.entries);
  }
  if (!('values' in value)) {
    return value.kind;
  }
  return shownParts(value, typeHint, inside);
}

function shownList(value: readonly GodotValue[], inside: boolean): string {
  const shown = value.slice(0, ELEMENTS_SHOWN).map((each) => shownValue(each, '', true));
  const more = value.length - shown.length;
  const text = `[${shown.join(', ')}${more > 0 ? `, and ${more} more` : ''}]`;
  const packed = inside ? containerTypeOf(value) : undefined;
  return packed?.startsWith('Packed') === true ? `${packed}(${text})` : text;
}

function shownDictionary(entries: readonly (readonly [GodotValue, GodotValue])[]): string {
  const shown = entries
    .slice(0, ELEMENTS_SHOWN)
    .map(([key, each]) => `${shownValue(key, '', true)}: ${shownValue(each, '', true)}`);
  const more = entries.length - shown.length;
  return `{${shown.join(', ')}${more > 0 ? `, and ${more} more` : ''}}`;
}

function shownParts(
  value: { readonly kind: string; readonly values: readonly (number | string)[] },
  typeHint: string,
  inside: boolean,
): string {
  const [first] = value.values;
  switch (value.kind) {
    case 'Object':
      return `<${typeHint === '' ? 'Object' : typeHint}#${String(first)}>`;
    case 'float':
      return shownFloat(Number(first));
    case 'int':
      return String(first);
    case 'StringName':
      return inside ? `&${JSON.stringify(String(first))}` : String(first);
    case 'NodePath':
      return inside ? `^${JSON.stringify(String(first))}` : String(first);
    default:
      return `${value.kind}(${value.values.join(', ')})`;
  }
}

export function typeNamed(
  type: GodotValue | undefined,
  hint: GodotValue | undefined,
  value: GodotValue = null,
): string {
  if (typeof hint === 'string' && hint !== '') {
    return hint;
  }
  return (
    containerTypeOf(value) ?? (typeof type === 'number' ? (TYPE_NAMES[type] ?? String(type)) : 'Variant')
  );
}

export interface ScopeBuilder {
  readonly name: DebugScope['name'];
  readonly variables: DebugVariable[];
}

export function addFrameValue(scopes: readonly ScopeBuilder[], data: readonly GodotValue[]): void {
  const [name, scope, type, value, hint] = data;
  const named = typeof name === 'string' ? name : shownValue(name ?? null);
  if (named.startsWith('@')) {
    return;
  }
  scopes[typeof scope === 'number' ? scope : 0]?.variables.push({
    name: named,
    value: shownValue(value ?? null, typeof hint === 'string' ? hint : ''),
    type: typeNamed(type, hint, value),
  });
}

export function framesOf(data: readonly GodotValue[]): DebugFrame[] {
  const frames: DebugFrame[] = [];
  for (let at = 1; at + 2 < data.length; at += 3) {
    const [script, line, name] = [data[at], data[at + 1], data[at + 2]];
    if (typeof script !== 'string' || typeof line !== 'number' || typeof name !== 'string') {
      break;
    }
    frames.push({ id: frames.length, name, line, script });
  }
  return frames;
}
