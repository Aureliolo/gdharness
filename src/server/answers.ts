/** The wrapping every answer gets on the way out: size limits, update and feedback notices, call notes. */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ProtocolError } from '@modelcontextprotocol/server';
import { answerJson, type ToolResponse } from '../answer-json.js';
import { type CallNotes, callNotesSaid, type SlotWaits } from '../call-signal.js';
import { configDisagrees } from '../config-pin.js';
import { errorMessage, Refusal } from '../errors.js';
import type { GodotLocator } from '../godot-path.js';
import { DefectsSeen, defectReport, feedbackNotice } from '../issues.js';
import { isRecord } from '../records.js';
import { currentRunner, runLine } from '../runner.js';
import type { RuntimeEndpoint } from '../runtime-client.js';
import { scratchDirectory } from '../scratch.js';
import type { GodotServer } from '../server.js';
import { runtimeMismatch, SERVER_VERSION } from '../server-version.js';
import { installedAddonVersion, installedRuntimeDigest, shippedRuntimeDigest } from '../setup.js';
import type { OperationParams } from '../tool-args.js';
import { isNewer } from '../update-check.js';
import { dispatch } from './dispatch.js';

/** The state of this job on one server, made the first time it is asked for. */
class AnswerState {
  noticedUpdate = false;
  callsSinceNotice = 0;
  callsSinceFeedback = 0;
  readonly defectsSeen = new DefectsSeen();
  /** Where answers too large to send are written, made the first time one is. */
  answersDirectory: string | undefined;
}

const answerStateStates = new WeakMap<GodotServer, AnswerState>();

function answerState(server: GodotServer): AnswerState {
  let state = answerStateStates.get(server);
  if (state === undefined) {
    state = new AnswerState();
    answerStateStates.set(server, state);
  }
  return state;
}

/**
 * How many answers pass between one update notice and the next.
 *
 * A session long enough to run through this many tool calls is one where the first notice has
 * scrolled well out of anybody's reading, and a session shorter than it gets exactly one.
 */
const UPDATE_NOTICE_EVERY = 500;

/**
 * How many answers pass between one invitation to report a gap and the next.
 *
 * Only whoever is driving the harness can notice that a tool which should exist does not, and
 * they will not think to say so unasked. Often enough that a long session is asked more than
 * once, rare enough that it is never the reason an answer got longer.
 */
const FEEDBACK_NOTICE_EVERY = 250;

/**
 * The most bytes one answer is sent with. A larger one is written to a file and answered with where.
 *
 * Claude Code closes the connection on a message past 16 MB, and the call and every later tool go
 * with it until the server is reconnected by hand. The answer's text is escaped again inside the
 * JSON-RPC message, which can come near to doubling it, so this sits well inside.
 */
const ANSWER_BUDGET = 4_000_000;

/**
 * The answer to a failure nothing models: the report to send. The engine's version is whatever
 * [param locator] learned earlier, because asking on the failure path would start a subprocess at
 * the worst possible moment.
 */
export function unmodelledAnswer(
  where: string,
  error: unknown,
  seenBefore: number,
  locator: GodotLocator,
): ToolResponse {
  return {
    content: [
      {
        type: 'text',
        text: defectReport(where, error, { seenBefore, godotVersion: locator.ownVersion() ?? undefined }),
      },
    ],
    isError: true,
  };
}

/** [param lists] without the ones that are empty, so an answer holds no field with nothing in it. */
export function nonEmpty<T extends Record<string, readonly unknown[]>>(lists: T): Partial<T> {
  const kept: Partial<T> = { ...lists };
  for (const key in kept) {
    if (Object.hasOwn(kept, key) && kept[key]?.length === 0) {
      delete kept[key];
    }
  }
  return kept;
}

