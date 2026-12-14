/** Reading a run's output and the editor console. */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { alive } from '../alive.js';
import type { ToolResponse } from '../answer-json.js';
import { howTheEditorEnded } from '../editor-end.js';
import {
  bursts,
  type EditorLogNote,
  editorConsole,
  readEditorLogNote,
  theConsoleWasNotCaptured,
} from '../editor-log.js';
import { processorSecondsOf } from '../engine-spent.js';
import { answersTo, type FoldedEntry, type GameLog, type Severity } from '../game-log.js';
import type { GodotBridge } from '../godot-bridge.js';
import type { GodotProcess } from '../godot-process.js';
import { idleStopNotice } from '../idle-close.js';
import { isSameDirectory } from '../paths.js';
import { startTimesOf } from '../process-children.js';
import type { GodotServer } from '../server.js';
import { RUNTIME_SCRIPT } from '../setup.js';
import {
  type OperationParams,
  readBoolean,
  readNonEmptyString,
  readNonNegativeNumber,
  readPositiveNumber,
  readString,
} from '../tool-args.js';
import { launchedEditorIsUp } from './editor-connection.js';
import { drainEditorOutput } from './editor-play.js';
import { gameProcessOf, pickUpWhatTheEditorIsPlaying, tieThePlayedGame } from './game-adopt.js';
import { currentRun } from './game-pick.js';
import { drainTranscript } from './game-spawn.js';
import {
  cleanVerdict,
  enterASilentCrash,
  errorsUnread,
  exited,
  restartsOf,
  runCallOf,
  stillRunning,
} from './run-facts.js';
import { announcedPidOf, noRunToAnswer } from './run-identity.js';
import { runStillGoing } from './run-polling.js';
import { holdOf } from './runtime-calls.js';

/** Nothing here holds a game, so a run judged over with no code once the keeper's record is read never will have one. */
export function noCodeWillCome(run: Pick<GodotProcess, 'exitCode' | 'exitSignal'>): boolean {
  return !exited(run);
}

/**
 * Where everything a run printed is, for a capped answer. Advice against reading the file for
 * liveness applies only while the run goes: once over, the file is whole.
 */
export function transcriptNote(transcript: string, going: boolean): string {
  return going
    ? `Everything this run has printed is in ${transcript}, uncapped and still being written. Read it for output, not for whether the run is alive: a transcript that stops growing is a run between prints. running above is asked of the operating system while there is a process to ask about, and for an editor-played run that announced no runtime it is the editor's answer instead, which can lag after the game has gone.`
    : `Everything this run printed is in ${transcript}, uncapped and complete, since the run is over.`;
}

/**
 * Why a run that is over has no exit code here. A played game's code stays with the editor, and a
 * picked-up run was waited on by the other server. [param announced] and [param couldAnnounce]
 * tell a game that stopped while starting from one that outlived its server.
 */
export function endedWithoutACode(run: {
  readonly throughEditor: boolean;
  readonly announced: boolean;
  readonly couldAnnounce: boolean;
  readonly endedHere: boolean;
  readonly pickedUp: boolean;
}): string {
  // Started here, so its keeper wrote the exit into the note. None means the keeper went first or the note was replaced.
  if (!run.throughEditor && !run.pickedUp) {
    return 'This run was started here, and the keeper holding it wrote no exit code into its note: the keeper was ended before the game, or another run replaced the note. Everything it printed is below, read back from its transcript.';
  }
  if (!run.throughEditor) {
    return run.endedHere
      ? 'This run was started by another server, so nothing here held it and its exit code was never collected. Everything it printed is below, read back from its transcript.'
      : 'This run was started by another server, the one this server replaced, and it ended with nothing here waiting on it, so its exit code was never collected. Everything it printed is below, read back from its transcript.';
  }
  const kept =
    "A game the editor plays is the editor's own child, so its exit code stays with the editor and none was collected here.";
  if (run.endedHere) {
    return `${kept} What it printed is below.`;
  }
  if (!run.announced && run.couldAnnounce) {
    return `The editor stopped playing this run before its game announced a runtime, so the game ended while it was starting or was closed in the editor. ${kept} What it printed is below, and editor_output with op "editor" has what the editor said about it.`;
  }
  return `The editor stopped playing this run. ${kept} What it printed is below.`;
}

/** The answer's cap on repeated message groups, on top of the capped entries. The largest twenty carry the count. */
const MOST_GROUPS = 20;

