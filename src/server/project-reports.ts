import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { scriptsOf } from '../class-graph.js';
import { binaryMentions } from '../file-move.js';
import { planMove } from '../path-moves.js';
import { type ProjectText, projectTexts } from '../project-scan.js';
import { rewritesOf } from '../rewrites.js';
import type { GodotServer } from '../server.js';
import { asParams, type OperationParams, readArray, readBoolean, readString } from '../tool-args.js';
import { headlessOperation } from './headless-ops.js';
import { waitForTheEditorOpenedHere } from './language-servers.js';
import { checkedProject } from './project-checks.js';
import { protectedRefusal } from '../access.js';
import { answeredSettled, type Replacement, reportOf, writeReplacements } from './project-files.js';

const SHOWN = 300;
const BUILT_PATH = /["'](res:\/\/[^"'\n]*)["']/g;
const HOLE = /%[-+0-9.]*[sdif]|\{/;

interface Graph {
  readonly files: string[];
  readonly candidates: string[];
  readonly roots: string[];
  readonly edges: ReadonlyMap<string, readonly string[]>;
  readonly stale: ReadonlyMap<string, string>;
  readonly missing: { path: string; referencedBy: string[] }[];
  readonly connections: Record<string, unknown>[];
  readonly globals: ReadonlyMap<string, string>;
}

interface Read {
  readonly projectPath: string;
  readonly graph: Graph;
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

function graphOf(payload: Record<string, unknown>): Graph {
  const entries = (key: string): [string, unknown][] => Object.entries(asParams(payload[key]));
  return {
    files: strings(payload['files']),
    candidates: strings(payload['candidates']),
    roots: strings(payload['roots']),
    edges: new Map(entries('edges').map(([file, targets]) => [file, strings(targets)])),
    stale: new Map(entries('stale').map(([written, actual]) => [written, String(actual)])),
    missing: (readArray(payload, 'missing') ?? []).map(asParams).map((entry) => ({
      path: String(entry['path']),
      referencedBy: strings(entry['referenced_by']),
    })),
    connections: (readArray(payload, 'connections') ?? []).map(asParams),
    globals: new Map(
      [...entries('autoloads'), ...entries('classes')].map(([name, path]) => [name, String(path)]),
    ),
  };
}

async function readGraph(server: GodotServer, args: OperationParams): Promise<Read | ToolResponse> {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  const waited = await waitForTheEditorOpenedHere(server, args, []);
  if (waited !== null) {
    return waited;
  }
  const projectPath = project.value.path;
  const outcome = await headlessOperation(server, 'project_graph', {}, projectPath);
  return outcome.ok
    ? { projectPath, graph: graphOf(outcome.payload) }
    : server.createErrorResponse(`The project could not be read. ${outcome.message}`);
}

interface Repair {
  readonly from: string;
  readonly to: string;
  readonly proof: 'uid' | 'name';
  readonly referencedBy: string[];
}

interface Unrepaired {
  readonly path: string;
  readonly referencedBy: string[];
  readonly candidates: string[];
  readonly why: string;
}

function repairOf(graph: Graph, path: string, referencedBy: string[]): Repair | Unrepaired {
  const byUid = graph.stale.get(path);
  if (graph.files.includes(path)) {
    const why = 'another file is at this path now, so what else names it may mean that one';
    return { path, referencedBy, candidates: byUid === undefined ? [] : [byUid], why };
  }
  if (byUid !== undefined) {
    return { from: path, to: byUid, proof: 'uid', referencedBy };
  }
  if (path.startsWith('uid://')) {
    return { path, referencedBy, candidates: [], why: 'no file declares this uid' };
  }
  const sameName = graph.files.filter((file) => basename(file) === basename(path));
  const [only] = sameName;
  if (only !== undefined && sameName.length === 1) {
    return { from: path, to: only, proof: 'name', referencedBy };
  }
  const why = only === undefined ? 'no file has this name' : 'more than one file has this name';
  return { path, referencedBy, candidates: sameName, why };
}

function provenRepairs(graph: Graph): { repairs: Repair[]; unrepaired: Unrepaired[] } {
  const referrers = referrersIn(graph);
  const named = new Map(graph.missing.map((entry) => [entry.path, entry.referencedBy]));
  for (const [written, actual] of graph.stale) {
    named.set(written, named.get(written) ?? referrers.get(actual) ?? []);
  }
  const judged = [...named]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([path, referencedBy]) => repairOf(graph, path, referencedBy));
  return {
    repairs: judged.filter((one) => 'proof' in one),
    unrepaired: judged.filter((one) => 'why' in one),
  };
}

function referrersIn(graph: Graph): Map<string, string[]> {
  const referrers = new Map<string, string[]>();
  for (const [file, targets] of graph.edges) {
    for (const target of new Set(targets)) {
      if (target !== file) {
        referrers.set(target, [...(referrers.get(target) ?? []), file]);
      }
    }
  }
  return referrers;
}

function linesChanged(before: string, after: string): Replacement['lines'] {
  const now = after.split(/\r?\n/);
  return before.split(/\r?\n/).flatMap((was, at) => {
    const changed = now[at] ?? '';
    return was === changed ? [] : [{ line: at + 1, was, now: changed }];
  });
}

function rewritesFor(
  projectPath: string,
  moves: ReadonlyMap<string, string>,
): { found: Replacement[]; notUtf8: string[] } {
  const texts = projectTexts(projectPath);
  const plan = planMove(
    {
      projectPath,
      texts,
      scripts: scriptsOf(texts),
      moves,
      named: [],
      exists: () => false,
    },
    { edits: [], mentions: [] },
  );
  const found: Replacement[] = [];
  const notUtf8: string[] = [];
  for (const rewrite of rewritesOf(plan, texts, null)) {
    if (!readFileSync(rewrite.absolute).equals(Buffer.from(rewrite.before, 'utf8'))) {
      notUtf8.push(rewrite.path);
      continue;
    }
    const lines = linesChanged(rewrite.before, rewrite.after);
    const { path, absolute, before, after } = rewrite;
    found.push({ path, absolute, before, after, lines, count: lines.length });
  }
  return { found, notUtf8 };
}

async function repair(server: GodotServer, args: OperationParams, read: Read): Promise<ToolResponse> {
  const { projectPath, graph } = read;
  const { repairs, unrepaired } = provenRepairs(graph);
  const moves = new Map(repairs.map((one) => [one.from, one.to]));
  const { found, notUtf8 } = moves.size === 0 ? { found: [], notUtf8: [] } : rewritesFor(projectPath, moves);
  const rewritten = new Set(found.map((one) => one.path));
  const inBinary = moves.size === 0 ? [] : binaryMentions(projectPath, moves).map((one) => one.file);
  const report = {
    repairs: repairs.map((one) => {
      const notRewritten = one.referencedBy.filter((file) => !rewritten.has(file));
      return { ...one, ...(notRewritten.length > 0 ? { notRewritten } : {}) };
    }),
    unrepaired,
    ...reportOf(found, notUtf8),
    ...(inBinary.length > 0 ? { savedInBinary: inBinary } : {}),
  };
  if (readBoolean(args, 'write') !== true) {
    return server.jsonTextResponse({
      preview: true,
      ...report,
      note:
        found.length === 0
          ? 'Nothing was written, and there is nothing to write.'
          : 'Nothing was written. write: true makes these replacements.',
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
    'The repairs were written. ok is false for what came after.',
  );
}

function reachedFrom(graph: Graph, starts: readonly string[]): Set<string> {
  const reached = new Set(starts);
  for (const file of reached) {
    for (const target of graph.edges.get(file) ?? []) {
      reached.add(target);
    }
  }
  return reached;
}

function builtPaths(texts: readonly ProjectText[], files: readonly string[]): [string, string][] {
  const folders = new Set(files.flatMap((file) => file.slice(0, file.lastIndexOf('/'))));
  const built: [string, string][] = [];
  for (const text of texts.filter((one) => one.path.endsWith('.gd'))) {
    for (const match of text.text.matchAll(BUILT_PATH)) {
      const written = match[1] ?? '';
      const hole = HOLE.exec(written);
      const prefix = hole === null ? written.replace(/\/?$/, '/') : written.slice(0, hole.index);
      const open = hole !== null || written.endsWith('/') || folders.has(written);
      if (open && prefix !== 'res:///') {
        built.push([prefix, text.path]);
      }
    }
  }
  return built;
}

function unused(server: GodotServer, read: Read): ToolResponse {
  const { projectPath, graph } = read;
  const reached = reachedFrom(graph, graph.roots);
  const found = graph.candidates.filter((file) => !reached.has(file)).toSorted();
  const referrers = referrersIn(graph);
  const built = builtPaths(projectTexts(projectPath), graph.files);
  const listed = found.slice(0, SHOWN).map((file) => {
    const namedBy = referrers.get(file);
    const builder = built.find(([prefix]) => file.startsWith(prefix));
    return {
      file,
      ...(namedBy === undefined ? {} : { onlyNamedByUnused: namedBy }),
      ...(builder === undefined ? {} : { doubt: `${builder[1]} builds a path under ${builder[0]}` }),
    };
  });
  return server.jsonTextResponse({
    unused: listed,
    total: found.length,
    truncated: found.length > listed.length,
    checked: graph.candidates.length,
    ...(graph.missing.length === 0
      ? {}
      : {
          brokenReferences: graph.missing.length,
          brokenNote: 'A file a broken reference means looks unused: run op repair first.',
        }),
    note: 'These are candidates, not verdicts: nothing the project starts from names them, and a path built in code cannot be seen. C# scripts and addons are not judged.',
  });
}

function loopsIn(edges: Graph['edges']): string[][] {
  const order = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const loops: string[][] = [];
  const close = (file: string): void => {
    const members = stack.splice(stack.indexOf(file));
    for (const member of members) {
      onStack.delete(member);
    }
    if (members.length > 1) {
      loops.push(members.toSorted());
    }
  };
  const visit = (file: string): number => {
    const own = order.size;
    order.set(file, own);
    stack.push(file);
    onStack.add(file);
    let low = own;
    for (const target of edges.get(file) ?? []) {
      const seen = order.get(target);
      if (seen === undefined && edges.has(target)) {
        low = Math.min(low, visit(target));
      } else if (seen !== undefined && onStack.has(target)) {
        low = Math.min(low, seen);
      }
    }
    if (low === own) {
      close(file);
    }
    return low;
  };
  for (const file of edges.keys()) {
    if (!order.has(file)) {
      visit(file);
    }
  }
  return loops.toSorted((a, b) => (a[0] ?? '').localeCompare(b[0] ?? ''));
}

function connectionsInCode(projectPath: string, graph: Graph): Record<string, string>[] {
  const found: Record<string, string>[] = [];
  for (const [script] of graph.edges) {
    if (!script.endsWith('.gd') || script.startsWith('res://addons/')) {
      continue;
    }
    const text = readFileSync(join(projectPath, script.slice('res://'.length)), 'utf8');
    for (const match of text.matchAll(/^[^#\n]*?\b([A-Z]\w*)\.(\w+)\.connect\(/gm)) {
      const of = graph.globals.get(match[1] ?? '');
      if (of !== undefined) {
        found.push({ script, signal: match[2] ?? '', of });
      }
    }
  }
  return found;
}

function map(server: GodotServer, args: OperationParams, read: Read): ToolResponse {
  const { projectPath, graph } = read;
  const about = readString(args, 'resourcePath');
  if (about !== undefined && !graph.files.includes(about)) {
    return server.createErrorResponse(`${about} is not a file of this project.`, [
      'Give its res:// path, or leave resourcePath out for the whole project',
    ]);
  }
  const touches = (...paths: unknown[]): boolean => about === undefined || paths.includes(about);
  const uses = [...graph.edges]
    .filter(([file]) => file.endsWith('.gd') && !file.startsWith('res://addons/'))
    .flatMap(([script, targets]) => {
      const named = [...new Set(targets)].filter((one) => one !== script && /\.(gd|tscn)$/.test(one));
      return named.length > 0 && touches(script, ...named) ? [{ script, uses: named.toSorted() }] : [];
    });
  const signals = graph.connections
    .filter((one) => touches(one['scene'], one['from'], one['to']))
    .map((one) => Object.fromEntries(Object.entries(one).filter(([, value]) => value !== '')));
  const inCode = connectionsInCode(projectPath, graph).filter((one) => touches(one['script'], one['of']));
  const loops = loopsIn(graph.edges).filter((members) => about === undefined || members.includes(about));
  const all = [uses, signals, inCode, loops];
  return server.jsonTextResponse({
    uses: uses.slice(0, SHOWN),
    signals: signals.slice(0, SHOWN),
    signalsInCode: inCode.slice(0, SHOWN),
    loops: loops.slice(0, SHOWN),
    truncated: all.some((list) => list.length > SHOWN),
    note: 'signals are the connections scenes save. signalsInCode are connect calls on an autoload or a class name. A connect on any other object is not followed.',
  });
}

export async function handleProjectReport(
  server: GodotServer,
  op: 'repair' | 'unused' | 'map',
  args: OperationParams,
): Promise<ToolResponse> {
  const read = await readGraph(server, args);
  if (!('graph' in read)) {
    return read;
  }
  if (op === 'repair') {
    return await repair(server, args, read);
  }
  return op === 'unused' ? unused(server, read) : map(server, args, read);
}
