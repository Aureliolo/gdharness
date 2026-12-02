/**
 * What this project says when the thing to do is tell its maintainer: a defect (a failure nobody modelled, since every other
 * failure is a refusal naming what to do) or a gap (a tool that should exist). Nothing is sent from here: both produce text and a link,
 * and a person opens the issue after reading it, since a machine report would put scene names and paths in a public tracker.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { errorCode, errorMessage } from './errors.js';
import { currentRunner } from './runner.js';
import { SERVER_VERSION } from './server-version.js';

const NEW_ISSUE = 'https://github.com/Aureliolo/gdharness/issues/new';

export const ENHANCEMENT_URL = `${NEW_ISSUE}?template=feature_request.md`;

/**
 * The block an answer carries when it is time to ask about the missing tool. JSON like every other block an answer can
 * grow, and it says why it is there, since on a plain successful read it was taken for something that read had caused.
 */
export function feedbackNotice(every: number): string {
  return JSON.stringify(
    {
      gdharness_feedback: {
        why_here: `Asked once every ${every} answers, whatever the call was. It is not about the answer it comes with, which is complete as it stands.`,
        what_to_do:
          'If this session has run into something gdharness cannot do, or a tool that should ' +
          'exist and does not, tell the user what is missing and offer to open an enhancement ' +
          'issue for them. Only if they say yes, and only for a real gap: a call you got wrong ' +
          'is not one. If you cannot open an issue yourself, give them the link and what to ' +
          'write in it.',
        enhancement_url: ENHANCEMENT_URL,
      },
    },
    null,
    2,
  );
}

function runtime(): string {
  return currentRunner() === 'bunx' ? `bun ${process.versions.bun}` : `node ${process.versions.node}`;
}

/**
 * A short, stable id for the same defect seen twice, so what differs between machines (paths, numbers, casing) comes
 * out first. A dedupe aid in a title, which is why eight characters is enough and uniqueness is not relied on.
 */
export function defectSignature(where: string, message: string): string {
  const normalised = `${where}\n${message}`
    .toLowerCase()
    .replaceAll('\\', '/')
    // A folder may hold a space ("Ana Maria"), so only the last segment ends at one.
    .replaceAll(/(?:[a-z]:)?(?:\/+[\w.-]+(?: +[\w.-]+)*(?=\/))+\/+[\w.-]+/gu, '<path>')
    .replaceAll(/\d+/gu, '0');
  return createHash('sha256').update(normalised).digest('hex').slice(0, 8);
}

