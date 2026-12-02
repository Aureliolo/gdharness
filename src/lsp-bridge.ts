/**
 * `gdharness lsp`: a stdio client's bytes to the project's GDScript language server and back, with
 * nothing parsed. It never starts an editor, since one started here would take the port from the
 * one on the desk. It first asks whether the port serves this project, since Godot binds one server
 * a machine.
 */
import { readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { alive } from './alive.js';
import { EngineUsageError, errorMessage } from './errors.js';
import { DEFAULT_LSP_PORT, GodotLSPClient } from './lsp_client.js';
import { commandProjectRefusal } from './paths.js';
import { portFromEnvOrNull, portIn } from './ports.js';
import { oneShotOptionOf, startTimesOf } from './process-children.js';
import { isRecord } from './records.js';

/** Kept in step with `EDITORS_RECORDED_PROTOCOL` in the editor addon's bridge_client.gd. */
const EDITOR_RECORD_PROTOCOL = 1;

export const LSP_WAIT_SECONDS = 20;

const HOST = '127.0.0.1';
const LOOK_AGAIN_MS = 500;

interface EditorRecord {
  readonly file: string;
  readonly pid: number;
  readonly lspPort: number;
  readonly writtenAtMs: number;
}

/**
 * Every editor's port record for the project, newest first, from
 * `.godot/gdharness-editors/<pid>.json`. A file not in the written shape is passed over.
 */
export function editorRecordsIn(projectPath: string): EditorRecord[] {
  const directory = join(projectPath, '.godot', 'gdharness-editors');
  let names: string[];
  try {
    names = readdirSync(directory).filter((name) => /^\d+\.json$/.test(name));
  } catch {
    return [];
  }
  const records: EditorRecord[] = [];
  for (const name of names) {
    const file = join(directory, name);
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      const said: Record<string, unknown> = isRecord(parsed) ? parsed : {};
      const { protocol, pid, lsp_port: lspPort, written_at_ms: writtenAtMs } = said;
      if (
        protocol === EDITOR_RECORD_PROTOCOL &&
        typeof pid === 'number' &&
        typeof lspPort === 'number' &&
        lspPort > 0 &&
        typeof writtenAtMs === 'number'
      ) {
        records.push({ file, pid, lspPort, writtenAtMs });
      }
    } catch {
      // Half written, or something else's: the next look reads it again.
    }
  }
  return records.toSorted((a, b) => b.writtenAtMs - a.writtenAtMs);
}

/**
 * The records written by an editor still running. A pid is reused, so its process must have started
 * before the record, give or take the second some platforms round to. A single-job process
 * (`--import`, export) writes a record and is nobody's editor.
 */
export function liveEditorRecords(
  records: readonly EditorRecord[],
  startedAt: ReadonlyMap<number, number>,
  oneShotOf: ReadonlyMap<number, string | null | undefined>,
): EditorRecord[] {
  return records.filter((record) => heldByItsWriter(record, startedAt) && oneShotOf.get(record.pid) === null);
}

function heldByItsWriter(record: EditorRecord, startedAt: ReadonlyMap<number, number>): boolean {
  const began = startedAt.get(record.pid);
  return began !== undefined && began <= record.writtenAtMs + 1000;
}

/**
 * Deletes each record whose writer has gone and answers how many: crash leftovers, since editors
 * remove their own. A pid missing from [param startedAt] is not taken as gone.
 */
export function removeLeftRecords(
  records: readonly EditorRecord[],
  startedAt: ReadonlyMap<number, number>,
  held: (pid: number) => boolean = alive,
): number {
  let removed = 0;
  const left = records.filter((one) => {
    const began = startedAt.get(one.pid);
    return began === undefined ? !held(one.pid) : began > one.writtenAtMs + 1000;
  });
  for (const record of left) {
    try {
      unlinkSync(record.file);
      removed += 1;
    } catch {
      // Removed by another reader first, or not ours to remove: either way it is not read again.
    }
  }
  return removed;
}

interface LspPortChoice {
  readonly port: number;
  readonly from: string;
}

/**
 * The ports to try, in order: a port named by [param named] or GDHARNESS_LSP_PORT in [param
 * variable] alone, since a named port is the only one meant. Otherwise each live editor's, newest
 * first, then Godot's default.
 */
export function lspPortChoices(
  named: number | undefined,
  variable: number | null,
  editors: readonly EditorRecord[],
): LspPortChoice[] {
  if (named !== undefined) {
    return [{ port: named, from: '--port' }];
  }
  if (variable !== null) {
    return [{ port: variable, from: 'GDHARNESS_LSP_PORT' }];
  }
  const choices = editors.map((editor) => ({
    port: editor.lspPort,
    from: `the editor with pid ${editor.pid}`,
  }));
  if (!choices.some((choice) => choice.port === DEFAULT_LSP_PORT)) {
    choices.push({ port: DEFAULT_LSP_PORT, from: "Godot's default" });
  }
  return choices;
}

type Probe = { serves: true } | { serves: false; why: string };

