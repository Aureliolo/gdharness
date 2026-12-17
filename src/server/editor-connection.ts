import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { alive } from '../alive.js';
import type { ToolResponse } from '../answer-json.js';
import { announceBridge, serverServing } from '../bridge-announce.js';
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
import { projectInAnotherWorktree } from '../repository.js';
import { settingKeys } from '../resources.js';
import { restartOwed } from '../restart-note.js';
import type { EditorPlay } from '../run-record.js';
import type { GodotServer } from '../server.js';
import { SERVER_VERSION } from '../server-version.js';
import { asParams, type OperationParams, readBoolean, readNumber, readString } from '../tool-args.js';
import { playOf } from './run-facts.js';

export function whatTheLaunchedEditorDropped(server: GodotServer): OperationParams {
  const dropped = server.launch.launchedDropped ?? {};
  server.launch.launchedDropped = null;
  return dropped;
}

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

export async function editorsNotYetConnected(
  server: GodotServer,
  projectPath: string,
): Promise<{ pid: number; startedAt: string | null }[] | undefined> {
  const tree = await processTree();
  if (tree === undefined) {
    return undefined;
  }
  const connected = server.godotBridge.isConnected() ? server.godotBridge.getStatus().editorPid : undefined;
  // A process that ended a moment ago can still be listed: on Windows it stays in the table until
  // termination finishes, after its exit code is set.
  const pids = editorsOfProjectIn(tree, projectPath).filter((pid) => pid !== connected && alive(pid));
  const started = await startTimesOf(pids);
  return pids.map((pid) => {
    const at = started.get(pid) ?? tree.get(pid)?.startedAt;
    return { pid, startedAt: at === undefined ? null : new Date(at).toISOString() };
  });
}

export function anEditorThatCannotConnect(server: GodotServer, projectPath: string): ToolResponse | null {
  if (server.ownProject !== null && !server.godotBridge.serves(projectPath)) {
    return server.createErrorResponse(
      `This server serves ${server.ownProject}, and an editor of ${projectPath} would dial that project's own server rather than this one. With no server of its own it reaches this one and is turned away.`,
      [
        aServerOfItsOwn(projectPath),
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

function aServerOfItsOwn(projectPath: string): string {
  return `Start a gdharness server for that project, with GDHARNESS_PROJECT set to ${projectPath} (an MCP session opened in that directory does), then call editor_launch there`;
}

export async function aWorktreeAdmitted(
  server: GodotServer,
  projectPath: string,
): Promise<ToolResponse | null> {
  const own = server.ownProject;
  if (own === null || server.godotBridge.serves(projectPath)) {
    return null;
  }
  const asked = await projectInAnotherWorktree(own, projectPath);
  const first = `This server serves ${own}, and an editor of ${projectPath} would dial that project's own server rather than this one.`;
  if (asked.answer === 'no') {
    return server.createErrorResponse(
      `${first} Git does not show ${projectPath} as this server's project in another worktree of the same repository, which is the one other folder an editor is opened on from here.`,
      [
        aServerOfItsOwn(projectPath),
        `editor_launch with projectPath ${own} opens the editor this server serves`,
      ],
    );
  }
  if (asked.answer === 'unknown') {
    return server.createErrorResponse(
      `${first} A git worktree of this server's project is opened from here, and git could not say whether ${projectPath} is one: ${asked.why}.`,
      [
        aServerOfItsOwn(projectPath),
        `editor_launch with projectPath ${own} opens the editor this server serves`,
      ],
    );
  }
  const other = await serverServing(projectPath);
  if (other !== null && other.pid !== process.pid) {
    return server.createErrorResponse(
      `${projectPath} is a worktree of this server's project, and gdharness server pid ${other.pid} already serves it, so an editor opened on it would be that server's.`,
      [
        'Open it from the session that server belongs to',
        'Once that server has ended, editor_launch open from here serves the worktree',
      ],
    );
  }
  const status = server.godotBridge.getStatus();
  await announceBridge(projectPath, {
    host: status.host,
    port: server.godotBridge.port,
    version: SERVER_VERSION,
  });
  server.godotBridge.alsoServe(projectPath);
  return null;
}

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

export function editorOnTheBridge(server: GodotServer): string {
  const pid = server.godotBridge.getStatus().editorPid;
  return pid === undefined ? 'the editor on this bridge' : `the editor on this bridge (pid ${pid})`;
}

export const HOLD_PING_MS = 2_000;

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

export const PLAYING_STATUS_MS = 1_000;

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

export async function editorPlayingState(server: GodotServer): Promise<{
  playing: boolean;
  scene: string;
  debugPort: number | undefined;
  play: EditorPlay | null;
} | null> {
  const status = server.godotBridge.getStatus();
  if (!status.connected) {
    return null;
  }
  try {
    const askedAt = Date.now();
    const asked = server.godotBridge.invokeTool('playing_status', {}, { counted: false });
    const answer = await Promise.race([asked, delay(PLAYING_STATUS_MS).then(() => null)]);
    if (answer === null) {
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
    return null;
  }
}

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

export async function launchedEditorIsUp(server: GodotServer): Promise<boolean> {
  const launched = server.launchedEditor;
  if (launched === null || !alive(launched.pid)) {
    return false;
  }
  const now = (await startTimesOf([launched.pid])).get(launched.pid);
  return launched.startedAt === null || now === undefined || now === launched.startedAt;
}

export function editorHasOpen(server: GodotServer, projectPath: string): boolean {
  const open = server.godotBridge.getStatus().projectPath;
  return (
    server.godotBridge.isConnected() &&
    open !== undefined &&
    open !== '' &&
    isSameDirectory(open, projectPath)
  );
}
