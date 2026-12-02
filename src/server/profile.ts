/** Profiling a played game. */

import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import type { ToolResponse } from '../answer-json.js';
import { scriptsInside } from '../class-cache.js';
import { isIdentifier } from '../gdscript-source.js';
import type { GodotProcess } from '../godot-process.js';
import { isGodotProject, resolveWithinProject } from '../paths.js';
import { profileMarkPath } from '../run-record.js';
import {
  callersOf,
  isEngineMethod,
  type ProfileMark,
  type ProfileTotals,
  profiledFunctions,
  profileFrameFunctions,
  readProfileFile,
  readProfileMark,
  type SourceOf,
  totalsSince,
  UNNAMED_PREFIX,
  writeProfileMarkAsync,
} from '../script-profile.js';
import type { GodotServer } from '../server.js';
import { inspectProject } from '../setup.js';
import {
  asParams,
  type OperationParams,
  readBoolean,
  readNonEmptyString,
  readNonNegativeNumber,
  readPositiveNumber,
  readString,
} from '../tool-args.js';
import { handleViaBridge } from './bridge-calls.js';
import { pickUpWhatTheEditorIsPlaying } from './game-adopt.js';
import { currentRun } from './game-pick.js';
import { runCallOf } from './run-facts.js';
import { anotherProjectsRun, noRunToAnswer } from './run-identity.js';
import { runStillGoing } from './run-polling.js';

const PROFILE_FUNCTIONS = 30;

/** Registered rather than on disk: the addon's files can be there with nothing bringing it up. */
export function runtimeAddonRegistered(projectPath: string): boolean {
  const registered = inspectProject(projectPath);
  return registered.runtimeAutoloadPath !== null || registered.runtimeLoaderAutoload !== null;
}

/**
 * Said on the start because nothing else is until `editor_run profile` answers, so a caller can
 * tell an armed profiler from an argument that went unread.
 */
export function profileOnStart(profiled: boolean, through: 'gdharness' | 'editor', runtimeAddon: boolean) {
  if (!profiled) {
    return undefined;
  }
  const debuggerOf =
    through === 'editor' ? "the editor's debugger session" : 'the process that keeps the run';
  return {
    on: true,
    totals:
      `On from the game's start, through ${debuggerOf}. editor_run profile answers at any time: each frame is added as it ends, so a scene still inside a long _ready shows nothing until that returns, and the engine's own totals replace the sum when the game quits` +
      (runtimeAddon
        ? '.'
        : ', which takes the runtime addon: without it the frames that arrived before the exit are what is kept.'),
  };
}

const PROFILER_ON_MS = 3000;

interface ProfileReading {
  readonly through: 'gdharness' | 'editor';
  readonly running: boolean;
  readonly totals: ProfileTotals | null;
  readonly coveredMs: number;
  /** Null when the project is no longer there to say. */
  readonly runtimeAddon: boolean | null;
  readonly sourceOf?: SourceOf;
  readonly callersOf?: { readonly name: string; readonly scripts: () => Iterable<readonly [string, string]> };
}

function playedCap(
  held: OperationParams,
): Pick<ProfileTotals, 'frameFunctions' | 'cappedFrames' | 'totalCapped'> {
  const frameFunctions = readPositiveNumber(held, 'frameFunctions');
  if (frameFunctions === undefined) {
    return {};
  }
  return {
    frameFunctions,
    cappedFrames: readNonNegativeNumber(held, 'cappedFrames') ?? 0,
    totalCapped: readBoolean(held, 'totalCapped') === true,
  };
}

type ProjectForProfile = Pick<ProfileReading, 'runtimeAddon' | 'sourceOf' | 'callersOf'>;

interface MarkAsk {
  readonly mark: boolean;
  readonly since: boolean;
}

const PROPERTY_PLACES =
  "It is a property, so each place says whether it writes it (access write), which runs its set block, or reads it (access read), which runs its get block: withinCalls on a read says nothing of the set block, nor on a write of the get block unless the write is a compound one such as +=. Inside the property's own blocks its name is the value stored, which the engine reads and writes without running them, so those lines are not listed.";

