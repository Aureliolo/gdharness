#!/usr/bin/env bun

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { renderPicker } from '../scripts/docs/setup-blocks.js';
import { HARNESSES, harnessById } from '../src/harnesses.js';
import { isRecord } from '../src/records.js';
import {
  removeSkill,
  SHARED_SKILLS,
  SKILL_NAME,
  skillDirectories,
  skillFiles,
  writeSkill,
} from '../src/skill.js';
import { TOOL_SPECS } from '../src/tool-definitions.js';
import { SHARED_PARAGRAPHS, withoutSharedParagraphs } from '../src/tool-reference.js';
import { sweep } from './support/sweep.js';

function project(): string {
  return mkdtempSync(join(tmpdir(), 'gdharness-skill-'));
}

function frontmatter(text: string): Record<string, string> {
  assert.ok(text.startsWith('---\n'), 'the file opens with frontmatter');
  const end = text.indexOf('\n---\n', 4);
  assert.ok(end > 0, 'and the frontmatter is closed');
  const parsed: unknown = parseYaml(text.slice(4, end));
  assert.ok(isRecord(parsed), `the frontmatter is a mapping: ${JSON.stringify(parsed)}`);
  return Object.fromEntries(
    Object.entries(parsed).flatMap(([key, value]) => (typeof value === 'string' ? [[key, value]] : [])),
  );
}

function testTheSkillMeetsTheFormat(): void {
  const files = skillFiles('9.9.9');
  const skill = files.get('SKILL.md');
  assert.ok(skill, 'there is a SKILL.md');

  const fields = frontmatter(skill);
  assert.equal(fields['name'], SKILL_NAME, 'the name matches the directory, as the format requires');
  assert.match(fields['name'] ?? '', /^[a-z0-9]+(-[a-z0-9]+)*$/, 'lowercase, no leading or doubled hyphen');
  assert.ok((fields['name'] ?? '').length <= 64, 'the name is within 64 characters');

  const description = fields['description'] ?? '';
  assert.ok(description.length > 0, 'a description is required');
  assert.ok(
    description.length <= 1024,
    `the description is within 1024 characters, not ${description.length}`,
  );
  assert.match(description, /\bUse\b/, 'and it says when to use the skill, not only what it does');

  const lines = skill.split('\n').length;
  assert.ok(lines < 500, `SKILL.md is ${lines} lines, and the format asks for under 500`);

  const rows = skill.split('\n');
  for (const [index, line] of rows.entries()) {
    if (line.trim() !== '' || !rows[index - 1]?.startsWith('- ') || !rows[index + 1]?.startsWith('- ')) {
      continue;
    }
    assert.fail(`a blank line splits the list at line ${index + 1}: ${rows[index - 1]}`);
  }

  assert.doesNotMatch(skill, /<project>/, 'no command in the skill should ask for a path to fill in');
}

function testTheReferenceIsTheServersOwnToolList(): void {
  const reference = skillFiles('9.9.9').get(join('references', 'tools.md'));
  assert.ok(reference, 'the tool reference ships with the skill');
  for (const tool of TOOL_SPECS) {
    assert.ok(reference.includes(`## ${tool.name}`), `${tool.name} is in the reference`);
  }
  for (const tool of TOOL_SPECS) {
    assert.ok(
      reference.includes(`### ${tool.name} answer\n\n${withoutSharedParagraphs(tool.answer)}\n`),
      `${tool.name}'s answer is in the reference`,
    );
  }
  for (const { heading, text, detail } of SHARED_PARAGRAPHS) {
    assert.equal(
      reference.split(text).length - 1,
      1,
      `the paragraph under ${heading} is in the reference exactly once`,
    );
    const sharing = TOOL_SPECS.filter((tool) => `${tool.description}${tool.answer}`.includes(text));
    assert.ok(sharing.length >= 2, `${heading} is shared by ${sharing.length} tools`);
    const at = reference.indexOf(`## ${heading}\n\nFor `);
    assert.ok(at >= 0, `${heading} has a section naming its tools`);
    const named: string = reference.slice(at).split('\n')[2] ?? '';
    for (const tool of sharing) {
      assert.ok(named.includes(`\`${tool.name}\``), `${heading} names ${tool.name}: ${named}`);
    }
    assert.ok(reference.includes(`${named}\n\n${text}\n`), `and its text is under ${heading}`);
    assert.ok(reference.includes(`\n\n${detail}\n`), `with what ${heading} adds`);
  }
  assert.ok(
    reference.includes(String(TOOL_SPECS.length)),
    'and it counts the tools rather than stating a number that can rot',
  );
}

function testItLandsWhereTheChosenHarnessesLook(): void {
  const root = project();
  try {
    const shared = join(root, SHARED_SKILLS, SKILL_NAME);
    const nothing = skillDirectories([], root, existsSync);
    assert.deepEqual(nothing, [shared], 'with no harness at all it still writes the shared directory');

    const claude = harnessById('claude-code');
    assert.ok(claude?.skills && !claude.skills.shared, 'Claude Code is one that does not read shared');
    assert.deepEqual(
      skillDirectories([claude], root, existsSync),
      [shared, join(root, claude.skills.dir, SKILL_NAME)],
      'so it gets its own copy',
    );

    const cursor = harnessById('cursor');
    assert.ok(cursor?.skills?.shared, 'Cursor is one that does read shared');
    assert.deepEqual(
      skillDirectories([cursor], root, existsSync),
      [shared],
      'so the shared directory is the whole answer',
    );

    mkdirSync(join(root, cursor.skills.dir), { recursive: true });
    assert.deepEqual(skillDirectories([cursor], root, existsSync), [
      shared,
      join(root, cursor.skills.dir, SKILL_NAME),
    ]);
  } finally {
    sweep(root);
  }
}

