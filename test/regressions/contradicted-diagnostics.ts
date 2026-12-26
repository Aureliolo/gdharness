import assert from 'node:assert/strict';
import { classesNamedIn } from '../../src/class-declarations.js';
import type { Contradicted, MissingMember } from '../../src/missing-members.js';
import { contradictedDiagnostics, declaresMember, missingMemberIn } from '../../src/missing-members.js';
import { staleAnalysisNote } from '../../src/stale-class-notes.js';

export function testADiagnosticTheFileContradictsIsNamed(): void {
  const present = missingMemberIn(
    'The method "is_finished()" is not present on the inferred type "Game" (but may be present on a subtype).',
  );
  assert.deepEqual(
    present,
    { kind: 'method', member: 'is_finished', type: 'Game' },
    'the member and the type are what the check needs, and they are only in the text',
  );
  assert.deepEqual(missingMemberIn('The property "score" is not present on the inferred type "Game".'), {
    kind: 'property',
    member: 'score',
    type: 'Game',
  });
  assert.equal(missingMemberIn('The identifier "foo" is not declared in the current scope.'), null);
  assert.equal(missingMemberIn('Function "is_finished()" has no return value.'), null);

  const game = [
    'class_name Game',
    'extends Node',
    '',
    'const ROUNDS := 3',
    'var score := 0',
    '',
    '',
    'static func make() -> Game:',
    '\treturn Game.new()',
    '',
    '',
    'func is_finished() -> bool:',
    '\treturn score >= ROUNDS',
    '',
    '',
    'func _unfinished_helper() -> void:',
    '\tpass',
  ].join('\n');

  assert.equal(declaresMember(game, present), true, 'the method is there, so the diagnostic is wrong');
  assert.equal(declaresMember(game, { kind: 'method', member: 'make', type: 'Game' }), true, 'static too');
  assert.equal(declaresMember(game, { kind: 'property', member: 'score', type: 'Game' }), true, 'var too');
  assert.equal(declaresMember(game, { kind: 'property', member: 'ROUNDS', type: 'Game' }), true, 'const too');

  const annotated = [
    'class_name Hall',
    'extends Node',
    '',
    '@onready var door: Node = $Door',
    '@export_range(0, 10) var width: int = 3',
    '@export_group("Stats")',
    '@export',
    'var height: int = 2',
    'signal opened',
    'enum Wing { EAST, WEST }',
    '',
    '',
    'func ring() -> void:',
    '\tprint(unlisted)',
    '',
  ].join('\n');
  for (const member of ['door', 'width', 'height', 'opened', 'Wing', 'ring']) {
    assert.equal(
      declaresMember(annotated, { kind: 'property', member, type: 'Hall' }),
      true,
      `${member} is answered by an instance of Hall`,
    );
  }
  assert.equal(
    declaresMember(annotated, { kind: 'property', member: 'unlisted', type: 'Hall' }),
    false,
    'a name used in a body is not declared by it',
  );
  assert.equal(
    declaresMember(annotated, { kind: 'member', member: 'ring', type: 'Hall' }),
    false,
    'and the class itself is not taken to answer an instance function',
  );

  assert.equal(
    declaresMember(game, { kind: 'method', member: 'is_started', type: 'Game' }),
    false,
    'a method that is genuinely absent is not reported as contradicted by the file',
  );
  assert.equal(
    declaresMember('func other() -> void:\n\tis_finished()\n', present),
    false,
    'a call to the method in a body is not a declaration of it',
  );
  assert.equal(
    declaresMember(game, { kind: 'method', member: 'new', type: 'Game' }),
    false,
    'Game.new() in a body is a call, not a declaration',
  );

  const classes = new Map([
    ['Game', 'res://scripts/game.gd'],
    ['Unreadable', 'res://scripts/gone.gd'],
  ]);
  const asked: string[] = [];
  const sourceOf = (path: string): string | null => {
    asked.push(path);
    return path === 'res://scripts/game.gd' ? game : null;
  };
  const contradicted = contradictedDiagnostics(
    [
      'The method "is_finished()" is not present on the inferred type "Game" (but may be present on a subtype).',
      'The property "score" is not present on the inferred type "Game".',
      'The method "is_started()" is not present on the inferred type "Game".',
      'The method "anything()" is not present on the inferred type "Unreadable".',
      'The method "whatever()" is not present on the inferred type "NotInTheCache".',
      'The identifier "foo" is not declared in the current scope.',
    ],
    classes,
    sourceOf,
  );

  assert.deepEqual(
    contradicted,
    [
      { kind: 'method', member: 'is_finished', type: 'Game', declaredIn: 'res://scripts/game.gd' },
      { kind: 'property', member: 'score', type: 'Game', declaredIn: 'res://scripts/game.gd' },
    ],
    'only the two the file disproves, each naming the script that disproves it',
  );
  assert.deepEqual(
    asked,
    ['res://scripts/game.gd', 'res://scripts/gone.gd'],
    'each script is read once however many diagnostics name it, and one outside the cache is not looked for',
  );
}

