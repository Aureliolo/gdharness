import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EDITOR_CALLS } from '../../src/headless-operations.js';
import { TOOL_SPECS } from '../../src/tool-definitions.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { linkTo, requiredOf, schemaOf, writeTree } from '../support/regression/scene-trees.js';
import { type ToolCall, withStdioServer } from '../support/regression/stdio-server.js';
import { sweep } from '../support/sweep.js';

function placeholderFor(parameter: object | undefined): unknown {
  const choices: unknown = parameter === undefined ? undefined : Reflect.get(parameter, 'enum');
  if (Array.isArray(choices)) {
    return choices[0];
  }
  const type: unknown = parameter === undefined ? undefined : Reflect.get(parameter, 'type');
  switch (Array.isArray(type) ? type[0] : type) {
    case 'object': {
      const fields = schemaOf(schemaOf(parameter)['properties']);
      return Object.fromEntries(
        requiredOf(schemaOf(parameter)).map((field) => [field, placeholderFor(schemaOf(fields[field]))]),
      );
    }
    case 'array':
      return [];
    case 'integer':
    case 'number':
      return 0;
    case 'boolean':
      return true;
    default:
      return 'x';
  }
}

function holdingOf(folder: string): string {
  return JSON.stringify(
    readdirSync(folder, { recursive: true })
      .map(String)
      .toSorted()
      .map((entry) => [
        entry,
        statSync(join(folder, entry)).isFile() ? readFileSync(join(folder, entry), 'utf8') : null,
      ]),
  );
}

function writingCallsBehindTheLink(scene: string, resource: string): [string, Record<string, unknown>][] {
  const calls: [string, Record<string, unknown>][] = [];
  for (const [tool, ops] of Object.entries(EDITOR_CALLS)) {
    const spec = TOOL_SPECS.find((one) => one.name === tool);
    assert.ok(spec, `${tool} is a tool`);
    for (const [op] of Object.entries(ops).filter(([, [, effect]]) => effect === 'writes')) {
      const given: Record<string, unknown> = { op };
      const operation = spec.operations?.[op];
      const either = operation?.requiresOneOf?.[0] ?? [];
      for (const name of [...spec.requires, ...(operation?.requires ?? []), ...either]) {
        given[name] = valueOfARequiredArgument(name, spec.parameters[name], { scene, resource });
      }
      delete given['projectPath'];
      calls.push([tool, given]);
    }
  }
  return calls;
}

function valueOfARequiredArgument(
  name: string,
  parameter: object | undefined,
  files: { scene: string; resource: string },
): unknown {
  if (name === 'scenePath') {
    return files.scene;
  }
  return name === 'resourcePath' ? files.resource : placeholderFor(parameter);
}

async function theSameRefusalForAFileLinkAndANamedProject(
  call: ToolCall,
  where: { sandbox: string; project: string; fileLink: boolean },
): Promise<void> {
  const { sandbox, project, fileLink } = where;
  if (fileLink) {
    const said = await call('scene_create', {
      op: 'save',
      projectPath: project,
      scenePath: 'res://linked.tscn',
    });
    assert.ok(said.includes('through the link res://linked.tscn'), said);
  }
  const roots = [join(sandbox, 'alias')];
  if (process.platform === 'win32') {
    roots.push(project.toUpperCase());
  }
  for (const root of roots) {
    const said = await call('scene_create', {
      op: 'create',
      projectPath: root,
      scenePath: 'res://shared/s.tscn',
    });
    assert.ok(said.includes('through the link res://shared/'), `${root}: ${said}`);
  }
}

