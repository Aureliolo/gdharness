import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runOperation } from '../../src/headless.js';
import { unresolvedClassIn } from '../../src/script-origins.js';
import { staleCopyNote } from '../../src/server/script-edits.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { sweep } from '../support/sweep.js';

export function testAStaleCopyNoteEndsOnce(): void {
  assert.deepEqual(
    [staleCopyNote('it did not compile: Godot answered error 43.'), staleCopyNote('it did not compile')],
    [
      'The editor serving the project still holds the copy of the script it compiled before, since reloading it failed: it did not compile: Godot answered error 43.',
      'The editor serving the project still holds the copy of the script it compiled before, since reloading it failed: it did not compile.',
    ],
  );
}

export function testAnUnresolvedClassIsNamedWhateverLettersItHolds(): void {
  const said = (name: string): string => `Could not resolve class "${name}", because of a parser error.`;
  assert.equal(unresolvedClassIn(said('Pattern')), 'Pattern');
  assert.equal(unresolvedClassIn(said('Größe')), 'Größe', 'a name outside ASCII');
  assert.equal(unresolvedClassIn(said('_Ünder9')), '_Ünder9', 'a leading underscore, a digit after a letter');
  assert.equal(unresolvedClassIn(said('9Lives')), null, 'a digit cannot start a name');
  assert.equal(unresolvedClassIn('Could not resolve class "", because of a parser error.'), null);
}

export async function testTheErrorsOfAScriptBeforeAChangeAreLeftOutOfTheAnswer(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('script errors before a change regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-aside-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\n\nconfig/name="Aside"\n',
    );
    writeFileSync(
      join(project, 'unmended.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tmend_before_the_change()\n',
    );
    const outcome = await runOperation(
      { godotPath, script: resolve('src', 'godot', 'operations', 'godot_operations.gd'), debug: false },
      'modify_script',
      {
        script_path: 'unmended.gd',
        modifications: [{ type: 'add_variable', name: 'pace', varType: 'float', defaultValue: '1.0' }],
      },
      project,
    );
    assert.ok(outcome.ok, JSON.stringify(outcome));
    const parseErrors = outcome.messages.filter((entry) =>
      entry.text.includes('Function "mend_before_the_change()" not found'),
    );
    assert.equal(
      parseErrors.length,
      1,
      `only the script after the change is reported, not the script as it was: ${JSON.stringify(outcome.messages)}`,
    );
  } finally {
    sweep(project);
  }
}
