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

export function shareText(log: string, from: number, to?: number): string {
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

export function splitAtLine(
  text: string,
  said: string,
): { readonly through: string; readonly after: string } | null {
  const lines = text.split('\n');
  const at = lines.findIndex((line) => line.trim() === said);
  if (at < 0) {
    return null;
  }
  const through = `${lines.slice(0, at + 1).join('\n')}\n`;
  return { through, after: `${bannerOf(through)}${lines.slice(at + 1).join('\n')}` };
}

export interface ShareEnded {
  readonly number: number;
  readonly from: number;
  readonly to: number;
  readonly end: EngineEnd;
}

export interface ShareNext {
  readonly args: readonly string[];
  readonly after?: () => void;
}

export interface ShareHandoff {
  readonly directory: string;
  readonly ended: (ended: ShareEnded) => Promise<ShareNext | null>;
}