/** The answer [param answered] of a call to [param tool] with what the call has to tell beside it. */
export function toldAnswer(
  server: GodotServer,
  tool: string,
  answered: ToolResponse,
  notes: CallNotes,
  slotWaits: SlotWaits,
): ToolResponse {
  const answer = withCallNotes(answered, notes);
  // A test run whose class rebuild took a minute could not be told from a slow rebuild, since
  // every step's time holds its wait for a slot and the wait was said only as progress.
  const waited =
    slotWaits.said === undefined || slotWaits.ms < 1000
      ? answer
      : saying(answer, {
          engine_slot_wait: { waitedMs: slotWaits.ms, note: slotWaits.said(slotWaits.ms) },
        });
  return withinTheClientsLimit(server, tool, withFeedbackNotice(server, withUpdateNotice(server, waited)));
}

/**
 * [param answer] as it is when it fits in {@link ANSWER_BUDGET}, and otherwise written whole to
 * files and answered with where they are, beside whatever of its top level is small enough to
 * read. A tool bounds its own answer where it knows how. This is for the shape nobody bounded,
 * which otherwise loses the call and the connection together.
 */
function withinTheClientsLimit(server: GodotServer, tool: string, answer: ToolResponse): ToolResponse {
  const sizeOf = (item: ToolResponse['content'][number]): number =>
    item.type === 'text' ? Buffer.byteLength(item.text) : item.data.length;
  const bytes = answer.content.reduce((sum, item) => sum + sizeOf(item), 0);
  if (bytes <= ANSWER_BUDGET) {
    return answer;
  }
  const state = answerState(server);
  state.answersDirectory ??= scratchDirectory('answers');
  const directory = state.answersDirectory;
  const stem = `${tool}-${Date.now()}`;
  let savedAt: string[] | undefined;
  let notSaved: string | undefined;
  try {
    savedAt = answer.content.map((item, index) => {
      const file = join(
        directory,
        item.type === 'text'
          ? `${stem}-${index}.txt`
          : `${stem}-${index}.${item.mimeType.split('/')[1] ?? 'bin'}`,
      );
      writeFileSync(file, item.type === 'text' ? item.text : Buffer.from(item.data, 'base64'));
      return file;
    });
  } catch (error) {
    notSaved = errorMessage(error);
  }
  const first = answer.content[0];
  let parsed: unknown = null;
  try {
    parsed = first?.type === 'text' ? JSON.parse(first.text) : null;
  } catch {
    // Prose rather than JSON: nothing of it is kept but where it was written.
  }
  const small: Record<string, unknown> = {};
  const leftOut: string[] = [];
  if (isRecord(parsed)) {
    for (const [key, value] of Object.entries(parsed)) {
      if (JSON.stringify(value).length <= 2_000) {
        small[key] = value;
      } else {
        leftOut.push(key);
      }
    }
  }
  return {
    ...answer,
    content: [
      {
        type: 'text',
        text: answerJson({
          ...small,
          answerTooLarge: {
            bytes,
            savedAt,
            leftOut: leftOut.length > 0 ? leftOut : undefined,
            note:
              savedAt === undefined
                ? `The answer was ${bytes} bytes, past the ${ANSWER_BUDGET} this server sends in one message (Claude Code closes the connection past 16 MB), and writing it to a file failed: ${notSaved ?? 'no reason given'}. The fields of its top level that are short are kept here.`
                : `The answer was ${bytes} bytes, past the ${ANSWER_BUDGET} this server sends in one message (Claude Code closes the connection past 16 MB), so it was written whole to savedAt. Read it from there. The fields of its top level that are short are kept here. The files are removed once this server has stopped.`,
          },
        }),
      },
    ],
  };
}

