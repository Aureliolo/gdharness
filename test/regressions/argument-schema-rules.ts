import assert from 'node:assert/strict';
import { unfitValues } from '../../src/server/validation.js';
import { opTakes, TOOL_SPECS } from '../../src/tool-definitions.js';
import { type ArgumentSchema, requiredOf, schemaOf } from '../support/regression/scene-trees.js';

export function testEveryArgumentNamesOpsItsToolHas(): void {
  for (const spec of TOOL_SPECS) {
    const ops = new Set(Object.keys(spec.operations ?? {}));
    assertTheOpsItsArgumentsNameAreItsOwn(spec, ops);
    for (const op of ops) {
      for (const needed of spec.operations?.[op]?.requires ?? []) {
        assert.ok(opTakes(spec, op, needed), `${spec.name} ${op} requires ${needed} and does not take it`);
      }
    }
  }
}

function assertTheOpsItsArgumentsNameAreItsOwn(
  spec: (typeof TOOL_SPECS)[number],
  ops: ReadonlySet<string>,
): void {
  for (const [name, schema] of Object.entries(spec.parameters)) {
    const named = schema.ops;
    if (named === undefined) {
      continue;
    }
    assert.ok(ops.size > 0, `${spec.name} has no ops, so ${name} cannot name any`);
    assert.ok(named.length > 0, `${spec.name}.${name} names an empty list of ops`);
    for (const op of named) {
      assert.ok(ops.has(op), `${spec.name}.${name} names op ${op}, which ${spec.name} has not`);
    }
  }
}

const NOT_A_VALUE_RULE: ReadonlySet<string> = new Set(['description', 'ops', 'blank']);

const OF_EVERY_KIND: readonly [string, unknown][] = [
  ['string', 'a'],
  ['number', 7.5],
  ['boolean', true],
  ['array', []],
  ['object', {}],
];

function aValueFor(schema: ArgumentSchema): unknown {
  const listed = schema['enum'];
  if (Array.isArray(listed)) {
    return listed[0];
  }
  const declared = schema['type'];
  switch (Array.isArray(declared) ? declared[0] : declared) {
    case 'number':
    case 'integer':
      return leastNumber(schema);
    case 'boolean':
      return true;
    case 'array':
      return fittingList(schema, Math.max(1, Number(schema['minItems'] ?? 0)));
    case 'object':
      return Object.fromEntries(
        requiredOf(schema).map((field) => [
          field,
          aValueFor(schemaOf(schemaOf(schema['properties'])[field])),
        ]),
      );
    default:
      return 'a';
  }
}

function leastNumber(schema: ArgumentSchema): number {
  if (typeof schema['exclusiveMinimum'] === 'number') {
    return schema['exclusiveMinimum'] + 1;
  }
  if (typeof schema['minimum'] === 'number') {
    return schema['minimum'];
  }
  return typeof schema['maximum'] === 'number' ? Math.min(0, schema['maximum']) : 0;
}

function fittingList(schema: ArgumentSchema, length: number): unknown[] {
  return Array.from({ length }, () => aValueFor(schemaOf(schema['items'])));
}

function breaking(schema: ArgumentSchema, at: string): [string, unknown][] {
  return Object.keys(schema)
    .filter((keyword) => !NOT_A_VALUE_RULE.has(keyword))
    .flatMap((keyword) =>
      breakingOne(schema, keyword, at).map((value): [string, unknown] => [keyword, value]),
    );
}

