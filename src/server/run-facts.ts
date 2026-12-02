/** Facts about a held run that several jobs read. */

import { alive } from '../alive.js';
import type { ToolResponse } from '../answer-json.js';
import { CONSOLE_CLOSED, exitCodeText } from '../engine-run.js';
import type { GodotProcess } from '../godot-process.js';
import { type EditorPlay, readRunRecord, sameRun } from '../run-record.js';
import { type OperationParams, readNonEmptyString, readNumber } from '../tool-args.js';

/**
 * Whether the process has exited, with a code or to a signal, or with neither where the platform
 * would not tell the keeper how a process the game restarted into ended.
 */
export function exited(run: Pick<GodotProcess, 'exitCode' | 'exitSignal' | 'exitNotTold'>): boolean {
  return run.exitCode !== null || run.exitSignal !== null || run.exitNotTold === true;
}

/** How a process that has exited ended, for a sentence. */
export function howItExited(run: Pick<GodotProcess, 'exitCode' | 'exitSignal' | 'exitNotTold'>): string {
  if (run.exitNotTold === true && run.exitCode === null && run.exitSignal === null) {
    return `ended with an exit code this platform tells only the parent of a process the game restarted itself into`;
  }
  return run.exitSignal === null
    ? exitCodeText(run.exitCode)
    : `ended by ${run.exitSignal}, with no exit code`;
}

/** A process that carried a run before it restarted itself, as an answer names it. */
export interface RestartNamed {
  readonly pid: number;
  readonly exitCode: number | null;
  readonly exitSignal?: string;
  readonly endedAt: string;
}

/** The processes that carried [param run] before its current one, oldest first, or undefined. */
export function restartsOf(run: GodotProcess): RestartNamed[] | undefined {
  if (run.restartedFrom === undefined || run.restartedFrom.length === 0) {
    return undefined;
  }
  return run.restartedFrom.map((one) => ({
    pid: one.pid,
    exitCode: one.exitCode ?? null,
    ...(one.exitSignal === undefined ? {} : { exitSignal: one.exitSignal }),
    endedAt: new Date(one.endedAt).toISOString(),
  }));
}

/**
 * Moves [param run] onto the process its game restarted itself into (`OS.set_restart_on_exit`),
 * when the keeper holding it has written one into the run's note, and says whether it moved.
 *
 * The keeper finds the successor once the game has exited and follows it, so the run goes on in it:
 * a game switching its renderer at its next start is the same run to whoever started it. Without
 * this, the run was reported over with the first process's clean exit, and nothing could stop the
 * successor, which once sat on a hidden desktop for hours holding a file a later export needed.
 */

export function followTheRestart(run: GodotProcess): boolean {
  if (run.throughEditor || run.pid === null || run.projectPath === null) {
    return false;
  }
  const record = readRunRecord(run.projectPath, undefined, run.savesIn);
  const from = record?.restartedFrom ?? [];
  const at = from.findIndex((one) => one.pid === run.pid);
  if (record === null || !sameRun(run, record) || record.pid === run.pid || at === -1) {
    return false;
  }
  for (const [index, one] of from.slice(at).entries()) {
    const into = from[at + index + 1]?.pid ?? record.pid;
    const unread =
      process.platform === 'win32'
        ? ` What pid ${into} prints does not reach this run's transcript, since on Windows the engine gives the process it restarts into no copy of its output.`
        : '';
    run.log.record(
      'info',
      `The game restarted itself: pid ${one.pid} ended (${howItExited({ exitCode: one.exitCode ?? null, exitSignal: one.exitSignal ?? null })}) having started pid ${into}, which carries the run on.${unread}`,
    );
  }
  run.pid = record.pid;
  run.startedBy = record.startedBy;
  run.restartedFrom = from;
  delete run.announcedPid;
  delete run.gamePid;
  return true;
}

/**
 * Whether a played run's errors reach nothing here: the editor's debugger relays what a game prints
 * and not what it reports, so its `push_error` and the engine's own errors arrive only through the
 * report the runtime addon writes, and none was found for it.
 */
export function errorsUnread(run: GodotProcess): boolean {
  return run.throughEditor && typeof run.errorReport !== 'string';
}

/**
 * Whether a run was clean, or undefined when what it raised could not all be heard.
 *
 * Clean is the field a gate reads, and a count of what arrived says nothing about a source that
 * never arrived or stopped arriving: a played game with no runtime report was answered clean with
 * every error it raised unread.
 */
export function cleanVerdict(run: GodotProcess): boolean | undefined {
  if (run.consoleLost === true || errorsUnread(run)) {
    return undefined;
  }
  return run.log.count('error') === 0;
}

