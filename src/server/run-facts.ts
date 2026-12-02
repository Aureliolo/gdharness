/** Facts about a held run that several jobs read. */

import { alive } from '../alive.js';
import type { ToolResponse } from '../answer-json.js';
import { CONSOLE_CLOSED, exitCodeText } from '../engine-run.js';
import type { GodotProcess } from '../godot-process.js';
import { type EditorPlay, readRunRecord, sameRun } from '../run-record.js';
import { type OperationParams, readNonEmptyString, readNumber } from '../tool-args.js';

/** Exited with a code or a signal, or with neither where the platform cannot say how a restarted game ended. */
export function exited(run: Pick<GodotProcess, 'exitCode' | 'exitSignal' | 'exitNotTold'>): boolean {
  return run.exitCode !== null || run.exitSignal !== null || run.exitNotTold === true;
}

export function howItExited(run: Pick<GodotProcess, 'exitCode' | 'exitSignal' | 'exitNotTold'>): string {
  if (run.exitNotTold === true && run.exitCode === null && run.exitSignal === null) {
    return `ended with an exit code this platform tells only the parent of a process the game restarted itself into`;
  }
  return run.exitSignal === null
    ? exitCodeText(run.exitCode)
    : `ended by ${run.exitSignal}, with no exit code`;
}

export interface RestartNamed {
  readonly pid: number;
  readonly exitCode: number | null;
  readonly exitSignal?: string;
  readonly endedAt: string;
}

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
 * once the keeper wrote one into the run's note, and says whether it moved. The restart is the
 * same run to whoever started it, and the successor must stay stoppable.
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

/** The editor's debugger relays what a game prints, not what it reports, so errors need the runtime report. */
export function errorsUnread(run: GodotProcess): boolean {
  return run.throughEditor && typeof run.errorReport !== 'string';
}

/**
 * Whether a run was clean, or undefined when what it raised could not all be heard. A count of
 * what arrived says nothing about a source that never arrived.
 */
export function cleanVerdict(run: GodotProcess): boolean | undefined {
  if (run.consoleLost === true || errorsUnread(run)) {
    return undefined;
  }
  return run.log.count('error') === 0;
}

const CRASH_SIGNALS: ReadonlySet<string> = new Set(['SIGSEGV', 'SIGBUS', 'SIGILL', 'SIGFPE', 'SIGABRT']);

/** Godot on Windows can crash as it closes with nothing printed (exit 0xC0000005, empty log). */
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
 * Whether a run is still going. Found already over with no code anywhere is not the same as
 * finished with a collected code, and only a going run is running.
 */
export function stillRunning(run: GodotProcess | null): boolean {
  if (run === null || exited(run) || run.endedUnwatched === true) {
    return false;
  }
  // Settled before any process is asked: the kill lands before the keeper records the exit.
  if (typeof run.endedHere === 'string') {
    return false;
  }
  // A spawned run's keeper, not this server, hears its exit, so the operating system is asked on every
  // answer rather than remembering a start.
  if (!run.throughEditor && run.pid !== null) {
    return alive(run.pid) || (followTheRestart(run) && alive(run.pid));
  }
  // A played run's editor is not always current and kept reporting a game ended from outside. This
  // only turns a yes into a no, since a recycled pid reads as alive anyway.
  if (run.announcedPid !== undefined && !alive(run.announcedPid)) {
    return false;
  }
  return true;
}

export interface RunCall {
  readonly pid?: number | undefined;
  readonly projectPath?: string | undefined;
}

export type RunPick = { readonly run: GodotProcess | null } | { readonly refusal: ToolResponse };

export function runCallOf(args: OperationParams): RunCall {
  return { pid: readNumber(args, 'pid'), projectPath: readNonEmptyString(args, 'projectPath') };
}

export function playOf(answer: OperationParams): EditorPlay | null {
  const play = readNumber(answer, 'play');
  const editorPid = readNumber(answer, 'editorPid');
  return play === undefined || editorPid === undefined ? null : { play, editorPid };
}

/**
 * Whether the editor's current play is a different play from [run]'s, which is then over. A stop
 * and a new play within one moment leave it saying "playing" throughout.
 */
export function playedSince(run: GodotProcess, playing: EditorPlay | null): boolean {
  return (
    run.throughEditor &&
    run.play !== undefined &&
    playing !== null &&
    (playing.play !== run.play.play || playing.editorPid !== run.play.editorPid)
  );
}

export function beganBy(run: Pick<GodotProcess, 'startedAt' | 'startedAtFound'>): number | undefined {
  return run.startedAtFound === true ? undefined : run.startedAt;
}
