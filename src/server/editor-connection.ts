/** Reaching the editor: starting one, waiting for its bridge and reading what it holds. */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { alive } from '../alive.js';
import type { ToolResponse } from '../answer-json.js';
import type { StoppedAt } from '../dap_client.js';
import {
  type EditorOpened,
  type EditorStart,
  editorAddonMissing,
  editorAddonOfAnotherRelease,
  openEditorProcess,
  restartUnderway,
} from '../editor-open.js';
import type { EditorPorts } from '../launch.js';
import { isSameDirectory } from '../paths.js';
import { portFromEnvOrNull } from '../ports.js';
import { editorsOfProjectIn, processTree, startTimesOf } from '../process-children.js';
import { settingKeys } from '../resources.js';
import { restartOwed } from '../restart-note.js';
import type { EditorPlay } from '../run-record.js';
import type { GodotServer } from '../server.js';
import { asParams, type OperationParams, readBoolean, readNumber, readString } from '../tool-args.js';
import { playOf } from './run-facts.js';

/** The comparison made as the launched editor greeted, answered once. */
export function whatTheLaunchedEditorDropped(server: GodotServer): OperationParams {
  const dropped = server.launch.launchedDropped ?? {};
  server.launch.launchedDropped = null;
  return dropped;
}

/** Polls until the bridge is in the state asked for, or until the deadline passes. */
export async function waitForBridge(reached: () => boolean, deadline: number): Promise<boolean> {
  for (;;) {
    if (reached()) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await delay(250);
  }
}

/**
 * The editors of [param projectPath] running and not connected here, with when each started, or
 * undefined when the platform would not list its processes. The connected editor is left out.
 */
export async function editorsNotYetConnected(
  server: GodotServer,
  projectPath: string,
): Promise<{ pid: number; startedAt: string | null }[] | undefined> {
  const tree = await processTree();
  if (tree === undefined) {
    return undefined;
  }
  const connected = server.godotBridge.isConnected() ? server.godotBridge.getStatus().editorPid : undefined;
  // A process ended a moment ago can still be listed: on Windows it stays in the process table
  // until its termination finishes, after its exit code is set, and an editor killed just before
  // the listing was reported as one on its way.
  const pids = editorsOfProjectIn(tree, projectPath).filter((pid) => pid !== connected && alive(pid));
  const started = await startTimesOf(pids);
  return pids.map((pid) => {
    const at = started.get(pid) ?? tree.get(pid)?.startedAt;
    return { pid, startedAt: at === undefined ? null : new Date(at).toISOString() };
  });
}

/**
 * Why an editor opened on [param projectPath] could never reach this server, or null.
 *
 * Opened anyway, the launch answered launched and every status after it said the editor was on
 * its way for as long as the window stayed open: one of another project dials that project's
 * server or is turned away here, one without the editor addon enabled never dials at all, and a
 * restart under way is opening one already. A launch also clears the project's editor log and
 * restart note, which for another project are that project's server's.
 */
export function anEditorThatCannotConnect(server: GodotServer, projectPath: string): ToolResponse | null {
  if (server.ownProject !== null && !isSameDirectory(server.ownProject, projectPath)) {
    return server.createErrorResponse(
      `This server serves ${server.ownProject}, and an editor of ${projectPath} would dial that project's own server rather than this one.`,
      [
        "Open it from that project's own gdharness session",
        `editor_launch with projectPath ${server.ownProject} opens the editor this server serves`,
      ],
    );
  }
  const missing = editorAddonMissing(projectPath);
  if (missing !== null) {
    return server.createErrorResponse(
      `${missing.why}, so an editor opened on it would never reach this server.`,
      missing.remedies,
    );
  }
  const another = editorAddonOfAnotherRelease(projectPath);
  if (another !== null) {
    return server.createErrorResponse(
      `${another.why}, so an editor opened on it would be asked nothing but to quit.`,
      another.remedies,
    );
  }
  const owed = restartOwed(projectPath);
  if (owed !== null && restartUnderway(owed)) {
    return server.createErrorResponse(
      `A restart of this project's editor is under way: gdharness server pid ${owed.byPid} asked it to quit at ${owed.quitAt} and is starting it again, so opening another would put two editors on one project.`,
      ['editor_status says when it has connected'],
    );
  }
  return null;
}

