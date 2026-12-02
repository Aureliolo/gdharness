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
import { drainEditorOutput } from './editor-play.js';
import {
  announcedPidOf,
  gameProcessOf,
  pickUpWhatTheEditorIsPlaying,
  tieThePlayedGame,
} from './game-adopt.js';
import { currentRun } from './game-pick.js';
import { drainTranscript } from './game-spawn.js';
import { launchedEditorIsUp } from './language-servers.js';
import { noRunToAnswer } from './project-stop.js';
import {
  cleanVerdict,
  enterASilentCrash,
  errorsUnread,
  exited,
  restartsOf,
  runCallOf,
  stillRunning,
} from './run-facts.js';
import { runStillGoing } from './run-wait.js';
import { holdOf } from './runtime-calls.js';

/**
 * Whether a run judged over will never have an exit code here.
 *
 * Nothing here holds a game: a spawned run is its keeper's child and a played one the editor's.
 * The keeper writes the exit into the run's record and `runStillGoing` takes it from there, so a
 * run judged over with no code by then is one whose exit nobody wrote down.
 */
export function noCodeWillCome(run: Pick<GodotProcess, 'exitCode' | 'exitSignal'>): boolean {
  return !exited(run);
}

/**
 * Where everything a run printed is, for an answer capped short of it.
 *
 * The advice on not reading the file for liveness is for a run still going, where a file that has
 * stopped growing is a run between prints. Once the run is over the file is whole and nothing more
 * is written to it, and saying it was still being written told a caller to keep watching it.
 */
export function transcriptNote(transcript: string, going: boolean): string {
  return going
    ? `Everything this run has printed is in ${transcript}, uncapped and still being written. Read it for output, not for whether the run is alive: a transcript that stops growing is a run between prints. running above is asked of the operating system while there is a process to ask about, and for an editor-played run that announced no runtime it is the editor's answer instead, which can lag after the game has gone.`
    : `Everything this run printed is in ${transcript}, uncapped and complete, since the run is over.`;
}

/**
 * Why a run that is over has no exit code here, said for the cause that applies.
 *
 * Two kinds of run end with nobody here collecting a code. A game the editor plays is the editor's
 * child, so its code stays with the editor however long this server has been up. A run read
 * back from the note another server left was being waited on by that server, not this one. One
 * sentence served both and named the second cause for the first: a played game that died while
 * starting on a loaded machine was reported as having outlived the server that started it, by the
 * server that had started it fifty seconds earlier. [param announced] is whether the game said
 * which process it is, and [param couldAnnounce] whether its project has the runtime addon to say
 * it with: a played game that could have announced and never did stopped while it was starting,
 * or was closed in the editor before it got that far. [param endedHere] is whether this server
 * ended it, which the answer says in a sentence of its own: then how it ended is known, and only
 * why there is no code is left to say.
 */
