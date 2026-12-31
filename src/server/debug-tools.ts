import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import type { ToolResponse } from '../answer-json.js';
import { writeBreakpointNoteAsync } from '../breakpoint-note.js';
import type { GodotDAPClient } from '../dap-client.js';
import type { DebugRequest } from '../debug-requests.js';
import { READ_MS } from '../debug-requests.js';
import { dictionary } from '../dictionary.js';
import { errorMessage } from '../errors.js';
import { codeOf } from '../gdscript-regions.js';
import { neverStopsOn } from '../gdscript-stops.js';
import type { GodotProcess } from '../godot-process.js';
import { askTheKeepersDebugger } from '../keeper-channel.js';
import {
  diffAnswer,
  isSnapshotCounts,
  type KeptSnapshot,
  mismatchedRuns,
  SnapshotStore,
  SPAWNING_START,
  snapshotAnswer,
} from '../object-snapshot.js';
import { isSameDirectory, listedSpelling, realAsFarAsItExists, resolveWithinProject } from '../paths.js';
import { lateAnswer } from '../runtime-client.js';
import type { GodotServer } from '../server.js';
import {
  asParams,
  type OperationParams,
  readNonEmptyString,
  readPositiveNumber,
  readString,
} from '../tool-args.js';
import { isCsharp } from './csharp-scripts.js';
import { editorHasAnotherThan } from './editor-connection.js';
import { evaluateInAPlayedGame } from './editor-play.js';
import { holdOf } from './game-hold.js';
import { pickRun } from './game-pick.js';
import {
  askTheKeptGame,
  breakpointsAsProjectSpells,
  breakpointsAtRisk,
  dap,
  dapHoldingBreakpointsOf,
  handleDAP,
  KEEPER_DEBUG_MS,
  keptRun,
} from './language-servers.js';
import { type Checked, checkedProject } from './project-checks.js';
import { PATH_SOLUTIONS, projectSpelling } from './refusals.js';
import { exited, howItExited, runCallOf } from './run-facts.js';
import { runStillGoing } from './run-polling.js';
import { missingScript } from './script-targets.js';

export class DebugState {
  readonly objectSnapshots = new SnapshotStore();
}

function keptStateRequest(op: string, args: OperationParams): DebugRequest {
  if (op === 'output' || op === 'messages') {
    return { op };
  }
  const frame = typeof args['frameId'] === 'number' ? args['frameId'] : 0;
  if (op === 'variables') {
    return { op: 'variables', frame };
  }
  if (op === 'evaluate') {
    return { op: 'evaluate', frame, expression: readString(args, 'expression') ?? '' };
  }
  return { op: 'stack' };
}

function keptGameRequest(tool: string, op: string, args: OperationParams): DebugRequest {
  if (tool === 'debug_state') {
    return keptStateRequest(op, args);
  }
  switch (op) {
    case 'pause':
      return { op: 'pause' };
    case 'step_over':
      return { op: 'resume', how: 'next' };
    case 'step_into':
      return { op: 'resume', how: 'step' };
    case 'step_out':
      return { op: 'resume', how: 'out' };
    default:
      return { op: 'resume', how: 'continue' };
  }
}

const SNAPSHOT_ASK_MS = 120_000;

