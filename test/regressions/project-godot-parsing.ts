import assert from 'node:assert/strict';
import { parseProjectGodot, settingKeys } from '../../src/resources.js';
import { get } from '../support/json.js';

export function testProjectGodotResistsPrototypeKeys(): void {
  const parsed = parseProjectGodot(
    [
      '[application]',
      'config/name="Pollution"',
      '',
      '[constructor]',
      'polluted="yes"',
      '',
      '[__proto__]',
      'polluted="yes"',
      '',
      '[misc]',
      '__proto__="data"',
      'kept="value"',
    ].join('\n'),
  );

  assert.equal(
    get(Object.prototype, 'polluted'),
    undefined,
    'a [__proto__] section must not put a property on every object in the process',
  );
  assert.equal(
    Reflect.get(Object, 'polluted'),
    undefined,
    'a [constructor] section must not write onto the Object constructor',
  );

  assert.equal(
    Object.getPrototypeOf(parsed),
    null,
    'the parsed project must carry no prototype for a section name to reach through',
  );
  assert.equal(
    Object.getPrototypeOf(parsed['misc']),
    null,
    'each section must carry no prototype for a key name to reach through',
  );

  assert.equal(typeof parsed.constructor, 'object', 'a [constructor] section must parse to data');
  assert.equal(
    get(parsed, 'constructor', 'polluted'),
    'yes',
    'a [constructor] section must keep its own keys',
  );
  const protoSection: unknown = Object.getOwnPropertyDescriptor(parsed, '__proto__')?.value;
  assert.equal(get(protoSection, 'polluted'), 'yes', 'a [__proto__] section must keep its own keys');
  assert.equal(
    Object.getOwnPropertyDescriptor(parsed['misc'], '__proto__')?.value,
    'data',
    'a __proto__ key must land on the section as data',
  );
  assert.equal(get(parsed, 'misc', 'kept'), 'value', 'a key after a __proto__ key must survive');
  assert.equal(
    get(parsed, 'application', 'config/name'),
    'Pollution',
    'ordinary sections must be unaffected',
  );

  const serialised: unknown = JSON.parse(JSON.stringify(parsed));
  assert.equal(
    get(serialised, 'constructor', 'polluted'),
    'yes',
    'a [constructor] section must survive the JSON the resource handler hands back',
  );
}

export function testProjectGodotMultilineValues(): void {
  const parsed = parseProjectGodot(
    [
      '[input]',
      '',
      'move_left={',
      '"deadzone": 0.2,',
      '"events": [Object(InputEventKey,"physical_keycode":65)]',
      '}',
      '',
      '[rendering]',
      '',
      'renderer/rendering_method="gl_compatibility"',
      '',
      '[misc]',
      '',
      'brace_in_string="{"',
      'after_brace_in_string="kept"',
      'inline_dict={"x": [1, 2], "y": {"z": 3}}',
      'after_inline_dict=7',
    ].join('\n'),
  );

  assert.equal(
    get(parsed, 'input', 'move_left'),
    '{\n"deadzone": 0.2,\n"events": [Object(InputEventKey,"physical_keycode":65)]\n}',
    'multi-line dictionary values should be joined rather than truncated to their first line',
  );
  assert.equal(
    get(parsed, 'rendering', 'renderer/rendering_method'),
    'gl_compatibility',
    'a section following a multi-line value should still be parsed',
  );
  assert.equal(
    get(parsed, 'misc', 'brace_in_string'),
    '{',
    'a brace inside a quoted string should not start a continuation',
  );
  assert.equal(
    get(parsed, 'misc', 'after_brace_in_string'),
    'kept',
    'a key after a quoted brace should survive',
  );
  assert.equal(
    get(parsed, 'misc', 'inline_dict'),
    '{"x": [1, 2], "y": {"z": 3}}',
    'a balanced single-line dictionary should be left alone',
  );
  assert.equal(
    get(parsed, 'misc', 'after_inline_dict'),
    7,
    'a key after an inline dictionary should survive',
  );

  const unterminated = parseProjectGodot('[s]\nbroken={\n"k": 1\n');
  assert.equal(typeof get(unterminated, 's', 'broken'), 'string', 'an unterminated value should not hang');
}

