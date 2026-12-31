import { readFileSync, realpathSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { answerJson } from './answer-json.js';
import { emptyRecord } from './dictionary.js';
import { Refusal } from './errors.js';
import { resolveWithinProject } from './paths.js';
import { projectFiles } from './project-scan.js';
import type { ProtocolServer } from './prompts.js';
import { isRecord } from './records.js';

const STATIC_RESOURCES = [
  {
    uri: 'godot://project/info',
    name: 'Project Info',
    description: 'Parsed Godot project.godot metadata as JSON.',
    mimeType: 'application/json',
  },
  {
    uri: 'godot://guide/gdharness',
    name: 'gdharness Guide',
    description: 'How to run, measure, debug and edit a Godot project with these tools.',
    mimeType: 'text/markdown',
  },
  {
    uri: 'godot://guide/tools',
    name: 'Tool Reference',
    description: 'Every tool, op and argument, and what each answer says.',
    mimeType: 'text/markdown',
  },
  {
    uri: 'godot://guide/pitfalls',
    name: 'Godot Pitfalls',
    description: 'Common mistakes in Godot 4 scripts and scenes.',
    mimeType: 'text/markdown',
  },
  {
    uri: 'godot://editor/status',
    name: 'Editor Status',
    description: 'What editor_status answers now.',
    mimeType: 'application/json',
  },
  {
    uri: 'godot://editor/output',
    name: 'Run Output',
    description: 'What editor_output run answers now.',
    mimeType: 'application/json',
  },
  {
    uri: 'godot://game/tree',
    name: 'Running Game Tree',
    description: 'What runtime_inspect tree answers now.',
    mimeType: 'application/json',
  },
];

const GUIDES: Readonly<Record<string, string>> = {
  'godot://guide/gdharness': 'SKILL.md',
  'godot://guide/tools': 'references/tools.md',
  'godot://guide/pitfalls': 'references/pitfalls.md',
};

const LIVE: Readonly<Record<string, { tool: string; op: string; ofProject: boolean }>> = {
  'godot://editor/status': { tool: 'editor_status', op: '', ofProject: false },
  'godot://editor/output': { tool: 'editor_output', op: 'run', ofProject: false },
  'godot://game/tree': { tool: 'runtime_inspect', op: 'tree', ofProject: true },
};

export interface ResourceSources {
  readonly projectPath: () => string | null;
  readonly guide: (file: string) => string;
  readonly call: (tool: string, op: string, args: Record<string, unknown>) => Promise<string>;
}

const listedBy = (kind: string, types: string): string =>
  `project_search lists ${kind}: leave query out, pass path "res://" and fileTypes ${types}.`;

const RESOURCE_TEMPLATES = [
  {
    uriTemplate: 'godot://scene/{path}',
    name: 'Scene File',
    description: `Read a Godot scene (.tscn) file from the current project. ${listedBy('the scenes', '["tscn"]')}`,
    mimeType: 'text/plain',
  },
  {
    uriTemplate: 'godot://script/{path}',
    name: 'GDScript File',
    description: `Read a GDScript (.gd) file from the current project. ${listedBy('the scripts', '["gd"]')}`,
    mimeType: 'text/x-gdscript',
  },
  {
    uriTemplate: 'godot://resource/{path}',
    name: 'Resource File',
    description: `Read a project resource file (.tres, .tscn, .gd). ${listedBy('them', '["tres", "tscn", "gd"]')}`,
    mimeType: 'text/plain',
  },
];

export const RESOURCE_COUNT = STATIC_RESOURCES.length + RESOURCE_TEMPLATES.length;

type ParsedGodotUri =
  { kind: 'project-info' } | { kind: 'scene' | 'script' | 'resource'; resourcePath: string };

function ensureProjectPath(getProjectPath: () => string | null): string {
  const projectPath = getProjectPath();
  if (!projectPath) {
    throw new Refusal(
      'This server knows no project to read from: start it with GDHARNESS_PROJECT, connect an editor, or make any tool call naming a projectPath that holds project.godot.',
    );
  }

  return resolve(projectPath);
}

function badAddress(uri: string, why: string): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, `Failed to read resource '${uri}': ${why}`);
}

