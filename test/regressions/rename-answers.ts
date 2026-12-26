import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { answerJson } from '../../src/answer-json.js';
import { planFileMove } from '../../src/file-move.js';
import { LEFT_ALONE_ANSWER_LINES, writeLeftAloneDetail } from '../../src/rename-report.js';
import { renameSymbol } from '../../src/rename-symbol.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { moveProject } from '../support/regression/move-projects.js';
import {
  engineSaying,
  fakeLanguageServer,
  NO_LANGUAGE_SERVER,
  renameProject,
  renameProjectWith,
} from '../support/regression/rename-projects.js';

export async function testALongLineIsQuotedAroundTheName(): Promise<void> {
  const project = renameProject();
  try {
    mkdirSync(join(project, 'records'));
    writeFileSync(join(project, 'records', '.gdignore'), '');
    writeFileSync(
      join(project, 'records', 'entries.json'),
      `{"note": "${'x'.repeat(990)} Told ${'y'.repeat(1000)}"}\n`,
    );
    const padding = 'p'.repeat(400);
    writeFileSync(
      join(project, 'long.gd'),
      `extends Node\n\nvar held: Told = null; var pad := "${padding}"\n`,
    );
    const outcome = await renameSymbol(
      {
        projectPath: project,
        scriptPath: join(project, 'told.gd'),
        symbol: 'Told',
        newName: 'Phrasing',
        newScriptPath: null,
      },
      { namesTaken: engineSaying(), ...NO_LANGUAGE_SERVER },
    );
    assert.ok(outcome.ok, `the rename was refused: ${JSON.stringify(outcome)}`);
    const record = asArray(get(outcome.report, 'leftAlone')).find(
      (one) => get(one, 'file') === 'res://records/entries.json',
    );
    assert.equal(
      get(record, 'text'),
      `...${'x'.repeat(79)} Told ${'y'.repeat(155)}...`,
      JSON.stringify(get(outcome.report, 'leftAlone')),
    );
    const changed = asArray(get(outcome.report, 'changed')).find(
      (one) => get(one, 'file') === 'res://long.gd',
    );
    assert.deepEqual(
      asArray(get(changed, 'lines')).map((one) => get(one, 'text')),
      [`${`var held: Phrasing = null; var pad := "${padding}`.slice(0, 240)}...`],
      JSON.stringify(changed),
    );
    assert.ok(
      asArray(get(outcome.report, 'changed')).some((one) =>
        asArray(get(one, 'lines')).some((line) => get(line, 'text') === 'class_name Phrasing'),
      ),
      JSON.stringify(get(outcome.report, 'changed')),
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
  const moving = moveProject();
  try {
    mkdirSync(join(moving, 'records'));
    writeFileSync(join(moving, 'records', '.gdignore'), '');
    writeFileSync(
      join(moving, 'records', 'entries.json'),
      `{"note": "${'x'.repeat(990)} res://scenes/hero.tscn ${'y'.repeat(1000)}"}\n`,
    );
    const outcome = planFileMove(moving, join(moving, 'scenes/hero.tscn'), join(moving, 'actors/hero.tscn'));
    assert.ok(outcome.ok, JSON.stringify(outcome));
    const record = asArray(get(outcome.report, 'leftAlone')).find(
      (one) => get(one, 'file') === 'res://records/entries.json',
    );
    assert.equal(
      get(record, 'text'),
      `...${'x'.repeat(79)} res://scenes/hero.tscn ${'y'.repeat(137)}...`,
      JSON.stringify(get(outcome.report, 'leftAlone')),
    );
  } finally {
    rmSync(moving, { recursive: true, force: true });
  }
}

export async function testAStringThatIsTheNameWholeIsListedFirst(): Promise<void> {
  const caller = [
    'extends Node',
    '',
    'const ACCEPTED: Array[String] = ["Told"]',
    '',
    '',
    'func poke(node: Node) -> void:',
    '\tif node.has_method(&"say"):',
    '\t\tprint("Told you to say it")',
    '\tvar table := {"Told": 1, "say": 2}',
    '',
  ].join('\n');
  const project = renameProjectWith({ 'caller.gd': caller });
  try {
    const left = async (
      symbol: string,
      newName: string,
    ): Promise<{ line: number; kind: string; why: string; where: string }[]> => {
      const outcome = await renameSymbol(
        { projectPath: project, scriptPath: join(project, 'told.gd'), symbol, newName, newScriptPath: null },
        { namesTaken: engineSaying(), ...fakeLanguageServer(project) },
      );
      assert.ok(outcome.ok, `${symbol} was refused: ${JSON.stringify(outcome)}`);
      const entries = asArray(get(outcome.report, 'leftAlone')).map((one) => ({
        file: text(get(one, 'file')),
        line: asNumber(get(one, 'line')),
        kind: text(get(one, 'kind')),
        why: typeof get(one, 'why') === 'string' ? text(get(one, 'why')) : '',
      }));
      const firstPlain = entries.findIndex((one) => !(one.kind === 'string' && one.why !== ''));
      assert.ok(
        entries.slice(firstPlain).every((one) => !(one.kind === 'string' && one.why !== '')),
        `strings with a why come before everything else: ${JSON.stringify(entries)}`,
      );
      const prose = asArray(get(outcome.report, 'leftAloneInProse') ?? [])
        .filter((group) => text(get(group, 'file')) === 'res://caller.gd')
        .flatMap((group) =>
          asArray(get(group, 'lines')).map((line) => ({
            line: asNumber(line),
            kind: text(get(group, 'kind')),
            why: '',
            where: 'leftAloneInProse',
          })),
        );
      return [
        ...entries
          .filter((one) => one.file === 'res://caller.gd')
          .map(({ line, kind, why }) => ({ line, kind, why, where: 'leftAlone' })),
        ...prose,
      ];
    };

    const forClass = await left('Told', 'Phrasing');
    assert.deepEqual(
      forClass.map(({ line, kind }) => `${String(line)}:${kind}`),
      ['3:string', '8:string', '9:string'],
    );
    assert.match(forClass[0]?.why ?? '', /^the whole string is the class's name, as find_children's type/);
    assert.equal(forClass[0]?.where, 'leftAlone', 'quoted, since nothing compiles it');
    assert.equal(
      forClass[1]?.where,
      'leftAloneInProse',
      'a string with other words in it is a line of prose',
    );
    assert.equal(forClass[2]?.where, 'leftAloneInProse', 'a dictionary key is a line of prose');

    const forMember = await left('say', 'utter');
    assert.deepEqual(
      forMember.map(({ line, kind }) => `${String(line)}:${kind}`),
      ['7:string', '8:string', '9:string'],
    );
    assert.equal(forMember[2]?.where, 'leftAloneInProse', 'for a member as well');
    assert.match(
      forMember[0]?.why ?? '',
      /^the whole string is the member's name, as call, connect, has_method/,
    );
    assert.equal(forMember[0]?.where, 'leftAlone');
    assert.equal(forMember[1]?.where, 'leftAloneInProse');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export async function testALargeRenameAnswerPutsItsGroupedLinesInAFile(): Promise<void> {
  const many = LEFT_ALONE_ANSWER_LINES + 1;
  const notes = Array.from({ length: many }, (_, index) => `Told, line ${String(index)}.`).join('\n');
  const project = renameProjectWith({ 'many.md': `${notes}\n` });
  try {
    const outcome = await renameSymbol(
      {
        projectPath: project,
        scriptPath: join(project, 'told.gd'),
        symbol: 'Told',
        newName: 'Phrasing',
        newScriptPath: null,
      },
      { namesTaken: engineSaying(), ...NO_LANGUAGE_SERVER },
    );
    assert.ok(outcome.ok, JSON.stringify(outcome));
    assert.equal(
      get(outcome.report, 'leftAloneInProse'),
      undefined,
      'the grouped lines are not in the answer',
    );
    assert.ok(
      asArray(get(outcome.report, 'leftAlone')).some((one) => text(get(one, 'kind')) === 'string'),
      'the quoted entries still are',
    );
    assert.deepEqual(get(outcome.report, 'leftAloneDetail', 'inProse'), {
      files: 5,
      occurrences: many + 4,
    });
    const detail = outcome.detail;
    assert.ok(detail !== null, 'the lines are handed over to be written');
    const manyGroup = detail.leftAloneInProse.find((group) => group.file === 'res://many.md');
    assert.ok(manyGroup !== undefined, 'the new file is grouped');
    assert.equal(manyGroup.lines.length, many, 'every line');
    assert.deepEqual(manyGroup.lines[0], { line: 1, text: 'Told, line 0.' }, 'with its text');

    const written = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(() =>
      writeLeftAloneDetail(project, 'Told', detail),
    );
    assert.equal(new Set(written).size, 12, 'no two writes share a name');
    const directory = join(project, '.godot', 'gdharness-renames');
    assert.ok(
      written.every((one) => one.startsWith(directory)),
      JSON.stringify(written),
    );
    const kept = readdirSync(directory);
    assert.equal(kept.length, 10, `the newest ten are kept: ${JSON.stringify(kept)}`);
    assert.ok(existsSync(written[11] ?? ''), 'the one just written is among them');
    assert.deepEqual(JSON.parse(readFileSync(written[11] ?? '', 'utf8')), detail, 'whole');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAnAnswerKeepsNumberListsOnOneLine(): void {
  const value = {
    lines: [1, 22, 333],
    nested: [{ file: 'a.gd', lines: [4, 5] }],
    flags: [true, false, null],
    words: ['one', 'two'],
    tricky: '[\n  1,\n  2\n]',
    empty: [],
  };
  const written = answerJson(value);
  assert.deepEqual(JSON.parse(written), value, 'the same value');
  assert.match(written, /"lines": \[1, 22, 333\]/);
  assert.match(written, /"lines": \[4, 5\]/);
  assert.match(written, /"flags": \[true, false, null\]/);
  assert.match(written, /"words": \[\n {4}"one",\n {4}"two"\n {2}\]/, 'a list of strings keeps its lines');
  assert.match(written, /"file": "a\.gd"/);
}