function lineNothingStopsOn(absolutePath: string, relativePath: string, line: number): string | null {
  const text = readFileSync(absolutePath, 'utf8');
  const count = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  if (line > count) {
    return `res://${relativePath} has ${count} line${count === 1 ? '' : 's'}, so there is no line ${line} to stop on.`;
  }
  const code = codeOf(text);
  const lines = code.split('\n');
  const stops = (at: number): boolean =>
    (lines[at - 1] ?? '').trim() !== '' && neverStopsOn(text, at, code) === null;
  if (stops(line)) {
    return null;
  }
  let next = line + 1;
  while (next <= lines.length && !stops(next)) {
    next += 1;
  }
  const after =
    next > lines.length ? ', and no line after it is one' : `. The next line it stops on is ${next}`;
  const at = `res://${relativePath} line ${line}`;
  if ((lines[line - 1] ?? '').trim() === '') {
    return `${at} holds no code, so nothing stops there${after}.`;
  }
  const never = neverStopsOn(text, line, code);
  if (never?.kind === 'continuation' && stops(never.of)) {
    return `${at} continues the statement that starts on line ${never.of}, and the engine stops only where a statement starts, so nothing stops there. A breakpoint on line ${never.of} stops before that statement runs.`;
  }
  const why =
    never?.kind === 'else'
      ? 'is an else, which the engine passes without stopping: it stops on the statements under it'
      : 'declares rather than runs, and the engine stops only on statements and on member variables with a type or a value, so nothing stops there';
  return `${at} ${why}${after}.`;
}

const DEBUG_STATE_CALLS: Readonly<Record<string, string>> = dictionary({
  stack: 'dap_get_stack_trace',
  output: 'dap_get_output',
  variables: 'dap_get_variables',
  evaluate: 'dap_evaluate',
});

interface BreakpointCall {
  readonly op: string;
  readonly args: OperationParams;
  readonly project: { readonly value: { readonly path: string } };
  readonly session: GodotDAPClient;
  readonly located: { readonly relativePath: string; readonly absolutePath: string };
  readonly scriptPath: string;
  readonly line: number;
  readonly lineNotChecked?: string;
}

function runningGameSaid(
  told: NonNullable<Awaited<ReturnType<typeof askTheKeepersDebugger>>>,
  op: string,
  pid: number | string,
): string {
  if ('unreached' in told || typeof told['refused'] === 'string') {
    return `The game this server started is running, and its debugger was not told: ${String('unreached' in told ? told.unreached : told['refused'])}. It takes the line when it is started again.`;
  }
  if (told['taken'] === false) {
    return `Told to the running game (pid ${pid}), which this server started, and not taken by it within ${READ_MS / 1000}s: a game reads its debugger between frames and every 2048 lines of script, so one inside a long frame takes the change once that frame ends.`;
  }
  return op === 'set'
    ? `Told to the running game (pid ${pid}), which this server started, and taken by it: anything it runs from now on stops there.`
    : `Told to the running game (pid ${pid}), which this server started, and taken by it: it no longer stops on that line.`;
}

export async function dispatchDebugTool(
  server: GodotServer,
  tool: string,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  switch (tool) {
    case 'debug_breakpoint':
      return await handleDebugBreakpoint(server, op, args);
    case 'debug_control':
    case 'debug_state':
      return await handleDebugSession(server, tool, op, args);
    case 'debug_objects':
      return await handleDebugObjects(server, op, args);
    default:
      throw new ProtocolError(ProtocolErrorCode.MethodNotFound, `Unknown tool: ${tool}`);
  }
}

async function handleDebugBreakpoint(
  server: GodotServer,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  if (op === 'list') {
    const session = dapHoldingBreakpointsOf(server, project.value.path);
    const editor = editorHasProject(server, project.value.path);
    return server.jsonTextResponse({
      held: breakpointsAsProjectSpells(project.value.path, session.breakpointsHeld()),
      ...(editor
        ? {
            setInEditor: breakpointsAsProjectSpells(project.value.path, session.breakpointsInEditor()),
            ...breakpointsAtRisk(server),
          }
        : {}),
    });
  }
  return await setOrRemoveBreakpoint(server, op, args, project);
}