const CALLERS_FOUND_BY_NAME =
  "Found by name in the project's scripts, since the engine's profiler counts calls and time per function and records nothing about who made them: a method of the same name on another class is listed too, unless one class was asked about and the engine would send the use to another class's own function of that name, read off the class it is written in, a class named before the dot or a class variable typed as one. A receiver named like a local anywhere in its script is kept. Each place carries the profile's numbers for the function it is written in.";

/** Null for a path that is not a file inside the project: missing, inside a scene (`::`), or outside it. */
export function projectSourceOf(projectPath: string): SourceOf {
  const read = new Map<string, string | null>();
  return (script) => {
    if (!read.has(script)) {
      const inside = resolveWithinProject(projectPath, script);
      let source: string | null = null;
      if (inside.ok) {
        try {
          source = readFileSync(inside.absolutePath, 'utf8');
        } catch {
          // Missing or unreadable: the row keeps the name the engine gave it.
        }
      }
      read.set(script, source);
    }
    return read.get(script) ?? null;
  };
}

/**
 * Every way of holding less than the whole run is said, because a short table reads as a run that
 * spent its time in those functions.
 */
export function profileAnswer(reading: ProfileReading, limit: number): Record<string, unknown> {
  const { totals } = reading;
  if (totals === null) {
    return {
      through: reading.through,
      running: reading.running,
      connected: false,
      functions: [],
      note: reading.running
        ? 'The game has not connected to the profiler yet: it dials its debugger once, as it starts, before any script runs. Ask again in a moment.'
        : 'The game never connected to the profiler, so nothing was measured. A game dials its debugger once, as it starts, and an engine built without debugging (a release export template) refuses to: profiling needs the editor binary or a debug template.',
    };
  }
  const table = profiledFunctions(totals, limit, reading.sourceOf);
  const notes = [
    ...profileRunNotes(reading, totals),
    ...profileFrameNotes(reading, totals),
    ...profileTableNotes(table),
    ...profileTotalsNotes(reading, totals, table),
  ];
  return {
    through: reading.through,
    running: reading.running,
    connected: true,
    complete: totals.complete,
    frames: totals.frames,
    firstFrame: totals.firstFrame,
    lastFrame: totals.lastFrame,
    coveredMs: reading.coveredMs,
    scriptMs: table.scriptMs,
    perCallOverheadUs: table.perCallUs ?? undefined,
    functionsCounted: table.counted,
    runtimeAddonMs: table.addonFunctions > 0 ? table.addonMs : undefined,
    runtimeAddonFunctions: table.addonFunctions > 0 ? table.addonFunctions : undefined,
    omitted: table.omitted > 0 ? table.omitted : undefined,
    functions: table.functions,
    callers: reading.callersOf === undefined ? undefined : callersAnswer(totals, reading.callersOf),
    note: notes.length > 0 ? notes.join(' ') : undefined,
  };
}

type ProfiledTable = ReturnType<typeof profiledFunctions>;

function profileRunNotes(reading: ProfileReading, totals: ProfileTotals): string[] {
  const addonNote =
    reading.runtimeAddon === true
      ? ''
      : reading.runtimeAddon === null
        ? " The run's project is no longer at its path, so whether it had the gdharness runtime addon, which switches the profiler off as the game quits so the engine sends its totals, cannot be read."
        : ' This project has no gdharness runtime addon, which switches the profiler off as the game quits so the engine sends its totals: setup installs it.';
  const dropped = totals.dropped ?? 0;
  const droppedNote =
    dropped > 0
      ? ` The game's debugger queue dropped ${dropped === 1 ? 'one message' : `${dropped} messages`}, the engine reported, and those can be a frame or the totals: the queue holds as many as the project's network/limits/debugger/max_queued_messages, and raising it makes room.`
      : '';
  const totalsWithheld =
    dropped > 0
      ? droppedNote
      : reading.runtimeAddon === true
        ? ' The runtime addon switches the profiler off as the game quits, and did not here, for one of three reasons. It may no longer have been running in this game by then, which a project can arrange for some scenes. The game may have ended without taking its tree down, as a crash or a kill does. Or the totals did not reach the debugger before the game exited, which the game then says in its output.'
        : addonNote;
  return profileRunStateNotes(reading, totals, { addonNote, totalsWithheld });
}