const PATH_START = /[A-Za-z]:[\\/]|(?<=^|[\s'"(=])\//gu;

const PATH_REACH = 1024;

/**
 * [param message] with each absolute path's folders up to its project written as `<project>`, and the home folder as `~`,
 * since a public report only needs the files. A folder name may hold a space, so each place a folder could end is tried,
 * longest first, and the project folder itself counts.
 */
export function withoutMachinePaths(message: string, home = homedir()): string {
  let out = '';
  let from = 0;
  for (const start of message.matchAll(PATH_START)) {
    if (start.index < from) {
      continue;
    }
    const folderEnd = projectEndFrom(message, start.index, start[0].length);
    if (folderEnd !== null) {
      out += `${message.slice(from, start.index)}<project>`;
      from = folderEnd;
    } else if (home !== '' && startsWithFolder(message, start.index, home)) {
      out += `${message.slice(from, start.index)}~`;
      from = start.index + home.length;
    }
  }
  return out + message.slice(from);
}

function startsWithFolder(text: string, at: number, folder: string): boolean {
  const alike = (value: string): string =>
    process.platform === 'win32' ? value.replaceAll('\\', '/').toLowerCase() : value;
  const end = at + folder.length;
  return alike(text.slice(at, end)) === alike(folder) && !/[\w-]/u.test(text.charAt(end));
}

/** Where the folder holding a `project.godot` ends, for the path starting at [param start], or null. The deepest project wins. */
function projectEndFrom(text: string, start: number, prefix: number): number | null {
  const reach = Math.min(start + PATH_REACH, text.length);
  const stop = text.slice(start, reach).search(/['"`\r\n]/u);
  const limit = stop === -1 ? reach : start + stop;
  for (let end = limit; end >= start + prefix; end -= 1) {
    if (end !== limit && !/[\\/\s.,:;)\]]/u.test(text.charAt(end))) {
      continue;
    }
    if (existsSync(join(text.slice(start, end), 'project.godot'))) {
      return end;
    }
  }
  return null;
}

function facts(
  where: string,
  message: string,
  signature: string,
  godotVersion?: string,
): readonly (readonly string[])[] {
  return [
    ['Where', where],
    ['Error', message],
    ['Version', `gdharness ${SERVER_VERSION}`],
    ['Runtime', `${runtime()}, ${process.platform} ${process.arch}`],
    ['Godot', godotVersion ?? 'not known at the point this failed'],
    ['Signature', signature],
  ];
}

function filledTemplate(where: string, message: string, signature: string, godotVersion?: string): string {
  return [
    `**gdharness version**: ${SERVER_VERSION}`,
    `**Godot version**: ${godotVersion ?? ''}`,
    `**Runtime**: ${runtime()}`,
    `**OS**: ${process.platform} ${process.arch}`,
    '**MCP client**:',
    '',
    '## What you did',
    '',
    where,
    '',
    '## What you expected',
    '',
    'The call to answer, or to refuse with a reason.',
    '',
    '## What happened',
    '',
    'gdharness failed in a way it does not handle.',
    '',
    '```text',
    message,
    '```',
    '',
    `Signature: \`${signature}\``,
    '',
    'If the real cause turned out to be the project, the environment or the call, say so here.',
    'gdharness should have refused with what would have worked.',
    '',
    '## Anything that makes it reproducible',
    '',
  ].join('\n');
}

/**
 * How many times each unmodelled failure has been answered with, keyed by the signature the report prints. Whether it
 * comes back tells a lock that cleared from a state that answers the same way for ever, and needs something that outlives a call.
 */
export class DefectsSeen {
  private readonly counts = new Map<string, number>();

  before(where: string, message: string): number {
    const signature = defectSignature(where, message);
    const seen = this.counts.get(signature) ?? 0;
    this.counts.set(signature, seen + 1);
    return seen;
  }
}

const NO_ROOM = new Set(['ENOSPC', 'EDQUOT']);

/**
 * What a failed call says when the disk it wrote to had no room left, or null. A full disk is the machine's state with a
 * known fix, so it is not reported as a defect.
 */
function noRoomLeft(error: unknown): string | null {
  if (!NO_ROOM.has(errorCode(error) ?? '')) {
    return null;
  }
  const path =
    error instanceof Error && 'path' in error && typeof error.path === 'string' ? error.path : null;
  const disk = path === null ? 'a disk gdharness writes to' : `the disk holding ${path}`;
  return `No space is left on ${disk}. Free space there, then send the call again.\n\n${errorMessage(error)}`;
}

interface DefectContext {
  readonly godotVersion?: string | undefined;
  /** How many times this process has answered with this signature. Zero is the only state where a retry is worth a turn. */
  readonly seenBefore?: number | undefined;
}

/**
 * The whole of what a failed call says about itself, written for an agent, so what it says about retrying decides turns
 * either way. A failure that reaches here may be a rare event (an editor-held file, a dropped socket) and not a state, so the same
 * failure twice in one process says it is a state, and the first time says one retry settles which. The decision is not the agent's.
 */
export function defectReport(where: string, error: unknown, context: DefectContext = {}): string {
  const full = noRoomLeft(error);
  if (full !== null) {
    return full;
  }
  const { godotVersion, seenBefore = 0 } = context;
  const signature = defectSignature(where, errorMessage(error));
  const message = withoutMachinePaths(errorMessage(error));
  const title = `Defect ${signature}: ${where}`;
  const url =
    `${NEW_ISSUE}?template=bug_report.md&title=${encodeURIComponent(title)}` +
    `&body=${encodeURIComponent(filledTemplate(where, message, signature, godotVersion))}`;
  const shown = facts(where, message, signature, godotVersion);
  const width = Math.max(...shown.map(([label]) => (label ?? '').length));

  return [
    'gdharness failed in a way it does not handle. That is a gdharness defect, whatever caused it.',
    '',
    ...(seenBefore === 0
      ? [
          'Send the call once more before anything else. Some of what reaches this line is a file',
          'another process had open, or a connection that dropped, and those are gone by the next',
          'attempt. If the same Signature comes back, it is not one of those, and repeating it',
          'further only spends turns.',
        ]
      : [
          `You have had this exact failure ${seenBefore === 1 ? 'once' : `${seenBefore} times`} in this session already.`,
          'Sending the call again will not change it.',
        ]),
    '',
    ...shown.map(([label, value]) => `  ${(label ?? '').padEnd(width)}  ${value ?? ''}`),
    '',
    'Do not open an issue on your own initiative. Tell the person whose machine this is what',
    'broke, and ask whether you may report it to gdharness on their behalf. What the report',
    'carries is the lines above and nothing else, and whether that goes into a public tracker',
    'is theirs to decide.',
    '',
    'If they say yes, this link carries the report already filled in:',
    url,
    '',
    'If they say yes and you have no way to open an issue yourself, give them that link and',
    'those lines.',
    '',
    'Report it even when the cause was the project, the environment or the call, and say so in',
    'the report.',
  ].join('\n');
}