export function testAStaleEnumMemberIsNamed(): void {
  assert.deepEqual(
    missingMemberIn('Cannot find member "NEVER" in base "Peal.Kind".'),
    { kind: 'enum member', member: 'NEVER', type: 'Peal', enum: 'Kind' },
    'an enum member is read as the class, the enum and the member',
  );
  assert.deepEqual(
    missingMemberIn('Cannot find member "NOWHERE" in base "Peal".'),
    { kind: 'member', member: 'NOWHERE', type: 'Peal' },
    'and a name on the class itself as a member of the class',
  );
  assert.equal(missingMemberIn('Cannot find member "LOW" in base "Peal::Tower.Pitch".'), null);
  assert.equal(missingMemberIn('Cannot find member "LOW" in base "Peal.Tower.Pitch".'), null);

  const token = [
    'class_name Token',
    'extends RefCounted',
    '',
    'enum Kind {',
    '\tLUCK,  # the old default, SQUALL came later',
    '\tGLOW = 4,',
    '\tZZ_PROBE,',
    '}',
    'enum Mood { CALM, SQUALL }',
    'enum { LOOSE_ONE, LOOSE_TWO = 7 }',
    '',
    'const MAX_TOKENS: int = 3',
    'static var made: int = 0',
    'signal spent',
    '',
    '',
    'class Bag:',
    '\tenum Size { SMALL }',
    '',
    '',
    'func strongest() -> Kind:',
    '\treturn Kind.GLOW if MISSING_IN_A_BODY else Kind.LUCK',
    '',
  ].join('\n');
  const enumMember = (enumName: string, member: string): MissingMember => ({
    kind: 'enum member',
    member,
    type: 'Token',
    enum: enumName,
  });
  const classMember = (member: string): MissingMember => ({ kind: 'member', member, type: 'Token' });

  assert.equal(
    declaresMember(token, enumMember('Kind', 'SQUALL')),
    false,
    'a word in a comment is not a value',
  );
  assert.equal(declaresMember(token, enumMember('Kind', 'ZZ_PROBE')), true, 'a value on its own line');
  assert.equal(declaresMember(token, enumMember('Kind', 'LUCK')), true, 'one with a comment after it');
  assert.equal(declaresMember(token, enumMember('Kind', 'GLOW')), true, 'one given a number');
  assert.equal(declaresMember(token, enumMember('Mood', 'SQUALL')), true, 'an enum written on one line');
  assert.equal(
    declaresMember(token, enumMember('Size', 'SMALL')),
    false,
    'an enum inside an inner class is the inner class’s, not Token’s',
  );
  assert.equal(declaresMember(token, enumMember('Mood', 'LUCK')), false, 'a value of another enum is not');
  assert.equal(declaresMember(token, enumMember('Kind', 'ROUNDS_PLAYED')), false, 'nor one never written');
  assert.equal(declaresMember(token, enumMember('Tower', 'LUCK')), false, 'an enum the file lacks has none');

  for (const member of ['MAX_TOKENS', 'made', 'Kind', 'Bag', 'LOOSE_ONE', 'LOOSE_TWO']) {
    assert.equal(declaresMember(token, classMember(member)), true, `${member} is answered by the class`);
  }
  for (const member of ['MISSING_IN_A_BODY', 'strongest_ever', 'CALM', 'SMALL', 'spent']) {
    assert.equal(declaresMember(token, classMember(member)), false, `${member} is not declared on the class`);
  }

  const peal = [
    'class_name Peal',
    'extends RefCounted',
    '',
    'signal rang',
    'var speed: int = 1',
    'enum Kind { Z }',
    'enum { OPEN }',
    '',
    '',
    'class Inner:',
    '\tconst LIMIT = 3',
    '\tenum Kind { A, B }',
    '\tenum Mode { ON }',
    '\tenum { STRAY }',
    '\tstatic func build() -> int:',
    '\t\treturn 2',
    '',
  ].join('\n');
  const onPeal = (kind: MissingMember['kind'], member: string, inEnum?: string): MissingMember => ({
    kind,
    member,
    type: 'Peal',
    ...(inEnum === undefined ? {} : { enum: inEnum }),
  });
  for (const [what, missing] of [
    ['a plain var read off the class', onPeal('member', 'speed')],
    ['a signal read off the class', onPeal('member', 'rang')],
    ['a constant of an inner class', onPeal('member', 'LIMIT')],
    ['an enum of an inner class by its name', onPeal('member', 'Mode')],
    ['a static function of an inner class', onPeal('static method', 'build')],
    ['a value of the inner class’s enum of the same name', onPeal('enum member', 'A', 'Kind')],
    ['a value of an unnamed enum in an inner class', onPeal('member', 'STRAY')],
  ] as const) {
    assert.equal(declaresMember(peal, missing), false, `${what} is not declared by Peal`);
  }
  assert.equal(
    declaresMember(peal, onPeal('enum member', 'Z', 'Kind')),
    true,
    'Peal’s own enum value counts',
  );
  assert.equal(
    declaresMember(peal, onPeal('member', 'OPEN')),
    true,
    'and a value of its unnamed enum, which lands on the class',
  );
  assert.equal(declaresMember(peal, onPeal('property', 'speed')), true, 'and its var, read off an instance');
  assert.equal(
    declaresMember(peal, onPeal('property', 'rang')),
    true,
    'and its signal, read off an instance',
  );

  const contradicted = contradictedDiagnostics(
    [
      'Cannot find member "ZZ_PROBE" in base "Token.Kind".',
      'Cannot find member "MAX_TOKENS" in base "Token".',
      'Cannot find member "NEVER" in base "Token.Kind".',
      'Cannot find member "ZZ_PROBE" in base "Stranger.Kind".',
      'The argument 3 of the function "per()" requires the subtype "Token.Kind" but the supertype "Variant" was provided.',
    ],
    new Map([['Token', 'res://core/token.gd']]),
    (path) => (path === 'res://core/token.gd' ? token : null),
  );
  assert.deepEqual(
    contradicted,
    [
      {
        kind: 'enum member',
        member: 'ZZ_PROBE',
        type: 'Token',
        enum: 'Kind',
        declaredIn: 'res://core/token.gd',
      },
      { kind: 'member', member: 'MAX_TOKENS', type: 'Token', declaredIn: 'res://core/token.gd' },
    ],
    'the two the file disproves, and not the member it lacks, the class the cache lacks or the follow-on',
  );

  const alone = staleAnalysisNote(contradicted, []);
  assert.match(
    alone,
    /^The editor is reporting against an older copy of a type named under contradictedByTheFile\./,
    `one class is one type: ${alone}`,
  );
  assert.match(
    alone,
    /For Token\.Kind\.ZZ_PROBE, Token\.MAX_TOKENS, run editor_rescan with reloadScript set to res:\/\/core\/token\.gd first\./,
    `each is named as the source writes it, and the reload of the declaring script comes first: ${alone}`,
  );
  assert.match(
    alone,
    /the one plain editor_rescan tried left the diagnostic standing/,
    'and the scan is not',
  );
  assert.doesNotMatch(
    alone,
    /Run editor_rescan first/,
    'the scan-first advice is for methods and properties',
  );

  const bell: Contradicted = { kind: 'method', member: 'silence', type: 'Bell', declaredIn: 'res://bell.gd' };
  const [probe] = contradicted;
  assert.ok(probe !== undefined);
  const mixed = staleAnalysisNote([bell, probe], ['Rope']);
  assert.match(mixed, /some types/, `two classes are two types: ${mixed}`);
  assert.match(mixed, /For Bell\.silence, run editor_rescan first:/, 'the method is sent to the scan');
  assert.match(mixed, /reloadScript set to res:\/\/bell\.gd recompiles that copy/, 'with its own script');
  assert.match(
    mixed,
    /For Token\.Kind\.ZZ_PROBE, run editor_rescan with reloadScript set to res:\/\/core\/token\.gd first\./,
    'and the enum member to the reload of its own script',
  );

  const twoScripts = staleAnalysisNote(
    [
      probe,
      {
        ...probe,
        type: 'Wallet',
        enum: 'Count',
        member: 'ROUNDS_PLAYED',
        declaredIn: 'res://core/wallet.gd',
      },
    ],
    [],
  );
  assert.match(
    twoScripts,
    /run editor_rescan with reloadScript set to \["res:\/\/core\/token\.gd","res:\/\/core\/wallet\.gd"\] first\./,
    `two declaring scripts are one call, given as a list: ${twoScripts}`,
  );
  assert.doesNotMatch(
    staleAnalysisNote([probe], []),
    /one at a time/,
    'which is said only when there is more than one script to reload',
  );
}

