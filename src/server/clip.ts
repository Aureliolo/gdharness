import { join, normalize, parse } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { isRecord } from '../records.js';
import type { GodotServer } from '../server.js';
import { asParams, type OperationParams, readBoolean, readNumber, readString } from '../tool-args.js';
import { captureSavedAndSent } from './capture.js';

const MOST_SHEETS = 6;
const PER_SHEET = 16;
const DEFAULT_FPS = 8;

function sheetPath(path: string, number: number): string {
  const { dir, name, ext } = parse(path);
  return join(dir, `${name}-${String(number)}${ext}`);
}

export function sheetPathsOf(params: OperationParams): (path: string) => string[] {
  const seconds = readNumber(params, 'seconds');
  const frames = (seconds ?? 0) * (readNumber(params, 'fps') ?? DEFAULT_FPS);
  const count = seconds === undefined ? MOST_SHEETS : Math.max(1, Math.ceil(Math.round(frames) / PER_SHEET));
  return (path) => Array.from({ length: count }, (_, at) => sheetPath(path, at + 1));
}

export function clipStartRefused(args: OperationParams): string | null {
  if (readBoolean(args, 'onNextCall') !== true) {
    return null;
  }
  return args['outputPath'] === undefined && readBoolean(args, 'inline') !== false
    ? null
    : 'A clip with onNextCall sends no sheets yet. Give outputPath and inline to runtime_capture collect.';
}

function callSaid(call: unknown): string {
  const { call: named, at, ...given } = asParams(call);
  const what = Object.entries(given).map(([field, value]) => `${field} ${JSON.stringify(value)}`);
  return `${String(named)} at ${Number(at).toFixed(2)} s${what.length === 0 ? '' : ` (${what.join(', ')})`}`;
}

type Sheet = Record<string, unknown>;

export function clipAnswer(
  server: GodotServer,
  payload: OperationParams,
  shot: {
    screenshotPath: string;
    saveTo: string | null;
    sendsThePicture: boolean;
    from: string;
    suffix: string;
  },
): ToolResponse {
  const { screenshotPath, saveTo, sendsThePicture, from, suffix } = shot;
  const sheets = Array.isArray(payload['sheets']) ? payload['sheets'].filter(isRecord) : [];
  if (readString(payload, 'type') !== 'clip_sheets' || sheets.length === 0 || sheets.length > MOST_SHEETS) {
    return server.createErrorResponse(`The game answered a clip with ${JSON.stringify(payload)}`);
  }
  const times = Array.isArray(payload['times']) ? payload['times'].map(Number) : [];
  const images: ToolResponse['content'] = [];
  const said: string[] = [];
  for (const [at, sheet] of sheets.entries()) {
    const expected = sheetPath(screenshotPath, at + 1);
    if (normalize(readString(sheet, 'path') ?? '') !== normalize(expected)) {
      return server.createErrorResponse(
        `Rejected clip file path outside the managed capture path: '${String(sheet['path'])}'`,
      );
    }
    const target = saveTo === null ? null : sheetPath(saveTo, at + 1);
    const jpeg = readString(sheet, 'jpegPath');
    const kept = captureSavedAndSent(server, expected, target, sendsThePicture, jpeg);
    if (!kept.ok) {
      return kept.response;
    }
    images.push(...kept.images);
    said.push(`${sheetSaid(sheet, at, times)}${kept.said}`);
  }
  const text = [
    `Clip captured: ${String(times.length)} frames${from}, on ${String(sheets.length)} sheet${sheets.length === 1 ? '' : 's'}. Read each left to right and top to bottom. The number over a frame is its time in seconds of the game's own time.`,
    ...said,
    ...aboutTheFrames(payload),
  ].join('\n');
  return { content: [{ type: 'text', text: `${text}${suffix}` }, ...images] };
}

function sheetSaid(sheet: Sheet, at: number, times: readonly number[]): string {
  const held = times.slice(at * PER_SHEET, (at + 1) * PER_SHEET).map((time) => time.toFixed(2));
  const size = `${String(readNumber(sheet, 'width') ?? 0)}x${String(readNumber(sheet, 'height') ?? 0)}`;
  return `Sheet ${String(at + 1)}, ${size}: ${held.join(', ')}`;
}

function aboutTheFrames(payload: OperationParams): string[] {
  const calls = Array.isArray(payload['calls']) ? payload['calls'].map(callSaid) : [];
  const notes = Array.isArray(payload['notes']) ? payload['notes'].map(String) : [];
  return [...(calls.length === 0 ? [] : [`Calls sent while it recorded: ${calls.join('; ')}`]), ...notes];
}