export function endedWithoutACode(run: {
  readonly throughEditor: boolean;
  readonly announced: boolean;
  readonly couldAnnounce: boolean;
  readonly endedHere: boolean;
  readonly pickedUp: boolean;
}): string {
  // Started here, so its keeper was the one waiting on it, and the keeper writes the exit into the
  // run's note as the game goes. None there means the keeper went first or the note was replaced.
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

/**
 * The most repeated message shapes an editor's console is grouped into for one answer.
 *
 * The entries beside them are already capped, and a console with many kinds of repeated warning
 * would otherwise put a group for each one on top of that. Twenty of the largest, because a wall
 * worth a call is a wall with a count, and the ones below twenty are already in the entries.
 */
const MOST_GROUPS = 20;

/** How many distinct engine entries a test run's answer carries, the newest kept. */
export const MOST_ENGINE_ENTRIES = 200;

/**
 * A run's errors and warnings as an answer carries them, or everything it printed from
 * [param floor] `info` up: folded, the newest two hundred distinct ones, and how many distinct ones
 * were left out when any were.
 */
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
 * editor_output op: "editor": what the editor itself printed, from its first line.
 *
 * The whole session rather than since the harness connected. The output worth reading is
 * disproportionately startup output, printed while the class cache, the plugins and the language
 * server are racing each other, and a harness connects after all of that: a field starting at
 * connect would have shown an empty console for the one event a project downstream needed.
 *
 * Grouped as well as listed, because the shape that brought this about is hundreds of lines
 * differing only by a name and a path. The grouping is over the whole console and not over what
 * the filter admits: the only evidence of cause in that case was a plugin announcing itself on
 * the line before the wall began, which is an info line that a severity filter drops.
 */
async function handleEditorConsole(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const status = server.godotBridge.getStatus();
  // Before the editor dials in, what is known about it is what this server launched. Its console
  // is already being written by then, and startup is what the console is for, so an editor still
  // connecting was answered "not opened by gdharness" at exactly the moment its wall of parse
  // errors was going past. Once it has greeted, its own report of who opened it decides. The
  // time before the greeting counts as before connecting, since the pid and the opener arrive
  // with it.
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
  // Said apart from a project with none to look for, since the description promises the console a
  // closed editor left, and a caller reading only "no editor is connected" went looking for it.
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

/**
 * The editor whose console is read, and the note a closed one left of it.
 *
 * With nothing connected and nothing launched, the console on disk is that of the last editor
 * gdharness opened on the project, which a closed or crashed editor leaves behind: the end of
 * it is where a crash says why.
 */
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

/** The refusal for an editor that has opened the bridge and not yet said who it is. */
function consoleOfAnUnknownEditor(server: GodotServer): ToolResponse {
  return server.createErrorResponse(
    'An editor has opened the bridge and has not yet said who it is, so whose console to read cannot be told yet.',
    ['Ask again in a moment. editor_status shows greeting until it has'],
  );
}

/** The refusal for an editor whose console was not captured, as [param console] says. */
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

/**
 * The refusal for an editor console there is none to read, naming [param searched] when a project
 * was looked at for one a closed editor left.
 */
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

/** The answer for the captured [param console] of editor [param of.editorPid], as the caller filtered it. */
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
  // Capped the way the entries are, and for the same reason: this answer goes into somebody's
  // context, and a console with a hundred different repeated messages would otherwise carry a
  // hundred groups on top of the two hundred entries. Sorted by count, so the cap takes the
  // small ones, and what it took is said rather than left to be inferred from a short list.
  // Zero is a group with nothing above it, which is an answer. Read as positive, it carried three.
  // Only the shapes the read asked about, when it asked about something in particular.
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
    // Said only when it happened: a console read whole needs no sentence about how much of it
    // was read, and one that was cut off is a different answer from one that is all there.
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

/**
 * What editor_output op editor says of an editor that is not connected, beside its console.
 *
 * Before it first connects, only that, so a short console is read as one still being written.
 * After, whether it still runs and whether this server closed it, since the console of an editor
 * that went is read for why it went.
 */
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
 * editor_output's refusal for a projectPath that is not the project of what it would read, or
 * null. The output read is the one run or editor this server holds, so the argument picks
 * nothing. It is taken because every runtime tool beside this one takes it, and callers sent it
 * here too, and a caller naming one project while the run is another's is reading output it
 * would attribute to the wrong game.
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

/** editor_output: the log as entries, filtered the way the caller asked. */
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
  // A run picked up alive and since ended, caught here rather than left reading as running. The
  // last of its output is already in, because the drain above ran first.
  const going = await runStillGoing(server, run);
  settleARunThatEnded(run, going);
  enterASilentCrash(run);
  return await outputOfTheRun(server, run, going, { args, waited });
}

/** The answer of editor_output for [param run], whether [param going], with the entries the caller selected. */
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
  // A game held at a breakpoint is running in the sense the process is alive and in no sense
  // that matters to a caller: it draws nothing, answers no runtime call, and the timeouts that
  // follow read like a hung engine. Said here because this is where somebody asks what it did.
  const hold = await holdOf(server, run, going);
  // Asked for rather than always, because asking is a question to the operating system on every
  // read, and dearest on Windows. Put in the hot path it slowed every call enough to time others
  // out, and the tests that ask Windows about a process were the ones that failed. A caller wanting
  // to tell a wedged run from a slow one asks then, which is rarely and deliberately.
  //
  // Only while it is going: a process that has exited has no processor time left to report, and
  // asking after a pid that is gone answers about whatever holds that number next.
  //
  // The number the game announced for itself is asked first. For a run the editor plays it is
  // the only number there is: that run has no handle here, but a game with the runtime addon
  // has said which process it is, and a bench played from the editor was being told nothing
  // here had its process id while the same answer listed it under runtimes. For a run started
  // here it is the game rather than the handle, which differ under the Windows console build:
  // the handle is a wrapper that does no work, so its processor time stands still however hard
  // the engine under it is grinding, which is exactly the reading this exists to tell apart.
  // Found through the process tree when nothing else has tied it, since this ask already costs
  // what that costs and is made rarely.
  //
  // Read once for the whole answer. The tree is seconds to read on a loaded machine, and an
  // announcement landing inside that read tied the run for the `pid` field below and not for
  // the reading above it, so one answer said there was no process to ask and named one.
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
  // Where the rest of it is, which nothing said. A long run is capped at `limit` entries and the
  // answer said how many it left out without saying that the whole thing is in a file, uncapped,
  // and readable while the run is still going. A project watching a fifty-minute bench reached
  // instead for Godot's own log, which every engine start rotates away: two of them, started by
  // an upgrade, left it holding 239 bytes of somebody else's output while this file was intact.
  // And what that file cannot answer, since handing somebody a path is also an invitation to
  // watch it. A run is alive or not by the operating system, which is what `running` above is
  // asked of. A file that has stopped growing is a run between prints, and an arm of a bench
  // that prints one row at its end is legitimately silent for minutes. A watcher built on the
  // file declared a bench dead while its process sat there doing what it was asked, which is
  // the shape of every liveness proxy: it fails in the direction of the proxy rather than the
  // direction of the truth.
  if (run.transcript !== null && selected.omitted > 0) {
    notes.push(transcriptNote(run.transcript, going));
  }
  return server.jsonTextResponse({
    running: going,
    exitCode: run.exitCode,
    exitSignal: run.exitSignal ?? undefined,
    through: run.throughEditor ? 'editor' : 'gdharness',
    // The number the game announced, for a run the editor plays: the process is the same one
    // whichever side started it, and null here read as "no process" beside a runtimes list
    // naming it. The reading taken above, or the tie the reading above made, and not a fresh
    // look, so this agrees with what cpu was asked of.
    pid: run.pid ?? announced ?? run.announcedPid ?? null,
    errors: run.log.count('error'),
    warnings: run.log.count('warning'),
    clean: cleanVerdict(run),
    // Said as its own field as well as in the note, so a caller checking one value has one to
    // check: absent means the console was arriving throughout.
    ...lostFlagsOf(run),
    // Three answers and not two. Null is a game this session knows is running. An object is one
    // it knows is held, whether the adapter said so or the runtime did. Absent with
    // heldUnknown beside it is a session that connected after a stop, asked, and could not find
    // out, which is the state a replacement server is in until the game answers something.
    ...hold,
    // Which of the two ways of not running this is, since they call for different things. A
    // run that ended while nothing was watching printed everything below and then stopped
    // being there, and no exit code was collected because nobody was waiting on it.
    ...unwatchedFlagsOf(run),
    restartedFrom: restartsOf(run),
    ...whoseRunFields(run),
    // How long it has been going, and, when asked for, how much of that it spent working. A run
    // that is wedged and a run that is merely slow look the same from outside, and processor
    // time is what separates them: elapsed climbing while it stands still is a game that has
    // stopped doing anything. Absent unless `cpu` asked, and absent where the platform will not
    // say, rather than guessed at. For a run that is over, how long it ran, which needs the
    // moment it ended: counted to now, a run that ended in the morning went on growing all day,
    // so with nobody having seen the end it is left out rather than counted to the answer.
    ...timingOfARun(run),
    cpuSeconds,
    note: notes.length > 0 ? notes.join(' ') : undefined,
    omitted: selected.omitted,
    entries: selected.entries,
  });
}