async function setOrRemoveBreakpoint(
  server: GodotServer,
  op: string,
  args: OperationParams,
  project: { readonly value: { readonly path: string } },
): Promise<ToolResponse> {
  const given = readString(args, 'scriptPath') ?? '';
  const located = resolveWithinProject(project.value.path, given, { forTheEngine: true });
  if (!located.ok) {
    return server.createErrorResponse(located.reason, PATH_SOLUTIONS);
  }
  // The adapter refuses a path not starting with the project's real root, and on macOS
  // /var/folders is /private/var/folders.
  const session = dapHoldingBreakpointsOf(server, project.value.path);
  const root = realAsFarAsItExists(project.value.path);
  const scriptPath = join(root, listedSpelling(root, located.relativePath));
  const line = readPositiveNumber(args, 'line');
  if (line === undefined) {
    return server.createErrorResponse('line is required: the one-based line to stop on.');
  }
  if (op === 'set' && isCsharp(given)) {
    return server.createErrorResponse(
      'No C# breakpoint can be set yet: to see what the script holds at that line, print it there with GD.Print and read editor_output, or read the node with runtime_inspect while the game runs.',
    );
  }
  const checked = op === 'set' ? checkedSetLine(server, project.value.path, given, located, line) : {};
  if ('refusal' in checked) {
    return checked.refusal;
  }
  return await applyBreakpoint(server, { op, args, project, session, located, scriptPath, line, ...checked });
}

function checkedSetLine(
  server: GodotServer,
  projectPath: string,
  given: string,
  located: { readonly relativePath: string; readonly absolutePath: string },
  line: number,
): { refusal: ToolResponse } | { lineNotChecked?: string } {
  const gate = resolveWithinProject(projectPath, given);
  const link = gate.ok ? null : (gate.link ?? null);
  if (!existsSync(located.absolutePath)) {
    if (!gate.ok && link !== null && !existsSync(join(projectPath, link.slice('res://'.length)))) {
      return { refusal: server.createErrorResponse(gate.reason, PATH_SOLUTIONS) };
    }
    return { refusal: missingScript(server, projectPath, located.relativePath) };
  }
  if (link === null) {
    if (statSync(located.absolutePath, { throwIfNoEntry: false })?.isDirectory() === true) {
      return {
        refusal: server.createErrorResponse(`res://${located.relativePath} is a folder, not a script.`),
      };
    }
    const nothing = lineNothingStopsOn(located.absolutePath, located.relativePath, line);
    return nothing === null ? {} : { refusal: server.createErrorResponse(nothing) };
  }
  const root = realAsFarAsItExists(projectPath);
  const linkSteps = listedSpelling(root, link.slice('res://'.length).replace(/\/$/, ''));
  const script = projectSpelling(projectPath, join(root, listedSpelling(root, located.relativePath)));
  return {
    lineNotChecked: `Line ${line} of ${script} was not checked, since the script lies behind the link res://${linkSteps}${link.endsWith('/') ? '/' : ''}, which leads out of the project.`,
  };
}

function editorHasProject(server: GodotServer, projectPath: string): boolean {
  return server.godotBridge.isConnected() && !editorHasAnotherThan(server, projectPath);
}

async function applyBreakpoint(server: GodotServer, call: BreakpointCall): Promise<ToolResponse> {
  const { op, args, session, located, scriptPath, line } = call;
  const editor = editorHasProject(server, call.project.value.path);
  let answer: Record<string, unknown>;
  if (editor) {
    const answered = await handleDAP(server, op === 'set' ? 'dap_set_breakpoint' : 'dap_remove_breakpoint', {
      ...args,
      scriptPath,
    });
    if (answered.isError === true) {
      return answered;
    }
    answer = asParams(JSON.parse(answered.content[0]?.text ?? '{}'));
  } else if (op === 'set') {
    session.holdBreakpoints([{ scriptPath, lines: [line] }]);
    answer = { set: true };
  } else {
    answer = session.forgetBreakpoint(scriptPath, line)
      ? { removed: true }
      : {
          removed: false,
          why: `No breakpoint was held on line ${line} of res://${located.relativePath}, so there was nothing to remove. held lists the ones that are.`,
        };
  }
  return await breakpointResponse(server, call, editor, answer);
}

function noEditorForBreakpoints(server: GodotServer): string {
  return server.godotBridge.isConnected()
    ? `The connected editor has another project open (${server.godotBridge.getStatus().projectPath ?? ''})`
    : 'No editor is connected';
}

