import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { protectedRefusal } from '../access.js';
import type { ToolResponse } from '../answer-json.js';
import { binaryMentions, filesUnder, keptInPlaceReason, planFileMove } from '../file-move.js';
import { resolveWithinProject } from '../paths.js';
import { projectTexts } from '../project-scan.js';
import { noteWrite } from '../recording.js';
import { resourcePathOf } from '../resource-paths.js';
import { reloadableInTheEditor } from '../scene-text.js';
import type { GodotServer } from '../server.js';
import {
  asParams,
  type OperationParams,
  readArray,
  readBoolean,
  readNonEmptyString,
  readString,
  readStringArray,
} from '../tool-args.js';
import { editorHasOpen, settingKeysOf } from './editor-connection.js';
import { headlessOperation } from './headless-ops.js';
import { waitForTheEditorOpenedHere } from './language-servers.js';
import {
  noteOfASettling,
  settleMoveInEditor,
  settleRenameInEditor,
  settleRenameOnDisk,
} from './move-file.js';
import { checkedProject, containProjectFiles } from './project-checks.js';
import { withRemedyBehindALink } from './refusals.js';

const SIDECAR = /\.(uid|import)$/i;
const CLASS_NAME = /^([ \t]*(?:@\w+(?:\([^)\n]*\))?[ \t]+)*)class_name[ \t]+(\w+)[ \t]*/m;
const TEXT_FILE = /\.(gd|cs|tscn|tres|import|gdshader|gdshaderinc|cfg|json|md|txt)$/i;
const UID_ATTRIBUTE = / uid="uid:\/\/[a-z0-9]+"/;
const SHOWN_LINES = 100;

interface Target {
  readonly projectPath: string;
  readonly absolute: string;
  readonly path: string;
  readonly args: OperationParams;
}

async function targetOf(
  server: GodotServer,
  given: OperationParams,
  options: { root?: boolean } = {},
): Promise<Target | ToolResponse> {
  const project = checkedProject(server, given);
  if (!project.ok) {
    return project.response;
  }
  const projectPath = project.value.path;
  const named = readNonEmptyString(given, 'resourcePath') ?? '';
  const whole = options.root === true && /^(res:\/\/|\.)$/.test(named.trim());
  const contained = whole ? ({ ok: true, value: given } as const) : containProjectFiles(server, given);
  if (!contained.ok) {
    return contained.response;
  }
  const found = resolveWithinProject(
    projectPath,
    whole ? '.' : (readNonEmptyString(contained.value, 'resourcePath') ?? ''),
    options,
  );
  if (!found.ok) {
    return server.createErrorResponse(withRemedyBehindALink(found, 'Work on it in the folder it lives in.'));
  }
  const waited = await waitForTheEditorOpenedHere(server, contained.value, []);
  if (waited !== null) {
    return waited;
  }
  return {
    projectPath,
    absolute: found.absolutePath,
    path: found.relativePath === '' ? 'res://' : `res://${found.relativePath}`,
    args: contained.value,
  };
}

export function answeredSettled(
  server: GodotServer,
  report: Record<string, unknown>,
  settled: { ok: boolean; report: Record<string, unknown> },
  written: string,
): ToolResponse {
  const note = noteOfASettling(settled, written);
  return server.jsonTextResponse({
    ok: settled.ok,
    written: true,
    ...report,
    ...settled.report,
    ...(note === undefined ? {} : { note }),
  });
}

interface Referrer {
  readonly file: string;
  readonly lines: string[];
}

type Note = (file: string, line: string) => void;

function noteUsages(payload: Record<string, unknown>, note: Note): void {
  for (const usage of (readArray(payload, 'usages') ?? []).map(asParams)) {
    for (const reference of (readArray(usage, 'references') ?? []).map(asParams)) {
      note(String(usage['file']), `${String(reference['line'])} (${String(reference['kind'])})`);
    }
  }
}

function noteFolderPaths(projectPath: string, folder: string, gone: ReadonlySet<string>, note: Note): void {
  const texts = projectTexts(projectPath).filter((text) => !(gone.has(text.path) || SIDECAR.test(text.path)));
  for (const text of texts) {
    for (const [at, line] of text.text.split('\n').entries()) {
      if (line.includes(`"${folder}"`) || line.includes(`"${folder}/"`)) {
        note(text.path, `${at + 1} (folder path)`);
      }
    }
  }
}

