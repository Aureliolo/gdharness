import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scriptsFingerprint } from '../../../src/class-fingerprint.js';
import { updateClassNote } from '../../../src/class-note.js';
import { scriptsToDiagnose } from '../../../src/server/script-diagnostics.js';
import { asArray, get, text } from '../json.js';
import type { GdUnitRunFixture } from './gdunit-run-answers.js';
import { ENGINE_CALL_TIMEOUT_MS } from './played-games.js';

async function withTheLoadCheckSkipped(projectDir: string, paths: readonly string[]): Promise<void> {
  const listed = scriptsToDiagnose(projectDir, [...paths]);
  assert.ok(listed.ok && listed.value !== null, 'the scripts under the paths are listed');
  const scripts = await scriptsFingerprint(projectDir);
  await updateClassNote(projectDir, (note) => ({
    ...note,
    rebuiltWith: note?.rebuiltWith ?? [],
    loadedFrom: { scripts, checked: listed.value ?? [] },
  }));
}

export async function suitesThatDoNotLoad({ call, projectDir }: GdUnitRunFixture): Promise<void> {
  mkdirSync(join(projectDir, 'broken', 'deeper'), { recursive: true });
  writeFileSync(
    join(projectDir, 'broken', 'good_test.gd'),
    ['extends GdUnitTestSuite', '', '', 'func test_fine() -> void:', '\tassert_int(1).is_equal(1)', ''].join(
      '\n',
    ),
  );
  writeFileSync(
    join(projectDir, 'broken', 'parse_test.gd'),
    [
      'extends GdUnitTestSuite',
      '',
      '',
      'func test_does_not_parse() -> void:',
      '\tassert_int(undefined_thing).is_equal(1)',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(projectDir, 'broken', 'deeper', 'missing_base_test.gd'),
    ['extends NoSuchBaseClass', '', '', 'func test_never() -> void:', '\tpass', ''].join('\n'),
  );
  await withTheLoadCheckSkipped(projectDir, ['res://broken']);
  const broken = await call(
    'project_test',
    { projectPath: projectDir, path: 'res://broken' },
    ENGINE_CALL_TIMEOUT_MS * 3,
  );
  const brokenNote = broken.slice(0, broken.indexOf('{'));
  assert.match(
    brokenNote,
    /^No tests ran: gdUnit4 could not load 2 scripts while looking for suites/,
    broken,
  );
  assert.match(
    brokenNote,
    /res:\/\/broken\/parse_test\.gd:5 Parse Error: Identifier "undefined_thing"/,
    broken,
  );
  const brokenAnswer: unknown = JSON.parse(broken.slice(broken.indexOf('{')));
  assert.equal(get(brokenAnswer, 'verdict'), 'script errors in 2 scripts, so no suite ran', broken);
  assert.deepEqual(
    asArray(get(brokenAnswer, 'scriptErrors')).map(
      (error) => `${text(get(error, 'path'))}:${Number(get(error, 'line'))}`,
    ),
    ['res://broken/deeper/missing_base_test.gd:1', 'res://broken/parse_test.gd:5'],
  );
  const brokenEntries = asArray(get(brokenAnswer, 'entries')).map((entry) => text(get(entry, 'text')));
  assert.ok(
    brokenEntries.some((line) => line.startsWith('Scanning for test suites in: res://broken')),
    broken,
  );
  assert.deepEqual(
    brokenEntries.filter((line) =>
      /undefined_thing|NoSuchBaseClass|Failed to load script|Script errors were detected|^\s*at res:\/\//.test(
        line,
      ),
    ),
    [],
    broken,
  );
  assert.equal(
    get(brokenAnswer, 'failedThroughDependency'),
    undefined,
    'and none failed only through another',
  );
  assert.ok(Number(get(brokenAnswer, 'classes', 'classes')) > 0, `classes holds the rebuild: ${broken}`);

  const settingsBefore = readFileSync(join(projectDir, 'project.godot'), 'utf8');
  writeFileSync(
    join(projectDir, 'project.godot'),
    `${settingsBefore}\n[debug]\n\ngdscript/warnings/unused_parameter=2\n`,
  );
  mkdirSync(join(projectDir, 'leaning'));
  writeFileSync(
    join(projectDir, 'leaning', 'core.gd'),
    [
      'class_name LeaningCore',
      'extends RefCounted',
      '',
      '',
      'func weight(last: int) -> int:',
      '\treturn 1',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(projectDir, 'leaning', 'leans_test.gd'),
    [
      'extends GdUnitTestSuite',
      '',
      '',
      'func test_leans() -> void:',
      '\tassert_object(LeaningCore.new()).is_not_null()',
      '',
    ].join('\n'),
  );
  await withTheLoadCheckSkipped(projectDir, ['res://leaning']);
  const leaning = await call(
    'project_test',
    { projectPath: projectDir, path: 'res://leaning' },
    ENGINE_CALL_TIMEOUT_MS * 3,
  );
  const leaningAnswer: unknown = JSON.parse(leaning.slice(leaning.indexOf('{')));
  assert.deepEqual(
    {
      ownErrorsIn: [
        ...new Set(asArray(get(leaningAnswer, 'scriptErrors')).map((error) => text(get(error, 'path')))),
      ],
      dependedLines: asArray(get(leaningAnswer, 'scriptErrors')).filter((error) =>
        text(get(error, 'message')).includes('Failed to compile depended scripts'),
      ).length,
      failedThroughDependency: get(leaningAnswer, 'failedThroughDependency'),
    },
    {
      ownErrorsIn: ['res://leaning/core.gd'],
      dependedLines: 0,
      failedThroughDependency: ['res://leaning/leans_test.gd'],
    },
    leaning,
  );
  rmSync(join(projectDir, 'leaning'), { recursive: true, force: true });
  writeFileSync(join(projectDir, 'project.godot'), settingsBefore);

  mkdirSync(join(projectDir, 'pattern'));
  writeFileSync(
    join(projectDir, 'pattern', 'pattern.gd'),
    [
      'class_name RegressionPattern',
      'extends RefCounted',
      '',
      '',
      'static func plain(beats: int) -> int:',
      '\treturn beats',
      '',
      '',
      'static func doubled(beats: int) -> int',
      '\treturn beats * 2',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(projectDir, 'pattern', 'hearing.gd'),
    [
      'class_name RegressionHearing',
      'extends RefCounted',
      '',
      '',
      'func beats() -> int:',
      '\treturn RegressionPattern.plain(2)',
      '',
      '',
      'func twice() -> int:',
      '\tvar pattern: RegressionPattern = RegressionPattern.new()',
      '\treturn pattern.held() * 2',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(projectDir, 'project.godot'),
    `${settingsBefore}\n[debug]\n\ngdscript/warnings/unsafe_method_access=2\n`,
  );
  writeFileSync(
    join(projectDir, 'pattern', 'hearing_test.gd'),
    [
      'extends GdUnitTestSuite',
      '',
      '',
      'func test_beats() -> void:',
      '\tassert_int(RegressionHearing.new().beats()).is_equal(2)',
      '',
    ].join('\n'),
  );
  await withTheLoadCheckSkipped(projectDir, ['res://pattern/hearing_test.gd']);
  const pattern = await call(
    'project_test',
    { projectPath: projectDir, path: 'res://pattern/hearing_test.gd' },
    ENGINE_CALL_TIMEOUT_MS * 3,
  );
  const patternNote = pattern.slice(0, pattern.indexOf('{'));
  const patternAnswer: unknown = JSON.parse(pattern.slice(pattern.indexOf('{')));
  assert.deepEqual(
    asArray(get(patternAnswer, 'scriptErrors'))[0],
    {
      path: 'res://pattern/pattern.gd',
      line: 10,
      message: 'Parse Error: Unexpected "Indent" in class body.',
      declares: 'RegressionPattern',
    },
    pattern,
  );
  assert.match(
    patternNote,
    /^No tests ran: 3 scripts did not compile, and gdUnit4 runs no suite at all when one fails to load\. It could not load 2 of them while looking for suites, and the one it did not name comes first\. res:\/\/pattern\/pattern\.gd:10 Parse Error: Unexpected "Indent" in class body\. gdUnit4 did not name this script, which declares RegressionPattern\. The engine's own check of it found the error\. res:\/\/pattern\/hearing\.gd:6 could not resolve RegressionPattern because of it\. One more failed only because a script it depends on did: res:\/\/pattern\/hearing_test\.gd\. [\s\S]* more errors come only from a class that did not resolve, which the engine reads as Variant, and are under followFromUnresolved\.$/,
    pattern,
  );
  assert.equal(get(patternAnswer, 'verdict'), 'script errors in 3 scripts, so no suite ran', pattern);
  const followed = asArray(get(patternAnswer, 'followFromUnresolved'));
  assert.ok(followed.length >= 2, pattern);
  for (const error of followed) {
    assert.equal(get(error, 'path'), 'res://pattern/hearing.gd', pattern);
    assert.match(
      text(get(error, 'message')),
      /inferred type "Variant"|Could not parse global class "RegressionPattern"/,
      pattern,
    );
  }
  assert.ok(
    followed.some((error) => Number(get(error, 'line')) === 11),
    `a line using a variable typed with the class, not only the line that failed to resolve it: ${pattern}`,
  );
  assert.deepEqual(
    asArray(get(patternAnswer, 'scriptErrors'))
      .map((error) => text(get(error, 'message')))
      .filter((message) => /inferred type "Variant"|Could not parse global class/.test(message)),
    [],
    pattern,
  );
  const patternEntries = asArray(get(patternAnswer, 'entries')).map((entry) => text(get(entry, 'text')));
  assert.ok(
    patternEntries.some((line) => line.startsWith('Godot Engine v')),
    pattern,
  );
  assert.deepEqual(
    patternEntries.filter((line) =>
      /Failed to compile depended scripts|Could not resolve class|Failed to load script|Script errors were detected|^\s*at res:\/\//.test(
        line,
      ),
    ),
    [],
    pattern,
  );
  rmSync(join(projectDir, 'pattern'), { recursive: true, force: true });
  writeFileSync(join(projectDir, 'project.godot'), settingsBefore);
}
