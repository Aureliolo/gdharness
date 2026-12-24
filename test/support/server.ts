import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { acceptsConnections } from '../../src/port-probe.js';
import { type ChildProcess, spawnHidden } from '../../src/spawn.js';
import { isRecord, type JsonRpcMessage, parseJsonLines } from './json-rpc.js';
import { slotsSaid } from './slots.js';
import { fixtureNow, sweep } from './sweep.js';

function runtimeDirForTest(): string {
  const directory = mkdtempSync(join(tmpdir(), 'gdharness-test-runtime-'));
  runtimeDirsMade.push({ directory, during: fixtureNow() });
  return directory;
}

const runtimeDirsMade: { directory: string; during: string | null }[] = [];
let serversStarted: { server: ServerProcess; during: string | null }[] = [];

function started(server: ServerProcess): void {
  serversStarted = serversStarted.filter((entry) => !entry.server.exited);
  serversStarted.push({ server, during: fixtureNow() });
}

export function unansweredBy(fixture: string): string {
  return serversStarted
    .filter((entry) => entry.during === fixture)
    .flatMap(({ server }) => server.unanswered)
    .map((line) => `\nwaiting on ${line}`)
    .join('');
}

export async function stopServersOf(fixture: string): Promise<string[]> {
  const found = new Set<string>();
  const ended = serversStarted.filter((entry) => entry.during === fixture).map(({ server }) => server);
  await Promise.all(
    ended.map(async (server) => {
      await server.end();
    }),
  );
  for (const { directory, during } of runtimeDirsMade) {
    if (during !== fixture) {
      continue;
    }
    found.add(directory);
    for (const projectPath of projectsNamedIn(directory)) {
      found.add(projectPath);
    }
  }
  for (const server of ended) {
    sweep(server.runtimeDir);
  }
  return [...found];
}

function projectsNamedIn(directory: string): string[] {
  let notes: string[];
  try {
    notes = readdirSync(join(directory, 'runs')).filter((entry) => entry.endsWith('.json'));
  } catch {
    return [];
  }
  const projects: string[] = [];
  for (const note of notes) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(directory, 'runs', note), 'utf8'));
      const projectPath =
        typeof parsed === 'object' && parsed !== null && 'projectPath' in parsed ? parsed.projectPath : null;
      if (typeof projectPath === 'string') {
        projects.push(projectPath);
      }
    } catch {
      // Half-written note.
    }
  }
  return projects;
}

const handedOut = new Set<number>();

export async function reservePort(offer: () => Promise<number> = unheldPort): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const port = await offer();
    if (!handedOut.has(port)) {
      handedOut.add(port);
      return port;
    }
  }
  throw new Error('could not reserve a port that was not already offered');
}

export async function listenOnAReservedPort(
  listener: Server,
  host = '127.0.0.1',
  offer: () => Promise<number> = unheldPort,
): Promise<number> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const port = await reservePort(offer);
    const up = await new Promise<Error | null>((ready) => {
      const failed = (error: Error): void => {
        ready(error);
      };
      listener.once('error', failed);
      listener.listen(port, host, () => {
        listener.off('error', failed);
        ready(null);
      });
    });
    if (up === null) {
      return port;
    }
    if ((up as NodeJS.ErrnoException).code !== 'EADDRINUSE') {
      throw up;
    }
  }
  throw new Error('no reserved port could be listened on');
}

export const PORT_BAND = { first: 10_000, last: 29_999, block: 100 } as const;

const BLOCKS = (PORT_BAND.last - PORT_BAND.first + 1) / PORT_BAND.block;

const blockListeners: Server[] = [];

async function holdBlock(first: number): Promise<boolean> {
  const listener = createServer((socket) => {
    socket.on('error', () => undefined);
    socket.destroy();
  });
  listener.unref();
  listener.on('error', () => undefined);
  try {
    await once(listener.listen(first, '127.0.0.1'), 'listening');
  } catch {
    return false;
  }
  blockListeners.push(listener);
  return true;
}

const firstOfBlock = (port: number): number =>
  PORT_BAND.first + Math.floor((port - PORT_BAND.first) / PORT_BAND.block) * PORT_BAND.block;

const afterPort = (port: number): number => (port >= PORT_BAND.last ? PORT_BAND.first : port + 1);

export function bandWalk(
  start: number,
  hold: (first: number) => Promise<boolean> = holdBlock,
): () => Promise<number> {
  let next = start;
  const held = new Set<number>();
  let turn: Promise<unknown> = Promise.resolve();

  const holds = async (first: number): Promise<boolean> => {
    if (held.has(first)) {
      return true;
    }
    if (!(await hold(first))) {
      return false;
    }
    held.add(first);
    return true;
  };

  const take = async (): Promise<number> => {
    let refused = 0;
    for (;;) {
      const first = firstOfBlock(next);
      if (!(await holds(first))) {
        refused += 1;
        if (refused >= BLOCKS) {
          throw new Error(
            `none of the ${BLOCKS} blocks from ${PORT_BAND.first} to ${PORT_BAND.last} could be held on 127.0.0.1`,
          );
        }
        next = afterPort(first + PORT_BAND.block - 1);
        continue;
      }
      const port = next;
      next = afterPort(port);
      if (port !== first) {
        return port;
      }
    }
  };

  return () => {
    const result = turn.then(take);
    turn = result.catch(() => undefined);
    return result;
  };
}