function profileRunStateNotes(
  reading: ProfileReading,
  totals: ProfileTotals,
  { addonNote, totalsWithheld }: { readonly addonNote: string; readonly totalsWithheld: string },
): string[] {
  const notes: string[] = [];
  if (totals.complete && reading.running) {
    notes.push(
      `The engine's totals arrived while the game is still running, which it sends only when the profiler is switched off, so ${reading.through === 'editor' ? "the editor's Profiler tab or the game itself, through EngineDebugger," : 'the game itself, through EngineDebugger,'} switched it off before the game ended. They cover the run up to then and nothing after.`,
    );
  } else if (totals.complete) {
    // Nothing to add: these are the engine's own totals since the profiler went on.
  } else if (reading.running && totals.frames === 0) {
    notes.push(
      `The profiler is on and the game has not finished its first frame yet: a frame is sent as it ends, so a scene doing its work in _ready shows nothing until that returns, and the engine's own totals arrive when the game quits.${addonNote}`,
    );
  } else if (reading.running) {
    notes.push(
      `The run is still going, so these are the ${totals.frames === 1 ? 'one frame' : `${totals.frames} frames`} summed so far${reading.through === 'gdharness' ? ', written at most half a second behind' : ''}.`,
    );
  } else {
    notes.push(endedProfileNote(reading, totals, totalsWithheld));
  }
  return notes;
}

function endedProfileNote(reading: ProfileReading, totals: ProfileTotals, totalsWithheld: string): string {
  if (totals.frames === 0) {
    return `The game connected and ended before a frame of the profile reached ${reading.through === 'editor' ? 'the editor' : 'this server'}: the engine sends its totals only when the profiler is switched off, and stops sending as it exits without emptying what it has queued.${totalsWithheld}`;
  }
  return `These are the ${totals.frames === 1 ? 'one frame' : `${totals.frames} frames`} that arrived, summed, without the engine's own totals, which it sends only when the profiler is switched off.${totalsWithheld} Not in them is any script time after the last frame sent: a frame still queued as the game exited, since the engine stops sending without emptying its queue, and what scripts did as it quit, such as in _exit_tree. That can be nothing: a scene that does its work in _ready and quits has all of it in its first frame.`;
}

function profileFrameNotes(reading: ProfileReading, totals: ProfileTotals): string[] {
  const notes: string[] = [];
  // The engine numbers frames from 0, so a first frame above that means the profile missed the start.
  const unprofiled = totals.firstFrame ?? 0;
  if (reading.through === 'gdharness' && unprofiled > 0) {
    notes.push(
      `The profiler came on at the game's frame ${unprofiled}, so ${unprofiled === 1 ? 'its first frame is' : `its first ${unprofiled} frames are`} not in these, the main scene's _ready among them${reading.runtimeAddon === true ? '' : ": without the runtime addon nothing holds the game's start until the profiler is on"}.`,
    );
  }
  const unarrived =
    totals.firstFrame === undefined || totals.lastFrame === undefined
      ? 0
      : totals.lastFrame - totals.firstFrame + 1 - totals.frames - totals.unreadable;
  if (unarrived > 0) {
    const howMany = unarrived === 1 ? 'One' : String(unarrived);
    notes.push(
      `${howMany} of the game's frames between the first and the last that arrived did not arrive, so ${unarrived === 1 ? 'its' : 'their'} script time is not in these.`,
    );
  }
  return notes;
}

function profileTableNotes(table: ProfiledTable): string[] {
  const notes: string[] = [];
  if (table.superCallers > 0) {
    notes.push(
      `${table.superCallers === 1 ? 'One function calls' : `${table.superCallers} functions call`} through super, marked selfIncludesSuper: the engine takes a call to another script function or an engine method out of the caller's self time, but not a super call, so ${table.superCallers === 1 ? 'its' : 'their'} selfMs holds the overridden function's time, which that function's own row counts again. Self time therefore cannot be added along an override chain, and scriptMs counts the time under a super call once more for each level above it.`,
    );
  }
  if (table.overheadDominated > 0 && table.perCallUs !== null) {
    const one = table.overheadDominated === 1;
    notes.push(
      `The profiler costs about ${table.perCallUs}µs a call in this run, measured on an empty function the runtime addon calls as it goes on, and that time lands in the self time of the function called. ${one ? 'One function has' : `${table.overheadDominated} functions have`} at least half ${one ? 'its' : 'their'} selfMs in it: ${namedFew(table.overheadNamed)}.${overheadRowsReturned(table, one)} That much of ${one ? 'its' : 'their'} time is the profiler's and goes once the profiler is off, whether the function is inlined or not. What inlining saves is the call itself, which costs something without the profiler too, not the work inside it.`,
    );
  }
  return notes;
}

