import { constants, copyFileSync, existsSync, readFileSync } from 'node:fs';
import { join, normalize } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { BridgeTimeout } from '../bridge-errors.js';
import { errorMessage } from '../errors.js';
import { isRecord } from '../records.js';
import { discard, scratchDirectory } from '../scratch.js';
import type { GodotServer } from '../server.js';
import {
  asParams,
  type OperationParams,
  readBoolean,
  readNonEmptyString,
  readNumber,
  readString,
} from '../tool-args.js';
import { handleViaBridge } from './bridge-calls.js';
import { type Comparison, comparisonAsked, comparisonRefused, judgeAgainst } from './picture-baseline.js';
import { writtenFileRefusal } from './refusals.js';

function pictureToSend(
  pngPath: string,
  jpegPath: string | undefined,
): { data: string; mimeType: 'image/png' | 'image/jpeg'; bytes: number; pngBytes: number } {
  const png = readFileSync(pngPath);
  const beside = pngPath.replace(/\.png$/, '.jpg');
  const jpeg =
    jpegPath !== undefined && normalize(jpegPath) === normalize(beside) && existsSync(beside)
      ? readFileSync(beside)
      : null;
  const sent = jpeg !== null && jpeg.length < png.length ? jpeg : png;
  return {
    data: sent.toString('base64'),
    mimeType: sent === png ? 'image/png' : 'image/jpeg',
    bytes: sent.length,
    pngBytes: png.length,
  };
}

function kilobytes(bytes: number): string {
  return `${String(Math.max(1, Math.round(bytes / 1024)))} KB`;
}

export function captureDestinationRefusal(
  outputPath: string,
  projects: readonly string[],
  writes: (where: string) => readonly string[] = (where) => [where],
): string | null {
  return writtenFileRefusal(outputPath, {
    named: 'outputPath',
    what: 'a capture',
    extensions: ['.png'],
    projects,
    writes,
  });
}

export async function editorIsScanningOrImporting(server: GodotServer): Promise<boolean> {
  if (!server.godotBridge.isConnected()) {
    return false;
  }
  try {
    const status = asParams(await server.godotBridge.invokeTool('scan_status', {}));
    return status['scanning'] === true || status['importing'] === true;
  } catch (error) {
    return error instanceof BridgeTimeout;
  }
}

export async function handleEditorCapture(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const projectPath = readNonEmptyString(args, 'projectPath') ?? '';
  const saveTo = readNonEmptyString(args, 'outputPath') ?? null;
  const sendsThePicture = readBoolean(args, 'inline') !== false;
  const comparison = comparisonAsked(args);
  const projects = projectPath === '' ? [] : [projectPath];
  const placeRefused =
    captureTargetRefused(server, saveTo, sendsThePicture || comparison !== null, projects) ??
    comparisonRefused(server, comparison, projects);
  if (placeRefused !== null) {
    return placeRefused;
  }
  const folder = scratchDirectory('editor-capture');
  const picture = join(folder, 'capture.png');
  try {
    const asked = await handleViaBridge(
      server,
      'capture_editor_view',
      { ...args, output_path: picture },
      'editor_capture',
    );
    if (asked.isError === true) {
      return asked;
    }
    const payload = asParams(JSON.parse(asked.content[0]?.text ?? '{}'));
    const unexpected = captureAnswerRefused(server, payload, picture);
    if (unexpected !== null) {
      return unexpected;
    }
    const kept = captureSavedAndSent(
      server,
      picture,
      saveTo,
      sendsThePicture,
      readString(payload, 'jpegPath'),
      comparison,
    );
    if (!kept.ok) {
      return kept.response;
    }
    return {
      content: [{ type: 'text', text: captureSentence(payload, kept.said) }, ...kept.images],
    };
  } finally {
    discard(folder);
  }
}

function captureAnswerRefused(
  server: GodotServer,
  payload: OperationParams,
  picture: string,
): ToolResponse | null {
  const returned = readString(payload, 'path');
  if (readString(payload, 'type') !== 'screenshot_file' || returned === undefined) {
    return server.createErrorResponse(`The editor answered a capture with ${JSON.stringify(payload)}`);
  }
  if (normalize(returned) !== normalize(picture)) {
    return server.createErrorResponse(
      `Rejected capture file path outside the managed capture path: '${returned}'`,
    );
  }
  return null;
}