export const MOST_ENGINE_ENTRIES = 200;

export function foldedEntriesAnswer(
  log: GameLog,
  floor: Severity = 'warning',
): {
  entries: readonly FoldedEntry[];
  entriesOmitted?: number;
} {
  const problems = log.selectFolded({
    severity: floor,
    sinceLastCall: false,
    limit: MOST_ENGINE_ENTRIES,
  });
  return {
    entries: problems.entries,
    ...(problems.omitted === 0 ? {} : { entriesOmitted: problems.omitted }),
  };
}

/**
 * editor_output op: "editor": what the editor itself printed, from its first line. It covers the
 * whole session since startup output is what matters, and groups over the whole console rather than
 * what the filter admits, since the cause can be an info line a severity filter drops.
 */
async function handleEditorConsole(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const status = server.godotBridge.getStatus();
  // Before the editor dials in, what is known is what this server launched, and its console is already
  // being written. Once it has greeted, its own report of who opened it decides.
  const greeted = status.connected;
  const launched = greeted ? null : (server.launchedEditor?.pid ?? null);
  if (launched === null && status.identifying === true) {
    return consoleOfAnUnknownEditor(server);
  }
  const projectPath =
    status.projectPath ??
    server.launchedEditor?.projectPath ??
    server.ownProject ??
    readNonEmptyString(args, 'projectPath');
  const elsewhere = anotherProjectNamed(server, args, projectPath);
  if (elsewhere !== null) {
    return elsewhere;
  }
  const { noted, editorPid } = editorOfTheConsole(status, launched, projectPath);
  // Apart from a project with none to look for, since the description promises the console a closed editor left.
  const nothing = (): ToolResponse =>
    noEditorConsoleToRead(
      server,
      projectPath !== undefined && !greeted && launched === null ? projectPath : null,
    );
  if (projectPath === undefined || editorPid === null) {
    return nothing();
  }
  const console = editorConsole(projectPath, editorPid, greeted ? status.openedByAServer === true : true);
  if ('kind' in console) {
    return noted !== null ? nothing() : consoleNotCaptured(server, console, projectPath);
  }
  return await editorConsoleAnswer(server, args, console, { editorPid, projectPath, greeted, noted });
}

/** With nothing connected or launched, the console on disk is the last editor's on the project, where a crash says why. */
function editorOfTheConsole(
  status: ReturnType<GodotBridge['getStatus']>,
  launched: number | null,
  projectPath: string | undefined,
): { noted: EditorLogNote | null; editorPid: number | null } {
  if (status.connected) {
    return { noted: null, editorPid: status.editorPid ?? null };
  }
  const noted = projectPath === undefined || launched !== null ? null : readEditorLogNote(projectPath);
  return { noted, editorPid: launched ?? noted?.pid ?? null };
}

function consoleOfAnUnknownEditor(server: GodotServer): ToolResponse {
  return server.createErrorResponse(
    'An editor has opened the bridge and has not yet said who it is, so whose console to read cannot be told yet.',
    ['Ask again in a moment. editor_status shows greeting until it has'],
  );
}

function consoleNotCaptured(
  server: GodotServer,
  console: Extract<ReturnType<typeof editorConsole>, { kind: unknown }>,
  projectPath: string,
): ToolResponse {
  return server.createErrorResponse(theConsoleWasNotCaptured(console, projectPath), [
    'editor_launch restart replaces this editor with one whose console is captured',
    'editor_output with no op answers about the game a run is playing, which is a different log',
  ]);
}

function noEditorConsoleToRead(server: GodotServer, searched: string | null): ToolResponse {
  return server.createErrorResponse(
    searched === null
      ? 'No editor is connected, so there is no console to read.'
      : `No editor is connected, and no editor gdharness opened on ${searched} left a console behind, so there is none to read.`,
    [
      'editor_status says whether one is connected and whether it may yet be',
      'editor_launch opens one, and an editor opened here has its console captured',
    ],
  );
}