/**
 * Closes the log of a run that is no longer going and notes whether an exit code can still come. A
 * run another server ended for its memory has that end to say, so no keeper went missing.
 */
function settleARunThatEnded(run: GodotProcess, going: boolean): void {
  if (run.endedUnwatched !== true && !going) {
    run.log.finish();
    run.endedUnwatched = noCodeWillCome(run);
  }
}

/**
 * Who ended a run and whose it is. `endedBy` is what ended it, when that was this server, and
 * null says the run was not ended here, which is an answer rather than the absence of one.
 * `project` is named for a run this server did not start, because the note a run leaves behind is
 * shared by every server using this runtime directory: a caller can see whose run it is.
 * `transcript` is the file the run's output is written to, so watching a long one is reading a
 * file meant to be read rather than racing the engine for one that is not.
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

/** The severity floor a call asked for: error and warning as named, and everything else as info. */
function severityAsked(asked: string | undefined): 'error' | 'warning' | 'info' {
  return asked === 'error' || asked === 'warning' ? asked : 'info';
}

/**
 * The fields that say a run's console is incomplete: the adapter went away while it was going,
 * or the report of the errors it raised was never found. Said as their own fields as well as in
 * the note, so a caller checking one value has one to check: absent means the console was
 * arriving throughout.
 */
function lostFlagsOf(run: GodotProcess): {
  consoleLost: true | undefined;
  errorsUnread: true | undefined;
} {
  return {
    consoleLost: run.consoleLost === true ? true : undefined,
    errorsUnread: errorsUnread(run) ? true : undefined,
  };
}

/**
 * The fields that say which way of not running a run ended in: while nothing was watching, and
 * with no exit code collected because nobody was waiting on the process.
 */
function unwatchedFlagsOf(run: GodotProcess): {
  endedUnwatched: true | undefined;
  exitNotTold: true | undefined;
} {
  return {
    endedUnwatched: run.endedUnwatched === true ? true : undefined,
    exitNotTold: run.exitNotTold === true ? true : undefined,
  };
}