/** Signals an engine ends on only when it crashes, as against the ones a stop sends. */
const CRASH_SIGNALS: ReadonlySet<string> = new Set(['SIGSEGV', 'SIGBUS', 'SIGILL', 'SIGFPE', 'SIGABRT']);

/**
 * An error entry for a run that ended in a crash its log holds no report of, entered once. Godot
 * on Windows can crash as it closes with nothing printed: measured, a game closed through the
 * runtime exited 0xC0000005 with an empty log, and was answered clean.
 */
export function enterASilentCrash(run: Pick<GodotProcess, 'exitCode' | 'exitSignal' | 'log'>): void {
  if (run.log.crashReport() !== undefined) {
    return;
  }
  const code = run.exitCode === null ? null : run.exitCode >>> 0;
  const signal = run.exitSignal ?? null;
  const text =
    code !== null && code >= 0xc0000000 && code !== CONSOLE_CLOSED
      ? `The engine ended with ${exitCodeText(code)}. It printed no crash report.`
      : signal !== null && CRASH_SIGNALS.has(signal)
        ? `The engine crashed on ${signal}. It printed no crash report.`
        : null;
  if (text !== null && !run.log.all.some((entry) => entry.text === text)) {
    run.log.record('error', text);
  }
}

/**
 * Whether a run is still going.
 *
 * Three states rather than two: going, finished with a code somebody collected, and found already
 * over with no code anywhere because no server was waiting on it. Only the first is running, and
 * the third must never read as the second.
 */
export function stillRunning(run: GodotProcess | null): boolean {
  if (run === null || exited(run) || run.endedUnwatched === true) {
    return false;
  }
  // Ended here, which is settled before any process is asked: the kill lands a moment before the
  // keeper records the exit, and a played run's only other source is the editor's word.
  if (typeof run.endedHere === 'string') {
    return false;
  }
  // A spawned run is held by its keeper rather than by this server, so nothing here is listening
  // for it to exit. Asked of the operating system on every answer rather than remembered from when
  // it was started or picked up, or a bench that finished an hour ago goes on being reported as
  // running and whoever is polling for it to end never hears that it has.
  if (!run.throughEditor && run.pid !== null) {
    return alive(run.pid) || (followTheRestart(run) && alive(run.pid));
  }
  // A played run that announced itself, asked of the operating system. The editor is the usual
  // source for these and it is not always there and not always current: it went on reporting a game
  // whose process had been ended from outside. A process that is gone is gone whoever believes
  // otherwise, and this only ever turns a yes into a no: a number that has come round to something
  // else reads as alive, which is what the line below answers anyway.
  if (run.announcedPid !== undefined && !alive(run.announcedPid)) {
    return false;
  }
  return true;
}

/** What a call says of the run it means: the process it names and the project it names. */
export interface RunCall {
  readonly pid?: number | undefined;
  readonly projectPath?: string | undefined;
}

/** The run a call means, or the refusal for a call that could mean several. */
export type RunPick = { readonly run: GodotProcess | null } | { readonly refusal: ToolResponse };

/** The run a call's `pid` and `projectPath` arguments mean. */
export function runCallOf(args: OperationParams): RunCall {
  return { pid: readNumber(args, 'pid'), projectPath: readNonEmptyString(args, 'projectPath') };
}

/** Which play an editor's answer is about, or null for an answer that does not say, which is malformed. */
export function playOf(answer: OperationParams): EditorPlay | null {
  const play = readNumber(answer, 'play');
  const editorPid = readNumber(answer, 'editorPid');
  return play === undefined || editorPid === undefined ? null : { play, editorPid };
}

/**
 * Whether [playing], the play an editor says it is in, is a different play from [run]'s, which is
 * then over: an editor plays one game at a time. False when either side cannot say which play it
 * is. A stop and a new play inside one moment leave the editor saying "playing" throughout, and
 * that word alone kept the ended run as the current one and gave the new play its console.
 */
export function playedSince(run: GodotProcess, playing: EditorPlay | null): boolean {
  return (
    run.throughEditor &&
    run.play !== undefined &&
    playing !== null &&
    (playing.play !== run.play.play || playing.editorPid !== run.play.editorPid)
  );
}

/**
 * A time [param run]'s processes all began after, for judging the links of one that has gone: when
 * its start was asked for, or undefined when the run was found rather than started.
 */
export function beganBy(run: Pick<GodotProcess, 'startedAt' | 'startedAtFound'>): number | undefined {
  return run.startedAtFound === true ? undefined : run.startedAt;
}
