import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import type { SearchResult } from '../../src/project-scan.js';
import { PROMPT_SPECS } from '../../src/prompts.js';
import { setupResourceHandlers } from '../../src/resources.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { skillFiles } from '../../src/skill.js';
import { argumentsOf, toolSpec } from '../../src/tool-definitions.js';
import { asArray, get, text } from '../support/json.js';
import { isRecord } from '../support/json-rpc.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { type RawRequest, withStdioServer } from '../support/regression/stdio-server.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

function isSearchResult(value: unknown): value is SearchResult {
  return (
    isRecord(value) &&
    Array.isArray(value['results']) &&
    value['results'].every(
      (entry) => typeof get(entry, 'file') === 'string' && Array.isArray(get(entry, 'matches')),
    ) &&
    isRecord(value['summary'])
  );
}

function searchAnswer(said: string): SearchResult {
  const parsed: unknown = JSON.parse(said);
  assert.ok(isSearchResult(parsed), `project_search answered no search result: ${said}`);
  return parsed;
}

export function testEveryPromptAsksForCallsTheToolsTake(): void {
  assert.equal(PROMPT_SPECS.length, 7, 'the prompts are the seven written');
  for (const prompt of PROMPT_SPECS) {
    const declared = new Set(prompt.arguments.map((argument) => argument.name));
    assert.ok(prompt.steps.length > 0, `${prompt.name} asks for at least one call`);
    for (const step of prompt.steps) {
      assertAPromptStepIsACallTheToolTakes(prompt, step, declared);
    }
  }
}

function assertAPromptStepIsACallTheToolTakes(
  prompt: (typeof PROMPT_SPECS)[number],
  step: (typeof PROMPT_SPECS)[number]['steps'][number],
  declared: ReadonlySet<string>,
): void {
  const call = `${prompt.name}: ${step.tool}${step.op === undefined ? '' : ` ${step.op}`}`;
  const spec = toolSpec(step.tool);
  assert.ok(spec !== undefined, `${call} names a tool there is`);
  assert.ok(
    step.op === undefined
      ? spec.operations === undefined || spec.defaultOperation !== undefined
      : step.op in (spec.operations ?? {}),
    `${call} names an op the tool has, or none where the tool needs none`,
  );
  const op = step.op ?? spec.defaultOperation ?? '';
  const takes = argumentsOf(spec, op);
  const given = [...step.passes, ...(step.chooses ?? []), ...Object.keys(step.fixed ?? {})];
  for (const name of given) {
    assert.ok(takes.includes(name), `${call} passes ${name}, which it takes`);
  }
  for (const name of step.passes) {
    assert.ok(declared.has(name), `${call} passes ${name} on from an argument ${prompt.name} declares`);
  }
  const required = [...spec.requires, ...(spec.operations?.[op]?.requires ?? [])];
  for (const name of required) {
    const passedOnRequired =
      step.passes.includes(name) && prompt.arguments.find((a) => a.name === name)?.required;
    assert.ok(
      passedOnRequired === true || name in (step.fixed ?? {}) || (step.chooses ?? []).includes(name),
      `${call} requires ${name}, so the prompt always passes it`,
    );
  }
}

export async function testInteractiveIsABooleanWhateverTheStreamsAre(): Promise<void> {
  const { interactive, Ask } = await import('../../src/prompt.js');
  const held = (stream: NodeJS.ReadStream | NodeJS.WriteStream): PropertyDescriptor | undefined =>
    Object.getOwnPropertyDescriptor(stream, 'isTTY');
  const heldIn = held(process.stdin);
  const heldOut = held(process.stdout);
  const set = (stream: NodeJS.ReadStream | NodeJS.WriteStream, value: boolean | undefined): void => {
    Object.defineProperty(stream, 'isTTY', { value, configurable: true, writable: true });
  };
  const restore = (
    stream: NodeJS.ReadStream | NodeJS.WriteStream,
    was: PropertyDescriptor | undefined,
  ): void => {
    if (was === undefined) {
      Reflect.deleteProperty(stream, 'isTTY');
    } else {
      Object.defineProperty(stream, 'isTTY', was);
    }
  };
  try {
    set(process.stdin, undefined);
    set(process.stdout, true);
    assert.strictEqual(interactive(), false, 'a pipe on stdin leaves isTTY undefined, and that is false');
    set(process.stdin, true);
    set(process.stdout, undefined);
    assert.strictEqual(interactive(), false, 'a pipe on stdout is false too');
    set(process.stdout, false);
    assert.strictEqual(interactive(), false);
    set(process.stdout, true);
    assert.strictEqual(interactive(), true, 'both ends at a terminal');
    set(process.stdin, undefined);
    const ask = new Ask();
    assert.strictEqual(await ask.confirm('Write it?', true), true, 'nobody to ask takes the default');
    assert.strictEqual(await ask.confirm('Write it?', false), false, 'whichever way it points');
    ask.close();
  } finally {
    restore(process.stdin, heldIn);
    restore(process.stdout, heldOut);
  }
}

