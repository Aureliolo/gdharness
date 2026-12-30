import { join, normalize } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { isRecord } from '../records.js';
import { scratchDirectory } from '../scratch.js';
import type { GodotServer } from '../server.js';
import { type OperationParams, readNumber, readString } from '../tool-args.js';
import { captureSavedAndSent } from './capture.js';
import { clipAnswer } from './clip.js';
import type { Comparison } from './picture-baseline.js';

export const ALONGSIDE_NOTE =
  'Another call on this game was running while this one was: calls sent together run together and are answered as each finishes, so this answer is not from after the other. Send a call meant to come after another once that one has answered.';

export function captureDetail(payload: OperationParams): string {
  const parts: string[] = [];
  const region = payload['region'];
  if (isRecord(region)) {
    const at = (key: string): string => String(Math.round(Number(region[key]) * 100) / 100);
    parts.push(
      `of the window region at ${at('x')},${at('y')}, ${at('width')}x${at('height')} window pixels${
        payload['clipped'] === true ? ', clipped to the window' : ''
      }`,
    );
  }
  const drawnAt = payload['drawnAt'];
  if (isRecord(drawnAt)) {
    parts.push(
      `at the game's own pixels: it draws at ${String(drawnAt['width'])}x${String(drawnAt['height'])} and stretches that to its window`,
    );
  }
  if (typeof payload['zoom'] === 'number') {
    parts.push(`enlarged ${payload['zoom']} times`);
  }
  const note = typeof payload['note'] === 'string' ? `. ${payload['note']}` : '';
  return parts.length === 0 ? note : `, ${parts.join(', ')}${note}`;
}

export function picturesAsked(
  command: string,
  params: Record<string, unknown>,
): { expectsSheets: boolean; expectsScreenshot: boolean } {
  const expectsSheets =
    command === 'collect_clip' || (command === 'capture_clip' && params['onNextCall'] !== true);
  return {
    expectsSheets,
    expectsScreenshot: expectsSheets || command === 'capture_screenshot' || command === 'capture_viewport',
  };
}

export function screenshotScratchFor(expectsScreenshot: boolean): {
  screenshotDir: string | null;
  screenshotPath: string | null;
} {
  const screenshotDir = expectsScreenshot ? scratchDirectory('runtime-screenshot') : null;
  return { screenshotDir, screenshotPath: screenshotDir ? join(screenshotDir, 'capture.png') : null };
}

export function pictureAnswer(
  server: GodotServer,
  payload: Record<string, unknown>,
  shot: Parameters<typeof screenshotAnswer>[2] & { expectsSheets: boolean },
): ToolResponse {
  const { expectsSheets, screenshotPath, saveTo, sendsThePicture, ranWith, fromPid } = shot;
  if (!expectsSheets || screenshotPath === null) {
    return screenshotAnswer(server, payload, shot);
  }
  const ran = ranWith.join(', ');
  return clipAnswer(server, payload, {
    screenshotPath,
    saveTo,
    sendsThePicture,
    from: fromPid === undefined ? '' : ` from pid ${fromPid}, the game this server holds`,
    suffix: ran === '' ? '' : `\n\nRan alongside ${ran}. ${ALONGSIDE_NOTE}`,
  });
}

function screenshotAnswer(
  server: GodotServer,
  payload: Record<string, unknown>,
  shot: {
    screenshotPath: string | null;
    saveTo: string | null;
    sendsThePicture: boolean;
    fromPid: number | undefined;
    ranWith: string[];
    comparison: Comparison | null;
  },
): ToolResponse {
  const { screenshotPath, saveTo, sendsThePicture, fromPid, ranWith, comparison } = shot;
  const returnedPath = readString(payload, 'path');
  if (readString(payload, 'type') !== 'screenshot_file' || !returnedPath || !screenshotPath) {
    return server.createErrorResponse(`The game answered a capture with ${JSON.stringify(payload)}`);
  }
  if (normalize(returnedPath) !== normalize(screenshotPath)) {
    return server.createErrorResponse(
      `Rejected screenshot file path outside the managed capture path: '${returnedPath}'`,
    );
  }
  const dimensions = `${readNumber(payload, 'width') ?? 0}x${readNumber(payload, 'height') ?? 0} ${
    readString(payload, 'format') ?? 'unknown'
  }`;
  const kept = captureSavedAndSent(
    server,
    screenshotPath,
    saveTo,
    sendsThePicture,
    readString(payload, 'jpegPath'),
    comparison,
  );
  if (!kept.ok) {
    return kept.response;
  }
  return {
    content: [
      {
        type: 'text',
        text: `Screenshot captured: ${dimensions}${fromPid === undefined ? '' : ` from pid ${fromPid}, the game this server holds`}${captureDetail(payload)}${kept.said}${ranWith.length === 0 ? '' : `\n\nRan alongside ${ranWith.join(', ')}. ${ALONGSIDE_NOTE}`}`,
      },
      ...kept.images,
    ],
  };
}
