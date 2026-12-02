import type { ToolResponse } from '../answer-json.js';
import { nearest } from '../nearest.js';
import { isRecord } from '../records.js';
import type { GodotServer } from '../server.js';
import { SERVER_VERSION } from '../server-version.js';
import { type OperationParams, readString } from '../tool-args.js';
import { argumentsOf, opTakes, requiredSetsSaid, type ToolSpec } from '../tool-definitions.js';
import { argumentShape } from '../tool-reference.js';

function givenInASet(args: OperationParams, field: string): boolean {
  const value = Object.hasOwn(args, field) ? args[field] : undefined;
  return value !== undefined && value !== null && !(typeof value === 'string' && value.trim() === '');
}

function isOfType(value: unknown, kind: unknown): boolean {
  switch (kind) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isRecord(value);
    default:
      return true;
  }
}

const VALUE_NAMES: Readonly<Record<string, string>> = {
  string: 'a string',
  boolean: 'a boolean',
  object: 'an object',
};

export function describeValue(value: unknown): string {
  if (Array.isArray(value)) {
    return 'a list';
  }
  // The number itself, since the refusal a number meets is the wrong kind of number, as "integer, not a number".
  if (typeof value === 'number') {
    return String(value);
  }
  if (value === null) {
    return 'null';
  }
  return VALUE_NAMES[typeof value] ?? typeof value;
}

/**
 * Arguments not of their schema's type, walking into list elements and object fields. A schema
 * naming no type asks nothing. A field a closed object does not name is refused, as at the top,
 * since a silently dropped misspelling reads as an answer to the call.
 */
function wrongTypes(spec: ToolSpec, args: OperationParams): string[] {
  const op = opNamed(spec, args);
  return Object.entries(args).flatMap(([name, value]) =>
    misshapen(
      spec.parameters[name],
      value,
      name,
      op === null || (op !== undefined && opTakes(spec, op, name)),
    ),
  );
}

function opNamed(spec: ToolSpec, args: OperationParams): string | null | undefined {
  if (!spec.operations) {
    return null;
  }
  const requested = args['op'] ?? spec.defaultOperation;
  return typeof requested === 'string' && Object.hasOwn(spec.operations, requested) ? requested : undefined;
}

/** `whole` is false for an argument the op does not take, which is not asked for its missing fields. */
export function misshapen(schema: unknown, value: unknown, path: string, whole = true): string[] {
  if (!isRecord(schema) || value === undefined || value === null) {
    return [];
  }
  const declared = schema['type'];
  const wanted =
    typeof declared === 'string'
      ? [declared]
      : Array.isArray(declared)
        ? declared.filter((kind): kind is string => typeof kind === 'string')
        : [];
  if (wanted.length > 0 && !wanted.some((kind) => isOfType(value, kind))) {
    return [`${path} as ${wanted.join(' or ')}, not ${describeValue(value)}`];
  }
  if (Array.isArray(value)) {
    return value.flatMap((element, index) => misshapen(schema['items'], element, `${path}[${index}]`, whole));
  }
  if (!isRecord(value)) {
    return [];
  }
  const lacking = whole ? lacked(schema, value, path) : [];
  const properties = schema['properties'];
  if (!isRecord(properties)) {
    return lacking;
  }
  const unfit = Object.entries(value).flatMap(([field, held]) => {
    if (Object.hasOwn(properties, field)) {
      return misshapen(properties[field], held, `${path}.${field}`, whole);
    }
    if (schema['additionalProperties'] !== false) {
      return [];
    }
    const fields = Object.keys(properties);
    const close = nearest(field, fields);
    return [
      `${path} with only the fields ${fields.join(', ')}, and ${field} is none of them${close.length === 0 ? '' : ` (the nearest is ${close[0]})`}`,
    ];
  });
  return [...lacking, ...unfit];
}