function captureSentence(payload: OperationParams, said: string): string {
  const size = `${String(readNumber(payload, 'width') ?? 0)}x${String(readNumber(payload, 'height') ?? 0)} png`;
  const scenePath = readString(payload, 'scenePath') ?? 'the scene';
  const angles = payload['angles'];
  if (Array.isArray(angles)) {
    const stale =
      payload['unsavedInEditor'] === true
        ? ". The editor holds unsaved changes to the scene, which these pictures of the saved file don't show"
        : '';
    return `${scenePath} from ${angles.join(', ')}, one labelled sheet: ${size}${stale}${said}`;
  }
  const view = readString(payload, 'view') === '3d' ? '3D' : '2D';
  const drawnAt = payload['drawnAt'];
  const scaled = isRecord(drawnAt)
    ? `, scaled from ${String(drawnAt['width'])}x${String(drawnAt['height'])}`
    : '';
  const unsaved =
    payload['unsavedInEditor'] === true
      ? ". The picture includes the scene's unsaved changes in the editor"
      : '';
  return `The editor's ${view} view of ${scenePath}: ${size}${scaled}${unsaved}${said}`;
}

export function captureTargetRefused(
  server: GodotServer,
  saveTo: string | null,
  sendsThePicture: boolean,
  projects: readonly string[],
  writes?: (where: string) => readonly string[],
): ToolResponse | null {
  if (!sendsThePicture && saveTo === null) {
    return server.createErrorResponse(
      'inline: false sends no picture back, so it needs outputPath to save one to.',
      [
        'Pass outputPath, an absolute path ending in .png outside the project',
        'Or leave inline out to have the picture sent',
      ],
    );
  }
  if (saveTo === null) {
    return null;
  }
  const refusal = captureDestinationRefusal(
    saveTo,
    [...projects, ...(server.ownProject === null ? [] : [server.ownProject])],
    writes,
  );
  return refusal === null ? null : server.createErrorResponse(refusal);
}

function sentAndSaid(
  picture: string,
  jpegPath: string | undefined,
  sendsThePicture: boolean,
  { marked, saved }: { marked: Buffer | null; saved: boolean },
): { image: ToolResponse['content']; how: string } {
  if (!sendsThePicture) {
    return { image: [], how: '. Not sent, as inline: false asked' };
  }
  if (marked !== null) {
    return {
      image: [{ type: 'image', data: marked.toString('base64'), mimeType: 'image/png' }],
      how: '. The picture sent marks the changed areas',
    };
  }
  const sent = pictureToSend(picture, jpegPath);
  const beside = saved ? ', and the saved PNG is lossless' : '';
  return {
    image: [{ type: 'image', data: sent.data, mimeType: sent.mimeType }],
    how:
      sent.mimeType === 'image/jpeg'
        ? `. Sent as JPEG, ${kilobytes(sent.bytes)} against the PNG's ${kilobytes(sent.pngBytes)}${beside}`
        : '',
  };
}

export function captureSavedAndSent(
  server: GodotServer,
  picture: string,
  saveTo: string | null,
  sendsThePicture: boolean,
  jpegPath: string | undefined,
  comparison: Comparison | null = null,
): { ok: true; said: string; images: ToolResponse['content'] } | { ok: false; response: ToolResponse } {
  if (saveTo !== null) {
    try {
      copyFileSync(picture, saveTo, constants.COPYFILE_EXCL);
    } catch (error) {
      return {
        ok: false,
        response: server.createErrorResponse(
          `The capture was taken and could not be saved at ${saveTo}: ${errorMessage(error)}`,
        ),
      };
    }
  }
  const judged = comparison === null ? null : judgeAgainst(picture, comparison);
  if (judged !== null && !judged.ok) {
    return { ok: false, response: server.createErrorResponse(judged.message) };
  }
  const { image, how } = sentAndSaid(picture, jpegPath, sendsThePicture, {
    marked: judged?.marked ?? null,
    saved: saveTo !== null,
  });
  return {
    ok: true,
    said: `${saveTo === null ? '' : `. Saved to ${saveTo}`}${judged?.said ?? ''}${how}`,
    images: image,
  };
}