async function editorConsoleAnswer(
  server: GodotServer,
  args: OperationParams,
  console: Exclude<ReturnType<typeof editorConsole>, { kind: unknown }>,
  of: { editorPid: number; projectPath: string; greeted: boolean; noted: EditorLogNote | null },
): Promise<ToolResponse> {
  const { editorPid, projectPath, greeted, noted } = of;
  const asked = readString(args, 'severity');
  const severity = asked === 'error' || asked === 'warning' ? asked : 'info';
  const contains = readNonEmptyString(args, 'contains');
  const selected = console.log.selectFolded({
    severity,
    sinceLastCall: false,
    contains,
    limit: readPositiveNumber(args, 'limit') ?? 200,
  });
  const everything = console.log.everything();
  // Capped like the entries, sorted by count so the cap takes the small ones, and what it took is
  // said. Zero is a group with nothing above it, which is an answer. Only the shapes the read asked
  // about, when it asked about something in particular.
  const filtered = severity !== 'info' || contains !== undefined;
  const grouped = bursts(
    everything,
    readNonNegativeNumber(args, 'before') ?? 3,
    filtered ? (entry) => answersTo(entry, severity, contains) : undefined,
  );
  const shown = grouped.slice(0, MOST_GROUPS);
  return server.jsonTextResponse({
    editorPid,
    projectPath,
    ...(greeted ? {} : await whatBecameOfTheEditor(server, editorPid, noted, console.path)),
    capturedIn: console.path,
    ...(console.of === undefined
      ? {}
      : {
          readFromTheStart: console.readBytes,
          consoleBytes: console.of,
          truncatedNote: `This editor's console is ${console.of} bytes and the first ${console.readBytes} of them were read, which is the start of the session rather than the end of it. Restart the editor to begin a fresh console.`,
        }),
    lines: everything.length,
    counts: {
      error: console.log.count('error'),
      warning: console.log.count('warning'),
      info: console.log.count('info'),
    },
    repeated: shown,
    moreShapes: grouped.length > shown.length ? grouped.length - shown.length : undefined,
    entries: selected.entries,
    omitted: selected.omitted === 0 ? undefined : selected.omitted,
  });
}

/** Before it first connects, only that. After, whether it still runs and whether this server closed it. */
async function whatBecameOfTheEditor(
  server: GodotServer,
  editorPid: number,
  noted: EditorLogNote | null,
  path: string,
): Promise<Record<string, unknown>> {
  const launched = server.launchedEditor?.pid === editorPid ? server.launchedEditor : null;
  if (launched !== null && !server.greetedEditors.has(editorPid)) {
    return (await launchedEditorIsUp(server))
      ? { stillConnecting: true }
      : { exitedBeforeConnecting: true, endedWith: howTheEditorEnded(launched.projectPath, launched.pid) };
  }
  const startedAt = launched?.startedAt ?? noted?.processStartedAt ?? null;
  const now = alive(editorPid) ? (await startTimesOf([editorPid])).get(editorPid) : undefined;
  const running = alive(editorPid) && (startedAt === null || now === undefined || now === startedAt);
  const closed = server.closedHere?.editorPid === editorPid ? server.closedHere : null;
  return {
    connected: false,
    editorRunning: running,
    ...(closed === null ? {} : { closedAt: closed.at }),
    editorNote:
      closed !== null
        ? `Editor ${editorPid} was closed with editor_launch close at ${closed.at}, and this is the console it wrote, read from ${path}. The next editor gdharness opens on this project starts a new one.`
        : running
          ? `Editor ${editorPid}, which gdharness opened on this project, is still running and is not connected to this server, so this console may still be growing. editor_status says whether it may yet connect.`
          : `Editor ${editorPid}, which gdharness opened on this project, is no longer running, and this server did not close it: it was closed by hand, ended from outside or crashed, and an editor that crashed has its last lines at the end of this console. The next editor gdharness opens on this project starts a new one.`,
  };
}

/**
 * The refusal for a projectPath that is not the project of the output read, or null. The run or
 * editor read is the one this server holds, so the argument picks nothing and only guards against
 * attributing output to the wrong game.
 */
function anotherProjectNamed(
  server: GodotServer,
  args: OperationParams,
  ofWhatIsRead: string | null | undefined,
): ToolResponse | null {
  const project = readNonEmptyString(args, 'projectPath');
  if (project === undefined || ofWhatIsRead === null || ofWhatIsRead === undefined || ofWhatIsRead === '') {
    return null;
  }
  if (isSameDirectory(project, ofWhatIsRead)) {
    return null;
  }
  return server.createErrorResponse(
    `editor_output reads what this server holds, which is of ${ofWhatIsRead}, and this call names ${project}.`,
    [
      "Another project's run is read through that project's own gdharness server",
      'editor_status names every game running on the machine under runtimes',
    ],
  );
}

