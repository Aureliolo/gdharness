#!/usr/bin/env node

import { appendFileSync, closeSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { exitOf } from './alive.js';
import { copiedInto } from './copied-into.js';
import { csharpExceptionsInto } from './csharp-exception.js';
import { ensureHelperCompiled, spawnOnDesktop } from './desktop.js';
import { HelperRefused } from './desktop-process.js';
import { takenOverSlot } from './engine-slots.js';
import { letWindowsReportCrashes } from './error-mode.js';
import { GameDebugger } from './game-debugger.js';
import { raisedMark } from './game-log.js';
import { helperExit, helperFailure, helperStep } from './helper-files.js';
import { endedOnce, type KeeperListening, listenForTheServer } from './keeper-channel.js';
import { endWhenOrphaned } from './orphaned-run.js';
import type { OsLock } from './os-lock.js';
import {
  KEEPER_SCRIPT,
  readLaunched,
  receivedSpec,
  type SentSpec,
  sendSpec,
  withChanges,
} from './outside.js';
import { returnPipelineCache } from './pipeline-cache.js';
import { ProfileObserver, profileFrameFunctions, withEngineArguments } from './profile-capture.js';
import { profileFileWriter, writeProfileFile } from './profile-files.js';
import {
  amendRunRecord,
  type RestartedFrom,
  type RunRecord,
  recordRunEnded,
  writeRunRecord,
} from './run-record.js';
import { discard, scratchDirectory } from './scratch.js';
import { shippedRuntimeObserver } from './shipped-runtime.js';
import { type ChildProcess, spawnHidden, spawnShown } from './spawn.js';
import { type ExitWatch, followSuccessor, watchExit } from './successor.js';
import { holdChildExit, holdExit, prepareWholeExits, type WholeExit } from './whole-exit.js';

interface StartedGame {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly whole: WholeExit;
  readonly copied?: Promise<void> | undefined;
}

// Godot looks for a GDExtension library in the working folder first, so an export started elsewhere
// loads that folder's libraries.
function gameDirectory(spec: SentSpec): string {
  return spec.run?.debugged === false ? dirname(spec.command) : process.cwd();
}

async function startDirectly(
  spec: SentSpec,
  output: number | 'ignore',
  hidden: boolean,
  detached = true,
  errors: number | 'ignore' = output,
  directory: string = gameDirectory(spec),
): Promise<StartedGame | { error: string }> {
  return await new Promise((resolve) => {
    const child = (hidden ? spawnHidden : spawnShown)(spec.command, spec.args, {
      stdio: ['ignore', output, errors],
      detached,
      env: withChanges(process.env, spec.envChanges),
      cwd: directory,
    });
    const whole = holdExit(child.pid);
    child.once('error', (error: Error) => {
      resolve({ error: error.message });
    });
    child.once('spawn', () => {
      resolve(
        child.pid === undefined
          ? { error: 'the operating system gave it no pid' }
          : { child, pid: child.pid, whole },
      );
    });
  });
}

async function startThroughHelper(
  spec: SentSpec,
  output: number | 'ignore',
  stopFile: string,
  exitFile: string,
): Promise<StartedGame | { error: string }> {
  try {
    return await startedThroughHelper(spec, output, stopFile, exitFile);
  } catch (error) {
    if (error instanceof HelperRefused) {
      return { error: error.message };
    }
    throw error;
  }
}

function spawnedOrEnded(child: ChildProcess): Promise<string | null> {
  return new Promise((resolve) => {
    child.once('error', (error: Error) => {
      resolve(error.message);
    });
    child.once('spawn', () => {
      resolve(child.pid === undefined ? 'the operating system gave it no pid' : null);
    });
    child.once('exit', () => {
      resolve(null);
    });
  });
}

async function startedThroughHelper(
  spec: SentSpec,
  output: number | 'ignore',
  stopFile: string,
  exitFile: string,
): Promise<StartedGame | { error: string }> {
  const piped = output !== 'ignore';
  let copying = false;
  const scratch = scratchDirectory('desktop');
  const where =
    spec.desktop !== undefined
      ? `on the ${spec.desktop} desktop`
      : spec.noActivate === true
        ? 'without activation'
        : 'through the desktop helper';
  try {
    const compiled = await ensureHelperCompiled();
    if (compiled !== null) {
      return { error: `it could not be started ${where}: ${compiled}` };
    }
    // Run in the temporary directory: Windows PowerShell saves its module cache relative to where
    // it runs when the profile does not resolve, and the server's directory is usually a project.
    const onDesktop = spawnOnDesktop(
      {
        ...(spec.desktop === undefined ? {} : { desktop: spec.desktop }),
        ...(spec.noActivate === undefined ? {} : { noActivate: spec.noActivate }),
        directory: gameDirectory(spec),
        scratch,
        stop: stopFile,
        exit: exitFile,
      },
      spec.command,
      spec.args,
      {
        stdio: ['ignore', piped ? 'pipe' : 'ignore', piped ? 'pipe' : 'ignore'],
        env: withChanges(process.env, spec.envChanges),
        cwd: tmpdir(),
      },
    );
    const { child } = onDesktop;
    const whole = holdChildExit(child);
    const spawned = await spawnedOrEnded(child);
    if (spawned !== null) {
      return { error: spawned };
    }
    const copied = output === 'ignore' ? undefined : copiedIntoFile(output, child);
    copying = copied !== undefined;
    const named = await pidFromTheHelper(onDesktop, where);
    return 'error' in named ? named : { child, pid: named.pid, whole, copied };
  } finally {
    if (piped && !copying) {
      closeSync(output);
    }
    discard(scratch);
  }
}

async function pidFromTheHelper(
  onDesktop: ReturnType<typeof spawnOnDesktop>,
  where: string,
): Promise<{ pid: number } | { error: string }> {
  const { child } = onDesktop;
  for (let waited = 0; waited < DESKTOP_START_MS; waited += 50) {
    const pid = onDesktop.pid();
    if (pid !== undefined) {
      return { pid };
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      const why = helperFailure(onDesktop.files.error) ?? 'it exited saying nothing';
      return { error: `it could not be started ${where}: ${why}` };
    }
    await delay(50);
  }
  child.kill();
  return {
    error: `it was not started ${where} within ${DESKTOP_START_MS} ms, and ${helperStep(onDesktop.files.step)}`,
  };
}

function isStream(stream: Readable | null): stream is Readable {
  return stream !== null;
}

function copiedIntoFile(output: number, child: ChildProcess): Promise<void> {
  return copiedInto(output, [child.stdout, child.stderr].filter(isStream), exitOf(child)).then(() => {
    closeSync(output);
  });
}

function profiledBy(
  path: string,
  projectPath: string,
  engineCalls: boolean,
): { observer: ProfileObserver; finish: () => void } {
  const writer = profileFileWriter(path);
  const observer = new ProfileObserver(writer.changed, profileFrameFunctions(projectPath), engineCalls);
  writeProfileFile(path, { connected: false, listeningSince: Date.now() });
  return {
    observer,
    finish: () => {
      writer.finish(observer.totals());
    },
  };
}

const DRAIN_MS = 2000;

const DESKTOP_START_MS = 60_000;

async function startDetached(
  spec: SentSpec,
  output: number | 'ignore',
  hidden: boolean,
  stopFile = '',
  exitFile = '',
): Promise<StartedGame | { error: string }> {
  return throughTheHelper(spec)
    ? await startThroughHelper(spec, output, stopFile, exitFile)
    : await startDirectly(spec, output, hidden);
}

function throughTheHelper(spec: SentSpec): boolean {
  return needsItsHelperKept(spec) || process.platform === 'win32';
}

function needsItsHelperKept(spec: SentSpec): boolean {
  return process.platform === 'win32' && (spec.desktop !== undefined || spec.noActivate === true);
}

async function launch(): Promise<void> {
  const spec = await receivedSpec();
  if (spec.run === undefined && !needsItsHelperKept(spec) && spec.exitNote === undefined) {
    const started = await startDetached(spec, 'ignore', true);
    if ('error' in started) {
      process.stdout.write(`error ${started.error}\n`);
    } else {
      started.child.unref();
      process.stdout.write(`pid ${started.pid}\n`);
    }
    process.exit(0);
  }
  const keeper = spawnHidden(process.execPath, [KEEPER_SCRIPT, 'keep'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
  });
  let printed = '';
  let complained = '';
  keeper.once('error', (error: Error) => {
    process.stdout.write(`error the keeper did not start: ${error.message}\n`);
    process.exit(0);
  });
  sendSpec(keeper, spec);
  keeper.stderr.on('data', (chunk: Buffer) => {
    complained += chunk.toString();
  });
  keeper.stdout.on('data', (chunk: Buffer) => {
    printed += chunk.toString();
    if (!printed.includes('\n')) {
      return;
    }
    const launched = readLaunched(printed);
    process.stdout.write(
      'pid' in launched
        ? `pid ${launched.pid}${launched.keeperPid === undefined ? '' : ` keeper ${launched.keeperPid}`}\n`
        : `error ${launched.error}\n`,
    );
    keeper.unref();
    process.exit(0);
  });
  keeper.once('close', () => {
    const why = complained.trim().split(/\r?\n/).filter(Boolean).join(' | ');
    process.stdout.write(`error the keeper ended before it said anything${why ? `: ${why}` : ''}\n`);
    process.exit(0);
  });
}

function writeNoteIfItCan(record: Parameters<typeof writeRunRecord>[0]): void {
  try {
    writeRunRecord(record);
  } catch {
    // The server that started the run has its pid from the line printed below, and stops it by that.
  }
}

function amendNoteIfItCan(record: RunRecord): void {
  try {
    amendRunRecord(record);
  } catch {
    // The note then stays as the last write left it.
  }
}

type KeptRun = NonNullable<SentSpec['run']>;
type Started = Awaited<ReturnType<typeof startDetached>>;
type Followed = NonNullable<Awaited<ReturnType<typeof followSuccessor>>>;

interface Ender {
  stop: boolean;
  end: () => 'signalled' | 'gone';
}

interface KeptEnd {
  readonly note: RunRecord | null;
  readonly pid: number;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly notTold: boolean;
  readonly exitedAt: number;
}

interface Following {
  readonly command: string;
  readonly exitNotes: string | null;
  readonly transcript: string | undefined;
  readonly ender: Ender;
}

async function openDebuggerFor(
  run: KeptRun | undefined,
  profiled: { observer: ProfileObserver } | null,
): Promise<GameDebugger | null> {
  if (run === undefined || run.debugged === false) {
    return null;
  }
  return await GameDebugger.open(
    run.breakpoints ?? [],
    [
      ...(profiled === null ? [] : [profiled.observer]),
      ...(run.shippedRuntime === undefined ? [] : [shippedRuntimeObserver(run.shippedRuntime)]),
    ],
    (by, text, file) => {
      try {
        appendFileSync(run.transcript, raisedMark(by, text, file));
      } catch {
        // The run's errors then count this one too, as the engine printed it.
      }
    },
    run.engineVersion ?? null,
    run.stopOnError ?? false,
    csharpExceptionsInto(run.projectPath, run.transcript),
  );
}

function specToStart(spec: SentSpec, exitNotes: string | null, debuggerPeer: GameDebugger | null): SentSpec {
  const noted =
    exitNotes === null
      ? spec
      : { ...spec, envChanges: { ...spec.envChanges, [EXIT_NOTES_VARIABLE]: exitNotes } };
  return debuggerPeer === null
    ? noted
    : { ...noted, args: withEngineArguments(noted.args, debuggerPeer.engineArguments) };
}

async function startTheGame(
  spec: SentSpec,
  toStart: SentSpec,
  run: KeptRun | undefined,
): Promise<{
  started: Started;
  own: string | null;
  stopFile: string;
  exitFile: string;
  spawnedAt: number;
}> {
  const outputFile = run === undefined ? spec.output : run.transcript;
  const transcript = outputFile === undefined ? 'ignore' : openSync(outputFile, 'a');
  const own = run !== undefined && throughTheHelper(spec) ? scratchDirectory('keeper-stop') : null;
  const stopFile = own === null ? '' : join(own, 'stop');
  const exitFile = own === null ? '' : join(own, 'exit');
  let started: Started;
  const spawnedAt = Date.now();
  try {
    started = await startDetached(toStart, transcript, run === undefined, stopFile, exitFile);
  } finally {
    if (transcript !== 'ignore' && !throughTheHelper(toStart)) {
      closeSync(transcript);
    }
  }
  return { started, own, stopFile, exitFile, spawnedAt };
}

function startingNote(
  run: KeptRun | undefined,
  spec: SentSpec,
  pid: number,
  args: readonly string[],
): RunRecord | null {
  if (run === undefined) {
    return null;
  }
  return {
    pid,
    transcript: run.transcript,
    startedAt: run.startedAt,
    startedBy: Date.now(),
    projectPath: run.projectPath,
    keeperPid: process.pid,
    ...(run.servedBy === undefined ? {} : { servedBy: run.servedBy }),
    ...(run.serverPid === undefined ? {} : { serverPid: run.serverPid }),
    ...(run.savesIn === undefined ? {} : { savesIn: run.savesIn }),
    ...(run.profile === undefined ? {} : { profile: run.profile }),
    ...(run.debugged === false ? { exported: true as const } : {}),
    arguments: args,
    command: spec.command,
  };
}

function endingTheGame(child: ChildProcess, stopFile: string): () => 'signalled' | 'gone' {
  return () => {
    if (stopFile !== '') {
      writeFileSync(stopFile, '');
      return 'signalled';
    }
    return child.kill() ? 'signalled' : 'gone';
  };
}

async function listenAndNote(
  record: RunRecord,
  ender: Ender,
  debuggerPeer: GameDebugger | null,
): Promise<KeeperListening | null> {
  const listening = await listenForTheServer(
    () => {
      ender.stop = true;
      return ender.end();
    },
    debuggerPeer === null ? null : (request) => debuggerPeer.ask(request),
  );
  if (listening !== null) {
    amendNoteIfItCan({ ...record, keeper: listening.address });
  }
  return listening;
}

async function sayPid(pid: number): Promise<void> {
  await new Promise<void>((resolve) => {
    process.stdout.once('error', () => {
      resolve();
    });
    process.stdout.end(`pid ${pid} keeper ${process.pid}\n`, resolve);
  });
}

async function takeTheSlot(slot: { readonly lock: string } | undefined): Promise<OsLock | null> {
  return slot === undefined ? null : await takenOverSlot(slot.lock);
}

function lookForSuccessor(
  following: Following,
  pid: number,
  notBefore: number,
  exitedAt: number,
  watch?: ExitWatch,
): Promise<Followed | null> | null {
  return restartSaid(following.exitNotes, pid) === false
    ? null
    : followSuccessor(pid, following.command, notBefore, exitedAt, following.transcript, watch);
}

function restartedFromOf(ended: KeptEnd): RestartedFrom {
  return {
    pid: ended.pid,
    endedAt: ended.exitedAt,
    ...(ended.code === null ? {} : { exitCode: ended.code }),
    ...(ended.code === null && ended.signal !== null ? { exitSignal: ended.signal } : {}),
  };
}

async function followRestart(
  ended: KeptEnd,
  note: RunRecord,
  followed: Followed,
  following: Following,
): Promise<KeptEnd> {
  const next = followed.successor;
  const moved: RunRecord = {
    ...note,
    pid: next.pid,
    startedBy: next.startedAt,
    restartedFrom: [...(note.restartedFrom ?? []), restartedFromOf(ended)],
  };
  amendNoteIfItCan(moved);
  following.ender.end = () => {
    try {
      process.kill(next.pid);
      return 'signalled';
    } catch {
      return 'gone';
    }
  };
  if (following.ender.stop) {
    following.ender.end();
  }
  const over = await followed.ended;
  const exitedAt = Date.now();
  amendNoteIfItCan({ ...moved, endingAt: exitedAt });
  return { note: moved, pid: next.pid, code: over.code, signal: null, notTold: over.code === null, exitedAt };
}

async function followRestarts(
  first: KeptEnd,
  firstLook: Promise<Followed | null> | null,
  following: Following,
): Promise<KeptEnd> {
  let ended = first;
  let looked = firstLook;
  while (ended.note !== null && looked !== null) {
    const followed = await looked;
    if (followed === null) {
      break;
    }
    ended = await followRestart(ended, ended.note, followed, following);
    const next = followed.successor;
    looked = lookForSuccessor(following, next.pid, next.startedAt, ended.exitedAt);
  }
  return ended;
}

function recordTheEnd(ended: KeptEnd): void {
  if (ended.note === null) {
    return;
  }
  try {
    recordRunEnded(ended.note, {
      exitCode: ended.code,
      exitSignal: ended.code === null ? ended.signal : null,
      notTold: ended.notTold,
    });
  } catch {
    // The run then has no recorded end, which every reader handles.
  }
}

function noteTheExit(file: string | undefined, pid: number, code: number | null): void {
  if (file === undefined || code === null) {
    return;
  }
  try {
    writeFileSync(file, `${String(pid)} ${String(code >>> 0)}`);
  } catch {
    // The reader then says the exit was not recorded.
  }
}

async function keep(): Promise<void> {
  const spec = await receivedSpec();
  const run = spec.run;
  const profiled =
    run?.profile === undefined ? null : profiledBy(run.profile, run.projectPath, run.engineCalls === true);
  const debuggerPeer = await openDebuggerFor(run, profiled);
  const exitNotes = run === undefined ? null : scratchDirectory('keeper-exit');
  const toStart = specToStart(spec, exitNotes, debuggerPeer);
  const { started, own, stopFile, exitFile, spawnedAt } = await startTheGame(spec, toStart, run);
  if ('error' in started) {
    debuggerPeer?.close();
    process.stdout.write(`error ${started.error}\n`);
    process.exit(1);
  }
  const { child, pid, whole, copied } = started;
  const watch = run === undefined ? undefined : watchExit(pid, spawnedAt);
  const record = startingNote(run, spec, pid, toStart.args);
  if (record !== null) {
    writeNoteIfItCan(record);
  }
  const exited = exitOf(child);
  const ender: Ender = { stop: false, end: endedOnce(endingTheGame(child, stopFile)) };
  const listening = record === null ? null : await listenAndNote(record, ender, debuggerPeer);
  await sayPid(pid);
  const slot = await takeTheSlot(run?.slot);
  const unwatched =
    record === null
      ? undefined
      : endWhenOrphaned(record, () => {
          ender.stop = true;
          ender.end();
        });
  const told = await exited;
  unwatched?.();
  await copied;
  const code = exitFile === '' ? whole(told.code) : helperExit(exitFile, whole(told.code));
  const exitedAt = Date.now();
  noteTheExit(spec.exitNote, pid, code);
  const note: RunRecord | null =
    record === null ? null : listening === null ? record : { ...record, keeper: listening.address };
  if (note !== null) {
    amendNoteIfItCan({ ...note, endingAt: exitedAt });
  }
  ender.end = () => 'gone';
  const following: Following = {
    command: spec.command,
    exitNotes,
    transcript: run?.transcript,
    ender,
  };
  const looked = note === null ? null : lookForSuccessor(following, pid, spawnedAt, exitedAt, watch);
  if (debuggerPeer !== null) {
    await debuggerPeer.drained(DRAIN_MS);
  }
  profiled?.finish();
  const last = await followRestarts(
    { note, pid, code, signal: told.signal, notTold: false, exitedAt },
    looked,
    following,
  );
  recordTheEnd(last);
  slot?.release();
  debuggerPeer?.close();
  listening?.close();
  await keepTheShaderCache(spec.command, run);
  discard(own, exitNotes);
  process.exit(0);
}

async function keepTheShaderCache(command: string, run: KeptRun | undefined): Promise<void> {
  if (run?.savesIn === undefined || run.debugged === false) {
    return;
  }
  try {
    await returnPipelineCache(run.savesIn, run.projectPath, command, run.claim, run.seeded);
  } catch {
    // The next run then builds its shaders again.
  }
}

const EXIT_NOTES_VARIABLE = 'GDHARNESS_EXIT_NOTES';

function restartSaid(notes: string | null, pid: number): boolean | null {
  if (notes === null) {
    return null;
  }
  try {
    const said: unknown = JSON.parse(readFileSync(join(notes, `exit-${String(pid)}.json`), 'utf8'));
    return typeof said === 'object' && said !== null && 'restart' in said && typeof said.restart === 'boolean'
      ? said.restart
      : null;
  } catch {
    return null;
  }
}

await letWindowsReportCrashes();
await prepareWholeExits();
const mode = process.argv[2];
if (mode === 'launch') {
  await launch();
} else if (mode === 'keep') {
  await keep();
} else {
  process.stderr.write('keeper.js launch|keep, with the spec on stdin\n');
  process.exit(2);
}