function uriPathToProjectPath(inputPath: string, uri: string): string {
  const normalized = inputPath.replace(/\\/g, '/').trim();
  if (normalized.replace(/\//g, '') === '') {
    throw badAddress(uri, 'Resource path is empty.');
  }

  return normalized.replace(/^\/+/, '');
}

function resolveProjectFile(projectPath: string, resourcePath: string): string {
  const contained = resolveWithinProject(projectPath, resourcePath);
  if (!contained.ok) {
    throw new Refusal(contained.reason);
  }
  try {
    return realpathSync.native(contained.absolutePath);
  } catch {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `No file at ${resourcePath} in the project ${projectPath}.`,
    );
  }
}

function parseGodotUri(uri: string): ParsedGodotUri {
  if (uri === 'godot://project/info') {
    return { kind: 'project-info' };
  }

  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw badAddress(uri, `Invalid URI: ${uri}`);
  }

  if (parsed.protocol !== 'godot:') {
    throw badAddress(uri, `Unsupported URI scheme: ${parsed.protocol}`);
  }

  const host = parsed.hostname;
  if (host !== 'scene' && host !== 'script' && host !== 'resource') {
    throw badAddress(uri, `Unsupported Godot resource type: ${host}`);
  }

  const resourcePath = uriPathToProjectPath(decodeURIComponent(parsed.pathname), uri);

  return { kind: host, resourcePath };
}

const EXTENSIONS: Readonly<Record<'scene' | 'script' | 'resource', readonly string[]>> = {
  scene: ['.tscn'],
  script: ['.gd'],
  resource: ['.tres', '.tscn', '.gd'],
};

function ensureAllowedExtension(kind: 'scene' | 'script' | 'resource', filePath: string): void {
  const allowed = EXTENSIONS[kind];
  if (!allowed.includes(extname(filePath).toLowerCase())) {
    throw new Refusal(`godot://${kind}/ reads only ${allowed.join(', ')} files.`);
  }
}

const COMPLETION_LIMIT = 100;

function completeResourcePath(
  uriTemplate: string,
  typed: string,
  getProjectPath: () => string | null,
): { values: string[]; total: number; hasMore: boolean } {
  const named = /^godot:\/\/(scene|script|resource)\/\{path\}$/.exec(uriTemplate)?.[1];
  const kind = (['scene', 'script', 'resource'] as const).find((one) => one === named);
  const projectPath = getProjectPath();
  if (kind === undefined || projectPath === null) {
    return { values: [], total: 0, hasMore: false };
  }
  const wanted = typed.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  const matching = projectFiles(resolve(projectPath), EXTENSIONS[kind]).filter((path) =>
    path.toLowerCase().includes(wanted),
  );
  const rank = (path: string): number => {
    const lower = path.toLowerCase();
    if (lower.startsWith(wanted)) return 0;
    return (lower.split('/').at(-1) ?? '').startsWith(wanted) ? 1 : 2;
  };
  const ordered = matching.toSorted((a, b) => rank(a) - rank(b));
  return {
    values: ordered.slice(0, COMPLETION_LIMIT),
    total: ordered.length,
    hasMore: ordered.length > COMPLETION_LIMIT,
  };
}

function isValueComplete(value: string): boolean {
  const { depth, inString } = scanValue(value);
  return depth <= 0 && !inString;
}

function scanValue(value: string): { depth: number; inString: boolean } {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (const character of value) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === '\\') {
      escaped = true;
      continue;
    }
    if (character === '"') {
      inString = !inString;
      continue;
    }
    if (inString) {
      continue;
    }
    if (character === '{' || character === '[' || character === '(') {
      depth += 1;
    } else if (character === '}' || character === ']' || character === ')') {
      depth -= 1;
    }
  }

  return { depth, inString };
}

type IniValue = string | number | boolean | null;

const TOP_LEVEL = '';

export function settingKeys(content: string): Map<string, IniValue> {
  const named = new Map<string, IniValue>();
  for (const [section, entries] of Object.entries(parseProjectGodot(content))) {
    for (const [key, value] of Object.entries(entries)) {
      named.set(section === TOP_LEVEL ? key : `${section}/${key}`, value);
    }
  }
  return named;
}