export function testProjectGodotStringEscapes(): void {
  const escaped = parseProjectGodot(
    [
      '[application]',
      String.raw`config/name="Probe \"Q\""`,
      String.raw`a="C:\\games\\x"`,
      String.raw`b="tab\there\nline\r\b\f"`,
      String.raw`c="\u00e9 \U01F600 \ud83d\ude00 \q"`,
      String.raw`d="\u00zz \U110000"`,
      String.raw`e='kept \"'`,
    ].join('\n'),
  )['application'];
  assert.deepEqual(
    { ...escaped },
    {
      'config/name': 'Probe "Q"',
      a: String.raw`C:\games\x`,
      b: 'tab\there\nline\r\b\f',
      c: 'é 😀 😀 q',
      d: String.raw`\u00zz \U110000`,
      e: String.raw`kept \"`,
    },
  );
}

export function testProjectGodotKeepsIndentInsideMultilineStrings(): void {
  const parsed = parseProjectGodot(
    '[application]\nconfig/description="first\n    indented\n\n  [not a section]\nkey=1"\nrun/x=2\n',
  );
  assert.equal(
    get(parsed, 'application', 'config/description'),
    'first\n    indented\n\n  [not a section]\nkey=1',
    'each later line keeps its leading whitespace',
  );
  assert.equal(get(parsed, 'application', 'run/x'), 2, 'the key after the string is still read');
  assert.equal(parsed['  [not a section]'], undefined, 'and a bracketed line in the string opens no section');

  const trailing = parseProjectGodot('[a]\nk="one  \n  two  "  \nd={\n  "x": 1,\n  "y": "p  q",  \n}\n');
  assert.equal(get(trailing, 'a', 'k'), 'one  \n  two  ', 'a space ending a line inside a string is kept');
  assert.equal(
    get(trailing, 'a', 'd'),
    '{\n"x": 1,\n"y": "p  q",\n}',
    'but the indentation of a dictionary entry, which is not in a string, is not',
  );

  const crlf = parseProjectGodot('[a]\r\nk="one\r\n\ttwo"\r\nafter=3\r\n');
  assert.equal(get(crlf, 'a', 'k'), 'one\n\ttwo', 'a CRLF file reads the same, tab kept');
  assert.equal(get(crlf, 'a', 'after'), 3);
}

export function testProjectGodotReadsQuotedKeys(): void {
  const parsed = parseProjectGodot(
    [
      '[input]',
      '"move left"={',
      '"deadzone": 0.5',
      '}',
      '"a=b"={',
      '"deadzone": 0.25',
      '}',
      'jump=1',
      String.raw`"say \"hi\""=2`,
      '"Größe" = 3',
      'plain="x=y"',
    ].join('\n'),
  )['input'];
  assert.deepEqual(
    { ...parsed },
    {
      'move left': '{\n"deadzone": 0.5\n}',
      'a=b': '{\n"deadzone": 0.25\n}',
      jump: 1,
      'say "hi"': 2,
      Größe: 3,
      plain: 'x=y',
    },
  );
  assert.deepEqual(
    [...settingKeys('[input]\n"move left"=1\n').keys()],
    ['input/move left'],
    'the name a caller sets again has no quotes',
  );
}

export function testProjectGodotKeepsTopLevelKeysApartFromARootSection(): void {
  const file = 'config_version=5\n\n[root]\nconfig_version=9\nx=1\n\n[a]\nx=2\n';
  assert.deepEqual(
    Object.fromEntries(Object.entries(parseProjectGodot(file)).map(([name, keys]) => [name, { ...keys }])),
    { '': { config_version: 5 }, root: { config_version: 9, x: 1 }, a: { x: 2 } },
  );
  assert.deepEqual(
    [...settingKeys(file)],
    [
      ['config_version', 5],
      ['root/config_version', 9],
      ['root/x', 1],
      ['a/x', 2],
    ],
    'a top-level key is named alone, as Godot names it',
  );
}

export function testProjectGodotReadsExponentFloats(): void {
  const physics = parseProjectGodot(
    '[physics]\na=1e-05\nb=1.5e+10\nc=1.0\nd=inf\ne=-0.5\nf=2E3\ng=-4.5E-2\nh=1e999\ni=1e\n',
  )['physics'];
  assert.deepEqual(
    { ...physics },
    { a: 0.00001, b: 15_000_000_000, c: 1, d: 'inf', e: -0.5, f: 2000, g: -0.045, h: '1e999', i: '1e' },
  );
}
