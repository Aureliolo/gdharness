import assert from 'node:assert/strict';
// biome-ignore lint/performance/noNamespaceImport: fast-check 5 has no default export and the properties read as fc.x
import * as fc from 'fast-check';
import { parseProjectGodot } from '../../src/resources.js';

const hostileKey = fc.constantFrom(
  '__proto__',
  'constructor',
  'prototype',
  'polluted',
  'toString',
  'hasOwnProperty',
);

const projectLine = fc.oneof(
  fc.string({ unit: 'binary', maxLength: 40 }),
  fc.tuple(hostileKey, fc.string({ unit: 'binary', maxLength: 20 })).map(([key, value]) => `${key}=${value}`),
  hostileKey.map((key) => `[${key}]`),
  fc.constantFrom('[', ']', '=', '"', "'", '{', '(', '\\', '; comment', '# comment', '', '   ', '[]', '=1'),
);

export async function projectFileNeverThrowsOrPollutes(): Promise<void> {
  const prototypeBefore = Object.getOwnPropertyNames(Object.prototype).toSorted();

  await fc.assert(
    fc.property(fc.array(projectLine, { maxLength: 24 }), fc.constantFrom('\n', '\r\n'), (lines, eol) => {
      const parsed = parseProjectGodot(lines.join(eol));

      assert.equal(Object.getPrototypeOf(parsed), null);
      assert.ok(Object.hasOwn(parsed, ''));
      for (const section of Object.values(parsed)) {
        assert.equal(Object.getPrototypeOf(section), null);
        for (const value of Object.values(section)) {
          assert.ok(value === null || ['string', 'number', 'boolean'].includes(typeof value));
          if (typeof value === 'number') assert.ok(Number.isFinite(value));
        }
      }

      assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).toSorted(), prototypeBefore);
      assert.equal(Object.getPrototypeOf({}), Object.prototype);
    }),
    { numRuns: 1000 },
  );

  const hostile = parseProjectGodot('[__proto__]\npolluted=1\n[constructor]\nprototype="x"');
  assert.ok(Object.hasOwn(hostile, '__proto__'));
  assert.equal(Object.getPrototypeOf(hostile), null);
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
}

type IniValue = string | number | boolean | null;

interface WrittenValue {
  readonly text: string;
  readonly value: IniValue;
}

const identifier = fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,11}$/);
const sectionName = fc.oneof(fc.constant('root'), fc.stringMatching(/^[a-z_][a-z0-9_.]{0,11}$/));
const settingKey = fc.stringMatching(/^[a-z_][a-z0-9_/]{0,15}$/);

const writtenValue: fc.Arbitrary<WrittenValue> = fc.oneof(
  fc.integer().map((n) => ({ text: String(n), value: n })),
  fc
    .integer({ min: -1_000_000_000, max: 1_000_000_000 })
    .filter((n) => n % 1000 !== 0)
    .map((n) => ({ text: (n / 1000).toString(), value: n / 1000 })),
  fc.boolean().map((flag) => ({ text: String(flag), value: flag })),
  fc.constant({ text: 'null', value: null }),
  fc
    .string({ unit: 'grapheme', maxLength: 30 })
    .filter((text) => !/[\r\n]/.test(text))
    .map((text) => ({ text: `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`, value: text })),
  fc
    .string({ unit: 'grapheme', maxLength: 30 })
    .filter((text) => !/["'\\{}[\]()]/.test(text))
    .map((text) => ({ text: `'${text}'`, value: text })),
  fc
    .stringMatching(/^[A-Z][a-z]{1,8}\([0-9]{1,3}(, [0-9]{1,3}){0,2}\)$/)
    .map((text) => ({ text, value: text })),
  fc.array(fc.tuple(identifier, fc.integer()), { minLength: 1, maxLength: 3 }).map((pairs) => {
    const inner = pairs.map(([key, value]) => `"${key}": ${value},`);
    return {
      text: `{\n${inner.map((line) => `  ${line}`).join('\n')}\n}`,
      value: `{\n${inner.join('\n')}\n}`,
    };
  }),
  fc.stringMatching(/^-?[1-9][0-9]{16,40}$/).map((text) => ({ text, value: text })),
);

const settings = fc.uniqueArray(fc.tuple(settingKey, writtenValue), {
  selector: ([key]) => key,
  maxLength: 6,
});
const noise = fc.constantFrom('', '', '; a comment', '# another', '   ');

interface WrittenProject {
  readonly text: string;
  readonly expected: Record<string, Record<string, IniValue>>;
}

const writtenProject: fc.Arbitrary<WrittenProject> = fc
  .tuple(
    settings,
    fc.uniqueArray(fc.tuple(sectionName, settings), { selector: ([name]) => name, maxLength: 5 }),
    fc.constantFrom('=', ' = '),
    fc.constantFrom('\n', '\r\n'),
    fc.array(noise, { minLength: 40, maxLength: 40 }),
  )
  .map(([topLevelSettings, sections, equals, eol, noiseLines]) => {
    const lines: string[] = [];
    const topLevel: Record<string, IniValue> = {};
    const expected: Record<string, Record<string, IniValue>> = { '': topLevel };
    let noiseAt = 0;
    const filler = (): string => noiseLines[noiseAt++ % noiseLines.length] ?? '';

    const write = (
      into: Record<string, IniValue>,
      pairs: readonly (readonly [string, WrittenValue])[],
    ): void => {
      for (const [key, { text, value }] of pairs) {
        lines.push(filler(), `${key}${equals}${text}`);
        Object.defineProperty(into, key, { value, enumerable: true, writable: true, configurable: true });
      }
    };

    write(topLevel, topLevelSettings);
    for (const [name, pairs] of sections) {
      const section: Record<string, IniValue> = {};
      Object.defineProperty(expected, name, {
        value: section,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      lines.push(filler(), `[${name}]`);
      write(section, pairs);
    }
    lines.push(filler());

    return { text: lines.join('\n').split('\n').join(eol), expected };
  });

function plain(parsed: Record<string, Record<string, IniValue>>): Record<string, Record<string, IniValue>> {
  return Object.fromEntries(Object.entries(parsed).map(([name, section]) => [name, { ...section }]));
}

export async function projectFilesRoundTrip(): Promise<void> {
  await fc.assert(
    fc.property(writtenProject, ({ text, expected }) => {
      assert.deepEqual(plain(parseProjectGodot(text)), expected);
    }),
    { numRuns: 500 },
  );

  const named = plain(parseProjectGodot('__proto__=1\n[a]\n__proto__="x"\n[__proto__]\nb=2\n'));
  assert.deepEqual(
    named,
    Object.fromEntries([
      ['', Object.fromEntries([['__proto__', 1]])],
      ['a', Object.fromEntries([['__proto__', 'x']])],
      ['__proto__', { b: 2 }],
    ]),
  );
}