export async function testAPromptIsRenderedWithWhatWasGiven(): Promise<void> {
  const server = new ServerProcess();
  try {
    const init = await server.initialize('regression-test');
    assert.ok(isRecord(get(get(init.result, 'capabilities'), 'prompts')), 'the server offers prompts');
    const listed = asArray(get((await server.request('prompts/list')).result, 'prompts'));
    assert.deepEqual(
      listed.map((prompt) => get(prompt, 'name')),
      [
        'run_and_check',
        'diagnose_project',
        'run_tests',
        'start_scene',
        'triage_error',
        'review_scene',
        'check_motion',
      ],
      'every prompt is listed',
    );

    const triage = await server.request('prompts/get', {
      name: 'triage_error',
      arguments: { projectPath: '/p', error: 'Invalid access to property' },
    });
    const triaged = text(get(get(asArray(get(triage.result, 'messages'))[0], 'content'), 'text'));
    assert.match(triaged, /error: "Invalid access to property"/, triaged);
    assert.match(
      triaged,
      /Call debug_breakpoint set with projectPath: "\/p" and your own scriptPath, line, to /,
      triaged,
    );

    const run = await server.request('prompts/get', {
      name: 'run_and_check',
      arguments: { projectPath: 'C:/games/ladder', scene: 'res://arena.tscn' },
    });
    const said = text(get(get(asArray(get(run.result, 'messages'))[0], 'content'), 'text'));
    assert.match(said, /1\. Call editor_status, to /, said);
    assert.match(
      said,
      /Call editor_run start with projectPath: "C:\/games\/ladder", scene: "res:\/\/arena\.tscn"/,
      said,
    );
    assert.match(said, /Call editor_output run, to read what it printed/, said);

    const tests = await server.request('prompts/get', {
      name: 'run_tests',
      arguments: { projectPath: '/p' },
    });
    const plain = text(get(get(asArray(get(tests.result, 'messages'))[0], 'content'), 'text'));
    assert.match(
      plain,
      /Call project_test with projectPath: "\/p", to run the suites\./,
      `no path left out: ${plain}`,
    );

    const missing = await server.request('prompts/get', { name: 'run_tests', arguments: {} });
    assert.match(text(get(missing.error, 'message')), /run_tests needs projectPath/, JSON.stringify(missing));
    const unknown = await server.request('prompts/get', {
      name: 'diagnose_project',
      arguments: { projectPath: '/p', scene: 'x' },
    });
    assert.match(
      text(get(unknown.error, 'message')),
      /diagnose_project does not take scene/,
      JSON.stringify(unknown),
    );
    const nothing = await server.request('prompts/get', { name: 'no_such_prompt' });
    assert.match(
      text(get(nothing.error, 'message')),
      /Prompts: run_and_check, diagnose_project, run_tests, start_scene/,
      JSON.stringify(nothing),
    );
  } finally {
    await server.stop();
  }
}