async function probe(port: number, projectPath: string): Promise<Probe> {
  const client = new GodotLSPClient(port, HOST, {
    requestMs: 10_000,
    referencesMs: 10_000,
    initializeMs: 10_000,
    listenMs: 0,
  });
  try {
    await client.connect();
    await client.initialize(projectPath);
    return { serves: true };
  } catch (error) {
    return { serves: false, why: errorMessage(error) };
  } finally {
    await client.disconnect().catch(() => undefined);
  }
}

interface LspOptions {
  readonly projectPath: string;
  readonly port: number | undefined;
  readonly waitSeconds: number;
}

function secondsIn(raw: string): number | null {
  return /^\d+(?:\.\d+)?$/u.test(raw) ? Number(raw) : null;
}

export function lspOptionsOf(args: readonly string[], cwd: string): LspOptions {
  let named: string | undefined;
  let port: number | undefined;
  let waitSeconds = LSP_WAIT_SECONDS;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] ?? '';
    if (arg === '--port' || arg === '--wait') {
      const value = flagNumberOf(arg, args[at + 1]);
      if (arg === '--port') {
        port = value;
      } else {
        waitSeconds = value;
      }
      at += 1;
    } else if (arg.startsWith('--')) {
      throw new EngineUsageError(`Unknown option ${arg}. gdharness lsp takes --port N and --wait S.`);
    } else {
      named = onlyProject(named, arg);
    }
  }
  const projectPath = resolve(cwd, named ?? '.');
  const refused = commandProjectRefusal(projectPath);
  if (refused !== null) {
    throw new EngineUsageError(refused);
  }
  return { projectPath, port, waitSeconds };
}

function flagNumberOf(flag: string, given: string | undefined): number {
  const value = given === undefined ? null : flag === '--port' ? portIn(given) : secondsIn(given);
  if (given === undefined || value === null) {
    throw new EngineUsageError(
      `${flag} takes ${flag === '--port' ? 'a port, 1 to 65535' : 'a number of seconds'}, not ${given ?? 'nothing'}.`,
    );
  }
  return value;
}

function onlyProject(named: string | undefined, arg: string): string {
  if (named !== undefined) {
    throw new EngineUsageError(`gdharness lsp takes one project, and was given ${named} and ${arg}.`);
  }
  return arg;
}

/** A line on standard error, the only place anything but LSP traffic may go. */
function note(message: string): void {
  process.stderr.write(`gdharness lsp: ${message}\n`);
}

/**
 * Finds the language server of the project's editor, waiting up to the option's seconds, then pipes
 * stdin to it and it to stdout until either side ends. Answers 0 when the client or editor ended
 * the session, 1 when no editor served in time.
 */
export async function runLspBridge(options: LspOptions): Promise<number> {
  const fromVariable = portFromEnvOrNull('GDHARNESS_LSP_PORT');
  const deadline = Date.now() + options.waitSeconds * 1000;
  const said = new Set<string>();
  const sayOnce = (message: string): void => {
    if (!said.has(message)) {
      said.add(message);
      note(message);
    }
  };
  let last: string[] = [];
  for (;;) {
    const records = editorRecordsIn(options.projectPath);
    const pids = records.map((record) => record.pid);
    const startedAt = await startTimesOf(pids);
    removeLeftRecords(records, startedAt);
    const oneShotOf = new Map<number, string | null | undefined>();
    for (const pid of pids.filter((one) => startedAt.has(one))) {
      oneShotOf.set(pid, await oneShotOptionOf(pid));
    }
    const choices = lspPortChoices(
      options.port,
      fromVariable,
      liveEditorRecords(records, startedAt, oneShotOf),
    );
    last = [];
    for (const choice of choices) {
      const found = await probe(choice.port, options.projectPath);
      if (found.serves) {
        return await pipe(choice.port);
      }
      last.push(`port ${choice.port} (${choice.from}): ${found.why}`);
    }
    if (Date.now() >= deadline) {
      break;
    }
    sayOnce(`no language server of ${options.projectPath} yet, waiting for its editor`);
    await new Promise((settle) => {
      setTimeout(settle, LOOK_AGAIN_MS);
    });
  }
  note(
    [
      `no language server of ${options.projectPath} answered in ${options.waitSeconds} s.`,
      ...last.map((line) => `  ${line}`),
      '  Open the project in the Godot editor, which serves it. This does not start one, since a second',
      '  editor would take the port from yours. An editor serving another project holds the port when',
      '  two are open: start this one through gdharness, which moves it to a free port.',
    ].join('\n'),
  );
  return 1;
}

async function pipe(port: number): Promise<number> {
  const socket: Socket = connect({ host: HOST, port });
  socket.setNoDelay(true);
  return await new Promise<number>((exitWith) => {
    socket.once('connect', () => {
      process.stdin.pipe(socket);
      socket.pipe(process.stdout);
    });
    process.stdin.once('end', () => socket.end());
    socket.once('error', (error) => {
      note(`the connection to port ${port} failed: ${error.message}`);
      exitWith(1);
    });
    socket.once('close', () => {
      exitWith(0);
    });
  });
}
