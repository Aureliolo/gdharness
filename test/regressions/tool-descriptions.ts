import assert from 'node:assert/strict';
import { toolSpec } from '../../src/tool-definitions.js';
import { get, text } from '../support/json.js';
import { listedText } from '../support/regression/scene-trees.js';

export function testATileSetRefusesAResourcePathThatExists(): void {
  const sources = text(get(toolSpec('resource_edit')?.parameters['sources'], 'description'));
  assert.match(sources, /A resourcePath that already exists is refused\./);
}

export function testAnEffectOfTheSameClassKeepsItsSettings(): void {
  assert.match(
    listedText('project_settings', 'effectIndex'),
    /an effect of another class is replaced and one of the same class stays with its settings\./,
  );
}
