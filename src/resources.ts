import { readFileSync, realpathSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { answerJson } from './answer-json.js';
import { emptyRecord } from './dictionary.js';
import { Refusal } from './errors.js';
import { resolveWithinProject } from './paths.js';
import { projectFiles } from './project-scan.js';
import type { ProtocolServer } from './prompts.js';

const STATIC_RESOURCES = [
  {
    uri: 'godot://project/info',
    name: 'Project Info',
    description: 'Parsed Godot project.godot metadata as JSON.',
    mimeType: 'application/json',
  },
];

const RESOURCE_TEMPLATES = [
  {
    uriTemplate: 'godot://scene/{path}',
    name: 'Scene File',
    description: 'Read a Godot scene (.tscn) file from the current project.',
    mimeType: 'text/plain',
  },
  {
    uriTemplate: 'godot://script/{path}',
    name: 'GDScript File',
    description: 'Read a GDScript (.gd) file from the current project.',
    mimeType: 'text/x-gdscript',
  },
  {
    uriTemplate: 'godot://resource/{path}',
    name: 'Resource File',
    description: 'Read a project resource file (.tres, .tscn, .gd).',
    mimeType: 'text/plain',
  },
];

/** Counted, since the README states this number and nothing generates it. */
export const RESOURCE_COUNT = STATIC_RESOURCES.length + RESOURCE_TEMPLATES.length;

type ParsedGodotUri =
  | { kind: 'project-info' }
  | { kind: 'scene' | 'script' | 'resource'; resourcePath: string };

function ensureProjectPath(getProjectPath: () => string | null): string {
  const projectPath = getProjectPath();
  if (!projectPath) {
    throw new Refusal(
      'This server knows no project to read from: start it with GDHARNESS_PROJECT, connect an editor, or make any tool call naming a projectPath that holds project.godot.',
    );
  }

  return resolve(projectPath);
}

/**
 * Only the shape is settled here: a Windows client writes the other separators and `URL` puts a leading
 * slash on the pathname. It is stripped only here, since `resolveWithinProject` refuses anything absolute.
 */
function uriPathToProjectPath(inputPath: string): string {
  const normalized = inputPath.replace(/\\/g, '/').trim();
  if (normalized.replace(/\//g, '') === '') {
    throw new Refusal('Resource path is empty.');
  }

  return normalized.replace(/^\/+/, '');
}

/** Through links, since a read follows them. `resolveWithinProject` refused a link out, so the answer lies inside. */
function resolveProjectFile(projectPath: string, resourcePath: string): string {
  const contained = resolveWithinProject(projectPath, resourcePath);
  if (!contained.ok) {
    throw new Refusal(contained.reason);
  }
  try {
    return realpathSync.native(contained.absolutePath);
  } catch {
    throw new Refusal(`No file at ${resourcePath} in the project.`);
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
    throw new Refusal(`Invalid URI: ${uri}`);
  }

  if (parsed.protocol !== 'godot:') {
    throw new Refusal(`Unsupported URI scheme: ${parsed.protocol}`);
  }

  const host = parsed.hostname;
  if (host !== 'scene' && host !== 'script' && host !== 'resource') {
    throw new Refusal(`Unsupported Godot resource type: ${host}`);
  }

  const resourcePath = uriPathToProjectPath(decodeURIComponent(parsed.pathname));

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

/** The most values one completion answer may carry, which the protocol sets. */
const COMPLETION_LIMIT = 100;

/** Paths holding what was typed in any case, ranked: path start, then file name start, then the rest. */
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
  // Sorted already, and a stable sort keeps that order within each rank.
  const ordered = matching.toSorted((a, b) => rank(a) - rank(b));
  return {
    values: ordered.slice(0, COMPLETION_LIMIT),
    total: ordered.length,
    hasMore: ordered.length > COMPLETION_LIMIT,
  };
}

// Godot writes dictionaries, arrays and Object(...) values across several lines, so a
// value is only finished once its brackets balance outside of a string.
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

/** Named as Godot's ConfigFile names it, so a `[root]` header opens a section of its own. */
const TOP_LEVEL = '';

/**
 * Keys, not values, because a line that has gone is sought: Godot drops a key set at its default on
 * the next save, and nothing says the line went.
 */
export function settingKeys(content: string): Map<string, IniValue> {
  const named = new Map<string, IniValue>();
  for (const [section, entries] of Object.entries(parseProjectGodot(content))) {
    for (const [key, value] of Object.entries(entries)) {
      named.set(section === TOP_LEVEL ? key : `${section}/${key}`, value);
    }
  }
  return named;
}

/**
 * What an editor saved away between two readings, with each key's value, since the key alone leaves
 * the caller hunting in a file that no longer has the line. One home for restart and open.
 */
export function settingsDroppedReport(
  before: ReadonlyMap<string, unknown> | null,
  after: ReadonlyMap<string, unknown> | null,
): { settingsDropped?: { setting: string; was: unknown }[]; settingsNote?: string } {
  // Three answers: keys went, none went, and nobody could look. An unreadable file must not read as none went.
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
  // Held, not looked up again per key, so the value lands in the section the header created.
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

    // Whitespace after the line's last character stays until the value is whole, because a string
    // carried over to the next line holds it.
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
    // Inside a string the indentation is content, and between a dictionary's entries it is not.
    const next = lines[index] ?? '';
    const carried = scanValue(rawValue).inString;
    rawValue += `\n${carried ? next : next.trimStart()}`;
    if (!scanValue(rawValue).inString) {
      rawValue = rawValue.trimEnd();
    }
  }
  return { value: rawValue, last: index };
}

/** Godot quotes a key holding a space, `=`, `;`, a bracket, a quote or non-ASCII, so a quoted key ends at its closing quote. */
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

  // Past 2^53, or past what a double holds at all, the number no longer says what was written
  // and the text is the only faithful copy.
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

/** What Godot reads a value's escapes as, so a name saved as `Probe \"Q\"` reads as `Probe "Q"`. */
const STRING_ESCAPES: Readonly<Record<string, string>> = {
  b: '\b',
  t: '\t',
  n: '\n',
  f: '\f',
  r: '\r',
};

/**
 * Escapes as Godot's VariantParser reads them: \u takes four hex digits, \U six, any other stands for
 * itself. A malformed \u or a \U past the last code point is left as written.
 */
function godotStringText(inner: string): string {
  return inner.replace(/\\(u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{6}|[\s\S])/g, (whole, escaped: string) => {
    if (escaped.length > 1) {
      const point = Number.parseInt(escaped.slice(1), 16);
      return point > 0x10_ffff ? whole : String.fromCodePoint(point);
    }
    return escaped === 'u' || escaped === 'U' ? whole : (STRING_ESCAPES[escaped] ?? escaped);
  });
}

function readResourceText(
  uri: string,
  getProjectPath: () => string | null,
): { mimeType: string; text: string } {
  const projectPath = ensureProjectPath(getProjectPath);
  const parsedUri = parseGodotUri(uri);

  if (parsedUri.kind === 'project-info') {
    const projectFilePath = resolveProjectFile(projectPath, 'project.godot');
    const rawProject = readFileSync(projectFilePath, 'utf8');
    const parsedProject = parseProjectGodot(rawProject);

    return {
      mimeType: 'application/json',
      text: answerJson(parsedProject),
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

export function setupResourceHandlers(server: ProtocolServer, getProjectPath: () => string | null): void {
  // On the low-level server: the godot:// space is hand-rolled URI templates, not a static list.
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
    return { completion: completeResourcePath(ref.uri, argument.value, getProjectPath) };
  });

  server.setRequestHandler('resources/read', (request) => {
    const uri = request.params.uri;

    try {
      const { mimeType, text } = readResourceText(uri, getProjectPath);

      return {
        contents: [
          {
            uri,
            mimeType,
            text,
          },
        ],
      };
    } catch (error) {
      // The cause carries the errno and the stack: ENOENT, EACCES and a symlink loop are
      // otherwise the same sentence by the time they reach the client.
      if (error instanceof Error) {
        throw new Refusal(`Failed to read resource '${uri}': ${error.message}`, { cause: error });
      }

      throw new Refusal(`Failed to read resource '${uri}'.`, { cause: error });
    }
  });
}
