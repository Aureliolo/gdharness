/**
 * The hand-over between a run and an engine that takes several shares of suites.
 * The engine prints a marker as each share ends and waits for the file naming the next, or `stop`.
 * The run cuts the log at the markers, so each share is judged on its own lines.
 */

import { closeSync, fstatSync, openSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bytesAt } from './log-read.js';
import type { EngineEnd } from './suite-judge.js';

export const SHARES_IN = '--shares-in';

const SHARE_ENDED = 'gdharness share ended';

const NO_MORE_SHARES = 'stop';

const BANNER_LINE = /^\s*Godot Engine v/;

const BANNER_LOOK = 20;

const BANNER_BYTES = 8192;

const MARKER_LINE = new RegExp(`^${SHARE_ENDED} \\d+ exit -?\\d+\\s*$`);

function nextShareFile(directory: string, number: number): string {
  return join(directory, `next-${String(number)}.txt`);
}

export function shareMarker(number: number): string {
  return `${SHARE_ENDED} ${String(number)} exit `;
}

/** Written whole and then renamed, so the engine never reads half of it. */
export function handedOver(directory: string, number: number, args: readonly string[] | null): void {
  const file = nextShareFile(directory, number);
  const partial = `${file}.part`;
  writeFileSync(partial, args === null ? NO_MORE_SHARES : args.join('\n'));
  renameSync(partial, file);
}

function withoutMarkers(text: string): string {
  return text
    .split('\n')
    .filter((line) => !MARKER_LINE.test(line.replace(/\r$/, '')))
    .join('\n');
}

function bannerOf(text: string): string {
  const line = text.split('\n', BANNER_LOOK).find((candidate) => BANNER_LINE.test(candidate));
  return line === undefined ? '' : `${line.replace(/\r$/, '')}\n`;
}

/**
 * A share after the first is given the banner the engine printed as it started, since the build is judged
 * on every share.
 */
export function shareText(log: string, from: number, to?: number): string {
  // Only the share's bytes are read, since a log of several shares can pass what one read holds.
  const fd = openSync(log, 'r');
  try {
    const end = Math.min(to ?? Number.POSITIVE_INFINITY, fstatSync(fd).size);
    const text = withoutMarkers(bytesAt(fd, from, Math.max(0, end - from)).toString('utf8'));
    return from === 0
      ? text
      : `${bannerOf(bytesAt(fd, 0, Math.min(from, BANNER_BYTES)).toString('utf8'))}${text}`;
  } finally {
    closeSync(fd);
  }
}

export interface ShareEnded {
  readonly number: number;
  readonly from: number;
  readonly to: number;
  readonly end: EngineEnd;
}

export interface ShareNext {
  readonly args: readonly string[];
}

export interface ShareHandoff {
  readonly directory: string;
  readonly ended: (ended: ShareEnded) => Promise<ShareNext | null>;
}