function profileTotalsNotes(reading: ProfileReading, totals: ProfileTotals, table: ProfiledTable): string[] {
  const notes: string[] = [];
  if (reading.coveredMs > 0 && table.scriptMs > reading.coveredMs) {
    notes.push(
      `scriptMs, ${table.scriptMs}ms, is more than the ${reading.coveredMs}ms the profile covers.${table.superCallers > 0 ? ' The super calls above, counted twice, can account for some or all of that. Whatever they do not is' : ' One thread cannot spend more time than passes, so that is'} functions running on several threads at once, through WorkerThreadPool or Thread. The engine adds every thread's time to the same function and does not say which thread a call ran on, so a function's selfMs is summed over every thread it ran on rather than taken out of frames, and a function that waits for the others, through wait_for_group_task_completion or wait_to_finish, has the wait in its own selfMs as well.`,
    );
  }
  if (table.addonFunctions > 0) {
    notes.push(
      `The gdharness runtime's own functions, its addon's and those of the loader that starts it, took ${table.addonMs}ms of self time over ${table.addonFunctions === 1 ? 'one function' : `${table.addonFunctions} functions`}, starting the runtime as the game starts, answering tools such as runtime_invoke and sending the profile. They are left out of functions, functionsCounted and scriptMs and summed under runtimeAddonMs, since they are not the game's work, though that time was spent in the game's process.`,
    );
  }
  notes.push(...cappedNotes(totals));
  if (totals.engineCalls !== true) {
    notes.push(
      "Calls through engine methods, such as callv, stay in the caller's selfMs, so scriptMs can count that work twice. editor_run start with profile: true and engineCalls: true times them apart, as engineMs.",
    );
  }
  if (totals.unreadable > 0) {
    notes.push(
      `${totals.unreadable} message${totals.unreadable === 1 ? '' : 's'} from the game could not be read, so the totals have that many gaps.`,
    );
  }
  return notes;
}

function overheadRowsReturned(table: ReturnType<typeof profiledFunctions>, one: boolean): string {
  const shown = table.functions.filter((row) => row.overheadMs !== undefined).length;
  const returned = table.functions.length;
  if (shown === table.overheadDominated) {
    return one ? ' Its row carries that share as overheadMs.' : ' Their rows carry that share as overheadMs.';
  }
  const theReturned = returned === 1 ? 'the one row returned' : `the ${returned} rows returned`;
  if (shown === 0) {
    return one
      ? ` Its row, which carries that share as overheadMs, comes after ${theReturned}. limit ${table.overheadReach} returns it.`
      : ` Their rows, which carry that share as overheadMs, come after ${theReturned}. limit ${table.overheadReach} returns them all.`;
  }
  const among =
    returned === 1
      ? 'the one row returned is one of them'
      : `${shown} of them ${shown === 1 ? 'is' : 'are'} among ${theReturned}`;
  return ` Their rows carry that share as overheadMs, and ${among}. limit ${table.overheadReach} returns them all.`;
}

function namedFew(names: readonly string[]): string {
  const shown = names.slice(0, 5);
  const more = names.length - shown.length;
  if (more > 0) {
    return `${shown.join(', ')} and ${more} more`;
  }
  return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown.at(-1) ?? ''}` : (shown[0] ?? '');
}

function cappedNotes(totals: ProfileTotals): string[] {
  const notes: string[] = [];
  const most = totals.frameFunctions;
  const why = `${most} is kept below the game's debugger queue (network/limits/debugger/max_queued_messages), which drops the message naming a function when one frame names more than it holds, and a function whose name is dropped is never named afterwards.`;
  if (most !== undefined && totals.complete && totals.totalCapped === true) {
    notes.push(...totalCappedNotes(totals, most, why));
  } else if (most !== undefined && !totals.complete && (totals.cappedFrames ?? 0) > 0) {
    const capped = totals.cappedFrames ?? 0;
    notes.push(
      `${capped === totals.frames ? (capped === 1 ? 'The one frame' : `All ${capped} frames`) : `${capped} of the ${totals.frames} frames`} carried the most functions the profiler asks for in one, ${most}, so the functions with the least time in ${capped === 1 ? 'it' : 'them'} are not counted there: ${why}`,
    );
  }
  notes.push(...unnamedFunctionNotes(totals));
  return notes;
}

