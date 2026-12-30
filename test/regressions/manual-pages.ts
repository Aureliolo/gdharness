import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { askManual } from '../../src/manual.js';
import { get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

const INVENTORY = Buffer.concat([
  Buffer.from('# Sphinx inventory version 2\n# Project: Godot\n# Version: 4.5\n# zlib\n'),
  deflateSync(
    [
      'tutorials/2d/2d_movement std:doc -1 tutorials/2d/2d_movement.html 2D movement overview',
      'doc_8way std:label -1 tutorials/2d/2d_movement.html#doc-8way 8-way movement',
      'tutorials/ui/gui_containers std:doc -1 tutorials/ui/gui_containers.html Using Containers',
      'classes/class_node2d std:doc -1 classes/class_node2d.html Node2D movement',
      '',
    ].join('\n'),
  ),
]);

const FILLER = 'A line about moving a character.\n\n'.repeat(200);
const PAGE = `.. _doc_2d_movement:

2D movement overview
====================

Use :ref:\`class_CharacterBody2D\` and :ref:\`move_and_slide() <class_CharacterBody2D_method_move_and_slide>\`.

.. image:: img/movement.webp
    :alt: moving

Setup
-----

${FILLER}
8-way movement
--------------

${FILLER}`;

const MOVEMENT = 'tutorials/2d/2d_movement';

function fetching(answer: (address: string) => Promise<Response>): typeof fetch {
  return Object.assign(
    (input: string | URL | Request) => answer(input instanceof Request ? input.url : String(input)),
    { preconnect: globalThis.fetch.preconnect },
  );
}

function answering(served: Readonly<Record<string, Buffer>>): typeof fetch {
  return fetching((address) => {
    const body = served[address.replace('https://docs.godotengine.org/en/', '')];
    const found = body === undefined ? null : new Uint8Array(body);
    return Promise.resolve(new Response(found, { status: found === null ? 404 : 200 }));
  });
}

const unreachable = fetching(() => Promise.reject(new Error('getaddrinfo ENOTFOUND')));

export async function testAManualPageIsFoundByWordsReadInPartsAndKeptForOffline(): Promise<void> {
  const cache = mkdtempSync(join(tmpdir(), 'gdharness-manual-'));
  const before = { fetch: globalThis.fetch, cache: process.env['XDG_CACHE_HOME'] };
  process.env['XDG_CACHE_HOME'] = cache;
  try {
    globalThis.fetch = answering({
      'latest/objects.inv': INVENTORY,
      [`latest/_sources/${MOVEMENT}.rst.txt`]: Buffer.from(PAGE),
    });
    const found = await askManual('9.9', { words: '8-way movement', page: undefined, part: 1 });
    assert.ok(found.ok, 'an unpublished version is answered by latest');
    assert.equal(found.payload['version'], 'latest');
    assert.deepEqual(found.payload['pages'], [
      { page: MOVEMENT, title: '2D movement overview', sections: ['8-way movement'] },
    ]);

    const first = await askManual('latest', { words: undefined, page: `${MOVEMENT}.html`, part: 1 });
    assert.ok(first.ok);
    assert.equal(first.payload['parts'], 2);
    assert.deepEqual(first.payload['headings'], [
      { heading: '2D movement overview', part: 1 },
      { heading: 'Setup', part: 1 },
      { heading: '8-way movement', part: 2 },
    ]);
    const text = String(first.payload['text']);
    assert.match(text, /^2D movement overview\n=+\n\nUse CharacterBody2D and move_and_slide\(\)\./);
    assert.doesNotMatch(text, /image::|:alt:|_doc_2d/);

    globalThis.fetch = unreachable;
    const kept = join(cache, 'gdharness', 'manual', 'latest', 'tutorials__2d__2d_movement.rst');
    utimesSync(kept, new Date(0), new Date(0));
    const offline = await askManual('latest', { words: undefined, page: MOVEMENT, part: 2 });
    assert.ok(offline.ok, 'an old copy answers while the site cannot be reached');
    assert.match(String(offline.payload['text']), /^8-way movement/);
    assert.equal(readFileSync(kept, 'utf8'), PAGE);

    const unread = await askManual('latest', {
      words: undefined,
      page: 'tutorials/ui/gui_containers',
      part: 1,
    });
    assert.ok(!unread.ok);
    assert.match(unread.message, /could not be fetched .*ENOTFOUND.* not cached/);
    assert.equal(unread.solutions[0], `Read a cached page: ${MOVEMENT}`);

    const unknown = await askManual('latest', { words: undefined, page: 'tutorials/movement', part: 1 });
    assert.ok(!unknown.ok);
    assert.match(unknown.message, /no page tutorials\/movement\. The nearest are tutorials\/2d\/2d_movement/);
  } finally {
    globalThis.fetch = before.fetch;
    if (before.cache === undefined) {
      delete process.env['XDG_CACHE_HOME'];
    } else {
      process.env['XDG_CACHE_HOME'] = before.cache;
    }
    sweep(cache);
  }
}

export async function testEditorClassesPageAnswersTheProjectsVersionWithNoEngine(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-manual-project-'));
  const cache = join(project, 'cache');
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/features=PackedStringArray("4.5", "Forward Plus")\n',
  );
  mkdirSync(join(cache, 'gdharness', 'manual', '4.5'), { recursive: true });
  writeFileSync(join(cache, 'gdharness', 'manual', '4.5', 'objects.inv'), INVENTORY);
  const server = new ServerProcess({ env: { XDG_CACHE_HOME: cache, GDHARNESS_PROJECT: project } });
  try {
    await server.initialize('regression-test');
    const asked = await server.request('tools/call', {
      name: 'editor_classes',
      arguments: { projectPath: project, op: 'page', words: 'containers' },
    });
    const said = textOf(asked) ?? '';
    assert.equal(get(parseTextContent(asked), 'version'), '4.5', said);
    assert.equal(get(parseTextContent(asked), 'found'), 1, said);
  } finally {
    await server.stop();
    sweep(project);
  }
}