async function theGatePassesWhatIsOnlyRead(call: ToolCall, project: string): Promise<void> {
  const add = { op: 'add', nodeName: 'N', nodeType: 'Node3D' };
  const passed: [string, Record<string, unknown>][] = [
    ['scene_create', { op: 'save_as', scenePath: 'res://shared/s.tscn', newPath: 'res://copy.tscn' }],
    ['scene_node', { ...add, scenePath: 'res://a.tscn', instancePath: 'res://shared/s.tscn' }],
    ['scene_node', { ...add, scenePath: 'res://link/in.tscn' }],
    ['scene_node', { ...add, scenePath: 'res://shared/back/in.tscn' }],
    ['scene_node', { op: 'get', scenePath: 'res://shared/s.tscn', nodePath: '.' }],
  ];
  for (const [name, args] of passed) {
    const said = await call(name, { projectPath: project, ...args });
    assert.match(said, /run_editor_tool failed/, `${name} ${JSON.stringify(args)}: ${said}`);
    assert.doesNotMatch(said, /through the link|does not take/, said);
  }
}

export async function testAWriteBehindALinkOutIsRefused(): Promise<void> {
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-write-link-'));
  const project = join(sandbox, 'project');
  const outside = join(sandbox, 'outside');
  const scene = '[gd_scene format=3]\n\n[node name="A" type="Node3D"]\n';
  writeTree(project, {
    'project.godot': 'config_version=5\n',
    'a.tscn': scene,
    'real/in.tscn': scene,
  });
  writeTree(outside, {
    's.tscn': scene,
    'r.tres': '[gd_resource type="Resource" format=3]\n\n[resource]\n',
    'o.gd': 'extends Node\n',
    'i.png': 'not a picture',
  });
  linkTo(outside, join(project, 'shared'));
  linkTo(join(project, 'real'), join(project, 'link'));
  linkTo(join(outside, 'later'), join(project, 'later'));
  linkTo(outside, join(project, 'my shared'));
  linkTo(join(project, 'real'), join(outside, 'back'));
  linkTo(project, join(sandbox, 'alias'));
  const fileLink = linkTo(join(outside, 's.tscn'), join(project, 'linked.tscn'), 'file');
  const kept = holdingOf(outside);
  try {
    await withStdioServer(
      async (call) => {
        const refused = async (name: string, args: Record<string, unknown>, link: string): Promise<void> => {
          const said = await call(name, { projectPath: project, ...args });
          assert.ok(said.includes(`through the link ${link}`), `${name} ${JSON.stringify(args)}: ${said}`);
          assert.doesNotMatch(said, /does not take/, said);
        };
        for (const [tool, given] of writingCallsBehindTheLink('res://shared/s.tscn', 'res://shared/r.tres')) {
          await refused(tool, given, 'res://shared/');
        }
        await refused('scene_create', { op: 'create', scenePath: 'res://shared/new.tscn' }, 'res://shared/');
        await refused('scene_create', { op: 'create', scenePath: 'res://later/new.tscn' }, 'res://later/');
        await refused('scene_create', { op: 'save', scenePath: 'res://shared/s.tscn' }, 'res://shared/');
        await refused(
          'script_edit',
          { op: 'modify', scriptPath: 'res://shared/o.gd', modifications: [] },
          'res://shared/',
        );
        await refused('script_edit', { op: 'create', scriptPath: 'res://shared/new.gd' }, 'res://shared/');
        await refused(
          'project_import',
          { op: 'set_options', resourcePath: 'res://shared/i.png', options: { mipmaps: true } },
          'res://shared/',
        );
        await refused(
          'scene_node',
          {
            op: 'save_branch',
            scenePath: 'res://a.tscn',
            nodePath: '.',
            newScenePath: 'res://shared/b.tscn',
          },
          'res://shared/',
        );
        await refused(
          'scene_create',
          { op: 'save_as', scenePath: 'res://a.tscn', newPath: 'res://shared/copy.tscn' },
          'res://shared/',
        );
        await refused(
          'scene_create',
          { op: 'create', scenePath: 'shared/../shared/s.tscn' },
          'res://shared/',
        );
        await refused(
          'scene_create',
          { op: 'create', scenePath: 'res://my shared/s.tscn' },
          'res://my shared/',
        );
        await theSameRefusalForAFileLinkAndANamedProject(call, { sandbox, project, fileLink });
        await theGatePassesWhatIsOnlyRead(call, project);
      },
      { GODOT_PATH: standInEngine() },
    );
    assert.equal(holdingOf(outside), kept, 'nothing outside was written');
  } finally {
    sweep(sandbox);
  }
}