function testEveryHarnessThatNeedsItsOwnDirectoryHasOne(): void {
  const alone = HARNESSES.filter((harness) => harness.skills !== undefined && !harness.skills.shared);
  assert.ok(alone.length > 0, 'some harnesses read only their own directory, or this proves nothing');
  for (const harness of alone) {
    assert.ok(
      (harness.skills?.dir ?? '').endsWith('skills'),
      `${harness.id} names a skills directory, not something else`,
    );
  }
}

function testRewritingLeavesNothingStaleBehind(): void {
  const root = project();
  try {
    const [directory] = skillDirectories([], root, existsSync);
    assert.ok(directory);

    assert.deepEqual(writeSkill([directory], '9.9.9'), [{ path: directory, replaced: false }]);
    const stale = join(directory, 'references', 'gone.md');
    writeFileSync(stale, 'a tool that no longer exists\n', 'utf8');

    assert.deepEqual(writeSkill([directory], '9.9.10'), [{ path: directory, replaced: true }]);
    assert.equal(existsSync(stale), false, 'the file from the older version is gone');
    assert.match(
      readFileSync(join(directory, 'SKILL.md'), 'utf8'),
      /9\.9\.10/,
      'and the version it records is the new one',
    );
  } finally {
    sweep(root);
  }
}

function testRemovingTakesOurDirectoriesAndNobodyElses(): void {
  const root = project();
  try {
    const claude = harnessById('claude-code');
    assert.ok(claude?.skills);
    const directories = skillDirectories([claude], root, existsSync);
    writeSkill(directories, '9.9.9');
    assert.deepEqual(removeSkill(directories, root).toSorted(), directories.toSorted());

    assert.equal(existsSync(join(root, '.agents')), false, 'the directory gdharness made is gone');
    assert.equal(
      existsSync(join(root, '.claude')),
      true,
      'the harness own directory stays, because it is theirs rather than ours',
    );
    assert.equal(
      existsSync(join(root, claude.skills.dir)),
      false,
      'but the empty skills folder inside it does not',
    );

    assert.deepEqual(removeSkill(directories, root), [], 'removing twice reports nothing the second time');
  } finally {
    sweep(root);
  }
}

function testAnotherSkillBesideOursSurvives(): void {
  const root = project();
  try {
    const directories = skillDirectories([], root, existsSync);
    writeSkill(directories, '9.9.9');
    const theirs = join(root, SHARED_SKILLS, 'their-skill');
    mkdirSync(theirs, { recursive: true });
    writeFileSync(join(theirs, 'SKILL.md'), '---\nname: their-skill\ndescription: theirs\n---\n', 'utf8');

    removeSkill(directories, root);
    assert.equal(existsSync(theirs), true, 'their skill is untouched');
    assert.equal(existsSync(join(root, SHARED_SKILLS)), true, 'and the directory holding it stays');
  } finally {
    sweep(root);
  }
}

function testTheSiteNamesTheFoldersSetupWrites(): void {
  const panels = renderPicker();
  for (const harness of HARNESSES) {
    const panel = panels.split(`<div class="panel panel-${harness.id}">`)[1]?.split('</div>')[0] ?? '';
    const sentence = panel.split('The skill goes to ')[1]?.split('</p>')[0] ?? '';
    const [always = '', ifThere = ''] = sentence.split(', and to ');
    const named = (text: string): string[] =>
      [...text.matchAll(/<code>([^<]+\/gdharness)<\/code>/g)].map((match) => match[1] ?? '');
    const root = project();
    try {
      const written = (): string[] =>
        writeSkill(skillDirectories([harness], root, existsSync), '9.9.9').map(({ path }) =>
          relative(root, path).replaceAll('\\', '/'),
        );
      assert.deepEqual(named(always), written(), `${harness.id}: the folders of a fresh project`);
      if (harness.skills !== undefined) {
        mkdirSync(join(root, harness.skills.dir), { recursive: true });
      }
      assert.deepEqual(
        [...named(always), ...named(ifThere)],
        written(),
        `${harness.id}: the folders once its skills folder is there`,
      );
    } finally {
      sweep(root);
    }
  }
}

const TESTS = [
  testTheSiteNamesTheFoldersSetupWrites,
  testTheSkillMeetsTheFormat,
  testTheReferenceIsTheServersOwnToolList,
  testItLandsWhereTheChosenHarnessesLook,
  testEveryHarnessThatNeedsItsOwnDirectoryHasOne,
  testRewritingLeavesNothingStaleBehind,
  testRemovingTakesOurDirectoriesAndNobodyElses,
  testAnotherSkillBesideOursSurvives,
];

for (const test of TESTS) {
  test();
}

console.log(`skill tests passed: ${TOOL_SPECS.length} tools in the reference`);