async function breakpointResponse(
  server: GodotServer,
  call: BreakpointCall,
  editor: boolean,
  answer: Record<string, unknown>,
): Promise<ToolResponse> {
  const { op, project, session, scriptPath, line } = call;
  const held = session.breakpointsHeld();
  await writeBreakpointNoteAsync(project.value.path, held);
  const picked = pickRun(server, { ...runCallOf(call.args), projectPath: project.value.path });
  const running = 'run' in picked ? keptRun(picked.run) : null;
  const kept =
    running === null ||
    (typeof running.projectPath === 'string' && !isSameDirectory(running.projectPath, project.value.path))
      ? null
      : running;
  const told =
    kept === null
      ? null
      : await askTheKeepersDebugger(
          kept.keeper,
          {
            op: 'breakpoint',
            script: projectSpelling(project.value.path, scriptPath),
            line,
            set: op === 'set',
          },
          KEEPER_DEBUG_MS,
        );
  return server.jsonTextResponse({
    ...answer,
    ...(call.lineNotChecked === undefined ? {} : { lineNotChecked: call.lineNotChecked }),
    held: breakpointsAsProjectSpells(project.value.path, held),
    ...(editor
      ? {
          setInEditor: breakpointsAsProjectSpells(project.value.path, session.breakpointsInEditor()),
        }
      : {}),
    ...(told === null ? {} : { runningGame: runningGameSaid(told, op, kept?.pid ?? '?') }),
    ...('refusal' in picked
      ? {
          runningGame:
            'Several runs are going, so none was told. Call again with pid to hand the line to one of them.',
        }
      : {}),
    note: editor
      ? 'The editor keeps a breakpoint set this way for one play. Every breakpoint held here is sent again before each play editor_run starts, handed to every game this server starts itself, and kept in the project for the server after a reconnect.'
      : held.length === 0
        ? `${noEditorForBreakpoints(server)} and no breakpoint is held here, so the next game this server starts and the next editor to connect are given none.`
        : `${noEditorForBreakpoints(server)}, so the breakpoints under held are kept here: every game this server starts is handed them as it starts, an editor that connects is sent them before its first play, and they are kept in the project for the server after a reconnect.`,
    ...(editor ? breakpointsAtRisk(server) : {}),
  });
}

async function handleDebugObjects(
  server: GodotServer,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  if (op !== 'diff') {
    const taken = await takeObjectSnapshot(server, args);
    return 'refusal' in taken ? taken.refusal : server.jsonTextResponse(snapshotAnswer(taken));
  }
  const before = server.debug.objectSnapshots.find(readString(args, 'before') ?? '');
  if ('refused' in before) {
    return server.createErrorResponse(before.refused, [...before.solutions]);
  }
  const afterId = readNonEmptyString(args, 'after');
  const after =
    afterId === undefined
      ? await takeObjectSnapshot(server, args)
      : server.debug.objectSnapshots.find(afterId);
  if ('refusal' in after) {
    return after.refusal;
  }
  if ('refused' in after) {
    return server.createErrorResponse(after.refused, [...after.solutions]);
  }
  const refused = mismatchedRuns(before, after);
  if (refused !== null) {
    return server.createErrorResponse(refused.refused, [...refused.solutions]);
  }
  return server.jsonTextResponse(diffAnswer(before, after));
}