/**
 * The dispatch, and what a throw out of it answers with.
 *
 * Nearly every failure a tool anticipates is returned rather than thrown, and the few that are
 * thrown say so by their type, so anything else arriving here is a state the code does not
 * model. That is worth saying plainly: an exception message handed straight to an agent reads
 * as something it did wrong, and it will spend three turns rephrasing a call that was right the
 * first time. A {@link Refusal} is the caller's answer, returned as a refusal like any other: a
 * throw out of the request handler reached the caller as a JSON-RPC internal error, where a
 * tool's own refusals do not belong. A `ProtocolError` goes as itself, since the protocol has its
 * own place for "no such tool".
 */
export async function answeredWithNotes(
  server: GodotServer,
  tool: string,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  try {
    return await dispatch(server, tool, op, args);
  } catch (error) {
    if (error instanceof ProtocolError) {
      throw error;
    }
    if (error instanceof Refusal) {
      return server.createErrorResponse(error.message);
    }
    const where = op === '' ? tool : `${tool} op=${op}`;
    console.error(`[SERVER] Unmodelled failure in ${where}:`, error);
    const seenBefore = answerState(server).defectsSeen.before(where, errorMessage(error));
    return unmodelledAnswer(where, error, seenBefore, server.locator);
  }
}

/**
 * Adds the "there is a newer one" block to an answer, at most once a session and then rarely.
 *
 * On every answer it would stop being read by the third call, and on one answer only it would
 * be missed by a session that started before the check came back. So: the first answer after
 * an update is known, and then one in every {@link UPDATE_NOTICE_EVERY} after that, for a
 * session long enough to have forgotten.
 */
function withUpdateNotice(server: GodotServer, answer: ToolResponse): ToolResponse {
  answerState(server).callsSinceNotice += 1;
  if (answerState(server).callsSinceNotice < UPDATE_NOTICE_EVERY && answerState(server).noticedUpdate) {
    return answer;
  }

  // Before the one about npm, because this one is certain and about this project rather than
  // about the world, and because it is the state where the rest of the answer may be wrong.
  const moved = projectHasMovedOn(server);
  // The other direction has another remedy. A server newer than the addons it finds is the one a
  // checkout spawns when a pin in a committed config moved and the addons did not, and it was told
  // to reconnect, which spawned the same version and brought the notice straight back.
  if (moved !== null && !isNewer(moved, SERVER_VERSION)) {
    answerState(server).noticedUpdate = true;
    answerState(server).callsSinceNotice = 0;
    return saying(answer, {
      project_addons_behind_this_server: {
        server_is: SERVER_VERSION,
        project_is: moved,
        what_to_do:
          `The project's gdharness addons are ${moved}, older than this ${SERVER_VERSION} server. ` +
          'Restarting the editor would load that older addon code again, and reconnecting would start ' +
          'this same server version again, so neither brings the two into step. Tell the ' +
          `user, and offer to run  ${runLine(currentRunner(), SERVER_VERSION, server.ownProject === null ? 'upgrade' : `upgrade "${server.ownProject}"`)}  ` +
          "in a shell, which replaces the addons with this server's. Ask first, since it changes " +
          'files in their project. editor_launch restart then loads them.',
      },
    });
  }
  if (moved !== null) {
    answerState(server).noticedUpdate = true;
    answerState(server).callsSinceNotice = 0;
    return saying(answer, {
      project_upgraded_under_this_server: {
        server_is: SERVER_VERSION,
        project_is: moved,
        what_to_do:
          'The project was upgraded while this server has been running, so it is still answering ' +
          'as the version it was started as. Tell the user to reconnect the MCP server, which is ' +
          'the only thing that replaces it: a server cannot restart itself.',
      },
    });
  }

  // Also before the one about npm, and for the same reason: a config naming a version this
  // server is not is a fact about this project, and it is the reason an upgrade somebody
  // believes they took has not arrived. It says nothing at all while the two agree.
  const disagreement = configDisagreement(server);
  if (disagreement !== null) {
    answerState(server).noticedUpdate = true;
    answerState(server).callsSinceNotice = 0;
    return saying(answer, {
      config_names_another_version: {
        server_is: SERVER_VERSION,
        said: disagreement,
        what_to_do:
          'Tell the user which version their config names and which one is answering, and that ' +
          'the two will not meet until .mcp.json is right and the MCP server is reconnected. Do ' +
          'not edit their config without asking: which of the two they meant is theirs to say.',
      },
    });
  }

  const notice = server.updates.notice();
  if (notice === null) {
    return answer;
  }
  answerState(server).noticedUpdate = true;
  answerState(server).callsSinceNotice = 0;
  return saying(answer, {
    update_available: {
      ...notice,
      what_to_do:
        'Tell the user a newer gdharness is out, with what changed. Run the upgrade command ' +
        'only with their agreement: a yes now, or a standing instruction of theirs, such as one ' +
        'in their AGENTS.md or CLAUDE.md, to upgrade on every release. Without either, offer it ' +
        'and wait, since it replaces the addons in their project. Afterwards reconnect the MCP ' +
        'server. Restart an open editor with editor_launch restart only when the upgrade output ' +
        'asks for it.',
    },
  });
}

