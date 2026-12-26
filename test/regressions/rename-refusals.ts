import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { RenameServices } from '../../src/rename-context.js';
import { renameSymbol } from '../../src/rename-symbol.js';
import {
  engineSaying,
  fixtureLine,
  NO_LANGUAGE_SERVER,
  renameProject,
} from '../support/regression/rename-projects.js';

export async function testARenameRefusesANameAlreadyTaken(): Promise<void> {
  const project = renameProject();
  const ask = async (
    symbol: string,
    newName: string,
    taken: Record<string, { as?: string[]; declaredBy?: string }> = {},
    script = 'told.gd',
  ): Promise<string> => {
    const outcome = await renameSymbol(
      { projectPath: project, scriptPath: join(project, script), symbol, newName, newScriptPath: null },
      {
        namesTaken: engineSaying(taken),
        references: async () => await Promise.resolve([]),
        definitions: async () => await Promise.resolve([]),
      },
    );
    assert.ok(!outcome.ok, `${symbol} to ${newName} was not refused`);
    return `${outcome.reason} ${(outcome.conflicts ?? []).join('; ')}`;
  };
  try {
    assert.match(await ask('Told', 'Loud'), /Loud is already the class_name of res:\/\/loud\.gd/);
    assert.match(await ask('Told', 'Speaker'), /Speaker is already an autoload in project\.godot/);
    assert.match(
      await ask('Told', 'TOLD_SCRIPT'),
      /TOLD_SCRIPT is already used in code at res:\/\/user\.gd:3/,
    );
    const onto = await ask('Loud', 'Told', {}, 'loud.gd');
    assert.equal(onto.match(/Told is already used in code at res:\/\/user\.gd:7(?!\d)/g)?.length, 1, onto);
    assert.match(await ask('Told', 'Node', { Node: { as: ['a native class'] } }), /Node is a native class/);
    assert.match(await ask('Told', 'func'), /func is not a name GDScript accepts/);
    assert.match(await ask('Told', 'Told'), /already called Told/);
    assert.match(
      await ask('say', '_ready', { _ready: { declaredBy: 'Node' } }),
      /_ready is declared by the engine's Node, which this class inherits from/,
    );
    assert.match(
      await ask('level', 'name', { level: { declaredBy: 'Node' } }),
      /level is declared by the engine's Node/,
    );
    const declaredAndCalled = await ask('level', 'say');
    assert.match(declaredAndCalled, /say is already declared in res:\/\/told\.gd/);
    assert.doesNotMatch(declaredAndCalled, /used in code/, 'a declared member is not also a local');
    const inherited = await ask('level', 'again');
    assert.match(inherited, /again is already declared in res:\/\/told\.gd/);
    assert.doesNotMatch(inherited, /used in code/, 'an inherited member is not a local either');
    const declared = await ask('level', 'shout');
    assert.match(declared, /shout is already declared in res:\/\/loud\.gd/);
    assert.doesNotMatch(declared, /used in code/, 'a declaration is named once, as a declaration');
    const shadowing = await ask('level', 'times');
    assert.match(
      shadowing,
      new RegExp(
        `times is already used in code in a class that declares or inherits level, as a local, a parameter or another name the renamed variable would shadow or be shadowed by, at res://loud\\.gd:${fixtureLine('loud.gd', 'func say')}, res://loud\\.gd:${fixtureLine('loud.gd', 'super.say')}, res://told\\.gd:${fixtureLine('told.gd', 'func say')}, res://told\\.gd:${fixtureLine('told.gd', 'repeat(times)')}$`,
      ),
    );
    assert.doesNotMatch(shadowing, /other\.gd/, 'a class not inheriting the member is not named');
    assert.match(
      await ask('nothing', 'something'),
      /declares no nothing at its top level\. What it declares there: Told, spoken, level, say, again/,
    );
    const escaping = await renameSymbol(
      {
        projectPath: project,
        scriptPath: join(project, 'told.gd'),
        symbol: 'Told',
        newName: 'Phrasing',
        newScriptPath: join(project, '..', 'escaped.gd'),
      },
      { namesTaken: engineSaying(), ...NO_LANGUAGE_SERVER },
    );
    assert.ok(
      !escaping.ok && escaping.reason.includes('must be a .gd path inside the project'),
      `a move out of the project is refused: ${JSON.stringify(escaping)}`,
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export async function testANameOnEveryObjectIsReadOnlyFromTheEnginesAnswer(): Promise<void> {
  const project = renameProject();
  try {
    const ask = async (symbol: string, newName: string, namesTaken: RenameServices['namesTaken']) =>
      await renameSymbol(
        { projectPath: project, scriptPath: join(project, 'told.gd'), symbol, newName, newScriptPath: null },
        { namesTaken, ...NO_LANGUAGE_SERVER },
      );
    const silent: RenameServices['namesTaken'] = async () => await Promise.resolve({});
    for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      const outcome = await ask('Told', name, silent);
      assert.ok(outcome.ok, `${name} is free when the engine names nothing: ${JSON.stringify(outcome)}`);
    }
    const named = await ask(
      'Told',
      'constructor',
      async () => await Promise.resolve({ constructor: { as: ['a native class'], declaredBy: null } }),
    );
    assert.ok(!named.ok, 'an engine that does name it is believed');
    assert.match(JSON.stringify(named), /constructor is a native class/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}