function breakingOne(schema: ArgumentSchema, keyword: string, at: string): unknown[] {
  const held = schema[keyword];
  switch (keyword) {
    case 'type': {
      const wanted = new Set<unknown>(Array.isArray(held) ? held : [held]);
      const numeric = wanted.has('number') || wanted.has('integer');
      const other = OF_EVERY_KIND.find(([kind]) => !(wanted.has(kind) || (kind === 'number' && numeric)));
      assert.ok(other !== undefined, `${at} takes every kind of value`);
      return [other[1]];
    }
    case 'enum':
      assert.ok(
        Array.isArray(held) && held.every((one) => typeof one === 'string'),
        `${at} lists values that are no strings, which the check does not read`,
      );
      return ['listed nowhere'];
    case 'minimum':
      return [Number(held) - 1];
    case 'maximum':
      return [Number(held) + 1];
    case 'exclusiveMinimum':
      return [Number(held)];
    case 'minItems':
      return Number(held) > 0 ? [fittingList(schema, Number(held) - 1)] : [];
    case 'maxItems':
      return [fittingList(schema, Number(held) + 1)];
    case 'required':
      return requiredOf(schema).map((field) =>
        Object.fromEntries(Object.entries(schemaOf(aValueFor(schema))).filter(([name]) => name !== field)),
      );
    case 'additionalProperties':
      assert.equal(
        typeof held,
        'boolean',
        `${at} holds a schema for its other fields, which the check does not read`,
      );
      return held === false ? [{ ...schemaOf(aValueFor(schema)), 'named nowhere': 1 }] : [];
    case 'items':
      return breaking(schemaOf(held), `${at}[]`).map(([, value]) => [
        value,
        ...fittingList(schema, Math.max(0, Number(schema['minItems'] ?? 0) - 1)),
      ]);
    case 'properties':
      return Object.entries(schemaOf(held)).flatMap(([field, inner]) =>
        breaking(schemaOf(inner), `${at}.${field}`).map(([, value]) => ({
          ...schemaOf(aValueFor(schema)),
          [field]: value,
        })),
      );
    default:
      return assert.fail(
        `${at} holds ${keyword}, which the argument check does not read: add the reader and its case here`,
      );
  }
}

export function testEveryRuleOfAnArgumentsSchemaIsChecked(): void {
  let broken = 0;
  for (const spec of TOOL_SPECS) {
    for (const [name, schema] of Object.entries(spec.parameters)) {
      const at = `${spec.name}.${name}`;
      const op = Object.keys(spec.operations ?? {}).find((held) => opTakes(spec, held, name));
      const beside = name === 'op' || op === undefined ? {} : { op };
      assert.deepEqual(
        unfitValues(spec, { ...beside, [name]: aValueFor(schema) }),
        [],
        `${at} refuses a value its schema takes`,
      );
      for (const [keyword, value] of breaking(schema, at)) {
        const said = unfitValues(spec, { ...beside, [name]: value });
        assert.equal(
          said.length,
          1,
          `${at}: ${JSON.stringify(value)} breaks ${keyword} alone: ${JSON.stringify(said)}`,
        );
        broken += 1;
      }
    }
  }
  assert.ok(broken > 400, `${broken} rules were broken, of the hundreds the schemas hold`);
}

const READ_IN_WORDS = 24;

export function testAnArgumentScopedInWordsIsScopedInItsSchema(): void {
  let read = 0;
  for (const spec of TOOL_SPECS) {
    const ops = Object.keys(spec.operations ?? {});
    if (ops.length < 2) {
      continue;
    }
    read += assertArgumentsScopedInWordsAreScoped(spec, ops);
  }
  assert.equal(read, READ_IN_WORDS, 'the arguments with a sentence opening by naming their ops');
}

function assertArgumentsScopedInWordsAreScoped(
  spec: (typeof TOOL_SPECS)[number],
  ops: readonly string[],
): number {
  let read = 0;
  const namedIn = (head: string | undefined): string[] =>
    head?.split(/, and |, | and /).filter((word) => ops.includes(word)) ?? [];
  for (const [name, schema] of Object.entries(spec.parameters)) {
    const said = typeof schema['description'] === 'string' ? schema['description'] : '';
    const heads = [...said.matchAll(/(?:^|\. )([a-z_]+(?:(?:, | and |, and )[a-z_]+)*):/g)];
    const named = heads.flatMap(([, head]) => namedIn(head));
    if (named.length === 0) {
      continue;
    }
    read += 1;
    const opening = namedIn(/^([a-z_]+(?:(?:, | and |, and )[a-z_]+)*):/.exec(said)?.[1]);
    assert.ok(
      opening.length === 0 || schema.ops !== undefined,
      `${spec.name}.${name} says it is for ${opening.join(', ')} and every op takes it`,
    );
    for (const op of named) {
      assert.ok(
        opTakes(spec, op, name),
        `${spec.name}.${name} says it is for ${op} and ${op} does not take it`,
      );
    }
  }
  return read;
}
