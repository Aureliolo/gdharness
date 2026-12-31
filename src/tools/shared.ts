import type { JSONValue } from '@modelcontextprotocol/server';

export type JsonSchema = Readonly<Record<string, JSONValue>>;

type Parameter = JsonSchema & { readonly ops?: readonly string[]; readonly blank?: boolean };

export type Effect = 'read' | 'additive' | 'destructive';

interface OperationSpec {
  readonly summary: string;
  readonly effect: Effect;
  readonly requires: readonly string[];
  readonly requiresOneOf?: readonly (readonly string[])[];
  readonly spares?: readonly string[];
  readonly unmet?: { readonly said?: string; readonly next?: readonly string[] };
}

interface ToolSpecBase {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly answer: string;
  readonly changes?: string;
  readonly parameters: Readonly<Record<string, Parameter>>;
  readonly requires: readonly string[];
  readonly defaultOperation?: string;
  readonly openWorld?: true;
  readonly callsGameCode?: true;
}

export type ToolSpec = ToolSpecBase &
  (
    | { readonly operations: Readonly<Record<string, OperationSpec>>; readonly effect?: never }
    | { readonly operations?: never; readonly effect: Effect }
  );

export const PROJECT_PATH: JsonSchema = {
  type: 'string',
  description: 'Absolute path.',
};
export const RUNNING_PID: JsonSchema = {
  type: 'number',
  description: "This server's game, by pid.",
};
export const SCENE_PATH: JsonSchema = {
  type: 'string',
  description: 'In the project.',
};
export const PICTURE_CHECK: Readonly<Record<'baseline' | 'tolerance' | 'createMissing', JsonSchema>> = {
  baseline: {
    type: 'string',
    description: 'Saved PNG to compare with, absolute path. Missing fails.',
  },
  tolerance: {
    type: 'integer',
    minimum: 0,
    maximum: 255,
    description: 'Difference per colour channel still a match. Default 0.',
  },
  createMissing: {
    type: 'boolean',
    description: 'Save a missing baseline, outside the project, instead of failing.',
  },
};
export const WITHOUT_AN_EDITOR =
  'Goes through the editor when one serves the project, and otherwise through a headless engine. writtenBy (readBy for a read) says which.';
export const CLASSES_REBUILT = "Headless, it refreshes .godot's cache and starts autoloads.";
export const READ_ONLY_REBUILT = `Writes no project file. ${CLASSES_REBUILT}`;
export const IMPORTED_FIRST =
  "importedFirst names the files imported before the run because their import was behind, and uidsWrittenFirst the scripts given a .uid. importTookMs is outside the run's time limit.";
export const SCRIPT_PATH: JsonSchema = {
  type: 'string',
  description: 'In the project, such as "scripts/player.gd".',
};
export const RESOURCE_FILE = 'In the project, such as "sprites/hero.png".';
export const RESOURCE_PATH: JsonSchema = { type: 'string', description: RESOURCE_FILE };
export const PROPERTIES: JsonSchema = {
  type: 'object',
  description:
    'Keyed by Godot name. Vectors are {"x": 1, "y": 2} or {"_type": "Vector2", "x": 1, "y": 2}. A colour may be "#ff8000", an enum takes its name, "position:x" sets one component. A node property takes "../Player", a Resource a res:// path or {"_type": "CircleShape2D", "radius": 8}. A non-text-keyed map is {"_type": "Dictionary", "entries": [[key, value]]}. A whole number of 2^53 or more is {"_type": "int", "value": "9007199254740993"}. A "metadata/" key adds metadata, and null takes it off. A path such as "sources/0/0:0/0/probability" writes inside a built-in resource.',
  additionalProperties: true,
};
export const XY: JsonSchema = {
  type: 'object',
  properties: { x: { type: 'number' }, y: { type: 'number' } },
  required: ['x', 'y'],
  additionalProperties: false,
};