export function settingsDroppedReport(
  before: ReadonlyMap<string, unknown> | null,
  after: ReadonlyMap<string, unknown> | null,
): { settingsDropped?: { setting: string; was: unknown }[]; settingsNote?: string } {
  if (before === null || after === null) {
    return {
      settingsNote:
        `project.godot could not be read ${before === null ? 'before' : 'after'} this, so nothing can` +
        ' be said about what the editor saved away. Opening a project rewrites the file and drops any' +
        ' key sitting at its own default, and this is the only thing that would have named them.' +
        ' Read the file yourself if a setting was pinned at a default on purpose.',
    };
  }
  const dropped = [...before].filter(([key]) => !after.has(key));
  if (dropped.length === 0) {
    return {};
  }
  return {
    settingsDropped: dropped.map(([setting, was]) => ({ setting, was })),
    settingsNote: `The editor saved project.godot and these keys are no longer in it, with the value each one held. Godot writes only what differs from its own defaults, so a key named deliberately at its default value is redundant to the editor and is dropped on save. It will be dropped again the next time one opens. If any of them were pinned on purpose, to keep "set to this on purpose" and "not set" apart, project_settings set puts one back: ${dropped.map(([setting, was]) => `setting "${setting}" value ${JSON.stringify(was)}`).join(', ')}. Nothing else will say they have gone until something depends on one.`,
  };
}

export function parseProjectGodot(content: string): Record<string, Record<string, IniValue>> {
  const result: Record<string, Record<string, IniValue>> = emptyRecord();
  let section: Record<string, IniValue> = emptyRecord();
  result[TOP_LEVEL] = section;

  const lines = content.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = (lines[index] ?? '').trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) {
      continue;
    }

    if (line.startsWith('[') && line.endsWith(']')) {
      const name = line.slice(1, -1).trim();
      section = result[name] ?? emptyRecord();
      result[name] = section;
      continue;
    }

    const named = splitKeyAndValue((lines[index] ?? '').trimStart());
    if (named === null) {
      continue;
    }

    const whole = completeValue(lines, index, named.value);
    index = whole.last;
    section[named.key] = parseIniLikeValue(whole.value.trimEnd());
  }

  return result;
}

function completeValue(
  lines: readonly string[],
  from: number,
  first: string,
): { value: string; last: number } {
  let index = from;
  let rawValue = first;
  while (index + 1 < lines.length && !isValueComplete(rawValue)) {
    index += 1;
    const next = lines[index] ?? '';
    const carried = scanValue(rawValue).inString;
    rawValue += `\n${carried ? next : next.trimStart()}`;
    if (!scanValue(rawValue).inString) {
      rawValue = rawValue.trimEnd();
    }
  }
  return { value: rawValue, last: index };
}

function splitKeyAndValue(line: string): { key: string; value: string } | null {
  if (line.startsWith('"')) {
    for (let at = 1; at < line.length; at += 1) {
      if (line[at] === '\\') {
        at += 1;
      } else if (line[at] === '"') {
        const rest = line.slice(at + 1).trimStart();
        if (rest.startsWith('=')) {
          return { key: godotStringText(line.slice(1, at)), value: rest.slice(1).trimStart() };
        }
        break;
      }
    }
  }
  const eqIndex = line.indexOf('=');
  if (eqIndex === -1) {
    return null;
  }
  return { key: line.slice(0, eqIndex).trim(), value: line.slice(eqIndex + 1).trimStart() };
}

function parseIniLikeValue(value: string): IniValue {
  if (value === 'null') {
    return null;
  }

  if (value === 'true') {
    return true;
  }

  if (value === 'false') {
    return false;
  }

  if (/^-?\d+$/.test(value)) {
    const parsed = Number.parseInt(value, 10);
    return Number.isSafeInteger(parsed) ? parsed : value;
  }

  if (/^-?(?:\d*\.\d+(?:[eE][+-]?\d+)?|\d+[eE][+-]?\d+)$/.test(value)) {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : value;
  }

  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return godotStringText(value.slice(1, -1));
  }

  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1);
  }

  return value;
}

