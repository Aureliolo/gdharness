import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { LSPTimeout } from '../../src/lsp-errors.js';
import { NOT_INHERITED, RESOLVED_ELSEWHERE } from '../../src/rename-member.js';
import { renameSymbol } from '../../src/rename-symbol.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import {
  engineSaying,
  fakeLanguageServer,
  fixtureLine,
  RENAME_FIXTURE,
  renameProject,
  renameProjectWith,
  renameReadings,
} from '../support/regression/rename-projects.js';

export async function testAMemberRenameFollowsWhatTheLanguageServerResolves(): Promise<void> {
  const project = renameProject();
  const rename = async (
    symbol: string,
    newName: string,
  ): Promise<{ changed: string[]; left: string[]; report: Record<string, unknown>; order: string[] }> => {
    const outcome = await renameSymbol(
      { projectPath: project, scriptPath: join(project, 'told.gd'), symbol, newName, newScriptPath: null },
      { namesTaken: engineSaying(), ...fakeLanguageServer(project) },
    );
    assert.ok(outcome.ok, `${symbol} was refused: ${JSON.stringify(outcome)}`);
    return { ...renameReadings(outcome.report), report: outcome.report, order: outcome.scriptsInOrder };
  };
  try {
    const say = await rename('say', 'utter');
    assert.deepEqual(
      say.changed,
      [
        'res://loud.gd:3',
        `res://loud.gd:${fixtureLine('loud.gd', 'func say')}`,
        `res://loud.gd:${fixtureLine('loud.gd', 'super.say')}`,
        `res://loud.gd:${fixtureLine('loud.gd', '\tsay(1)')}`,
        'res://told.gd:3',
        `res://told.gd:${fixtureLine('told.gd', 'func say')}`,
        `res://told.gd:${fixtureLine('told.gd', '\tsay(2)')}`,
        `res://user.gd:${fixtureLine('user.gd', 'typed.say')}`,
        `res://main.tscn:${fixtureLine('main.tscn', 'from="Told"')}`,
      ].toSorted(),
      'the override and its own call, doc links through either class, and the connection to a node running the subclass',
    );
    assert.deepEqual(get(say.report, 'overridesRenamed'), ['res://loud.gd']);
    assert.equal(get(say.report, 'languageServer', 'references', 'asked'), 1, JSON.stringify(say.report));
    assert.equal(get(say.report, 'languageServer', 'definitions', 'asked'), 2);
    assert.equal(typeof get(say.report, 'languageServer', 'references', 'ms'), 'number');
    assert.deepEqual(say.order, ['res://told.gd', 'res://loud.gd', 'res://user.gd']);
    const loudDoc = asArray(get(say.report, 'changed'))
      .filter((file) => text(get(file, 'file')) === 'res://loud.gd')
      .flatMap((file) => asArray(get(file, 'lines')))
      .find((line) => asNumber(get(line, 'line')) === 3);
    assert.equal(
      text(get(loudDoc, 'text')),
      '## A [Told] that shouts: [method Told.utter], [method Loud.utter].',
      'a doc link through the class and one through the subclass are both renamed',
    );
    assert.deepEqual(
      say.left,
      [
        `res://main.tscn:${fixtureLine('main.tscn', 'from="Plain"')}:scene`,
        `res://other.gd:${fixtureLine('other.gd', 'func say')}:code`,
        `res://told.gd:${fixtureLine('told.gd', '# say it')}:comment`,
        `res://told.gd:${fixtureLine('told.gd', 'call("say"')}:string`,
        `res://user.gd:${fixtureLine('user.gd', 'get_node')}:code`,
      ].toSorted(),
      'another class with the same method, a call on a value of unknown type, and what the server resolved by name in a comment or a string',
    );
    const resolvedComment = asArray(get(say.report, 'leftAlone')).find(
      (one) => text(get(one, 'kind')) === 'comment',
    );
    assert.match(
      text(get(resolvedComment, 'why')),
      /the language server resolved this word to the method, but it is inside a comment, which no rename changes: read it, and change the word by hand if it names the method/,
      'a comment the server resolved is quoted with its why rather than given as a line',
    );

    const level = await rename('level', 'depth');
    assert.deepEqual(
      level.changed,
      [
        'res://data.tres:7',
        `res://main.tscn:${fixtureLine('main.tscn', 'level = 4')}`,
        `res://main.tscn:${fixtureLine('main.tscn', 'level = 5')}`,
        `res://told.gd:${fixtureLine('told.gd', 'var level')}`,
      ].toSorted(),
      'the value saved on a node running a subclass, on an instance of a scene whose root runs the class by UID, and on a resource',
    );
    assert.deepEqual(level.left, [`res://main.tscn:${fixtureLine('main.tscn', 'level = 6')}:scene`]);

    const spoken = await rename('spoken', 'uttered');
    assert.ok(
      spoken.changed.includes(`res://main.tscn:${fixtureLine('main.tscn', 'from="Told"')}`) &&
        !spoken.changed.includes(`res://main.tscn:${fixtureLine('main.tscn', 'from="Plain"')}`),
      `a connection is renamed by its emitter: ${JSON.stringify(spoken)}`,
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export async function testADocLinkWrappedAcrossLinesIsRenamedWhole(): Promise<void> {
  const wrapped = [
    'extends Node',
    '## Holds a [constant',
    '## Told.LOUD] beside a [method',
    '## Told.say] link.',
    '',
  ];
  const project = renameProjectWith({ 'wrapped.gd': wrapped.join('\n') });
  try {
    const rename = async (symbol: string, newName: string): Promise<string[]> => {
      const outcome = await renameSymbol(
        { projectPath: project, scriptPath: join(project, 'told.gd'), symbol, newName, newScriptPath: null },
        { namesTaken: engineSaying(), ...fakeLanguageServer(project) },
      );
      assert.ok(outcome.ok, `${symbol} was refused: ${JSON.stringify(outcome)}`);
      return asArray(get(outcome.report, 'changed'))
        .filter((file) => text(get(file, 'file')) === 'res://wrapped.gd')
        .flatMap((file) => asArray(get(file, 'lines')))
        .map((line) => `${asNumber(get(line, 'line'))}: ${text(get(line, 'text'))}`);
    };
    assert.deepEqual(
      await rename('Told', 'Phrasing'),
      ['3: ## Phrasing.LOUD] beside a [method', '4: ## Phrasing.say] link.'],
      'the class named on the lines after two links open',
    );
    assert.deepEqual(
      await rename('say', 'utter'),
      ['4: ## Told.utter] link.'],
      'the member named on the line after its link opens',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export async function testAMemberNamedLikeALocalIsNotAskedAboutWhereItCannotBe(): Promise<void> {
  const caller = [
    'extends Node',
    '',
    'var spare: Node = null',
    '',
    '',
    'func poke() -> void:',
    '\tvar say: int = 1',
    '\tprint(say)',
    '\tprint(spare.say(3))',
    '',
  ].join('\n');
  const project = renameProjectWith({ 'caller.gd': caller });
  try {
    const fake = fakeLanguageServer(project);
    const otherSay = fixtureLine('other.gd', 'func say') - 1;
    const asked: string[] = [];
    const outcome = await renameSymbol(
      {
        projectPath: project,
        scriptPath: join(project, 'told.gd'),
        symbol: 'say',
        newName: 'utter',
        newScriptPath: null,
      },
      {
        namesTaken: engineSaying(),
        references: fake.references,
        definitions: async (absolute, source, position) => {
          asked.push(`${basename(absolute)}:${String(position.line + 1)}`);
          return basename(absolute) === 'caller.gd'
            ? await Promise.resolve([
                {
                  file: join(project, 'other.gd'),
                  line: otherSay,
                  character: (RENAME_FIXTURE['other.gd'] ?? '').split('\n')[otherSay]?.indexOf('say') ?? 0,
                },
              ])
            : await fake.definitions(absolute, source, position);
        },
      },
    );
    assert.ok(outcome.ok, JSON.stringify(outcome));
    assert.ok(
      !asked.some((one) => one === 'caller.gd:7' || one === 'caller.gd:8' || one.startsWith('other.gd:')),
      `a bare name where nothing inherits the member is not asked about: ${JSON.stringify(asked)}`,
    );
    assert.ok(asked.includes('caller.gd:9'), `a call on a value is: ${JSON.stringify(asked)}`);
    assert.deepEqual(get(outcome.report, 'leftAloneOtherSymbols'), [
      {
        why: NOT_INHERITED,
        files: [
          { file: 'res://caller.gd', lines: [7, 8] },
          { file: 'res://other.gd', lines: [fixtureLine('other.gd', 'func say')] },
        ],
      },
      { why: RESOLVED_ELSEWHERE, files: [{ file: 'res://caller.gd', lines: [9] }] },
    ]);
    const quotedCode = asArray(get(outcome.report, 'leftAlone'))
      .filter((one) => text(get(one, 'kind')) === 'code')
      .map((one) => `${text(get(one, 'file'))}:${String(asNumber(get(one, 'line')))}`);
    assert.deepEqual(
      quotedCode,
      [`res://user.gd:${String(fixtureLine('user.gd', 'get_node'))}`],
      'only the call on a value of unknown type, which may be the member, is quoted',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export async function testARenameThatOutrunsTheLanguageServerSaysWhichRequest(): Promise<void> {
  const project = renameProject();
  try {
    const outcome = await renameSymbol(
      {
        projectPath: project,
        scriptPath: join(project, 'told.gd'),
        symbol: 'say',
        newName: 'utter',
        newScriptPath: null,
      },
      {
        namesTaken: engineSaying(),
        references: async () => await Promise.reject(new LSPTimeout('textDocument/references', 180_000)),
        definitions: async () => await Promise.resolve([]),
      },
    );
    assert.ok(!outcome.ok, 'nothing to rename from');
    assert.match(
      outcome.reason,
      /^The editor's language server took the textDocument\/references request for say and had not answered it after 180s, so nothing was renamed\. Godot answers a references request by looking for the name's text in every script/,
    );
    assert.ok(
      !(outcome.advice ?? []).some((one) => one.includes('editor_launch')),
      `it is not sent to open an editor: ${JSON.stringify(outcome.advice)}`,
    );
    assert.equal(readFileSync(join(project, 'told.gd'), 'utf8'), RENAME_FIXTURE['told.gd']);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}
