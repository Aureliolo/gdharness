import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ProtocolError } from '@modelcontextprotocol/server';
import { answerJson, type ToolResponse } from '../answer-json.js';
import { type CallNotes, callNotesSaid, type SlotWaits } from '../call-signal.js';
import { errorMessage, Refusal } from '../errors.js';
import type { GodotLocator } from '../godot-path.js';
import { DefectsSeen, defectReport, feedbackNotice } from '../issues.js';
import { isRecord } from '../records.js';
import { currentRunner, runLine } from '../runner.js';
import { scratchDirectory } from '../scratch.js';
import type { GodotServer } from '../server.js';
import { SERVER_VERSION } from '../server-version.js';
import type { OperationParams } from '../tool-args.js';
import { isNewer } from '../update-check.js';
import { dispatch } from './dispatch.js';
import { configDisagreement, projectHasMovedOn } from './notes.js';

export class AnswerState {
  noticedUpdate = false;
  callsSinceNotice = 0;
  callsSinceFeedback = 0;
  readonly defectsSeen = new DefectsSeen();
  answersDirectory: string | undefined;
}

/**
 * Answers between update notices: long enough that the first has scrolled out of reading, so a long
 * session is told again.
 */
const UPDATE_NOTICE_EVERY = 500;

/**
 * Answers between invitations to report a gap: often enough that a long session is asked twice,
 * rare enough never to lengthen an answer.
 */
const FEEDBACK_NOTICE_EVERY = 250;

/**
 * The most bytes one answer is sent with, larger ones go to a file. Claude Code closes the
 * connection on a message past 16 MB, and escaping inside JSON-RPC can nearly double the text, so
 * this sits well inside.
 */
const ANSWER_BUDGET = 4_000_000;

/**
 * The answer to a failure nothing models. The engine version is what [param locator] learned
 * earlier: asking here would start a subprocess at the worst moment.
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

export function toldAnswer(
  server: GodotServer,
  tool: string,
  answered: ToolResponse,
  notes: CallNotes,
  slotWaits: SlotWaits,
): ToolResponse {
  const answer = withCallNotes(answered, notes);
  // Step times include the wait for a slot, so a minute-long class rebuild could not be told from a
  // slow one without saying the wait as progress.
  const waited =
    slotWaits.said === undefined || slotWaits.ms < 1000
      ? answer
      : saying(answer, {
          engine_slot_wait: { waitedMs: slotWaits.ms, note: slotWaits.said(slotWaits.ms) },
        });
  return withinTheClientsLimit(server, tool, withFeedbackNotice(server, withUpdateNotice(server, waited)));
}

/**
 * [param answer] when it fits in {@link ANSWER_BUDGET}, else written whole to files and answered
 * with where, beside what of its top level is small. For shapes no tool bounded itself.
 */
function withinTheClientsLimit(server: GodotServer, tool: string, answer: ToolResponse): ToolResponse {
  const sizeOf = (item: ToolResponse['content'][number]): number =>
    item.type === 'text' ? Buffer.byteLength(item.text) : item.data.length;
  const bytes = answer.content.reduce((sum, item) => sum + sizeOf(item), 0);
  if (bytes <= ANSWER_BUDGET) {
    return answer;
  }
  const state = server.answers;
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
 * The dispatch, and what a throw out of it answers with. Anticipated failures are returned or
 * thrown by type, so anything else is a state the code does not model, and an exception message
 * handed to an agent reads as its own mistake. A {@link Refusal} returns as one.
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
    const seenBefore = server.answers.defectsSeen.before(where, errorMessage(error));
    return unmodelledAnswer(where, error, seenBefore, server.locator);
  }
}

/**
 * Adds the newer-version block to an answer: first once an update is known, then one in every
 * {@link UPDATE_NOTICE_EVERY}, so it is read and not repeated.
 */
function withUpdateNotice(server: GodotServer, answer: ToolResponse): ToolResponse {
  server.answers.callsSinceNotice += 1;
  if (server.answers.callsSinceNotice < UPDATE_NOTICE_EVERY && server.answers.noticedUpdate) {
    return answer;
  }

  // Before the npm notice: this one is certain, about this project, and means the rest of the
  // answer may be wrong.
  const moved = projectHasMovedOn(server);
  // A server newer than the addons it finds, as a checkout gets when the pin moved and the addons
  // did not, is not told to reconnect: that spawns the same version and the notice returns.
  if (moved !== null && !isNewer(moved, SERVER_VERSION)) {
    server.answers.noticedUpdate = true;
    server.answers.callsSinceNotice = 0;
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
    server.answers.noticedUpdate = true;
    server.answers.callsSinceNotice = 0;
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

  // Also before the npm one: a config naming a version this server is not explains why an upgrade
  // has not arrived.
  const disagreement = configDisagreement(server);
  if (disagreement !== null) {
    server.answers.noticedUpdate = true;
    server.answers.callsSinceNotice = 0;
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
  server.answers.noticedUpdate = true;
  server.answers.callsSinceNotice = 0;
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

function saying(answer: ToolResponse, block: Record<string, unknown>): ToolResponse {
  return {
    ...answer,
    content: [...answer.content, { type: 'text', text: answerJson(block) }],
  };
}

function withCallNotes(answer: ToolResponse, notes: CallNotes): ToolResponse {
  const said = callNotesSaid(notes);
  return Object.keys(said).length === 0 ? answer : saying(answer, said);
}

/**
 * Asks now and then for a missing tool, which is invisible from inside the server. Rare enough
 * never to lengthen an answer, and put to the user rather than filed.
 */
function withFeedbackNotice(server: GodotServer, answer: ToolResponse): ToolResponse {
  server.answers.callsSinceFeedback += 1;
  if (server.answers.callsSinceFeedback < FEEDBACK_NOTICE_EVERY) {
    return answer;
  }
  server.answers.callsSinceFeedback = 0;
  return {
    ...answer,
    content: [...answer.content, { type: 'text', text: feedbackNotice(FEEDBACK_NOTICE_EVERY) }],
  };
}