/**
 * Starts an editor on a project, on the ports named, and answers the process or what stopped it.
 *
 * Shared with the restart, because they are the same act. The engine consumes the arguments an
 * editor was started with and hands none of them back, so the only thing that can bring one back
 * as itself is whatever wrote those arguments in the first place.
 */
export async function openAnEditor(
  server: GodotServer,
  engine: string,
  projectPath: string,
  ports: EditorPorts,
  start: EditorStart,
): Promise<EditorOpened> {
  const opened = await openEditorProcess(engine, projectPath, ports, start);
  if (opened.pid === null) {
    return opened;
  }
  // Remembered so that "nothing is coming" and "the editor this server just started is still
  // importing" stop being the same answer. The grace window is measured from the bridge taking
  // its port, which is the right reference for an editor that was already up and has to notice,
  // and no reference at all for one started afterwards: a launch on a server that has been up
  // longer than the window reads as final the moment it returns.
  //
  // The pid with the time it started, because a pid alone is only good while the process holds
  // it: an editor that exited without connecting left its number behind, and a later process the
  // operating system handed it to answered yes, so the server reported an editor still on its way
  // and named a pid belonging to something else. The launcher leaves no handle to ask instead.
  server.launchedEditor = {
    pid: opened.pid,
    startedAt: opened.startedAt,
    projectPath,
    arguments: opened.arguments,
    start,
  };
  server.closedHere = null;
  return opened;
}

/**
 * The editor connected to this bridge, by its process id when it gave one: a refusal naming
 * only "the editor" sent a caller looking for an editor window when what held the bridge was a
 * headless engine run with no window at all.
 */
export function editorOnTheBridge(server: GodotServer): string {
  const pid = server.godotBridge.getStatus().editorPid;
  return pid === undefined ? 'the editor on this bridge' : `the editor on this bridge (pid ${pid})`;
}

/**
 * How long a game gets to answer a ping before it is taken for held. A running game answers in
 * milliseconds and a held one never does, so this is the wait for the second answer and it is paid
 * only by a session that could not learn the state from the adapter.
 */
export const HOLD_PING_MS = 2_000;

/**
 * Why a game is sitting still, as a clause: the adapter's reason, and its own words for an error.
 *
 * Godot reports `breakpoint`, `step` and `exception`; `attached` is this side's word for a hold
 * found by asking rather than told. Anything else is passed through as the adapter said it.
 */
export function describeHalt(halt: StoppedAt): string {
  switch (halt.reason) {
    case 'breakpoint':
      return 'at a breakpoint';
    case 'step':
      return 'after a step';
    case 'exception':
      return halt.text === '' ? 'on an error' : `on an error: ${halt.text}`;
    case 'attached':
      return 'held when this session attached';
    default:
      return `stopped with reason "${halt.reason}"`;
  }
}

/**
 * How long `editor_status` waits for an editor to say what it is playing.
 *
 * Short because it is a status call over a local socket answered from a field the editor already
 * holds, and because the alternative is what the version check used to hide: an editor that does
 * not serve this tool leaves the request outstanding for the whole tool timeout and the status call
 * waits behind it. A second is many times longer than an answer takes and far less than a caller
 * would wait to be told nothing.
 */
export const PLAYING_STATUS_MS = 1_000;

/**
 * Which port to talk to: one named on purpose, then the one the connected editor says it serves,
 * then the default.
 *
 * Godot keeps the language server and the debug adapter on one port each for the whole machine,
 * so a second editor is moved off them when this server opens it. Following what the editor
 * reports is what makes that work for an editor this server did not open, and across a harness
 * reconnect, where the assignment was made by a process that is gone.
 */
export function editorServes(
  server: GodotServer,
  field: 'lspPort' | 'dapPort',
  variable: string,
  fallback: number,
): number {
  const fromEnv = portFromEnvOrNull(variable);
  if (fromEnv !== null) {
    return fromEnv;
  }
  const status = server.godotBridge.getStatus();
  return (status.connected ? status[field] : undefined) ?? fallback;
}