const STRING_ESCAPES: Readonly<Record<string, string>> = {
  b: '\b',
  t: '\t',
  n: '\n',
  f: '\f',
  r: '\r',
};

function godotStringText(inner: string): string {
  return inner.replace(/\\(u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{6}|[\s\S])/g, (whole, escaped: string) => {
    if (escaped.length > 1) {
      const point = Number.parseInt(escaped.slice(1), 16);
      return point > 0x10_ffff ? whole : String.fromCodePoint(point);
    }
    return escaped === 'u' || escaped === 'U' ? whole : (STRING_ESCAPES[escaped] ?? escaped);
  });
}

interface ReadResource {
  mimeType: string;
  text: string;
  _meta?: { 'gdharness/project': string };
}

function readResourceText(parsedUri: ParsedGodotUri, projectPath: string): ReadResource {
  if (parsedUri.kind === 'project-info') {
    const projectFilePath = resolveProjectFile(projectPath, 'project.godot');
    const rawProject = readFileSync(projectFilePath, 'utf8');
    const parsedProject = parseProjectGodot(rawProject);

    return {
      mimeType: 'application/json',
      text: answerJson({ projectPath, ...parsedProject }),
    };
  }

  const filePath = resolveProjectFile(projectPath, parsedUri.resourcePath);
  ensureAllowedExtension(parsedUri.kind, filePath);
  const text = readFileSync(filePath, 'utf8');

  return {
    mimeType: parsedUri.kind === 'script' ? 'text/x-gdscript' : 'text/plain',
    text,
  };
}

function namingTheProject(text: string, projectPath: string): string {
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    return text;
  }
  if (!isRecord(answer) || 'projectPath' in answer) {
    return text;
  }
  const comma = Object.keys(answer).length === 0 ? '' : ',';
  const inside = text.indexOf('{') + 1;
  return `${text.slice(0, inside)}"projectPath":${JSON.stringify(projectPath)}${comma}${text.slice(inside)}`;
}

async function readAnyResource(uri: string, sources: ResourceSources): Promise<ReadResource> {
  const guide = GUIDES[uri];
  if (guide !== undefined) {
    return { mimeType: 'text/markdown', text: sources.guide(guide) };
  }
  const live = LIVE[uri];
  if (live !== undefined) {
    const args: Record<string, unknown> = live.op === '' ? {} : { op: live.op };
    if (!live.ofProject) {
      return { mimeType: 'application/json', text: await sources.call(live.tool, live.op, args) };
    }
    const projectPath = ensureProjectPath(sources.projectPath);
    args['projectPath'] = projectPath;
    const text = await sources.call(live.tool, live.op, args);
    return {
      mimeType: 'application/json',
      text: namingTheProject(text, projectPath),
      _meta: { 'gdharness/project': projectPath },
    };
  }
  const parsedUri = parseGodotUri(uri);
  const projectPath = ensureProjectPath(sources.projectPath);
  return { ...readResourceText(parsedUri, projectPath), _meta: { 'gdharness/project': projectPath } };
}

export function setupResourceHandlers(server: ProtocolServer, sources: ResourceSources): void {
  server.setRequestHandler('resources/list', () => ({
    resources: STATIC_RESOURCES,
  }));

  server.setRequestHandler('resources/templates/list', () => ({
    resourceTemplates: RESOURCE_TEMPLATES,
  }));

  server.setRequestHandler('completion/complete', (request) => {
    const { ref, argument } = request.params;
    const empty = { completion: { values: [], total: 0, hasMore: false } };
    if (ref.type !== 'ref/resource' || argument.name !== 'path') {
      return empty;
    }
    return { completion: completeResourcePath(ref.uri, argument.value, sources.projectPath) };
  });

  server.setRequestHandler('resources/read', async (request) => {
    const uri = request.params.uri;

    try {
      return { contents: [{ uri, ...(await readAnyResource(uri, sources)) }] };
    } catch (error) {
      if (error instanceof ProtocolError) {
        throw error;
      }
      if (error instanceof Error) {
        throw new Refusal(`Failed to read resource '${uri}': ${error.message}`, { cause: error });
      }

      throw new Refusal(`Failed to read resource '${uri}'.`, { cause: error });
    }
  });
}