async function referrersOf(
  server: GodotServer,
  projectPath: string,
  folder: string | null,
  files: readonly string[],
): Promise<Referrer[] | string> {
  const found = new Map<string, Set<string>>();
  const note: Note = (file, line) => {
    found.set(file, (found.get(file) ?? new Set()).add(line));
  };
  const outcome = await headlessOperation(
    server,
    'find_resource_usages',
    {
      resourcePaths: files,
      fileTypes: ['tscn', 'tres', 'gd', 'cs', 'gdshader', 'gdshaderinc', 'godot', 'cfg', 'import'],
    },
    projectPath,
  );
  if (!outcome.ok) {
    return outcome.message;
  }
  noteUsages(outcome.payload, note);
  const gone = new Set(files);
  if (folder !== null) {
    noteFolderPaths(projectPath, folder, gone, note);
  }
  for (const mention of binaryMentions(projectPath, new Map(files.map((file) => [file, file])))) {
    if (!gone.has(mention.file)) {
      note(mention.file, 'saved in binary');
    }
  }
  return [...found]
    .map(([file, lines]) => ({ file, lines: [...lines] }))
    .toSorted((a, b) => a.file.localeCompare(b.file));
}

function refusedDelete(projectPath: string, absolute: string, path: string): string | null {
  if (!existsSync(absolute)) {
    return `There is nothing at ${path} to delete.`;
  }
  const kept = keptInPlaceReason(projectPath, path);
  if (kept !== null) {
    return `Nothing was deleted. ${kept}`;
  }
  if (SIDECAR.test(path) && existsSync(absolute.replace(SIDECAR, ''))) {
    const named = path.replace(SIDECAR, '');
    return `${path} belongs to ${named} and goes with it: delete ${named} instead.`;
  }
  return null;
}

function refusedForReferrers(
  server: GodotServer,
  path: string,
  referrers: Referrer[] | string,
): ToolResponse | null {
  if (typeof referrers === 'string') {
    return server.createErrorResponse(
      `Nothing was deleted: what refers to ${path} could not be read. ${referrers}`,
      ['force: true deletes it without that check'],
    );
  }
  if (referrers.length === 0) {
    return null;
  }
  const named = referrers.map((one) => `${one.file} line ${one.lines.join(', ')}`).join('; ');
  return server.createErrorResponse(
    `Nothing was deleted: ${path} is still referred to by ${referrers.length} file${referrers.length === 1 ? '' : 's'}: ${named}.`,
    ['Take those references out first, or pass force: true to delete it and leave them broken'],
  );
}

function leftBehind(referrers: Referrer[] | string): Record<string, unknown> {
  if (typeof referrers === 'string') {
    return { referrersUnchecked: referrers };
  }
  return referrers.length > 0 ? { leftReferring: referrers } : {};
}

export async function handleDeleteFile(server: GodotServer, given: OperationParams): Promise<ToolResponse> {
  const target = await targetOf(server, given);
  if (!('absolute' in target)) {
    return target;
  }
  const { projectPath, absolute, path, args } = target;
  const refused = refusedDelete(projectPath, absolute, path);
  if (refused !== null) {
    return server.createErrorResponse(refused);
  }
  const isDirectory = statSync(absolute).isDirectory();
  const files = (isDirectory ? filesUnder(absolute) : [absolute])
    .map((file) => resourcePathOf(projectPath, file))
    .filter((file): file is string => file !== null && !SIDECAR.test(file));
  const referrers =
    files.length === 0 ? [] : await referrersOf(server, projectPath, isDirectory ? path : null, files);
  if (readBoolean(args, 'force') !== true) {
    const still = refusedForReferrers(server, path, referrers);
    if (still !== null) {
      return still;
    }
  }
  const classes = files
    .filter((file) => file.endsWith('.gd'))
    .flatMap((file) => CLASS_NAME.exec(readFileSync(join(projectPath, file.slice(6)), 'utf8'))?.[2] ?? []);
  const served = editorHasOpen(server, projectPath);
  rmSync(absolute, { recursive: isDirectory });
  if (!isDirectory) {
    rmSync(`${absolute}.uid`, { force: true });
    rmSync(`${absolute}.import`, { force: true });
  }
  const settled = served
    ? await settleRenameInEditor(server, projectPath, [], {
        gone: files,
        oldClass: classes[0] ?? null,
        newClass: null,
      })
    : await settleRenameOnDisk(server, projectPath, [], { rebuildCache: classes.length > 0, moved: false });
  return answeredSettled(
    server,
    { deleted: { path, files }, ...leftBehind(referrers) },
    settled,
    'The files are deleted. ok is false for what came after.',
  );
}