async function takeObjectSnapshot(
  server: GodotServer,
  args: OperationParams,
): Promise<KeptSnapshot | { refusal: ToolResponse }> {
  const picked = pickRun(server, runCallOf(args));
  if ('refusal' in picked) {
    return picked;
  }
  const kept = keptRun(picked.run);
  if (kept === null) {
    return { refusal: noSnapshotToTake(server, picked.run) };
  }
  const answered = await askTheKeepersDebugger(kept.keeper, { op: 'snapshot' }, SNAPSHOT_ASK_MS);
  if ('unreached' in answered) {
    return {
      refusal: server.createErrorResponse(
        `The debugger of the running game did not answer: ${String(answered.unreached)}.`,
        ['editor_status says whether it is still running'],
      ),
    };
  }
  if (typeof answered['refused'] === 'string') {
    const next = answered['next'];
    return {
      refusal: server.createErrorResponse(answered['refused'], typeof next === 'string' ? [next] : []),
    };
  }
  if (!isSnapshotCounts(answered)) {
    return {
      refusal: server.createErrorResponse(
        `The game's debugger answered a snapshot with ${JSON.stringify(answered).slice(0, 200)}, which holds no counts.`,
      ),
    };
  }
  return server.debug.objectSnapshots.keep(kept.keeper, kept.pid, answered, kept.projectPath ?? '');
}

function noSnapshotToTake(server: GodotServer, game: GodotProcess | null): ToolResponse {
  const start = SPAWNING_START;
  if (game?.throughEditor === true && !exited(game)) {
    return server.createErrorResponse(
      "The game is one the editor plays, so the editor is its debugger, and the editor's ObjectDB Profiler answers every snapshot such a game sends in its own way.",
      [
        `editor_run stop, then ${start}`,
        "The editor's ObjectDB Profiler tab takes and compares snapshots of the played game by hand",
      ],
    );
  }
  return server.createErrorResponse(
    game === null || exited(game)
      ? 'No game is running, so there are no objects to count.'
      : 'The running game has no debugger here to ask for a snapshot.',
    [start],
  );
}

async function handleDebugSession(
  server: GodotServer,
  tool: string,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  if (op === 'evaluate') {
    for (const requestId of server.runtimeCalls.heldWhilePending) {
      if (lateAnswer(requestId)?.state === 'waiting') {
        server.runtimeCalls.evaluatedWhilePending.add(requestId);
      }
    }
  }
  const picked = pickRun(server, runCallOf(args));
  if ('refusal' in picked) {
    return picked.refusal;
  }
  const kept = keptRun(picked.run);
  if (kept !== null) {
    return await askTheKeptGame(server, kept.keeper, keptGameRequest(tool, op, args), kept.projectPath ?? '');
  }
  return await debugWithoutAKeptGame(server, tool, op, args, picked.run);
}

async function debugWithoutAKeptGame(
  server: GodotServer,
  tool: string,
  op: string,
  args: OperationParams,
  last: GodotProcess | null,
): Promise<ToolResponse> {
  if (
    tool === 'debug_state' &&
    op === 'output' &&
    last !== null &&
    !last.throughEditor &&
    last.keeper !== undefined
  ) {
    return server.createErrorResponse(
      'The game this server started has ended, and its debugger, which held its console output, ended with it.',
      ['editor_output reads what the game printed, with the errors and warnings it reported'],
    );
  }
  if (tool === 'debug_state' && op === 'output') {
    return await handleDAP(server, 'dap_get_output', args);
  }
  if (tool === 'debug_state' && op === 'messages') {
    return server.createErrorResponse(
      "Debugger messages are read by the debugger of a game this server started: the editor's debug adapter passes none on.",
      [
        'Start the game with editor_run start, which starts it here unless silent is false, then ask again while it runs',
      ],
    );
  }
  const played = last;
  if ((op === 'pause' || op === 'step_out') && played?.throughEditor === true && !exited(played)) {
    return server.createErrorResponse(
      op === 'pause'
        ? "A game the editor plays cannot be paused from here: Godot's debug adapter answers a pause by reporting the game stopped and leaving it running."
        : "A game the editor plays cannot be stepped out of a function from here: Godot's debug adapter implements no stepOut.",
      [
        'Set a breakpoint where it should stop, then step over or into from there',
        'A game this server starts, as editor_run start does with args, savesIn or env, has a debugger here that pauses and steps out',
      ],
    );
  }
  return await debugAnAdapterSession(server, tool, op, args, played);
}

