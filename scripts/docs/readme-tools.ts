import { readFileSync, writeFileSync } from 'node:fs';
import { TOOL_SPECS } from '../../src/tool-definitions.js';
import { SITE_URL } from './pages.js';

const START = '<!-- tools:start -->';
const END = '<!-- tools:end -->';
const WIDTH = 100;

const SAYS: Readonly<Record<string, string>> = {
  project_info: "A project's name, main scene, Godot version and file counts",
  project_settings: 'project.godot, the input map, autoloads, plugins, audio buses and new projects',
  project_search: 'Searches and lists project files',
  project_dependencies: 'What depends on what, unused files and a map of the scripts',
  project_import: 'Asset import settings, UID repair, the class list and free CC0 textures, skies and models',
  project_export: 'Exports builds, web included, keeps export presets, deploys to Android and reads its logs',
  project_test: 'Runs gdUnit4 and GUT test suites',
  scene_create: 'Creates and saves scene files',
  scene_tree: "Reads a scene file's node hierarchy",
  scene_node:
    'Nodes, properties, groups, scene instancing, lights, cameras, environment, TileMapLayer tilemaps, GridMap, CSG, navigation regions and baking, physics bodies, collision shapes and layers, MultiMesh and particle presets',
  scene_signal: 'Connects and lists signals',
  scene_animation: 'AnimationPlayer animations and AnimationTree state machines and blend trees',
  script_edit: 'Creates and changes GDScript and C#, renames across the project',
  script_info: 'Structure, completion, hover, definitions and references in GDScript and C#',
  script_diagnostics:
    'Errors and warnings in GDScript and shaders, and C# build errors, without running the game',
  resource_edit:
    'Resources, shaders, materials, TileSets, themes for UI, file moves, reference repair and undo history for changed files',
  editor_launch: 'The live editor: opens, restarts and closes it, selects nodes, opens scenes',
  editor_run: 'Runs and playtests the game, checks that it boots and profiles its GDScript',
  editor_output: 'Errors, warnings and logs from the game and the editor',
  editor_status: 'Whether the editor addon is connected and which games are running',
  editor_rescan: 'Makes the editor pick up files written outside it',
  editor_capture: "Screenshots of the editor's 2D or 3D view",
  editor_classes: 'The Godot class reference and manual',
  runtime_inspect: 'The live node tree of the running game, its text, properties and performance',
  runtime_invoke:
    'Sets properties, calls methods and runs GDScript in the running game, freezes and steps it',
  runtime_capture: 'Screenshots and clips of the running game',
  runtime_input: 'Simulates input: clicks, keys, mouse, touch, gamepad, recordings and play tests',
  runtime_wait: 'Waits for frames, time, signals, values or words on screen',
  debug_breakpoint: 'Debugger breakpoints',
  debug_control: 'Pauses, steps and resumes the debugged game',
  debug_state: 'Stack, variables and expressions where the game stopped',
  debug_objects: 'Memory leak checks: object snapshots that show what stays alive',
};

export function wrapped(text: string): string {
  const lines: string[] = [];
  let line = '-';
  for (const word of text.split(' ')) {
    if (line.length + 1 + word.length > WIDTH) {
      lines.push(line);
      line = ` ${word === '' ? '' : ` ${word}`}`;
    } else {
      line += ` ${word}`;
    }
  }
  return [...lines, line].join('\n');
}

function readmeTools(): string {
  let ops = 0;
  let family = '';
  const lines: string[] = [];
  for (const tool of TOOL_SPECS) {
    const says = SAYS[tool.name];
    if (says === undefined) {
      throw new Error(`scripts/docs/readme-tools.ts says nothing about ${tool.name}`);
    }
    const [next = ''] = tool.name.split('_');
    if (next !== family) {
      family = next;
      lines.push('', `### ${family.charAt(0).toUpperCase()}${family.slice(1)} tools`, '');
    }
    const names = Object.keys(tool.operations ?? {});
    ops += names.length;
    const listed = names.map((name) => name.replaceAll('_', ' ')).join(', ');
    lines.push(wrapped(`\`${tool.name}\`: ${says}.${listed === '' ? '' : ` Ops: ${listed}.`}`));
  }
  return [
    START,
    '',
    `${TOOL_SPECS.length} tools with ${ops} ops. Every argument and answer is in the`,
    `[full tool reference](${SITE_URL}/tools.md).`,
    ...lines,
    '',
    END,
  ].join('\n');
}

export function withReadmeTools(readme: string): string {
  const from = readme.indexOf(START);
  const to = readme.indexOf(END);
  if (from < 0 || to < from) {
    throw new Error('README.md has lost the markers round its tool list');
  }
  return `${readme.slice(0, from)}${readmeTools()}${readme.slice(to + END.length)}`;
}

if (import.meta.main) {
  writeFileSync('README.md', withReadmeTools(readFileSync('README.md', 'utf8')), 'utf8');
}