function uidIn(file: { from: string; absoluteFrom: string }): string | undefined {
  const extension = extname(file.from).toLowerCase();
  if (!['.uid', '.import', '.tscn', '.tres'].includes(extension)) {
    return undefined;
  }
  const text = readFileSync(file.absoluteFrom, 'utf8');
  if (extension === '.uid') {
    return text.trim();
  }
  if (extension === '.import') {
    return /^uid="(uid:\/\/[a-z0-9]+)"/m.exec(text)?.[1];
  }
  return /uid="(uid:\/\/[a-z0-9]+)"/.exec(text.split('\n', 1)[0] ?? '')?.[1];
}

function uidsOf(files: readonly Planned[]): Map<string, string> {
  return new Map(
    files.flatMap((file) => {
      const uid = uidIn(file);
      return uid === undefined ? [] : [[uid, file.to.replace(SIDECAR, '')] as const];
    }),
  );
}

function asACopy(path: string, text: string, uids: ReadonlyMap<string, string>): string {
  const extension = extname(path).toLowerCase();
  if (extension === '.import') {
    return text.replace(/^uid="uid:\/\/[a-z0-9]+"\r?\n/m, '');
  }
  let lines = text.split('\n');
  if (extension === '.tscn' || extension === '.tres') {
    lines = lines.map((line, at) => {
      const own = [...uids.keys()].some((uid) => line.includes(`uid="${uid}"`));
      return at === 0 || (own && line.startsWith('[ext_resource')) ? line.replace(UID_ATTRIBUTE, '') : line;
    });
  }
  let copy = lines.join('\n');
  for (const [uid, to] of uids) {
    copy = copy.replaceAll(`"${uid}"`, `"${to}"`);
  }
  return extension === '.gd' ? copy.replace(CLASS_NAME, '$1') : copy;
}

interface Copy {
  readonly files: string[];
  readonly scripts: string[];
  readonly classNamesDropped: { file: string; className: string }[];
}

type Planned = Extract<ReturnType<typeof planFileMove>, { ok: true }>['moved'][number];

function writeCopy(file: Planned, uids: ReadonlyMap<string, string>, copy: Copy): void {
  mkdirSync(dirname(file.absoluteTo), { recursive: true });
  noteWrite(file.absoluteTo);
  const before = TEXT_FILE.test(file.from)
    ? (file.text?.after ?? readFileSync(file.absoluteFrom, 'utf8'))
    : null;
  const after = before === null ? null : asACopy(file.from, before, uids);
  if (after !== null && (file.text !== null || after !== before)) {
    writeFileSync(file.absoluteTo, after, 'utf8');
  } else {
    copyFileSync(file.absoluteFrom, file.absoluteTo);
  }
  const dropped = file.from.endsWith('.gd') ? CLASS_NAME.exec(before ?? '')?.[2] : undefined;
  if (dropped !== undefined) {
    copy.classNamesDropped.push({ file: file.to, className: dropped });
  }
  if (!SIDECAR.test(file.to)) {
    copy.files.push(file.to);
  }
  if (file.to.endsWith('.gd')) {
    copy.scripts.push(file.to);
  }
}

export async function handleCopyFile(server: GodotServer, given: OperationParams): Promise<ToolResponse> {
  const target = await targetOf(server, given);
  if (!('absolute' in target)) {
    return target;
  }
  const { projectPath, absolute, args } = target;
  const to = resolveWithinProject(projectPath, readNonEmptyString(args, 'newPath') ?? '');
  if (!to.ok) {
    return server.createErrorResponse(to.reason);
  }
  const plan = planFileMove(projectPath, absolute, to.absolutePath);
  if (!plan.ok) {
    return server.createErrorResponse(`Nothing was copied. ${plan.reason}`, plan.advice ?? []);
  }
  const uids = uidsOf(plan.moved);
  const copy: Copy = { files: [], scripts: [], classNamesDropped: [] };
  const served = editorHasOpen(server, projectPath);
  for (const file of plan.moved.filter((one) => !one.from.toLowerCase().endsWith('.uid'))) {
    writeCopy(file, uids, copy);
  }
  const { files, scripts, classNamesDropped } = copy;
  const settled = served
    ? await settleRenameInEditor(server, projectPath, scripts, {
        gone: files,
        oldClass: null,
        newClass: null,
      })
    : await settleRenameOnDisk(server, projectPath, scripts, { rebuildCache: false, moved: true });
  const note =
    'Two scripts cannot declare one class_name, so the copy declares none. Add another with a script edit; what names the class still means the original.';
  return answeredSettled(
    server,
    {
      copied: { from: target.path, to: `res://${to.relativePath}`, files: files.toSorted() },
      ...(classNamesDropped.length > 0 ? { classNamesDropped, classNamesNote: note } : {}),
    },
    settled,
    'The copy was written. ok is false for what came after.',
  );
}