function unnamedFunctionNotes(totals: ProfileTotals): string[] {
  const unnamed = unnamedCalled(totals);
  if (unnamed === 0) {
    return [];
  }
  return [
    `${unnamed === 1 ? 'One function' : `${unnamed} functions`} arrived without ${unnamed === 1 ? 'its name' : 'their names'}, shown as ${UNNAMED_PREFIX} and the number the engine gave ${unnamed === 1 ? 'it' : 'them'}: the engine names a function once, as it first appears, and the game's debugger queue was full when that message was sent. They are script functions of the game. Which ones they are cannot be recovered from this profile.`,
  ];
}

function totalCappedNotes(totals: ProfileTotals, most: number, why: string): string[] {
  const notes: string[] = [];
  // The engine sends totals busiest first (measured on 4.7.2) and lists every compiled function, so when the
  // last one kept took no measurable time, nothing left out took any: no time is missing, only the
  // calls of functions too quick for the clock.
  const leastKept = Math.min(...Object.values(totals.functions).map((one) => one.totalSeconds));
  // Counted, since never-run functions tie with too-quick ones and the engine's order among them decides
  // how many of each are kept. That differs by platform.
  const unrun = Object.values(totals.functions).filter((one) => one.calls === 0).length;
  notes.push(
    leastKept > 0
      ? `The engine's totals carried the most functions the profiler asks for, ${most}, so the functions with the least time are not in them: ${why}`
      : `The engine's totals carried the most functions the profiler asks for, ${most}, and the last of them took no measurable time, so neither did any left out: the time is all here, and only a function too quick for the clock can be missing, with its calls. ${why}`,
  );
  if (unrun > 0) {
    notes.push(
      `${unrun === 1 ? 'One' : String(unrun)} of the ${most} ${unrun === 1 ? 'is a function' : 'are functions'} counted as never called: the engine lists every function it has compiled, run or not, busiest first, so where the time runs out they take places that functions run too quickly to measure could have had.`,
    );
  }
  const engineMethods = totals.totalEngineMethods ?? 0;
  if (engineMethods > 0) {
    notes.push(
      `${engineMethods === 1 ? 'One' : String(engineMethods)} of the ${most} ${engineMethods === 1 ? 'is an engine method' : 'are engine methods'} the scripts called, which ${engineMethods === 1 ? 'is no row' : 'are no rows'}: that time is the callers' engineMs.`,
    );
  }
  return notes;
}

function unnamedCalled(totals: ProfileTotals): number {
  return Object.entries(totals.functions).filter(
    ([name, sum]) => name.startsWith(UNNAMED_PREFIX) && sum.calls > 0,
  ).length;
}

function uncountedCallee(totals: ProfileTotals, name: string): string {
  const others: string[] = [];
  const most = totals.frameFunctions;
  const capped = totals.complete ? totals.totalCapped === true : (totals.cappedFrames ?? 0) > 0;
  if (most !== undefined && capped) {
    others.push(
      `its calls took too little time to be among the ${most} functions ${totals.complete ? "the engine's totals" : 'a frame'} carried`,
    );
  }
  const unnamed = unnamedCalled(totals);
  if (unnamed > 0) {
    others.push(
      `it is ${unnamed === 1 ? 'the function' : `one of the ${unnamed} functions`} whose name never arrived`,
    );
  }
  const ranNot =
    'none of these places ran it while the profiler was on: withinCalls says the function a place is in ran, not that the line did';
  return others.length === 0
    ? `The profile counts no call of ${name}, so ${ranNot}.`
    : `The profile counts no call of ${name}: either ${ranNot}, or ${others.join(', or ')}.`;
}