/**
 * When [param run] started and ended and how long it has been going, or went.
 *
 * For a run that is over, how long it ran, which needs the moment it ended: counted to now, a
 * run that ended in the morning went on growing all day, so with nobody having seen the end it
 * is left out rather than counted to the answer.
 */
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

/**
 * The process to ask for [param run]'s processor time and the seconds it has used, when [param
 * wanted] says they were asked for and the run is going.
 */
async function processTimeOf(
  server: GodotServer,
  run: GodotProcess,
  wanted: boolean,
  announced: number | undefined,
): Promise<{ processToAsk: number | null; cpuSeconds: number | undefined }> {
  const processToAsk = wanted
    ? (announced ?? (stillRunning(run) ? await gameProcessOf(server, run) : undefined) ?? run.pid ?? null)
    : null;
  // Six seconds, since a loaded machine is the one whose run somebody is watching for a stall.
  const cpuSeconds =
    wanted && processToAsk !== null && stillRunning(run)
      ? (await processorSecondsOf([processToAsk], 6_000)).get(processToAsk)
      : undefined;
  return { processToAsk, cpuSeconds };
}

/**
 * The note for a processor time that was asked for and cannot be answered, when [param missing]
 * says so and the run is going.
 *
 * Said rather than left out. This is the one reading that separates a bench doing work from a
 * bench parked, and an absent field reads as "the answer is nothing" as easily as "the question
 * could not be put": a caller watching for elapsed climbing while processor time stands still is
 * watching for a number that never arrives. The wait in the same tool says when it cannot fully
 * deliver, and this is the same property.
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

/** The note on how the wait that led to this answer stopped, for an answer that follows a wait. */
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

/** The note for a game that restarted itself, naming the processes the run went on in. */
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
 * Which of the two silences this is. A run gdharness ended and a run that stopped being there
 * print the same nothing and answer with the same exit code, and the difference is the whole
 * question when a bench dies mid-measurement: one of them is this tool's doing and is on the
 * record here, and the other sends the reader to look at their own machine. Said before why
 * there is no code, since who ended it is what that sentence then leans on.
 */
function endedNotes(run: GodotProcess): string[] {
  if (typeof run.endedHere === 'string') {
    return [`This run was ended here, by ${run.endedHere}.`];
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

/**
 * What nothing here ending a run that exited says of its exit. A zero exit is not one of the two
 * silences: nothing kills a process into exiting cleanly, so the game reached its own end and
 * said so. Reported as the same open question it used to be, it read as an incident on every
 * clean finish, which for a bench that prints and quits is every finish it has.
 */
function quitOnItsOwnNote(run: GodotProcess): string {
  if (run.exitCode === 0) {
    return 'This run quit on its own, cleanly: exit code 0.';
  }
  return run.exitSignal === null
    ? 'Nothing here ended this run: it stopped on its own or something outside this server stopped it.'
    : `Nothing here ended this run: something outside this server sent it ${run.exitSignal}, so it has no exit code.`;
}

/** The note for a run that ended while nothing watched, saying why it has no exit code. */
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

/**
 * The note for a run found already playing, rather than one this server started. The log begins
 * where it was picked up, so what is below is not the run from its first line, and a caller who
 * started a bench an hour ago must not read six lines as six lines printed.
 */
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

/** The note for a run whose console went away while it was going, and whether it is back. */
function lostConsoleNotes(server: GodotServer, run: GodotProcess): string[] {
  if (run.consoleLost !== true) {
    return [];
  }
  const back = server.dapClient?.isConnected() === true;
  return [
    `The debug adapter this run's console arrives over went away while the run was going, so what is below has a hole in it and the counts are of what was heard rather than of what was printed. ${back ? 'It is connected again, and the line marking where is in the log.' : 'It is still gone, so nothing further will arrive here.'} The project's own user://logs/godot.log has the rest, and "no entries" here means "not heard" rather than a quiet run.`,
  ];
}

/**
 * The refusal for a stop or a wait whose `projectPath` names a project other than the run's, or
 * null when it names none or the same one.
 *
 * Taken rather than refused outright, since a call copied from the start carries it and the start
 * requires it: refusing it failed a stop that would have done exactly what was meant. Checked
 * rather than ignored, because the one thing it can say is which project's run is meant, and a
 * stop that ended another project's run while being told this one was the worse answer.
 */
export function anotherProjectsRun(
  server: GodotServer,
  runsProject: string | null,
  args: OperationParams,
  act: string,
): ToolResponse | null {
  const project = readNonEmptyString(args, 'projectPath');
  if (project === undefined || runsProject === null || isSameDirectory(runsProject, project)) {
    return null;
  }
  return server.createErrorResponse(
    `The run this server holds is of ${runsProject}, not ${project}, so nothing was ${act}. A run of ${project} is held by the server that started it, in that project's own session.`,
  );
}