export interface Replacement {
  readonly absolute: string;
  readonly path: string;
  readonly before: string;
  readonly after: string;
  readonly lines: { line: number; was: string; now: string }[];
  readonly count: number;
}

function replacementPattern(args: OperationParams): RegExp | string {
  const query = readString(args, 'query') ?? '';
  const source = readBoolean(args, 'regex') === true ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  try {
    return new RegExp(source, readBoolean(args, 'caseSensitive') === true ? 'g' : 'gi');
  } catch (error) {
    return `${query} is not a regular expression (${error instanceof Error ? error.message : String(error)}). Leave regex out to replace the text as written.`;
  }
}

function replacedIn(
  text: { path: string; absolute: string; text: string },
  pattern: RegExp,
  put: (line: string) => string,
): Replacement | null {
  const lines: Replacement['lines'] = [];
  let count = 0;
  const parts = text.text.split(/(\r?\n)/);
  const after = parts.map((part, at) => {
    const found = at % 2 === 0 ? (part.match(pattern)?.length ?? 0) : 0;
    if (found === 0) {
      return part;
    }
    const now = put(part);
    if (now !== part) {
      count += found;
      lines.push({ line: at / 2 + 1, was: part, now });
    }
    return now;
  });
  return lines.length === 0
    ? null
    : { absolute: text.absolute, path: text.path, before: text.text, after: after.join(''), lines, count };
}

function replacementsIn(
  projectPath: string,
  path: string,
  args: OperationParams,
  pattern: RegExp,
  replacement: string,
): { found: Replacement[]; notUtf8: string[] } {
  const regex = readBoolean(args, 'regex') === true;
  const put = (line: string): string =>
    regex ? line.replace(pattern, replacement) : line.replace(pattern, () => replacement);
  const types = readStringArray(args, 'fileTypes')?.map(
    (type) => `.${type.replace(/^\./, '').toLowerCase()}`,
  );
  const below = path === 'res://' ? path : `${path}/`;
  const notUtf8: string[] = [];
  const found = projectTexts(projectPath)
    .filter((text) => text.path === path || text.path.startsWith(below))
    .filter((text) =>
      types === undefined ? !SIDECAR.test(text.path) : types.includes(extname(text.path).toLowerCase()),
    )
    .flatMap((text) => {
      const one = replacedIn(text, pattern, put);
      if (one === null) {
        return [];
      }
      if (!readFileSync(one.absolute).equals(Buffer.from(one.before, 'utf8'))) {
        notUtf8.push(one.path);
        return [];
      }
      return [one];
    });
  return { found, notUtf8 };
}

export function reportOf(found: readonly Replacement[], notUtf8: readonly string[]): Record<string, unknown> {
  let room = SHOWN_LINES;
  const files = found.map((one) => {
    const shown = one.lines.slice(0, room).map((line) => ({
      line: line.line,
      was: line.was.slice(0, 400),
      now: line.now.slice(0, 400),
    }));
    room -= shown.length;
    return { file: one.path, replacements: one.count, lines: shown };
  });
  const summary = {
    files: found.length,
    replacements: found.reduce((sum, one) => sum + one.count, 0),
    truncated: found.reduce((sum, one) => sum + one.lines.length, 0) > SHOWN_LINES,
  };
  return { files, summary, ...(notUtf8.length > 0 ? { notUtf8 } : {}) };
}