/** The fields the schema requires and the value lacks, as one complaint, before an engine starts for a call already ruled out. */
function lacked(schema: Record<string, unknown>, value: Record<string, unknown>, path: string): string[] {
  const required = schema['required'];
  const missing = Array.isArray(required)
    ? required.filter(
        (field): field is string =>
          typeof field === 'string' && (!Object.hasOwn(value, field) || (value[field] ?? null) === null),
      )
    : [];
  if (missing.length === 0) {
    return [];
  }
  const properties = schema['properties'];
  const said = missing.map((field) => {
    const listed =
      isRecord(properties) && isRecord(properties[field]) ? properties[field]['enum'] : undefined;
    return Array.isArray(listed) ? `${field} (one of ${listed.join(', ')})` : field;
  });
  return [`${path} with its ${said.join(', ')}, which ${missing.length === 1 ? 'is' : 'are'} missing`];
}

/**
 * Strings outside the set their schema lists. A wrong type is visibly wrong. A misspelt value
 * survives every other check and reaches code that takes the default, with nothing in the answer
 * to say so. The walk follows the schema into elements and fields.
 */
function unlistedValues(schema: unknown, value: unknown, path: string): string[] {
  if (!isRecord(schema)) {
    return [];
  }
  const fields: Readonly<Record<string, unknown>> = schema;
  const listed = fields['enum'];
  if (Array.isArray(listed) && typeof value === 'string') {
    if (listed.includes(value)) {
      return [];
    }
    return [
      listed.length === 1
        ? `${path} only as ${String(listed[0])}, not ${JSON.stringify(value)}`
        : `${path} as one of ${listed.join(', ')}, not ${JSON.stringify(value)}`,
    ];
  }
  if (Array.isArray(value)) {
    return value.flatMap((element, index) => unlistedValues(fields['items'], element, `${path}[${index}]`));
  }
  const properties = fields['properties'];
  if (isRecord(properties) && isRecord(value)) {
    return Object.entries(value).flatMap(([field, held]) =>
      Object.hasOwn(properties, field) ? unlistedValues(properties[field], held, `${path}.${field}`) : [],
    );
  }
  return [];
}

function outsideTheirLists(spec: ToolSpec, args: OperationParams): string[] {
  return Object.entries(args).flatMap(([name, value]) => unlistedValues(spec.parameters[name], value, name));
}

/**
 * Numbers outside their schema's range and lists outside its size bounds. Such a number reaches a
 * reader that takes it as absent and applies the default. The walk follows the schema as
 * `unlistedValues` does.
 */
export function outOfBounds(schema: unknown, value: unknown, path: string): string[] {
  if (!isRecord(schema)) {
    return [];
  }
  if (typeof value === 'number') {
    // A schema naming a number type already refuses infinity and NaN. One naming none leaves the range as the only rule.
    const refusedByType =
      !Number.isFinite(value) && (schema['type'] === 'number' || schema['type'] === 'integer');
    const range = refusedByType ? undefined : outsideRange(schema, value);
    return range === undefined ? [] : [`${path} ${range}, not ${value}`];
  }
  if (Array.isArray(value)) {
    const count = outsideCount(schema, value.length);
    return [
      ...(count === undefined ? [] : [`${path} with ${count}, not ${value.length}`]),
      ...value.flatMap((element, index) => outOfBounds(schema['items'], element, `${path}[${index}]`)),
    ];
  }
  const properties = schema['properties'];
  if (isRecord(properties) && isRecord(value)) {
    return Object.entries(value).flatMap(([field, held]) =>
      Object.hasOwn(properties, field) ? outOfBounds(properties[field], held, `${path}.${field}`) : [],
    );
  }
  return [];
}

function outsideTheirBounds(spec: ToolSpec, args: OperationParams): string[] {
  return Object.entries(args).flatMap(([name, value]) => outOfBounds(spec.parameters[name], value, name));
}

export function unfitValues(spec: ToolSpec, args: OperationParams): string[] {
  return [...wrongTypes(spec, args), ...outsideTheirLists(spec, args), ...outsideTheirBounds(spec, args)];
}

