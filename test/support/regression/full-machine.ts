import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  EngineSlots,
  PROJECTS_FOLDER,
  SLOT_COUNT_VARIABLE,
  SLOTLESS_FOLDER,
  SLOTS_VARIABLE,
} from '../../../src/engine-slots.js';
import { spawnHidden } from '../../../src/spawn.js';
import { asArray, get } from '../json.js';
import { ServerProcess } from '../server.js';
import { SLOT_VARIABLES } from '../slots.js';
import { sweep } from '../sweep.js';
import { lockIsHeld, memoryEngine, memoryProject } from './stand-in-engines.js';

export interface FullMachine {
  readonly directory: string;
  readonly root: string;
  readonly project: string;
  readonly holder: EngineSlots;
  readonly program: (body: string, env?: Record<string, string>) => ReturnType<typeof spawnHidden>;
}

export async function onAFullMachine(body: (machine: FullMachine) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-full-machine-'));
  const directory = join(root, 'slots');
  mkdirSync(directory);
  const project = join(root, 'project');
  mkdirSync(project);
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  const holder = new EngineSlots(directory, 1);
  const children: ReturnType<typeof spawnHidden>[] = [];
  try {
    assert.equal(holder.takeFree(), join(directory, '0.held'), 'the one slot is held');
    const program = (source: string, extra: Record<string, string> = {}): ReturnType<typeof spawnHidden> => {
      const script = join(root, `program-${String(children.length)}.ts`);
      const module = (name: string): string => JSON.stringify(pathToFileURL(resolve('src', name)).href);
      writeFileSync(
        script,
        [
          `import * as run from ${module('engine-run.ts')};`,
          `import * as slots from ${module('engine-slots.ts')};`,
          `import * as headless from ${module('headless.ts')};`,
          "slots.sayWaitsTo((line) => { console.log('said ' + line); });",
          `const engine = ${JSON.stringify(memoryEngine())};`,
          `const project = ${JSON.stringify(project)};`,
          `const directory = ${JSON.stringify(directory)};`,
          source,
        ].join('\n'),
      );
      const env: Record<string, string | undefined> = { ...process.env };
      for (const name of SLOT_VARIABLES) {
        delete env[name];
      }
      const child = spawnHidden(process.execPath, [script], {
        env: { ...env, [SLOTS_VARIABLE]: directory, [SLOT_COUNT_VARIABLE]: '1', GDH_STAY_MS: '0', ...extra },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(child);
      return child;
    };
    await body({ directory, root, project, holder, program });
  } finally {
    for (const child of children) {
      child.kill();
    }
    holder.releaseAll();
    rmSync(root, { recursive: true, force: true });
  }
}

export interface EngineSpan {
  readonly kind: string;
  readonly held: string;
  readonly start: number;
  readonly end: number;
}

export function engineSpans(log: string): EngineSpan[] {
  if (!existsSync(log)) {
    return [];
  }
  const begun = new Map<string, { kind: string; held: string; start: number }>();
  const spans: EngineSpan[] = [];
  for (const line of readFileSync(log, 'utf8').split('\n')) {
    const [what, pid, at, kind, ...held] = line.trim().split(' ');
    if (what === 'start' && pid !== undefined && kind !== undefined) {
      begun.set(pid, { kind, held: held.join(' '), start: Number(at) });
    } else if (what === 'end' && pid !== undefined) {
      const began = begun.get(pid);
      if (began !== undefined) {
        spans.push({ ...began, end: Number(at) });
        begun.delete(pid);
      }
    }
  }
  spans.push(...[...begun.values()].map((began) => ({ ...began, end: Number.POSITIVE_INFINITY })));
  return spans.toSorted((one, other) => one.start - other.start);
}

export function projectLocksIn(directory: string): string[] {
  const folder = join(directory, PROJECTS_FOLDER);
  return existsSync(folder)
    ? readdirSync(folder).filter((name) => name.endsWith('.held') && lockIsHeld(join(folder, name)))
    : [];
}

interface FullServers {
  readonly directory: string;
  readonly log: string;
  readonly projects: readonly string[];
  readonly holder: EngineSlots;
  readonly servers: readonly ServerProcess[];
  readonly call: (server: ServerProcess, name: string, args: Record<string, unknown>) => Promise<unknown>;
}

export async function withServersOnAFullMachine(
  count: number,
  stayMs: number,
  body: (machine: FullServers) => Promise<void>,
  extra: Record<string, string> = {},
): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-full-servers-'));
  const directory = join(root, 'slots');
  mkdirSync(join(directory, SLOTLESS_FOLDER), { recursive: true });
  writeFileSync(join(directory, SLOTLESS_FOLDER, 'count'), '2');
  const log = join(root, 'engines.log');
  const projects = [memoryProject(), memoryProject()];
  const holder = new EngineSlots(directory, 1);
  const cleared = Object.fromEntries(SLOT_VARIABLES.map((name) => [name, '']));
  const servers: ServerProcess[] = [];
  try {
    assert.equal(holder.takeFree(), join(directory, '0.held'), 'the one slot is held');
    for (let made = 0; made < count; made += 1) {
      const server = new ServerProcess({
        env: {
          ...cleared,
          GODOT_PATH: memoryEngine(),
          [SLOTS_VARIABLE]: directory,
          [SLOT_COUNT_VARIABLE]: '1',
          GDH_STAY_MS: String(stayMs),
          GDH_ENGINE_LOG: log,
          ...extra,
        },
      });
      servers.push(server);
      await server.initialize('regression-test');
    }
    await body({
      directory,
      log,
      projects,
      holder,
      servers,
      call: async (server, name, args) => {
        const response = await server.request('tools/call', { name, arguments: args }, 120_000);
        const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        const json = blocks.find((block) => block.trimStart().startsWith('{'));
        return json === undefined ? blocks.join('\n') : (JSON.parse(json) as unknown);
      },
    });
  } finally {
    for (const server of servers) {
      await server.stop();
    }
    holder.releaseAll();
    sweep(...projects, root);
  }
}