function callersAnswer(totals: ProfileTotals, asked: NonNullable<ProfileReading['callersOf']>) {
  const found = callersOf(totals, asked.name, asked.scripts());
  const byName =
    found.target.length === 0
      ? `${CALLERS_FOUND_BY_NAME} ${uncountedCallee(totals, asked.name)}`
      : CALLERS_FOUND_BY_NAME;
  return {
    of: asked.name,
    rows: found.target,
    sites: found.sites,
    omitted: found.omitted > 0 ? found.omitted : undefined,
    note:
      found.sites.length === 0
        ? `No script in the project names ${asked.name} in code, outside its declaration: a call made through a string, such as call("name"), is not found by name.`
        : found.property
          ? `${byName} ${PROPERTY_PLACES}`
          : byName,
  };
}

/**
 * A run this server started with profile: true is profiled by its keeper, which writes a file the
 * run's record names. A run the editor plays is profiled by the addon through the editor's session.
 */
export async function handleRunProfile(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  await pickUpWhatTheEditorIsPlaying(server, readNonEmptyString(args, 'projectPath'));
  const picked = await currentRun(server, runCallOf(args));
  if ('refusal' in picked) {
    return picked.refusal;
  }
  const run = picked.run;
  if (!run) {
    return await noRunToAnswer(server, args);
  }
  const elsewhere = anotherProjectsRun(server, run.projectPath, args, 'read');
  if (elsewhere) {
    return elsewhere;
  }
  const limit = readPositiveNumber(args, 'limit') ?? PROFILE_FUNCTIONS;
  const callersName = readString(args, 'callersOf');
  if (callersName !== undefined && !isAFunctionName(callersName)) {
    return server.createErrorResponse(
      `callersOf takes a function's name, or Class.name for the functions of one class, and ${JSON.stringify(callersName)} is neither.`,
      ['editor_run profile names each function as it answers. Pass one of those'],
    );
  }
  const asked: MarkAsk = {
    mark: readBoolean(args, 'mark') === true,
    since: readString(args, 'since') === 'mark',
  };
  const going = await runStillGoing(server, run);
  const projectPath = run.projectPath;
  // The profile outlives its project: a removed worktree leaves the run's note and profile behind.
  const projectGone = projectPath !== null && !isGodotProject(projectPath);
  if (projectGone && callersName !== undefined) {
    return server.createErrorResponse(
      `callersOf reads the project's scripts, and the run's project at ${projectPath} has no project.godot any more.`,
      ['editor_run profile without callersOf answers with the profile itself'],
    );
  }
  const fromProject = projectForProfile(projectPath, projectGone, callersName);
  if (run.throughEditor) {
    return await profileOfThePlayedGame(server, run, going, fromProject, limit, asked);
  }
  const path = run.profile;
  if (path === undefined) {
    return server.createErrorResponse(
      'This run was started without profile: true, and a game this server starts can be profiled only from its start: its debugger is whatever it dials as it starts, once.',
      ['editor_run start with profile: true starts the run again with the profiler on'],
    );
  }
  const file = readProfileFile(path);
  if (file === null) {
    return server.createErrorResponse(`The run's profile at ${path} could not be read.`, [
      'editor_run start with profile: true starts the run again with the profiler on',
    ]);
  }
  const totals = file.connected ? file : null;
  return await profileReply(
    server,
    run,
    {
      through: 'gdharness',
      running: going,
      totals,
      coveredMs: totals?.lastFrameAt == null ? 0 : totals.lastFrameAt - totals.startedAt,
      ...fromProject,
    },
    limit,
    asked,
  );
}

function isAFunctionName(name: string): boolean {
  return name
    .replace(/@([^.@]+)_(?:getter|setter)$/, '$1')
    .split('.')
    .every(isIdentifier);
}

function projectForProfile(
  projectPath: string | null,
  projectGone: boolean,
  callersName: string | undefined,
): ProjectForProfile {
  if (projectPath === null) {
    return { runtimeAddon: false };
  }
  if (projectGone) {
    return { runtimeAddon: null };
  }
  return {
    runtimeAddon: runtimeAddonRegistered(projectPath),
    sourceOf: projectSourceOf(projectPath),
    ...(callersName === undefined
      ? {}
      : { callersOf: { name: callersName, scripts: () => scriptsInside(projectPath) } }),
  };
}