function outsideCount(schema: Record<string, unknown>, count: number): string | undefined {
  const fewest = typeof schema['minItems'] === 'number' ? schema['minItems'] : undefined;
  const most = typeof schema['maxItems'] === 'number' ? schema['maxItems'] : undefined;
  if (!((fewest !== undefined && count < fewest) || (most !== undefined && count > most))) {
    return undefined;
  }
  const items = (held: number | undefined): string => (held === 1 ? '1 item' : `${held} items`);
  if (fewest !== undefined && most !== undefined) {
    return fewest === most ? items(fewest) : `${fewest} to ${most} items`;
  }
  return fewest !== undefined ? `${items(fewest)} or more` : `${items(most)} or fewer`;
}

function outsideRange(schema: Record<string, unknown>, value: number): string | undefined {
  const above = schema['exclusiveMinimum'];
  if (typeof above === 'number' && value <= above) {
    return `above ${above}`;
  }
  const least = typeof schema['minimum'] === 'number' ? schema['minimum'] : undefined;
  const most = typeof schema['maximum'] === 'number' ? schema['maximum'] : undefined;
  if (!((least !== undefined && value < least) || (most !== undefined && value > most))) {
    return undefined;
  }
  return least !== undefined && most !== undefined
    ? `from ${least} to ${most}`
    : least !== undefined
      ? `of ${least} or more`
      : `of ${most} or less`;
}

/** Ops callers reach for on one tool that another answers, by the tool and op that do. */
const OPS_ELSEWHERE: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  runtime_invoke: { get: 'runtime_inspect property', property: 'runtime_inspect property' },
};

function opElsewhere(tool: string, requested: unknown): string {
  const ops = Object.hasOwn(OPS_ELSEWHERE, tool) ? OPS_ELSEWHERE[tool] : undefined;
  const where =
    ops !== undefined && typeof requested === 'string' && Object.hasOwn(ops, requested)
      ? ops[requested]
      : undefined;
  return where === undefined ? '' : ` A value is read with ${where}.`;
}

/** Returns the op to dispatch on, or the refusal. Own properties only: an inherited property does not supply a required argument. */
export function validateArguments(
  server: GodotServer,
  spec: ToolSpec,
  args: OperationParams,
): { ok: true; op: string | null } | { ok: false; response: ToolResponse } {
  const known = new Set([...Object.keys(spec.parameters), ...(spec.operations ? ['op'] : [])]);
  const unknown = Object.keys(args).filter((key) => !known.has(key));
  if (unknown.length > 0) {
    // An empty list reads "It takes: ." and hides whether it is missing or empty. A named op gets its own
    // arguments, since the whole list answers a question nobody asked.
    const asked = readString(args, 'op');
    const knownOp =
      asked !== undefined && spec.operations !== undefined && Object.hasOwn(spec.operations, asked)
        ? asked
        : null;
    const wanted = knownOp === null ? [...known] : [...argumentsOf(spec, knownOp), 'op'];
    // Each with what it takes, since the name alone hides the second form: `path` takes a list.
    const shaped = wanted.map((name) => {
      const schema = spec.parameters[name];
      if (schema !== undefined) {
        return `${name} (${argumentShape(schema)})`;
      }
      return name === 'op' && knownOp === null && spec.operations !== undefined
        ? `op (${Object.keys(spec.operations).join(', ')})`
        : name;
    });
    const takes = wanted.length === 0 ? 'It takes no arguments.' : `It takes: ${shaped.join(', ')}.`;
    // The version too, since "no such argument" and "this server is older" read the same, and a server left running through an upgrade says the second.
    const where = knownOp === null ? spec.name : `${spec.name} ${knownOp}`;
    const spelled = unknown.flatMap((key) => {
      const camel = key.replace(/_([a-zA-Z0-9])/g, (_, letter: string) => letter.toUpperCase());
      return camel !== key && known.has(camel) ? [`${key} is spelled ${camel}`] : [];
    });
    return {
      ok: false,
      response: server.createErrorResponse(
        `${where} does not take ${unknown.join(', ')}.${spelled.length === 0 ? '' : ` ${spelled.join(', ')}.`} ${takes} This is gdharness ${SERVER_VERSION}, which is what decides whether an argument exists.`,
      ),
    };
  }
  return validateValues(server, spec, args);
}

