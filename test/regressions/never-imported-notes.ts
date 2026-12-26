import assert from 'node:assert/strict';
import type { LogEntry } from '../../src/game-log.js';
import { notImportedNote } from '../../src/headless.js';

export function testANeverImportedFileIsSaidToBeOne(): void {
  const entry = (line: string): LogEntry => ({
    index: 0,
    severity: 'error',
    source: 'stderr',
    text: line,
    detail: [],
  });
  const image = 'No loader found for resource: res://art/hero.png (expected type: Texture2D)';
  assert.equal(
    notImportedNote([entry(image), entry(image)]),
    'res://art/hero.png has no import the engine can load, which is how a file it imports stands before it is first imported, so what uses it reads it as missing although it is on disk: project_import reimport imports it.',
  );
  assert.equal(
    notImportedNote([
      entry(image),
      entry('No loader found for resource: res://sound/step.ogg (expected type: AudioStream)'),
    ]),
    'res://art/hero.png, res://sound/step.ogg have no import the engine can load, which is how a file it imports stands before it is first imported, so what uses them reads them as missing although they are on disk: project_import reimport imports them.',
  );
  assert.equal(
    notImportedNote([entry('No loader found for resource: res://data/table.json (expected type: JSON)')]),
    undefined,
  );
  assert.equal(notImportedNote([]), undefined);
}

export function testANeverImportedFileWithASpaceIsSaidToBeOne(): void {
  const entry = (line: string): LogEntry => ({
    index: 0,
    severity: 'error',
    source: 'stderr',
    text: line,
    detail: [],
  });
  for (const path of ['res://my art/hero.png', 'res://art/hero idle.png', 'res://a b/c d/e f.OGG']) {
    assert.match(
      notImportedNote([entry(`No loader found for resource: ${path} (expected type: Texture2D)`)]) ?? '',
      new RegExp(`^${path.replaceAll('.', '\\.')} has no import the engine can load`),
      path,
    );
  }
  assert.match(
    notImportedNote([entry('No loader found for resource: res://my art/hero.png')]) ?? '',
    /^res:\/\/my art\/hero\.png has no import/,
    'a message with no expected type after the path',
  );
  assert.equal(
    notImportedNote([entry('No loader found for resource: res://my art/table.json (expected type: JSON)')]),
    undefined,
    'and a file the engine reads as it is still has none',
  );
}