async function profileOfThePlayedGame(
  server: GodotServer,
  run: GodotProcess,
  going: boolean,
  fromProject: ProjectForProfile,
  limit: number,
  asked: MarkAsk,
): Promise<ToolResponse> {
  const { projectPath } = run;
  const read = await handleViaBridge(server, 'profile_read', {});
  if (read.isError === true) {
    return read;
  }
  const held = asParams(JSON.parse(read.content[0]?.text ?? '{}'));
  if (readBoolean(held, 'profiled') !== true && readBoolean(held, 'armed') !== true) {
    return await switchTheEditorsProfilerOn(server, projectPath, going, asked);
  }
  const totals = readBoolean(held, 'profiled') === true ? playedTotals(held) : null;
  return await profileReply(
    server,
    run,
    {
      through: 'editor',
      running: going,
      totals,
      coveredMs: readNonNegativeNumber(held, 'coveredMs') ?? 0,
      ...fromProject,
    },
    limit,
    asked,
  );
}

/** A game that is over cannot be profiled from its start any more. */
async function switchTheEditorsProfilerOn(
  server: GodotServer,
  projectPath: string | null,
  going: boolean,
  asked: MarkAsk,
): Promise<ToolResponse> {
  if (!going) {
    return server.createErrorResponse('The game the editor played was not profiled, and it is over.', [
      'editor_run start with profile: true plays it again with the profiler on from its start',
    ]);
  }
  const started = await handleViaBridge(server, 'profile_start', {
    frameFunctions: profileFrameFunctions(projectPath),
  });
  if (started.isError === true) {
    return started;
  }
  if (readBoolean(asParams(JSON.parse(started.content[0]?.text ?? '{}')), 'started') !== true) {
    return server.createErrorResponse(
      'The editor says it is playing and has no debugger session for the game, so there is nothing to switch the profiler on in yet.',
      ['Ask again in a moment, once the game is up'],
    );
  }
  // Answered once the first profiled frame arrives, not once the switch is sent: the game applies it at
  // its next poll, so answering at once let the first calls go uncounted.
  const on = await firstProfiledFrame(server);
  const unmarked =
    asked.mark || asked.since
      ? ' Nothing was marked, and nothing is counted from a mark: the profile begins now, so an answer without since covers the same span.'
      : '';
  return server.jsonTextResponse({
    through: 'editor',
    running: true,
    started: true,
    functions: [],
    note: on
      ? `The profiler was switched on now, for the game the editor is playing, and its first frame has arrived, so it covers what the game does from here on. Ask again for the functions. editor_run start with profile: true covers a game from its start.${unmarked}`
      : `The profiler was switched on for the game the editor is playing, and no frame of it had arrived ${PROFILER_ON_MS}ms later: what the game does before the first one is not counted. Ask again for the functions. editor_run start with profile: true covers a game from its start.${unmarked}`,
  });
}

function playedTotals(held: OperationParams): ProfileTotals {
  const functions = asParams(held['functions']);
  const complete = readBoolean(held, 'complete') === true;
  const engineMethods = Object.keys(functions).filter(isEngineMethod).length;
  return {
    startedAt: 0,
    lastFrameAt: null,
    frames: readNonNegativeNumber(held, 'frames') ?? 0,
    complete,
    unreadable: 0,
    ...playedCap(held),
    engineCalls: readBoolean(held, 'engineCalls') === true,
    ...(complete && engineMethods > 0 ? { totalEngineMethods: engineMethods } : {}),
    functions: Object.fromEntries(
      Object.entries(functions)
        .filter(([signature]) => !isEngineMethod(signature))
        .map(([signature, sum]) => {
          const [calls, self, total, internal] = Array.isArray(sum) ? (sum as unknown[]) : [];
          return [
            signature,
            {
              calls: Number(calls ?? 0),
              selfSeconds: Number(self ?? 0),
              totalSeconds: Number(total ?? 0),
              engineSeconds: Number(internal ?? 0),
            },
          ];
        }),
    ),
  };
}

