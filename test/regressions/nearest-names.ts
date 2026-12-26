import assert from 'node:assert/strict';
import { nearest as nearestNames, withNearestFiles } from '../../src/nearest.js';

export function testAMisspeltExtensionIsOfferedTheFileOfThatName(): void {
  const scripts = ['res://ai/brain.gd', 'res://ai/brawn.gd'];
  const beside = ['res://ai/brain.gd', 'res://ai/brain.tscn', 'res://ai/brawn.gd'];
  assert.equal(
    withNearestFiles('Script file does not exist: res://ai/brain.gdd', 'res://ai/brain.gdd', scripts, beside),
    'Script file does not exist: res://ai/brain.gdd. res://ai/brain.gd, res://ai/brain.tscn have that name with other extensions.',
  );
  assert.equal(
    withNearestFiles('res://ai/brain.tscn is not a script', 'res://ai/brain.gd2', scripts, beside),
    'res://ai/brain.tscn is not a script. res://ai/brain.gd has that name with another extension.',
    'a file the refusal names is not offered back',
  );
  assert.equal(
    withNearestFiles('Script file does not exist: res://ai/brainn.gd', 'res://ai/brainn.gd', scripts, beside),
    'Script file does not exist: res://ai/brainn.gd. The nearest .gd file is res://ai/brain.gd.',
    'with none of that name, the nearest of its extension',
  );
}

export function testTheNearestNamesKeepEveryOneThatOnlyAddsToTheWord(): void {
  const corners = [
    'corner_radius_top_left',
    'corner_radius_top_right',
    'corner_radius_bottom_left',
    'corner_radius_bottom_right',
  ];
  assert.deepEqual(
    nearestNames('corner_radius', corners).toSorted(),
    corners.toSorted(),
    'four names that only add to the word are all offered',
  );
  const unrelated = ['menu_a', 'menu_b', 'menu_c', 'menu_d', 'menu'];
  assert.deepEqual(
    nearestNames('menux', unrelated),
    ['menu', 'menu_a', 'menu_b'],
    'names that do not begin with the word are cut at three',
  );
  assert.deepEqual(
    nearestNames('Corner_Radius', ['CORNER_RADIUS_A', 'zzz']),
    ['CORNER_RADIUS_A'],
    'case is ignored and a name too far off is left out',
  );
  assert.deepEqual(nearestNames('a', ['a', 'ab']), ['a'], 'a one-letter word matches only itself');
  assert.deepEqual(nearestNames('menu', []), [], 'no names offer none');
  const attacks = Array.from({ length: 300 }, (_, at) => `attack_${String(at).padStart(3, '0')}`);
  assert.deepEqual(nearestNames('attack', attacks), attacks.slice(0, 12), 'at most twelve are offered');
  const ties = 'abcdefghijklmnopqrstuvwyz'.split('').map((letter) => `${letter}ab`);
  assert.deepEqual(nearestNames('xab', ties), ['aab', 'bab', 'cab'], 'equally near names keep their order');
  assert.deepEqual(nearestNames('xab', ties.toReversed()), ['zab', 'yab', 'wab'], 'whichever it is');
  assert.equal(
    withNearestFiles(
      'Script file does not exist: res://ui/menu.gd',
      'res://ui/menu.gd',
      ['res://ui/menu_a.gd', 'res://ui/menu_b.gd', 'res://ui/menu_c.gd', 'res://ui/menu_d.gd'],
      [],
    ),
    'Script file does not exist: res://ui/menu.gd. The nearest .gd files are res://ui/menu_a.gd, res://ui/menu_b.gd, res://ui/menu_c.gd, res://ui/menu_d.gd.',
    'a refusal names all four files that add to the word',
  );
}