/** One more block on the end of an answer, which is how both notices reach the agent. */
function saying(answer: ToolResponse, block: Record<string, unknown>): ToolResponse {
  return {
    ...answer,
    content: [...answer.content, { type: 'text', text: answerJson(block) }],
  };
}

/** [param answer] with what the code below its call noted for it in [param notes]. */
function withCallNotes(answer: ToolResponse, notes: CallNotes): ToolResponse {
  const said = callNotesSaid(notes);
  return Object.keys(said).length === 0 ? answer : saying(answer, said);
}

/**
 * What the project's addons say they are, when that is not what this server is.
 *
 * Read from disk rather than from the editor, so it is true whether or not an editor is open,
 * and cheap enough to ask on the same schedule as the update notice. Only a server that knows
 * its project can ask at all, which is the same thing that lets it announce its bridge.
 */
export function projectHasMovedOn(server: GodotServer): string | null {
  if (server.ownProject === null) {
    return null;
  }
  const installed = installedAddonVersion(server.ownProject);
  return installed === null || installed === SERVER_VERSION ? null : installed;
}

/** What to do about the runtime addon [param endpoint] loaded, or undefined when it is this server's. */
export function runtimeStaleNote(endpoint: RuntimeEndpoint): string | undefined {
  const project = endpoint.project.path;
  return runtimeMismatch(
    endpoint.pid,
    endpoint.addon,
    SERVER_VERSION,
    shippedRuntimeDigest(),
    project === '' ? undefined : installedRuntimeDigest(project),
    project,
  );
}

/** What the project's own MCP config asks for, when it is not what is answering. */
export function configDisagreement(server: GodotServer): string | null {
  return server.ownProject === null ? null : configDisagrees(server.ownProject, SERVER_VERSION);
}

/**
 * Asks, now and then, for the thing that is missing.
 *
 * A gap in the tool surface is invisible from in here: the server answers what it was asked and
 * never hears about the call somebody wanted to make and could not. The one party that does
 * know is whatever just worked around it, and it will not volunteer that unprompted. So it is
 * asked, rarely enough to never be the reason an answer got longer, and told to put it to the
 * user rather than file anything itself.
 */
function withFeedbackNotice(server: GodotServer, answer: ToolResponse): ToolResponse {
  answerState(server).callsSinceFeedback += 1;
  if (answerState(server).callsSinceFeedback < FEEDBACK_NOTICE_EVERY) {
    return answer;
  }
  answerState(server).callsSinceFeedback = 0;
  return {
    ...answer,
    content: [...answer.content, { type: 'text', text: feedbackNotice(FEEDBACK_NOTICE_EVERY) }],
  };
}

/** [param list] itself, or undefined when it is empty, so an answer leaves the field out. */
export function orNothing<T>(list: T[]): T[] | undefined {
  return list.length > 0 ? list : undefined;
}