/**
 * What the editor is playing, which is the half this server cannot see for itself.
 *
 * A game started from the editor's own play button belongs to no process here, so without
 * asking, editor_status reports nothing running while a game is on screen. Answered only by
 * an editor holding this version's addon: the bridge asks another release's nothing, and the
 * staleNote in the same payload is what says why the answer is missing.
 */
export async function editorPlayingState(server: GodotServer): Promise<{
  playing: boolean;
  scene: string;
  debugPort: number | undefined;
  play: EditorPlay | null;
} | null> {
  const status = server.godotBridge.getStatus();
  // Waited for briefly, because an editor that does not answer this call at all leaves the request
  // outstanding for the whole tool timeout, and `editor_status` waits on it: two fixtures with a
  // greeting editor that serves no tools timed out at twenty seconds. This is a status call on a
  // local socket, and an editor that has not replied in a moment is one with nothing to say here.
  if (!status.connected) {
    return null;
  }
  try {
    const askedAt = Date.now();
    const asked = server.godotBridge.invokeTool('playing_status', {}, { counted: false });
    const answer = await Promise.race([asked, delay(PLAYING_STATUS_MS).then(() => null)]);
    if (answer === null) {
      // Logged with how late the answer was, when it comes, because a status the editor
      // answers late reads exactly like one it never answered, and the two send a reader to
      // different places: a start on the Windows leg sat nine seconds on a played game the
      // editor had already said was over, and nothing in the log said which.
      server.logDebug(`playing_status did not answer within ${PLAYING_STATUS_MS}ms`);
      asked
        .then(() => {
          server.logDebug(`playing_status answered after ${Date.now() - askedAt}ms`);
        })
        .catch(() => undefined);
      return null;
    }
    return {
      playing: readBoolean(asParams(answer), 'playing') ?? false,
      scene: readString(asParams(answer), 'scenePath') ?? '',
      debugPort: readNumber(asParams(answer), 'debugPort'),
      play: playOf(asParams(answer)),
    };
  } catch {
    // The editor is there but did not answer this one, which the connection fields already
    // describe. A status call is not the place to fail over its own extra question.
    return null;
  }
}

/**
 * What project.godot names right now, or null when it could not be read.
 *
 * Null rather than an empty map, because the two are opposite answers to the question this feeds.
 * An empty map says the file was read and names nothing, and a comparison against it reports that
 * nothing was dropped. A file that could not be read supports no such conclusion, and returning
 * the same value for both is how "nothing was lost" gets said about a reading that never happened.
 * What that costs is the one thing this report exists for: a key pinned at its own default is
 * dropped on save, and nothing else will ever say it has gone.
 */
export function settingKeysOf(projectPath: string | undefined): Map<string, unknown> | null {
  if (projectPath === undefined) {
    return null;
  }
  try {
    return settingKeys(readFileSync(join(projectPath, 'project.godot'), 'utf8'));
  } catch {
    return null;
  }
}

export function editorHasAnotherThan(server: GodotServer, projectPath: string): boolean {
  const open = server.godotBridge.getStatus().projectPath;
  return (
    server.godotBridge.isConnected() &&
    open !== undefined &&
    open !== '' &&
    !isSameDirectory(open, projectPath)
  );
}

/**
 * Whether the editor this server started is still running: its pid alive, and still the process
 * that started when the editor did.
 *
 * The start time is what a reused number cannot share, since a pid is handed out again only after
 * its holder has gone. Where the platform will not say when a process started, the pid alone is
 * what is left, which is the reading this used to make and the one that named another process's
 * number as an editor on its way.
 */
export async function launchedEditorIsUp(server: GodotServer): Promise<boolean> {
  const launched = server.launchedEditor;
  if (launched === null || !alive(launched.pid)) {
    return false;
  }
  const now = (await startTimesOf([launched.pid])).get(launched.pid);
  return launched.startedAt === null || now === undefined || now === launched.startedAt;
}

/** Whether the editor on the bridge has [param projectPath] open. */
export function editorHasOpen(server: GodotServer, projectPath: string): boolean {
  const open = server.godotBridge.getStatus().projectPath;
  return (
    server.godotBridge.isConnected() &&
    open !== undefined &&
    open !== '' &&
    isSameDirectory(open, projectPath)
  );
}