export function testAStaleStaticFunctionIsNamed(): void {
  const staticDenial = 'Static function "first()" not found in base "Parts".';
  const methodDenial =
    'The method "first()" is not present on the inferred type "Parts" (but may be present on a subtype). (Warning treated as error.)';
  assert.deepEqual(missingMemberIn(staticDenial), {
    kind: 'static method',
    member: 'first',
    type: 'Parts',
  });
  assert.equal(
    missingMemberIn('Static function "first()" not found in base "Parts.Inner".'),
    null,
    'one on an inner class is not read, since the outer class could declare the same name',
  );

  const parts = [
    'class_name Parts',
    'extends RefCounted',
    '',
    '',
    'static func first() -> int:',
    '\treturn 1',
    '',
    '',
    'func closing() -> int:',
    '\treturn Parts.first()',
    '',
  ].join('\n');
  const staticMethod = (member: string): MissingMember => ({
    kind: 'static method',
    member,
    type: 'Parts',
  });
  assert.equal(declaresMember(parts, staticMethod('first')), true, 'a static func is declared');
  assert.equal(
    declaresMember(parts, staticMethod('closing')),
    false,
    'an instance func is not what a call on the class looks for',
  );
  assert.equal(declaresMember(parts, staticMethod('middle')), false, 'nor is one never written');

  const classes = new Map([['Parts', 'res://parts.gd']]);
  const sourceOf = (path: string): string | null => (path === 'res://parts.gd' ? parts : null);
  const expected = [{ kind: 'static method', member: 'first', type: 'Parts', declaredIn: 'res://parts.gd' }];
  assert.deepEqual(
    contradictedDiagnostics([staticDenial, methodDenial], classes, sourceOf),
    expected,
    'the two denials of one call are one entry, read as called on the class',
  );
  assert.deepEqual(
    contradictedDiagnostics([methodDenial, staticDenial], classes, sourceOf),
    expected,
    'whichever arrives first',
  );
  assert.deepEqual(
    contradictedDiagnostics([methodDenial], classes, sourceOf),
    [{ kind: 'method', member: 'first', type: 'Parts', declaredIn: 'res://parts.gd' }],
    'and the method denial alone is still named as it was',
  );
  const closingOnTheClass = [
    'Static function "closing()" not found in base "Parts".',
    'The method "closing()" is not present on the inferred type "Parts" (but may be present on a subtype). (Warning treated as error.)',
  ];
  assert.deepEqual(
    contradictedDiagnostics(closingOnTheClass, classes, sourceOf),
    [],
    'a call on the class to an instance function is not called stale by either reading',
  );
  assert.deepEqual(
    contradictedDiagnostics(closingOnTheClass.toReversed(), classes, sourceOf),
    [],
    'whichever reading arrives first',
  );

  const [called] = contradictedDiagnostics([staticDenial], classes, sourceOf);
  assert.ok(called !== undefined);
  assert.match(
    staleAnalysisNote([called], []),
    /For Parts\.first, run editor_rescan with reloadScript set to res:\/\/parts\.gd first\./,
    'and it is answered with the members of the class, the reload first',
  );
}

export function testWhatAStaleTypeDependsOnIsNamed(): void {
  const known = new Map([
    ['Clapper', 'res://clapper.gd'],
    ['Rope', 'res://rope.gd'],
    ['Bell', 'res://bell.gd'],
  ]);
  const bell = [
    'class_name Bell',
    'extends Node',
    '',
    'var clapper: Clapper = Clapper.new()',
    'var rope := Rope.new()',
    '',
    '',
    'func toll() -> int:',
    '\treturn clapper.weight()',
    '',
  ].join('\n');

  assert.deepEqual(
    classesNamedIn(bell, known),
    ['Bell', 'Clapper', 'Rope'],
    'every global class the file names, including its own, which the caller filters',
  );
  assert.deepEqual(
    classesNamedIn('extends Node\n\nvar n: int = 0\n', known),
    [],
    'a script naming no global class has no lever, which is the case that must not invent one',
  );
  assert.deepEqual(
    classesNamedIn('extends Node\n\nvar timer: Timer = Timer.new()\n', known),
    [],
    'an engine type is not a file in this project and is not a lever',
  );
}