export async function testAResourcePathCompletesToTheProjectsFiles(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-complete-'));
  const server = new ServerProcess();
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    for (const file of [
      'scenes/main.tscn',
      'scenes/menu/main_menu.tscn',
      'levels/domain.tscn',
      'scripts/main.gd',
      'themes/main.tres',
      '.godot/editor/cached.tscn',
      'vendored/old_main.tscn',
    ]) {
      mkdirSync(join(project, dirname(file)), { recursive: true });
      writeFileSync(join(project, file), '');
    }
    writeFileSync(join(project, 'vendored', '.gdignore'), '');

    await server.initialize('regression-test');
    const complete = async (uri: string, value: string): Promise<unknown> =>
      get(
        (
          await server.request('completion/complete', {
            ref: { type: 'ref/resource', uri },
            argument: { name: 'path', value },
          })
        ).result,
        'completion',
      );

    const before = await complete('godot://scene/{path}', 'main');
    assert.deepEqual(
      get(before, 'values'),
      [],
      `nothing to offer before a project is known: ${JSON.stringify(before)}`,
    );

    await server.request('tools/call', { name: 'project_info', arguments: { projectPath: project } });

    const scenes = await complete('godot://scene/{path}', 'main');
    assert.deepEqual(
      get(scenes, 'values'),
      ['scenes/main.tscn', 'scenes/menu/main_menu.tscn', 'levels/domain.tscn'],
      `scenes named starting with the words, then any holding them, none from .godot or a .gdignore directory: ${JSON.stringify(scenes)}`,
    );
    const started = await complete('godot://scene/{path}', 'le');
    assert.deepEqual(get(started, 'values'), ['levels/domain.tscn'], JSON.stringify(started));
    const ordered = await complete('godot://resource/{path}', 's');
    assert.deepEqual(
      get(ordered, 'values'),
      [
        'scenes/main.tscn',
        'scenes/menu/main_menu.tscn',
        'scripts/main.gd',
        'levels/domain.tscn',
        'themes/main.tres',
      ],
      `the ones starting with what was typed first, then the rest holding it: ${JSON.stringify(ordered)}`,
    );
    const scripts = await complete('godot://script/{path}', '');
    assert.deepEqual(
      get(scripts, 'values'),
      ['scripts/main.gd'],
      `a script template offers scripts only: ${JSON.stringify(scripts)}`,
    );
    assert.equal(get(scripts, 'total'), 1, 'and says how many there are');
  } finally {
    await server.stop();
    sweep(project);
  }
}