export async function writeReplacements(
  server: GodotServer,
  projectPath: string,
  found: readonly Replacement[],
): Promise<{ ok: boolean; report: Record<string, unknown> }> {
  const served = editorHasOpen(server, projectPath);
  const settingsBefore = served ? settingKeysOf(projectPath) : null;
  noteWrite(...found.map((one) => one.absolute));
  for (const one of found) {
    writeFileSync(one.absolute, one.after, 'utf8');
  }
  const scripts = found.filter((one) => one.path.endsWith('.gd'));
  const scriptPaths = scripts.map((one) => one.path);
  if (served) {
    return await settleMoveInEditor(
      server,
      projectPath,
      {
        moved: [],
        scenesChanged: found.map((one) => one.path).filter(reloadableInTheEditor),
        scriptsInOrder: scriptPaths,
      },
      settingsBefore,
    );
  }
  const rebuildCache = scripts.some(
    (one) => CLASS_NAME.exec(one.before)?.[2] !== CLASS_NAME.exec(one.after)?.[2],
  );
  return await settleRenameOnDisk(server, projectPath, scriptPaths, { rebuildCache, moved: false });
}

export async function handleReplace(server: GodotServer, given: OperationParams): Promise<ToolResponse> {
  const target = await targetOf(server, given, { root: true });
  if (!('absolute' in target)) {
    return target;
  }
  const { projectPath, path, args } = target;
  const query = readString(args, 'query') ?? '';
  const replacement = readString(args, 'replacement');
  if (query === '' || replacement === undefined || /[\r\n]/.test(query)) {
    return server.createErrorResponse(
      'replace needs query, the text to find on one line, and replacement, what to put there ("" removes it).',
    );
  }
  const pattern = replacementPattern(args);
  if (typeof pattern === 'string') {
    return server.createErrorResponse(pattern);
  }
  const { found, notUtf8 } = replacementsIn(projectPath, path, args, pattern, replacement);
  const report = reportOf(found, notUtf8);
  if (readBoolean(args, 'write') !== true) {
    return server.jsonTextResponse({
      preview: true,
      ...report,
      note: 'Nothing was written. write: true makes these replacements.',
    });
  }
  if (found.length === 0) {
    return server.jsonTextResponse({ written: false, ...report });
  }
  const kept = protectedRefusal(
    projectPath,
    found.map((one) => one.path),
  );
  if (kept !== null) {
    return server.createErrorResponse(kept);
  }
  const settled = await writeReplacements(server, projectPath, found);
  return answeredSettled(
    server,
    report,
    settled,
    'The replacements were written. ok is false for what came after.',
  );
}

const WRITTEN_ANOTHER_WAY: Readonly<Record<string, string>> = {
  '.gd': 'script_edit create writes a script',
  '.tscn': 'scene_create create writes a scene',
  '.scn': 'scene_create create writes a scene',
  '.tres': 'resource_edit create writes a resource',
  '.res': 'resource_edit create writes a resource',
  '.gdshader': 'resource_edit create_shader writes a shader',
  '.godot': 'project_settings changes project.godot',
  '.uid': 'the engine writes it',
  '.import': 'project_import set_options changes it',
};

export async function handleWriteText(server: GodotServer, given: OperationParams): Promise<ToolResponse> {
  const target = await targetOf(server, given);
  if (!('absolute' in target)) {
    return target;
  }
  const { projectPath, absolute, path, args } = target;
  const other = WRITTEN_ANOTHER_WAY[extname(path).toLowerCase()];
  if (other !== undefined) {
    return server.createErrorResponse(
      `write_text writes plain text files, and ${path} is not one: ${other}.`,
    );
  }
  const content = readString(args, 'content');
  if (content === undefined) {
    return server.createErrorResponse('write_text needs content, the whole file as it is to read.');
  }
  const kept = path.startsWith('res://.')
    ? `${path} is under a dot folder, which the engine passes over.`
    : keptInPlaceReason(projectPath, path);
  if (kept !== null) {
    return server.createErrorResponse(`Nothing was written. ${kept}`);
  }
  const existed = existsSync(absolute);
  if (existed && readBoolean(args, 'overwrite') !== true) {
    return server.createErrorResponse(`${path} already exists, so nothing was written.`, [
      'overwrite: true replaces it',
    ]);
  }
  const served = editorHasOpen(server, projectPath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content, 'utf8');
  const report = { path, replaced: existed, bytes: Buffer.byteLength(content, 'utf8') };
  if (!served) {
    return server.jsonTextResponse({ ok: true, written: true, ...report });
  }
  const settled = await settleRenameInEditor(server, projectPath, [], {
    gone: [path],
    oldClass: null,
    newClass: null,
  });
  return answeredSettled(server, report, settled, 'The file was written. ok is false for what came after.');
}