async function debugAnAdapterSession(
  server: GodotServer,
  tool: string,
  op: string,
  args: OperationParams,
  played: GodotProcess | null,
): Promise<ToolResponse> {
  const held = await debuggedGame(server, played, tool === 'debug_control' ? 'move' : 'read');
  if (!held.ok) {
    return held.response;
  }
  if (tool === 'debug_state' && op === 'evaluate') {
    return await evaluateInAPlayedGame(server, played?.throughEditor === true ? played : null, args);
  }
  return tool === 'debug_control'
    ? await handleDAP(server, `dap_${op}`, args)
    : await handleDAP(server, DEBUG_STATE_CALLS[op] ?? 'dap_get_stack_trace', args);
}

async function debuggedGame(
  server: GodotServer,
  game: GodotProcess | null,
  intent: 'read' | 'move',
): Promise<Checked<GodotProcess>> {
  if (game !== null && exited(game)) {
    return {
      ok: false,
      response: server.createErrorResponse(
        `The last run has already finished (${howItExited(game)}), so there is no debug session to answer for.`,
        [
          'editor_output still reads what it printed, until the next run starts',
          'editor_run start plays another, which the debugger can hold',
        ],
      ),
    };
  }
  if (game === null) {
    return {
      ok: false,
      response: server.createErrorResponse(
        'No game is running, so there is no debug session to answer for.',
        ['Start one with editor_run start, which has the editor play it'],
      ),
    };
  }
  return await debuggedGameStillGoing(server, game, intent);
}

async function debuggedGameStillGoing(
  server: GodotServer,
  game: GodotProcess,
  intent: 'read' | 'move',
): Promise<Checked<GodotProcess>> {
  const going = await runStillGoing(server, game);
  if (!going) {
    return {
      ok: false,
      response: server.createErrorResponse(
        'The last run has already ended, so there is no debug session to answer for.',
        [
          'editor_output still reads what it printed, until the next run starts',
          'editor_run start plays another, which the debugger can hold',
        ],
      ),
    };
  }
  if (!game.throughEditor) {
    return {
      ok: false,
      response: server.createErrorResponse(
        'The running game has no debugger: it was started with none, or by a keeper that could not take questions, so breakpoints never hit and there is no stack to read.',
        [
          'editor_run start starts it again, and the keeper holding a game this server starts is its debugger',
          'editor_status says whether an editor has reached this server',
        ],
      ),
    };
  }
  try {
    await dap(server).attach();
  } catch (error) {
    return {
      ok: false,
      response: server.createErrorResponse(
        `The editor is playing the game but its debug adapter did not answer: ${errorMessage(error)}`,
        [
          `This asked on port ${dap(server).port}, which is where the connected editor says it serves`,
          'GDHARNESS_DAP_PORT points this server at another one',
        ],
      ),
    };
  }
  return await debuggedGameIfStopped(server, game, going, intent);
}

async function debuggedGameIfStopped(
  server: GodotServer,
  game: GodotProcess,
  going: true,
  intent: 'read' | 'move',
): Promise<Checked<GodotProcess>> {
  if (!dap(server).isStopped()) {
    const hold = await holdOf(server, game, going);
    if (hold.heldAt !== null) {
      if (intent === 'move') {
        return { ok: true, value: game };
      }
      return {
        ok: false,
        response: server.createErrorResponse(
          hold.heldAt === undefined
            ? `Whether the game is held cannot be told from here, so there is no stack to read. ${hold.heldNote ?? ''}`
            : `The game is held, and this server cannot read its stack: ${hold.heldAt.description}.`,
          [
            'debug_control continue lets a held game go, and the next stop is one this session is told about',
            'editor_output says what it printed on the way to where it is',
          ],
        ),
      };
    }
    return {
      ok: false,
      response: server.createErrorResponse(
        'The game is running, not stopped, so it has no stack and no scope to read.',
        [
          'Set a breakpoint with debug_breakpoint set before the run',
          'Or, for a game this server started, stop it where it is with debug_control pause',
          'editor_output reads what the running game is printing',
        ],
      ),
    };
  }
  return { ok: true, value: game };
}