export async function handleGetDebugOutput(
  server: GodotServer,
  args: OperationParams,
  waited?:
    | { readonly ranOutMs: number }
    | { readonly heldAfterMs: number }
    | { readonly crashedAfterMs: number },
): Promise<ToolResponse> {
  if (readString(args, 'op') === 'editor') {
    return await handleEditorConsole(server, args);
  }
  await pickUpWhatTheEditorIsPlaying(server, readNonEmptyString(args, 'projectPath'));
  const picked = await currentRun(server, runCallOf(args));
  if ('refusal' in picked) {
    return picked.refusal;
  }
  const run = picked.run;
  if (!run) {
    return await noRunToAnswer(server, args);
  }
  const elsewhere = anotherProjectNamed(
    server,
    args,
    run.projectPath ?? server.godotBridge.getStatus().projectPath,
  );
  if (elsewhere !== null) {
    return elsewhere;
  }
  await tieThePlayedGame(server, run);
  drainEditorOutput(server, run);
  drainTranscript(run);
  const going = await runStillGoing(server, run);
  settleARunThatEnded(run, going);
  enterASilentCrash(run);
  return await outputOfTheRun(server, run, going, { args, waited });
}

async function outputOfTheRun(
  server: GodotServer,
  run: GodotProcess,
  going: boolean,
  asked: {
    args: OperationParams;
    waited:
      | { readonly ranOutMs: number }
      | { readonly heldAfterMs: number }
      | { readonly crashedAfterMs: number }
      | undefined;
  },
): Promise<ToolResponse> {
  const { args, waited } = asked;
  const selected = run.log.selectFolded({
    severity: severityAsked(readString(args, 'severity')),
    sinceLastCall: readBoolean(args, 'sinceLastCall') ?? false,
    contains: readNonEmptyString(args, 'contains'),
    limit: readPositiveNumber(args, 'limit') ?? 200,
  });
  // A game held at a breakpoint is alive and does nothing, which reads like a hung engine.
  const hold = await holdOf(server, run, going);
  // Asked for only on request, since each read is a question to the operating system, dearest on
  // Windows. Only while going, since a gone pid answers about the next holder. The announced
  // number is asked first, as the Windows console wrapper's processor time stands still.
  const wanted = readBoolean(args, 'cpu') ?? false;
  const announced = announcedPidOf(server, run);
  const { processToAsk, cpuSeconds } = await processTimeOf(server, run, wanted, announced);
  const notes: string[] = [
    ...cpuNotes(run, wanted && cpuSeconds === undefined, processToAsk),
    ...waitNotes(waited),
    ...restartNotes(run),
    ...endedNotes(run),
    ...unwatchedNotes(run, announced !== undefined || run.announcedPid !== undefined),
    ...pickedUpNotes(run),
    ...lostConsoleNotes(server, run),
  ];
  // Where the rest is: the whole output is in an uncapped file readable while the run goes. It is
  // not a liveness signal, since a file that stopped growing is a run between prints.
  if (run.transcript !== null && selected.omitted > 0) {
    notes.push(transcriptNote(run.transcript, going));
  }
  return server.jsonTextResponse({
    running: going,
    exitCode: run.exitCode,
    exitSignal: run.exitSignal ?? undefined,
    through: run.throughEditor ? 'editor' : 'gdharness',
    // The announced number for a played run, from the reading above so it agrees with what cpu asked.
    pid: run.pid ?? announced ?? run.announcedPid ?? null,
    errors: run.log.count('error'),
    warnings: run.log.count('warning'),
    clean: cleanVerdict(run),
    ...lostFlagsOf(run),
    // Null is a game known to be running, an object one known to be held. Absent with heldUnknown is a
    // session that connected after a stop and could not find out.
    ...hold,
    ...unwatchedFlagsOf(run),
    restartedFrom: restartsOf(run),
    ...whoseRunFields(run),
    // Absent unless `cpu` asked or where the platform will not say. A run that is over has its duration
    // only when its end was seen, since counting to now would keep growing it.
    ...timingOfARun(run),
    cpuSeconds,
    note: notes.length > 0 ? notes.join(' ') : undefined,
    omitted: selected.omitted,
    entries: selected.entries,
  });
}

/** A run another server ended for its memory has that end to say, so no keeper went missing. */
function settleARunThatEnded(run: GodotProcess, going: boolean): void {
  if (run.endedUnwatched !== true && !going) {
    run.log.finish();
    run.endedUnwatched = noCodeWillCome(run);
  }
}

