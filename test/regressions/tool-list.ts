import assert from 'node:assert/strict';
import {
  buildToolDefinitions,
  projectPathSentence,
  TOOL_SPECS,
  toolSpec,
} from '../../src/tool-definitions.js';
import { get, text } from '../support/json.js';
import { isRecord } from '../support/json-rpc.js';
import { ServerProcess } from '../support/server.js';

const MOST_LIST_CHARACTERS = 90_800;

const MOST_TOOL_CHARACTERS = 9_900;

export function testTheToolListStaysSmall(): void {
  const sizes = buildToolDefinitions().map((tool) => ({
    name: tool.name,
    size: JSON.stringify(tool).length,
  }));
  const total = sizes.reduce((sum, { size }) => sum + size, 0);
  assert.ok(
    total <= MOST_LIST_CHARACTERS,
    `the tool list is ${total} characters, past ${MOST_LIST_CHARACTERS}`,
  );
  const large = sizes
    .filter(({ size }) => size > MOST_TOOL_CHARACTERS)
    .map(({ name, size }) => `${name} ${size}`);
  assert.deepEqual(large, [], `tools past ${MOST_TOOL_CHARACTERS} characters`);
}

export async function testEveryToolTellsAClientWhatItCanChange(): Promise<void> {
  const server = new ServerProcess();
  try {
    await server.initialize('regression-test');
    const listed = get((await server.request('tools/list')).result, 'tools');
    assert.ok(Array.isArray(listed), 'tools/list answers a list');
    const hints = new Map<string, { title: unknown; annotations: Record<string, unknown> }>();
    for (const tool of listed) {
      const annotations = get(tool, 'annotations');
      assert.ok(isRecord(annotations), `${String(get(tool, 'name'))} carries annotations`);
      hints.set(String(get(tool, 'name')), { title: get(tool, 'title'), annotations });
    }
    assert.equal(hints.size, TOOL_SPECS.length, 'every tool is listed with its hints');

    const classOf = (name: string): 'read' | 'additive' | 'destructive' => {
      const annotations = hints.get(name)?.annotations;
      assert.ok(annotations !== undefined, `${name} is listed`);
      if (annotations['readOnlyHint'] === true) {
        assert.equal(
          annotations['destructiveHint'],
          undefined,
          `${name} is read-only, so nothing about destroying`,
        );
        return 'read';
      }
      assert.equal(annotations['readOnlyHint'], false, `${name} says whether it is read-only`);
      assert.equal(typeof annotations['destructiveHint'], 'boolean', `${name} says whether it can destroy`);
      return annotations['destructiveHint'] === true ? 'destructive' : 'additive';
    };
    for (const [name, { title, annotations }] of hints) {
      assert.ok(
        typeof title === 'string' && title.length > 0 && title !== name,
        `${name} has a title of its own`,
      );
      assert.equal(
        annotations['openWorldHint'],
        name === 'editor_classes' || name === 'project_import',
        `${name}: only the manual pages and the asset libraries reach past this machine`,
      );
    }

    assert.equal(classOf('editor_status'), 'read', 'a status read changes nothing');
    for (const tool of ['runtime_inspect', 'runtime_wait']) {
      assert.equal(classOf(tool), 'destructive', `${tool} can call a method of the game's own`);
    }
    assert.equal(classOf('scene_animation'), 'destructive', 'scene_animation can remove an animation');
    assert.equal(classOf('runtime_input'), 'additive', 'input is what a player could send');
    assert.equal(classOf('scene_node'), 'destructive', 'scene_node can delete a node');
    assert.equal(classOf('resource_edit'), 'destructive', 'resource_edit writes over a resource');
    assert.equal(classOf('editor_run'), 'destructive', 'editor_run stop ends a process');
    assert.equal(
      classOf('debug_state'),
      'destructive',
      'an expression debug_state evaluates can call any method',
    );

    const counts = { read: 0, additive: 0, destructive: 0 };
    for (const name of hints.keys()) {
      counts[classOf(name)] += 1;
    }
    assert.deepEqual(
      counts,
      { read: 12, additive: 4, destructive: 16 },
      'each class holds what the table holds',
    );

    const removing = /^(?:remove|delete|disconnect|stop|restart|set)(?:_|$)/;
    for (const spec of TOOL_SPECS) {
      for (const op of Object.keys(spec.operations ?? {}).filter((name) => removing.test(name))) {
        assert.equal(classOf(spec.name), 'destructive', `${spec.name} has ${op}, so it is destructive`);
      }
    }
  } finally {
    await server.stop();
  }
}

export async function testTheServerTellsAClientHowToStart(): Promise<void> {
  const server = new ServerProcess();
  try {
    const init = await server.initialize('regression-test');
    const said = text(get(init.result, 'instructions'));
    assert.match(said, /^gdharness builds, runs, tests and debugs Godot 4 games\./, said);
    assert.match(said, /editor_run start, never by spawning an engine/, said);
    assert.ok(
      said.includes(projectPathSentence()),
      `with the projectPath rule as the skill says it: ${said}`,
    );
    const families = new Set(TOOL_SPECS.map((spec) => spec.name.split('_')[0]));
    for (const [whole, family] of said.matchAll(/\b([a-z]+)_[a-z_]+\b/g)) {
      if (families.has(family ?? '')) {
        assert.ok(toolSpec(whole) !== undefined, `${whole} is a tool there is`);
      }
    }
    const last =
      "The resource godot://guide/tools (the gdharness skill's tool reference) and the site say what each answer field means.";
    assert.ok(said.endsWith(` ${last}`), `the answers are explained where any client can read: ${said}`);
    assert.ok(said.length < 1600, `short enough to cost little: ${said.length} characters`);
  } finally {
    await server.stop();
  }
}

function sentencesRunTogether(content: string): string[] {
  return [...content.matchAll(/[a-z0-9)}\]"'`][.;:!?]([A-Z][a-z]* [a-z]+)/g)].map((found) =>
    content.slice(Math.max(0, found.index - 20), found.index + 2 + (found[1]?.length ?? 0)),
  );
}

export function testToolTextKeepsASpaceBetweenSentences(): void {
  assert.deepEqual(sentencesRunTogether('as {was, now}.A write is refused'), ['as {was, now}.A write']);
  assert.deepEqual(sentencesRunTogether('Object.ConnectFlags, such as 1. A write, e.g. this'), []);
  const said: string[] = [];
  const walk = (where: string, value: unknown): void => {
    if (typeof value === 'string') {
      said.push(...sentencesRunTogether(value).map((joined) => `${where}: ${joined}`));
    } else if (typeof value === 'object' && value !== null) {
      for (const [key, held] of Object.entries(value)) {
        walk(`${where}.${key}`, held);
      }
    }
  };
  for (const spec of TOOL_SPECS) {
    walk(spec.name, spec);
  }
  assert.deepEqual(said, []);
}
