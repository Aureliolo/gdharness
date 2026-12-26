import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { asArray, get } from '../support/json.js';
import { textOf } from '../support/json-rpc.js';
import { type BridgeRig, HAS_USABLE_GODOT } from './rig.js';

export async function checksClassIntrospection(rig: BridgeRig): Promise<void> {
  const { call, payload, projectPath } = rig;
  if (HAS_USABLE_GODOT) {
    const classes = await payload('editor_classes', {
      projectPath,
      category: 'node2d',
      filter: 'sprite',
      instantiableOnly: true,
    });
    assert.ok(asArray(get(classes, 'classes')).length > 0, 'editor_classes query returns classes');
    const info = await payload('editor_classes', { projectPath, op: 'info', className: 'Node2D' });
    assert.equal(get(info, 'class_name'), 'Node2D');
    assert.ok(asArray(get(info, 'methods')).length > 0, 'editor_classes info returns methods');

    const own = await payload('editor_classes', {
      projectPath,
      op: 'info',
      className: 'Control',
      member: 'focus_mode',
    });
    const ownFound = asArray(get(own, 'found'));
    assert.equal(get(own, 'member'), 'focus_mode', JSON.stringify(own));
    assert.ok(
      ownFound.some((one) => get(one, 'kind') === 'property' && get(one, 'declared_in') === 'Control'),
      `a property of the class itself, named as its own: ${JSON.stringify(own)}`,
    );
    const inherited = await payload('editor_classes', {
      projectPath,
      op: 'info',
      className: 'Control',
      member: 'add_child',
    });
    const inheritedFound = asArray(get(inherited, 'found'));
    assert.ok(
      inheritedFound.some((one) => get(one, 'kind') === 'method' && get(one, 'declared_in') === 'Node'),
      `a method an ancestor declares is found and credited to it: ${JSON.stringify(inherited)}`,
    );
    const method = inheritedFound.find((one) => get(one, 'kind') === 'method');
    assert.ok(
      asArray(get(method, 'member', 'args')).length > 0,
      `with its signature: ${JSON.stringify(method)}`,
    );
    const anEnum = await payload('editor_classes', {
      projectPath,
      op: 'info',
      className: 'Control',
      member: 'FocusMode',
    });
    assert.ok(
      asArray(get(anEnum, 'found')).some(
        (one) => get(one, 'kind') === 'enum' && get(one, 'member', 'values', 'FOCUS_ALL') !== undefined,
      ),
      `an enum, with its values: ${JSON.stringify(anEnum)}`,
    );
    const nothing =
      textOf(
        await call('editor_classes', { projectPath, op: 'info', className: 'Control', member: 'focus' }),
      ) ?? '';
    assert.match(nothing, /declare no member named focus/, `a name nothing declares is refused: ${nothing}`);
    assert.match(nothing, /focus_mode/, `naming the members whose names contain it: ${nothing}`);

    writeFileSync(join(projectPath, 'fresh_unscanned.gd'), 'class_name FreshUnscanned\nextends Node\n');
    try {
      const fresh =
        textOf(await call('editor_classes', { projectPath, op: 'info', className: 'FreshUnscanned' })) ?? '';
      assert.match(
        fresh,
        /FreshUnscanned is not an engine class: it is the class_name res:\/\/fresh_unscanned\.gd declares/,
        fresh,
      );
      const misspelt =
        textOf(
          await call('editor_classes', { projectPath, op: 'inheritance', className: 'FreshUnscaned' }),
        ) ?? '';
      assert.match(
        misspelt,
        /The nearest class a project script declares is FreshUnscanned\. Neither the engine nor a project script declares it\./,
        misspelt,
      );
    } finally {
      rmSync(join(projectPath, 'fresh_unscanned.gd'), { force: true });
    }
  } else if (process.env['GDHARNESS_REQUIRE_GODOT']) {
    throw new Error('GDHARNESS_REQUIRE_GODOT is set and no executable Godot was found.');
  }

  const search = textOf(
    await call('project_search', {
      projectPath,
      query: 'extends CharacterBody2D',
      fileTypes: ['gd'],
      maxResults: 10,
    }),
  );
  assert.ok(
    search?.includes('player.gd'),
    `project_search finds the file that carries the match, got ${search}`,
  );
}