/**
 * Who ended a run and whose it is. A null `endedBy` says it was not ended here, which is an answer.
 * `project` is named for a run another server started, since the note is shared by every server.
 */
function whoseRunFields(run: GodotProcess): {
  endedBy: string | null | undefined;
  project: string | undefined;
  transcript: string | undefined;
} {
  return {
    endedBy: stillRunning(run) ? undefined : (run.endedHere ?? null),
    project: run.throughEditor ? undefined : (run.projectPath ?? undefined),
    transcript: run.transcript ?? undefined,
  };
}

function severityAsked(asked: string | undefined): 'error' | 'warning' | 'info' {
  return asked === 'error' || asked === 'warning' ? asked : 'info';
}

/** Their own fields as well as the note, so a caller checks one value: absent means the console arrived throughout. */
function lostFlagsOf(run: GodotProcess): {
  consoleLost: true | undefined;
  errorsUnread: true | undefined;
} {
  return {
    consoleLost: run.consoleLost === true ? true : undefined,
    errorsUnread: errorsUnread(run) ? true : undefined,
  };
}

function unwatchedFlagsOf(run: GodotProcess): {
  endedUnwatched: true | undefined;
  exitNotTold: true | undefined;
} {
  return {
    endedUnwatched: run.endedUnwatched === true ? true : undefined,
    exitNotTold: run.exitNotTold === true ? true : undefined,
  };
}

/** A run that is over has its duration only when its end was seen, since counting to now keeps growing it. */
function timingOfARun(run: GodotProcess): {
  startedAt: string;
  endedAt: string | undefined;
  elapsedMs: number | undefined;
} {
  const going = stillRunning(run);
  const endedAt = run.endedAt;
  return {
    startedAt: new Date(run.startedAt).toISOString(),
    endedAt: going || endedAt === undefined ? undefined : new Date(endedAt).toISOString(),
    elapsedMs: going
      ? Date.now() - run.startedAt
      : endedAt === undefined
        ? undefined
        : endedAt - run.startedAt,
  };
}

async function processTimeOf(
  server: GodotServer,
  run: GodotProcess,
  wanted: boolean,
  announced: number | undefined,
): Promise<{ processToAsk: number | null; cpuSeconds: number | undefined }> {
  const processToAsk = wanted
    ? (announced ?? (stillRunning(run) ? await gameProcessOf(server, run) : undefined) ?? run.pid ?? null)
    : null;
  const cpuSeconds =
    wanted && processToAsk !== null && stillRunning(run)
      ? (await processorSecondsOf([processToAsk], 6_000)).get(processToAsk)
      : undefined;
  return { processToAsk, cpuSeconds };
}

/**
 * The note for a processor time asked for and unanswerable. Said rather than left out, since an
 * absent field reads as "nothing" and the reading separates a bench working from a bench parked.
 */
function cpuNotes(run: GodotProcess, missing: boolean, processToAsk: number | null): string[] {
  if (!missing || !stillRunning(run)) {
    return [];
  }
  return [
    processToAsk === null
      ? 'cpu was asked for and there is no process to ask: the editor is playing this run and holds it, and the game announced no runtime, so nothing here has its process id. A game with the runtime addon announces one. editor_run start without a connected editor, or with args, starts the game here instead and that run answers cpuSeconds either way.'
      : 'cpu was asked for and this platform would not say what the run has used.',
  ];
}

function waitNotes(
  waited:
    | { readonly ranOutMs: number }
    | { readonly heldAfterMs: number }
    | { readonly crashedAfterMs: number }
    | undefined,
): string[] {
  if (waited === undefined) {
    return [];
  }
  if ('ranOutMs' in waited) {
    return [
      `The wait of ${waited.ranOutMs}ms ran out and the run is still going, so this is what it had printed by then rather than everything it will print. editor_run wait again to keep waiting.`,
    ];
  }
  if ('heldAfterMs' in waited) {
    return [
      `The wait answered after ${waited.heldAfterMs}ms because the game is held by its debugger, where heldAt says, and a held game does not end: debug_control continue lets it go, and editor_run wait then waits on.`,
    ];
  }
  return [
    `The wait answered after ${waited.crashedAfterMs}ms because the game crashed and printed its crash report, under entries. Its process has not ended yet, since the system can hold a crashed process while it reports the crash, as Windows Error Reporting does. Nothing more will come from the game. editor_run stop ends it now.`,
  ];
}