export async function testTheResourcesReadOnlyTheProject(): Promise<void> {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'gdharness-resources-'));
  const ours = join(root, 'ours');
  const theirs = join(root, 'theirs');
  const outside = join(root, 'outside');
  for (const directory of [ours, theirs, outside]) {
    mkdirSync(directory);
  }
  writeFileSync(join(ours, 'project.godot'), 'config_version=5\n');
  writeFileSync(join(theirs, 'project.godot'), 'config_version=5\n');
  writeFileSync(join(ours, 'main.gd'), 'extends Node # ours\n');
  writeFileSync(join(theirs, 'main.gd'), 'extends Node # theirs\n');
  writeFileSync(join(outside, 'secret.gd'), 'the secret\n');
  symlinkSync(outside, join(ours, 'vendor'), 'junction');
  mkdirSync(join(ours, 'scripts'));
  writeFileSync(join(ours, 'scripts', 'hero.gd'), 'extends Node # hero\n');
  mkdirSync(join(ours, 'scripts', 'foes'));
  const read = async (request: RawRequest, uri: string): Promise<string> => {
    const answer = await request('resources/read', { uri });
    return answer.error?.message ?? text(get(answer.result, 'contents', 0, 'text'));
  };
  try {
    await withStdioServer(
      async (call, request) => {
        assert.match(await read(request, 'godot://script/main.gd'), /# ours/, 'the project is read');
        const linked = await read(request, 'godot://script/vendor/secret.gd');
        assert.doesNotMatch(linked, /the secret/, `a link out of the project is not followed: ${linked}`);
        assert.match(linked, /through the link res:\/\/vendor\//, linked);

        const inScripts = await call('project_search', {
          projectPath: ours,
          query: 'extends',
          path: 'res://scripts',
        });
        assert.deepEqual(
          searchAnswer(inScripts).results.map((entry) => entry.file),
          ['res://scripts/hero.gd'],
          inScripts,
        );
        for (const through of ['res://vendor', 'res://vendor/secret.gd']) {
          assert.equal(
            await call('project_search', { projectPath: ours, query: 'secret', path: through }),
            `Path '${through}' leads out of the project through the link res://vendor/, and only what is inside the project is taken here.`,
          );
        }
        assert.equal(
          await call('project_search', { projectPath: ours, query: 'extends', path: 'res://nowhere' }),
          "There is nothing at res://nowhere to search. The project's folders are scripts.",
        );
        const searchedAt = async (path: string): Promise<unknown> =>
          await call('project_search', { projectPath: ours, query: 'extends', path });
        assert.deepEqual(
          [
            await searchedAt('res://scripts/fose'),
            await searchedAt('res://scripts/hero.gd/deeper'),
            await searchedAt('res://scripts/foes/a/b'),
          ],
          [
            'There is nothing at res://scripts/fose to search. The folders in res://scripts/ are foes.',
            'There is nothing at res://scripts/hero.gd/deeper to search. The folders in res://scripts/ are foes.',
            'There is nothing at res://scripts/foes/a/b to search.',
          ],
        );
        assert.equal(
          await call('project_search', { projectPath: ours, query: 'extends Node\n# ours' }),
          'query holds a line break, and project_search matches one line at a time: search for one of its lines.',
        );
        assert.deepEqual(
          [
            await call('project_search', { projectPath: ours, query: 'extends', maxResults: 0 }),
            await call('project_search', { projectPath: ours, query: 'extends', maxResults: 1.5 }),
          ],
          [
            'project_search takes maxResults of 1 or more, not 0.',
            'project_search takes maxResults as integer, not 1.5.',
          ],
        );
        const one = searchAnswer(
          await call('project_search', { projectPath: ours, query: 'extends', maxResults: 1 }),
        );
        const every = searchAnswer(await call('project_search', { projectPath: ours, query: 'extends' }));
        assert.deepEqual(
          [
            one.results.flatMap((entry) => entry.matches).length,
            one.summary.truncated,
            one.summary.total_matches,
          ],
          [1, true, every.summary.total_matches],
          'a limit of one answers one line, says there were more, and counts them all',
        );
        assert.ok(every.summary.total_matches > 1, JSON.stringify(every.summary));

        const searched = await call('project_search', { projectPath: theirs, query: 'config_version' });
        assert.match(
          searched,
          /res:\/\/project\.godot/,
          `a search with no fileTypes reads project.godot: ${searched}`,
        );
        assert.match(
          await read(request, 'godot://script/main.gd'),
          /# ours/,
          "a call naming another project leaves the server's own as the one read",
        );
      },
      { GDHARNESS_PROJECT: ours, GODOT_PATH: standInEngine() },
    );

    await withStdioServer(
      async (call, request) => {
        await call('project_search', { projectPath: theirs, query: 'extends' });
        assert.match(
          await read(request, 'godot://script/main.gd'),
          /# theirs/,
          'a server with no project of its own reads the last project named',
        );
        await call('project_search', { projectPath: root, query: 'extends' });
        const underRoot = await read(request, 'godot://script/outside/secret.gd');
        assert.doesNotMatch(
          underRoot,
          /the secret/,
          `a directory with no project.godot is no root: ${underRoot}`,
        );
      },
      { GODOT_PATH: standInEngine() },
    );
  } finally {
    sweep(root);
  }
}

export async function testAMissingResourceFileIsAnInvalidParamNamingTheProject(): Promise<void> {
  const project = mkdtempSync(join(realpathSync.native(tmpdir()), 'gdharness-missing-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  writeFileSync(join(project, 'main.gd'), 'extends Node\n');
  await withStdioServer(
    async (_call, request) => {
      const missing = await request('resources/read', { uri: 'godot://script/absent.gd' });
      assert.equal(missing.error?.code, -32602, JSON.stringify(missing.error));
      assert.ok(missing.error.message.includes(project), missing.error.message);
      const found = await request('resources/read', { uri: 'godot://script/main.gd' });
      assert.equal(get(found.result, 'contents', 0, '_meta', 'gdharness/project'), project);
    },
    { GDHARNESS_PROJECT: project },
  ).finally(() => {
    sweep(project);
  });
}

export async function testAnUnknownResourceAddressIsAnInvalidParam(): Promise<void> {
  const project = mkdtempSync(join(realpathSync.native(tmpdir()), 'gdharness-address-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  await withStdioServer(
    async (_call, request) => {
      for (const [uri, why] of [
        ['godot://nothing/here', 'Unsupported Godot resource type: nothing'],
        ['godot://', 'Unsupported Godot resource type: '],
        ['godot://script/', 'Resource path is empty.'],
        ['file:///main.gd', 'Unsupported URI scheme: file:'],
        ['not an address', 'Invalid URI: not an address'],
      ] as const) {
        const answer = await request('resources/read', { uri });
        assert.equal(answer.error?.code, -32602, JSON.stringify(answer.error));
        assert.equal(answer.error.message, `Failed to read resource '${uri}': ${why}`);
      }
    },
    { GDHARNESS_PROJECT: project },
  ).finally(() => {
    sweep(project);
  });
}

export async function testAGameTreeReadNamesItsProjectInAJsonAnswerOnly(): Promise<void> {
  const project = resolve(tmpdir(), 'gdharness-tree');
  let answer = '';
  const server = new McpServer({ name: 'test', version: '1' }).server;
  server.registerCapabilities({ resources: {}, completions: {} });
  setupResourceHandlers(server, {
    projectPath: () => project,
    guide: () => '',
    call: () => Promise.resolve(answer),
  });
  const client = new Client({ name: 'test', version: '1' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await server.connect(far);
  await client.connect(near);
  const named = JSON.stringify(project);
  for (const [said, read] of [
    ['{"root":{"id":9223372036854775807}}', `{"projectPath":${named},"root":{"id":9223372036854775807}}`],
    ['{}', `{"projectPath":${named}}`],
    ['{"projectPath":"theirs"}', '{"projectPath":"theirs"}'],
    ['{"root":{}}\nA note.', '{"root":{}}\nA note.'],
  ] as const) {
    answer = said;
    const result = await client.readResource({ uri: 'godot://game/tree' });
    assert.equal(get(result, 'contents', 0, 'text'), read);
    assert.equal(get(result, 'contents', 0, '_meta', 'gdharness/project'), project);
  }
  await client.close();
}

export async function testTheGuidesAndLiveResourcesAreRead(): Promise<void> {
  const files = skillFiles(SERVER_VERSION);
  const project = mkdtempSync(join(tmpdir(), 'gdharness-live-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  await withStdioServer(
    async (_call, request) => {
      const read = async (uri: string): Promise<string> => {
        const answer = await request('resources/read', { uri });
        return answer.error?.message ?? text(get(answer.result, 'contents', 0, 'text'));
      };
      assert.equal(await read('godot://guide/gdharness'), files.get('SKILL.md'));
      assert.equal(await read('godot://guide/tools'), files.get(join('references', 'tools.md')));
      assert.equal(await read('godot://guide/pitfalls'), files.get(join('references', 'pitfalls.md')));
      assert.equal(
        await read('godot://project/info'),
        JSON.stringify({ projectPath: resolve(project), '': { config_version: 5 } }),
      );
      const listed = await request('resources/templates/list', {});
      assert.deepEqual(
        asArray(get(listed.result, 'resourceTemplates')).map((one) => get(one, 'description')),
        [
          'Read a Godot scene (.tscn) file from the current project. project_search lists the scenes: leave query out, pass path "res://" and fileTypes ["tscn"].',
          'Read a GDScript (.gd) file from the current project. project_search lists the scripts: leave query out, pass path "res://" and fileTypes ["gd"].',
          'Read a project resource file (.tres, .tscn, .gd). project_search lists them: leave query out, pass path "res://" and fileTypes ["tres", "tscn", "gd"].',
        ],
      );
      const status = await read('godot://editor/status');
      assert.ok(isRecord(JSON.parse(status)), status);
      const output = await read('godot://editor/output');
      assert.match(output, /godot:\/\/editor\/output.*editor_run/s, `no run says what starts one: ${output}`);
      const tree = await read('godot://game/tree');
      assert.match(tree, /godot:\/\/game\/tree.*editor_run/s, `no game says what starts one: ${tree}`);
    },
    { GDHARNESS_PROJECT: project, GODOT_PATH: standInEngine() },
  ).finally(() => {
    sweep(project);
  });
}
