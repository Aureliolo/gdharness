import type { JSONValue, Tool, ToolAnnotations } from '@modelcontextprotocol/server';
import { dictionary } from './dictionary.js';
import { DEBUG_TOOLS } from './tools/debug.js';
import { EDITOR_TOOLS } from './tools/editor.js';
import { PROJECT_TOOLS } from './tools/project.js';
import { RUNTIME_TOOLS } from './tools/runtime.js';
import { SCENE_TOOLS } from './tools/scene.js';
import { SCRIPT_AND_RESOURCE_TOOLS } from './tools/script-and-resource.js';
import type { Effect, ToolSpec } from './tools/shared.js';

export type MCPToolDefinition = Tool;

export function listed(items: readonly string[]): string {
  const last = items.at(-1) ?? '';
  return items.length === 1 ? last : `${items.slice(0, -1).join(', ')} and ${last}`;
}

export function requiredSetsSaid(
  sets: readonly (readonly string[])[],
  named: (name: string) => string = (name) => name,
): string {
  return sets.map((set) => listed(set.map(named))).join(', or ');
}

export function effectsOf(spec: ToolSpec): Effect[] {
  return spec.operations ? Object.values(spec.operations).map((op) => op.effect) : [spec.effect];
}

export function opTakes(spec: ToolSpec, op: string, name: string): boolean {
  const ops = spec.parameters[name]?.ops;
  return ops === undefined || ops.includes(op);
}

export function argumentsOf(spec: ToolSpec, op: string): string[] {
  return Object.keys(spec.parameters).filter((name) => opTakes(spec, op, name));
}

export function callsWithoutProjectPath(): string[] {
  const calls: string[] = [];
  for (const spec of TOOL_SPECS) {
    if (!Object.hasOwn(spec.parameters, 'projectPath')) {
      calls.push(spec.name);
      continue;
    }
    for (const op of Object.keys(spec.operations ?? {})) {
      if (!opTakes(spec, op, 'projectPath')) {
        calls.push(`${spec.name} ${op}`);
      }
    }
  }
  return calls.toSorted();
}

export function projectPathSentence(without: readonly string[] = callsWithoutProjectPath()): string {
  const rule = "Every call takes `projectPath`, the project folder's absolute path";
  if (without.length === 0) {
    return rule;
  }
  const named = without.map((name) => `\`${name}\``).join(', ');
  return `${rule}, except ${named}, which ${without.length === 1 ? 'takes' : 'take'} none`;
}

export function theGamePicked(): string {
  return (
    'A call naming neither `projectPath` nor `pid` goes to the game this server started or is ' +
    'playing, named under `answeredBy` when others run too. Failing that, it goes to the only game ' +
    'running. Otherwise the call is refused. The refusal names every game and the argument that ' +
    'tells them apart: `pid` within one project, `projectPath` across projects. A game another live ' +
    "server started is never answered for: the call is refused with that server's project folder."
  );
}

export const THE_GAME_PICKED_IN_SHORT =
  'A runtime_* call without projectPath or pid goes to the game this server started or plays, else to the only game running.';

export const TOOL_FAMILIES: Readonly<Record<string, readonly ToolSpec[]>> = {
  project: PROJECT_TOOLS,
  scene: SCENE_TOOLS,
  'script-and-resource': SCRIPT_AND_RESOURCE_TOOLS,
  editor: EDITOR_TOOLS,
  runtime: RUNTIME_TOOLS,
  debug: DEBUG_TOOLS,
};

export const TOOL_SPECS: readonly ToolSpec[] = Object.values(TOOL_FAMILIES).flat();

const SPECS_BY_NAME: Readonly<Record<string, ToolSpec>> = dictionary(
  Object.fromEntries(TOOL_SPECS.map((spec) => [spec.name, spec])),
);

export function toolSpec(name: string): ToolSpec | undefined {
  return SPECS_BY_NAME[name];
}

function describeOperations(spec: ToolSpec): string {
  if (!spec.operations) {
    return '';
  }
  const lines = Object.entries(spec.operations).map(([op, operation]) => {
    const needed = [
      ...(operation.requires.length > 0 ? [operation.requires.join(', ')] : []),
      ...(operation.requiresOneOf === undefined ? [] : [requiredSetsSaid(operation.requiresOneOf)]),
    ];
    const needs = needed.length > 0 ? ` (needs ${needed.join(', and ')})` : '';
    return operation.summary === '' ? `${op}${needs}` : `${op}${needs}: ${operation.summary}`;
  });
  const fallback = spec.defaultOperation ? ` Default ${spec.defaultOperation}.` : '';
  return `Ops: ${lines.join('; ')}.${fallback}`;
}

// Claude Code cuts a tool's description beyond this length.
export const MOST_DESCRIPTION_CHARACTERS = 4096;

function servedDescription(spec: ToolSpec): string {
  return [spec.description, describeOperations(spec)].filter((part) => part !== '').join(' ');
}

function onlyForOps(spec: ToolSpec, ops: readonly string[] | undefined): string {
  if (ops === undefined || Object.keys(spec.operations ?? {}).every((op) => ops.includes(op))) {
    return '';
  }
  const left = Object.keys(spec.operations ?? {}).filter((op) => !ops.includes(op));
  if (left.length < ops.length) {
    return left.length === 1 ? `Not for op ${left[0]}.` : `Not for ops ${left.join(', ')}.`;
  }
  return ops.length === 1 ? `Op ${ops[0]}.` : `Ops ${ops.join(', ')}.`;
}

export function buildToolDefinitions(specs: readonly ToolSpec[] = TOOL_SPECS): MCPToolDefinition[] {
  return specs.map((spec) => {
    const properties: Record<string, JSONValue> = {};
    if (spec.operations) {
      properties['op'] = {
        type: 'string',
        enum: Object.keys(spec.operations),
      };
    }
    for (const [name, schema] of Object.entries(spec.parameters)) {
      // `ops` is ours rather than JSON Schema's, and a client handed a key its validator does not
      // know is a client that may refuse the whole tool, so which ops read it goes into the text.
      const { ops, blank: _blank, ...carried } = schema;
      const only = onlyForOps(spec, ops);
      const said = carried['description'];
      properties[name] =
        only === ''
          ? carried
          : { ...carried, description: typeof said === 'string' ? `${said} ${only}` : only };
    }

    const ops = Object.values(spec.operations ?? {});
    const required = spec.requires.filter((name) => ops.every((op) => op.spares?.includes(name) !== true));
    if (spec.operations && !spec.defaultOperation) {
      required.unshift('op');
    }

    return {
      name: spec.name,
      title: spec.title,
      description: servedDescription(spec),
      inputSchema: {
        type: 'object',
        properties,
        required,
        additionalProperties: false,
      },
      annotations: annotationsOf(spec),
    };
  });
}

function annotationsOf(spec: ToolSpec): ToolAnnotations {
  const effects = effectsOf(spec);
  const readOnly = effects.every((effect) => effect === 'read') && spec.callsGameCode !== true;
  const destructive = effects.includes('destructive') || spec.callsGameCode === true;
  return {
    readOnlyHint: readOnly,
    ...(readOnly ? {} : { destructiveHint: destructive }),
    openWorldHint: spec.openWorld ?? false,
  };
}