function validateValues(
  server: GodotServer,
  spec: ToolSpec,
  args: OperationParams,
): { ok: true; op: string | null } | { ok: false; response: ToolResponse } {
  const wrong = unfitValues(spec, args);
  if (wrong.length > 0) {
    return { ok: false, response: server.createErrorResponse(`${spec.name} takes ${wrong.join('; ')}.`) };
  }
  return validateOp(server, spec, args);
}

function validateOp(
  server: GodotServer,
  spec: ToolSpec,
  args: OperationParams,
): { ok: true; op: string | null } | { ok: false; response: ToolResponse } {
  let op: string | null = null;
  if (spec.operations) {
    const valid = Object.keys(spec.operations);
    const requested = args['op'];
    if (requested === undefined) {
      if (!spec.defaultOperation) {
        return {
          ok: false,
          response: server.createErrorResponse(`${spec.name} needs op, one of: ${valid.join(', ')}.`),
        };
      }
      op = spec.defaultOperation;
    } else if (typeof requested === 'string' && Object.hasOwn(spec.operations, requested)) {
      op = requested;
    } else {
      return {
        ok: false,
        response: server.createErrorResponse(
          `${spec.name} has no op ${JSON.stringify(requested)}. Valid ops: ${valid.join(', ')}.${opElsewhere(spec.name, requested)}`,
        ),
      };
    }
  }
  return validateOpArguments(server, spec, args, op);
}

function validateOpArguments(
  server: GodotServer,
  spec: ToolSpec,
  args: OperationParams,
  op: string | null,
): { ok: true; op: string | null } | { ok: false; response: ToolResponse } {
  // An argument of a different op passes the tool-level check, then the op ignores it and answers as though it had read it.
  if (op !== null) {
    const elsewhere = Object.keys(args).filter((key) => key !== 'op' && !opTakes(spec, op, key));
    if (elsewhere.length > 0) {
      // An op that takes nothing says "takes: ." which hides whether the list is empty or lost its end.
      const takes = argumentsOf(spec, op);
      return {
        ok: false,
        response: server.createErrorResponse(
          `${spec.name} ${op} does not take ${elsewhere.join(', ')}. ${takes.length === 0 ? `${op} takes no arguments.` : `${op} takes: ${takes.join(', ')}.`}`,
        ),
      };
    }
  }
  return validateRequired(server, spec, args, op);
}

function validateRequired(
  server: GodotServer,
  spec: ToolSpec,
  args: OperationParams,
  op: string | null,
): { ok: true; op: string | null } | { ok: false; response: ToolResponse } {
  const required = [...spec.requires, ...(op !== null ? (spec.operations?.[op]?.requires ?? []) : [])];
  const missing = required.filter((field) => {
    const value = Object.hasOwn(args, field) ? args[field] : undefined;
    if (value === undefined || value === null) {
      return true;
    }
    // Blank is meant for the few arguments that carry content: emptying a field and writing "" to a property are deliberate. See `blank` in tool-definitions.
    const blank = typeof value === 'string' && value.trim() === '';
    return blank && spec.parameters[field]?.blank !== true;
  });
  if (missing.length > 0) {
    const where = op !== null ? `${spec.name} ${op}` : spec.name;
    // Said apart, since "needs actionName" to a caller who sent one reads as unseen when the value was empty.
    const blank = missing.filter((field) => typeof args[field] === 'string');
    const fields = missing.map((field) =>
      blank.includes(field) ? `${field}, which was given empty` : field,
    );
    const joined = fields.join(blank.length > 0 ? '; ' : ', ');
    return { ok: false, response: server.createErrorResponse(`${where} needs ${joined}.`) };
  }
  const operation = op === null ? undefined : spec.operations?.[op];
  const sets = operation?.requiresOneOf;
  if (
    op !== null &&
    sets !== undefined &&
    !sets.some((set) => set.every((field) => givenInASet(args, field)))
  ) {
    const said = operation?.unmet?.said ?? `${spec.name} ${op} needs ${requiredSetsSaid(sets)}.`;
    return {
      ok: false,
      response: server.createErrorResponse(said, [...(operation?.unmet?.next ?? [])]),
    };
  }
  return { ok: true, op };
}