function restartNotes(run: GodotProcess): string[] {
  const restarts = run.restartedFrom ?? [];
  if (restarts.length === 0) {
    return [];
  }
  const chain = [...restarts.map((one) => one.pid), run.pid].join(' into ');
  return [
    `The game restarted itself with OS.set_restart_on_exit (pid ${chain}), so the run went on in the process it started. restartedFrom says how each one before it ended, and editor_run stop ends the one carrying it.${process.platform === 'win32' ? ' On Windows the engine gives that process no copy of its output, so what it printed is not below.' : ''}`,
  ];
}

/**
 * Which of the two silences this is: a run gdharness ended and one that stopped being there answer
 * alike, and only the first is this tool's doing. Said before why there is no code.
 */
function endedNotes(run: GodotProcess): string[] {
  if (typeof run.endedHere === 'string') {
    return [
      `This run was ended here, by ${run.endedHere}.`,
      ...(run.idleStopped === undefined ? [] : [idleStopNotice(run.idleStopped)]),
    ];
  }
  if (stillRunning(run) || run.throughEditor) {
    return [];
  }
  if (run.exitNotTold === true && run.exitCode === null && run.exitSignal === null) {
    return [
      `This run ended in pid ${run.pid ?? 'unknown'}, which its game restarted itself into, and this platform tells a process's exit code only to its parent, which by then was not gdharness's keeper: so it has none.`,
    ];
  }
  return exited(run) ? [quitOnItsOwnNote(run)] : [];
}

/** A zero exit is not a silence: nothing kills a process into exiting cleanly, so no incident is reported. */
function quitOnItsOwnNote(run: GodotProcess): string {
  if (run.exitCode === 0) {
    return 'This run quit on its own, cleanly: exit code 0.';
  }
  return run.exitSignal === null
    ? 'Nothing here ended this run: it stopped on its own or something outside this server stopped it.'
    : `Nothing here ended this run: something outside this server sent it ${run.exitSignal}, so it has no exit code.`;
}

function unwatchedNotes(run: GodotProcess, announced: boolean): string[] {
  if (run.endedUnwatched !== true) {
    return [];
  }
  return [
    endedWithoutACode({
      throughEditor: run.throughEditor,
      announced,
      couldAnnounce: run.projectPath !== null && existsSync(join(run.projectPath, RUNTIME_SCRIPT)),
      endedHere: typeof run.endedHere === 'string',
      pickedUp: run.pickedUp === true,
    }),
  ];
}

/** The log begins where the run was picked up, so six lines are not six lines printed since the start. */
function pickedUpNotes(run: GodotProcess): string[] {
  const notes: string[] = [];
  if (run.pickedUpPlaying === true) {
    notes.push(
      run.transcript !== null
        ? 'The editor was already playing this when this server reached it, and what it printed before that has been read back from its transcript. It is the run the editor is holding now, which is the one the debug_* tools answer for.'
        : run.consoleFromReport === true
          ? "The editor was already playing this when this server reached it, and the server that started it left no transcript, so what is below was read back from the file the game's runtime writes its console to, which begins where the runtime started: the engine's own start-up before that is only in the editor. It is the run the editor is holding now, which is the one the debug_* tools answer for."
          : 'The editor was already playing this when this server reached it, and the server that started it left no transcript, so this is not the run from its start: what it printed before that is only in the editor. It is the run the editor is holding now, which is the one the debug_* tools answer for.',
    );
  }
  if (errorsUnread(run)) {
    notes.push(
      "The editor plays this run and no report from its game's runtime addon has been found, so what the game raised with push_error and the engine's own errors are not counted here: the editor's debugger relays what a game prints and not what it reports. errors counts what was heard, and clean is left out rather than said. A game with the runtime addon writes that report once it announces itself.",
    );
  }
  return notes;
}

function lostConsoleNotes(server: GodotServer, run: GodotProcess): string[] {
  if (run.consoleLost !== true) {
    return [];
  }
  const back = server.dapClient?.isConnected() === true;
  return [
    `The debug adapter this run's console arrives over went away while the run was going, so what is below has a hole in it and the counts are of what was heard rather than of what was printed. ${back ? 'It is connected again, and the line marking where is in the log.' : 'It is still gone, so nothing further will arrive here.'} The project's own user://logs/godot.log has the rest, and "no entries" here means "not heard" rather than a quiet run.`,
  ];
}