const processWalk = bandWalk(randomInt(PORT_BAND.first, PORT_BAND.last + 1));

const DRAWS_LIMIT = 2000;
const UNANSWERED_LIMIT = 3;

async function bindOnce(port: number): Promise<NodeJS.ErrnoException | null> {
  const listener = createServer();
  listener.unref();
  try {
    await once(listener.listen(port, '127.0.0.1'), 'listening');
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  await new Promise<void>((settle) => {
    listener.close(() => {
      settle();
    });
  });
  return null;
}

export async function unheldPort(
  draw: () => number | Promise<number> = processWalk,
  bind: (port: number) => Promise<NodeJS.ErrnoException | null> = bindOnce,
  dial: (port: number) => Promise<boolean | null> = acceptsConnections,
): Promise<number> {
  let last = 'nothing was drawn';
  let unanswered = 0;
  for (let attempt = 0; attempt < DRAWS_LIMIT; attempt += 1) {
    const port = await draw();
    const failure = await bind(port);
    if (failure) {
      last = `${port}: ${failure.code ?? failure.message}`;
      continue;
    }
    const answer = await dial(port);
    if (answer === false) {
      return port;
    }
    if (answer === true) {
      last = `${port}: something answered`;
      continue;
    }
    unanswered += 1;
    last = `${port}: the dial was not answered`;
    if (unanswered >= UNANSWERED_LIMIT) {
      throw new Error(`port ${port} neither answered nor refused a dial, so none can be proved free`);
    }
  }
  throw new Error(
    `no port from ${PORT_BAND.first} to ${PORT_BAND.last} was proved free in ${DRAWS_LIMIT} draws, last ${last}`,
  );
}

const sparePorts: number[] = [];
const SPARE_PORTS = 24;

async function topUpSparePorts(offer: () => Promise<number> = unheldPort): Promise<void> {
  while (sparePorts.length < SPARE_PORTS) {
    sparePorts.push(await reservePort(offer));
  }
}

await topUpSparePorts();

let failedTopUp: string | undefined;

export function sparePort(offer: () => Promise<number> = unheldPort): number {
  const port = sparePorts.shift();
  if (port === undefined) {
    const kept = failedTopUp === undefined ? '' : `, or a top-up failed: ${failedTopUp}`;
    throw new Error(
      `no reserved port left for a test server; more were started at once than are kept${kept}`,
    );
  }
  void topUpSparePorts(offer).catch((error: unknown) => {
    failedTopUp = error instanceof Error ? error.message : String(error);
  });
  return port;
}

function reservedPortsFor(named: Record<string, string> | undefined): Record<string, string> {
  return named?.['GDHARNESS_BRIDGE_PORT'] === undefined ? { GDHARNESS_BRIDGE_PORT: String(sparePort()) } : {};
}

export interface ServerOptions {
  entry?: string;
  env?: Record<string, string>;
  args?: string[];
  cwd?: string;
}

const MODERN_REVISION = '2026-07-28';

const ENVELOPE = {
  'io.modelcontextprotocol/protocolVersion': MODERN_REVISION,
  'io.modelcontextprotocol/clientInfo': { name: 'gdharness-test', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

function enveloped(params: unknown): unknown {
  if (params === undefined) return { _meta: { ...ENVELOPE } };
  if (!isRecord(params) || Array.isArray(params)) return params;
  const meta = isRecord(params['_meta']) ? params['_meta'] : {};
  return { ...params, _meta: { ...ENVELOPE, ...meta } };
}

function calledAs(method: string, params: unknown): string {
  if (!isRecord(params)) return method;
  const args = isRecord(params['arguments']) ? params['arguments'] : {};
  return [method, params['name'], args['op']].filter((part) => typeof part === 'string').join(' ');
}

function describeExit(code: number | null, signal: NodeJS.Signals | null): string {
  if (signal !== null) return `killed by signal ${signal}`;
  return `exit code ${code === null ? 'unknown' : String(code)}`;
}

export function serverIdentity(opening: JsonRpcMessage): Record<string, unknown> {
  const meta = isRecord(opening.result) ? opening.result['_meta'] : undefined;
  const found = isRecord(meta) ? meta['io.modelcontextprotocol/serverInfo'] : undefined;
  return isRecord(found) ? found : {};
}

let buildChecked = false;
function refuseAStaleBuild(entry: string): void {
  if (buildChecked || !entry.startsWith('build/')) {
    return;
  }
  buildChecked = true;
  const built = statSync(entry, { throwIfNoEntry: false })?.mtimeMs;
  assert.ok(built !== undefined, `${entry} is not there: run bun run build`);
  let newest = 0;
  let newestPath = '';
  for (const file of readdirSync('src', { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts')) {
      continue;
    }
    const when = statSync(join('src', file), { throwIfNoEntry: false })?.mtimeMs ?? 0;
    if (when > newest) {
      newest = when;
      newestPath = file;
    }
  }
  assert.ok(
    built >= newest,
    `${entry} was built before src/${newestPath} was last changed, so this suite would be testing the previous behaviour: run bun run build`,
  );
}

export function testServerEnvironment(named: Record<string, string> | undefined): {
  env: Record<string, string>;
  runtimeDir: string | null;
} {
  const runtimeDir = named?.['GDHARNESS_RUNTIME_DIR'] === undefined ? runtimeDirForTest() : null;
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  return {
    env: {
      ...inherited,
      ...(runtimeDir === null ? {} : { GDHARNESS_RUNTIME_DIR: runtimeDir }),
      GDHARNESS_NO_UPDATE_CHECK: '1',
      ...reservedPortsFor(named),
      ...named,
    },
    runtimeDir,
  };
}

export class ServerProcess {
  readonly child: ChildProcess;
  stdout = '';
  stderr = '';
  readonly notifications: JsonRpcMessage[] = [];
  private nextId = 1;
  private readonly waiting = new Map<number | string, (message: JsonRpcMessage) => void>();
  private readonly abandoned = new Set<(reason: Error) => void>();
  private readonly asked = new Map<number, { what: string; at: number }>();
  private buffered = '';

  readonly runtimeDir: string | null;

  constructor(options: ServerOptions = {}) {
    const entry = options.entry ?? 'build/cli.js';
    refuseAStaleBuild(entry);
    const { env, runtimeDir } = testServerEnvironment(options.env);
    this.runtimeDir = runtimeDir;
    started(this);
    this.child = spawnHidden(process.execPath, [resolvePath(entry), ...(options.args ?? [])], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    });
    this.child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      this.stdout += text;
      this.buffered += text;
      const lines = this.buffered.split('\n');
      this.buffered = lines.pop() ?? '';
      for (const message of parseJsonLines(lines.join('\n'))) {
        if (message.id === undefined || message.id === null) {
          this.notifications.push(message);
          continue;
        }
        const resolve = this.waiting.get(message.id);
        if (resolve) {
          this.waiting.delete(message.id);
          resolve(message);
        }
      }
    });
    this.child.stderr?.on('data', (chunk: Buffer) => {
      this.stderr += chunk.toString();
    });
    this.child.once('exit', (code, signal) => {
      for (const reject of this.abandoned) {
        reject(new Error(`Server exited before answering, ${describeExit(code, signal)}.\n${this.stderr}`));
      }
      this.abandoned.clear();
      this.waiting.clear();
      this.asked.clear();
    });
  }

  get exited(): boolean {
    return this.child.exitCode !== null || this.child.signalCode !== null;
  }

  notify(method: string, params?: unknown): void {
    this.write({ jsonrpc: '2.0', method, params: enveloped(params) });
  }

  get unanswered(): string[] {
    return [...this.asked].map(
      ([id, { what, at }]) => `${what} (id ${id}), sent ${((Date.now() - at) / 1000).toFixed(1)}s ago`,
    );
  }

  get nextRequestId(): number {
    return this.nextId;
  }

  async request(method: string, params: unknown = {}, timeoutMs = 30_000): Promise<JsonRpcMessage> {
    const id = this.nextId;
    this.nextId += 1;
    if (this.exited) {
      throw new Error(
        `Server already exited, ${describeExit(this.child.exitCode, this.child.signalCode)}, so it cannot send ${method}.\n${this.stderr}`,
      );
    }
    const response = new Promise<JsonRpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        settle();
        reject(
          new Error(
            `No response to ${method} (id ${id}) within ${timeoutMs} ms.\n${slotsSaid()}\n${this.stderr}`,
          ),
        );
      }, timeoutMs);
      timer.unref();
      const settle = (): void => {
        clearTimeout(timer);
        this.waiting.delete(id);
        this.abandoned.delete(reject);
        this.asked.delete(id);
      };
      this.abandoned.add(reject);
      this.waiting.set(id, (message) => {
        settle();
        resolve(message);
      });
      this.asked.set(id, { what: calledAs(method, params), at: Date.now() });
    });
    this.write({ jsonrpc: '2.0', id, method, params: enveloped(params) });
    return await response;
  }

  async initialize(clientName = 'gdharness-test'): Promise<JsonRpcMessage> {
    return await this.request('server/discover', {
      _meta: { 'io.modelcontextprotocol/clientInfo': { name: clientName, version: '1.0.0' } },
    });
  }

  async stop(): Promise<void> {
    try {
      await this.end();
    } finally {
      sweep(this.runtimeDir);
    }
  }

  async end(): Promise<void> {
    if (this.exited) return;
    const gone = new Promise<void>((done) => {
      this.child.once('exit', () => {
        done();
      });
    });
    this.child.stdin?.end();
    this.child.kill('SIGTERM');
    await Promise.race([gone, delay(250)]);
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL');
  }

  private write(payload: unknown): void {
    this.child.stdin?.write(`${JSON.stringify(payload)}\n`);
  }
}