/** Since is read first, so one call with both answers for the span just ended and starts the next. */
async function profileReply(
  server: GodotServer,
  run: GodotProcess,
  reading: ProfileReading,
  limit: number,
  asked: MarkAsk,
): Promise<ToolResponse> {
  const markPath = profileMarkPath(run);
  const now = Date.now();
  let shown = reading;
  const lead: string[] = [];
  let sinceFields: Record<string, unknown> = {};
  if (asked.since) {
    const counted = countedFromTheMark(server, run, reading, markPath, now);
    if ('content' in counted) {
      return counted;
    }
    shown = counted.shown;
    sinceFields = counted.sinceFields;
    lead.push(...counted.lead);
  }
  if (asked.mark) {
    const set = await setTheMark(server, run, reading, markPath, now, asked.since);
    if (typeof set !== 'string') {
      return set;
    }
    lead.push(set);
  }
  const answer = profileAnswer(shown, limit);
  const note = [...lead, ...(typeof answer['note'] === 'string' ? [answer['note']] : [])].join(' ');
  return server.jsonTextResponse({
    ...answer,
    ...sinceFields,
    ...(asked.mark ? { marked: true } : {}),
    note: note === '' ? undefined : note,
  });
}

function countedFromTheMark(
  server: GodotServer,
  run: GodotProcess,
  reading: ProfileReading,
  markPath: string,
  now: number,
): { shown: ProfileReading; lead: string[]; sinceFields: Record<string, unknown> } | ToolResponse {
  const mark = readProfileMark(markPath);
  if (mark === null || mark.runStartedAt !== run.startedAt || mark.projectPath !== run.projectPath) {
    return server.createErrorResponse(
      'No mark has been set in this run, so there is nothing to count from.',
      ['editor_run profile with mark: true sets one at the totals it answers with'],
    );
  }
  const added = reading.totals === null ? null : totalsSince(reading.totals, mark.totals);
  if (added === null) {
    return server.createErrorResponse(
      'The profile holds less than it did at the mark, so the profiler was started again since, and what it holds now cannot be counted from the mark.',
      ['editor_run profile with mark: true sets a mark in the profile as it is now'],
    );
  }
  const ago = now - mark.takenAt;
  const lead = [
    `Counted from the mark set ${ago}ms ago: each function's calls and milliseconds are what it added after the mark, frames and coveredMs are those since it, and a function that added no call is left out.`,
  ];
  if (added.shrunk > 0) {
    const one = added.shrunk === 1;
    lead.push(
      `${one ? 'One function reads' : `${added.shrunk} functions read`} less than at the mark and ${one ? 'is' : 'are'} left out, counted under lessThanAtMark: the engine's own totals arrived after the mark and replaced the frames' sum, and capped totals leave out the functions with the least time.`,
    );
  }
  return {
    shown: {
      ...reading,
      totals: added.totals,
      coveredMs: Math.max(0, reading.coveredMs - mark.coveredMs),
    },
    lead,
    sinceFields: {
      since: 'mark',
      markSetMsAgo: ago,
      ...(added.shrunk > 0 ? { lessThanAtMark: added.shrunk } : {}),
    },
  };
}

async function setTheMark(
  server: GodotServer,
  run: GodotProcess,
  reading: ProfileReading,
  markPath: string,
  now: number,
  movesOne: boolean,
): Promise<string | ToolResponse> {
  if (reading.totals === null) {
    return server.createErrorResponse(
      'There is nothing to mark yet: the game has not connected to the profiler.',
      ['Ask again in a moment, once the game is up'],
    );
  }
  const mark: ProfileMark = {
    takenAt: now,
    projectPath: run.projectPath,
    runStartedAt: run.startedAt,
    coveredMs: reading.coveredMs,
    totals: reading.totals,
  };
  if (!(await writeProfileMarkAsync(markPath, mark))) {
    return server.createErrorResponse(`The mark could not be written to ${markPath}, so none is set.`);
  }
  return movesOne
    ? 'The mark is moved to the totals as they are now, so the next since: "mark" counts from here.'
    : 'The mark is set at these totals: editor_run profile with since: "mark" answers only what is added after it.';
}

async function firstProfiledFrame(server: GodotServer): Promise<boolean> {
  const deadline = Date.now() + PROFILER_ON_MS;
  while (Date.now() < deadline) {
    if (await theProfileHasAFrame(server)) {
      return true;
    }
    await delay(100);
  }
  return false;
}

async function theProfileHasAFrame(server: GodotServer): Promise<boolean> {
  const read = await handleViaBridge(server, 'profile_read', {});
  if (read.isError === true) {
    return false;
  }
  const held = asParams(JSON.parse(read.content[0]?.text ?? '{}'));
  return (readNonNegativeNumber(held, 'frames') ?? 0) > 0;
}
