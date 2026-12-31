import { constants, copyFileSync, existsSync, readFileSync } from 'node:fs';
import { extname, isAbsolute } from 'node:path';
import { protectedRefusal } from '../access.js';
import type { ToolResponse } from '../answer-json.js';
import { errorMessage } from '../errors.js';
import { changedAreas, markedPicture } from '../picture-compare.js';
import { type Bitmap, decodePng, encodePng } from '../png.js';
import type { GodotServer } from '../server.js';
import { type OperationParams, readBoolean, readNonEmptyString, readNumber } from '../tool-args.js';
import { writtenFileRefusal } from './refusals.js';

const MOST_AREAS_LISTED = 20;

export interface Comparison {
  readonly baseline: string;
  readonly tolerance: number;
  readonly createMissing: boolean;
}

export type Judged = { ok: true; said: string; marked: Buffer | null } | { ok: false; message: string };

export function comparisonAsked(args: OperationParams): Comparison | null {
  const baseline = readNonEmptyString(args, 'baseline');
  return baseline === undefined
    ? null
    : {
        baseline,
        tolerance: readNumber(args, 'tolerance') ?? 0,
        createMissing: readBoolean(args, 'createMissing') === true,
      };
}

function savingRefusal(server: GodotServer, baseline: string, projects: readonly string[]): string | null {
  const { readOnly } = server.access;
  if (readOnly !== null) {
    return `createMissing saves a picture, and this server is read-only, as ${readOnly} says. Name a baseline that exists, or ask the user to take ${readOnly} out of where this server is configured and reconnect.`;
  }
  return (
    [...projects, ...(server.ownProject === null ? [] : [server.ownProject])]
      .map((project) => protectedRefusal(project, [baseline], server.access))
      .find((refused) => refused !== null) ?? null
  );
}

export function comparisonRefused(
  server: GodotServer,
  comparison: Comparison | null,
  projects: readonly string[],
): ToolResponse | null {
  if (comparison === null) {
    return null;
  }
  const { baseline, createMissing } = comparison;
  if (!isAbsolute(baseline) || extname(baseline).toLowerCase() !== '.png') {
    return server.createErrorResponse(
      `baseline ${baseline} is not an absolute path ending in .png. Name the saved picture by its whole path.`,
    );
  }
  if (existsSync(baseline)) {
    return null;
  }
  if (!createMissing) {
    return server.createErrorResponse(
      `There is no saved picture at ${baseline}, so nothing was compared and the check did not pass. createMissing: true saves this capture there.`,
    );
  }
  const kept = savingRefusal(server, baseline, projects);
  if (kept !== null) {
    return server.createErrorResponse(kept);
  }
  const refusal = writtenFileRefusal(baseline, {
    named: 'baseline',
    what: 'a saved picture',
    extensions: ['.png'],
    projects: [...projects, ...(server.ownProject === null ? [] : [server.ownProject])],
    writes: (where) => [where],
  });
  return refusal === null ? null : server.createErrorResponse(refusal);
}

export function judgeAgainst(picture: string, comparison: Comparison): Judged {
  const { baseline, tolerance, createMissing } = comparison;
  try {
    if (createMissing && !existsSync(baseline)) {
      copyFileSync(picture, baseline, constants.COPYFILE_EXCL);
      return {
        ok: true,
        said: `. There was no saved picture, so this one is saved as ${baseline} and nothing was compared`,
        marked: null,
      };
    }
    return compared(decodePng(readFileSync(baseline)), decodePng(readFileSync(picture)), baseline, tolerance);
  } catch (error) {
    return {
      ok: false,
      message: `The capture was taken and could not be compared with ${baseline}: ${errorMessage(error)}`,
    };
  }
}

function compared(saved: Bitmap, taken: Bitmap, baseline: string, tolerance: number): Judged {
  if (saved.width !== taken.width || saved.height !== taken.height) {
    return {
      ok: true,
      said: `. NOT COMPARED: ${baseline} is ${sized(saved)} and this capture is ${sized(taken)}. Capture at the saved size, or name a new baseline with createMissing: true`,
      marked: null,
    };
  }
  const areas = changedAreas(saved, taken, tolerance);
  const within = tolerance === 0 ? '' : ` within a tolerance of ${String(tolerance)}`;
  if (areas.length === 0) {
    return { ok: true, said: `. MATCHES ${baseline}${within}`, marked: null };
  }
  const changed = areas.reduce((sum, area) => sum + area.pixels, 0);
  const listed = areas
    .slice(0, MOST_AREAS_LISTED)
    .map((area) => `${String(area.width)}x${String(area.height)} at ${String(area.x)},${String(area.y)}`);
  const more = areas.length - listed.length;
  const share = ((changed * 100) / (taken.width * taken.height)).toFixed(2);
  return {
    ok: true,
    said: `. DIFFERS from ${baseline}${within}: ${String(changed)} pixels (${share}%) in ${String(areas.length)} area${areas.length === 1 ? '' : 's'}: ${listed.join('; ')}${more === 0 ? '' : `; and ${String(more)} smaller`}`,
    marked: encodePng(markedPicture(taken, areas)),
  };
}

function sized(picture: Bitmap): string {
  return `${String(picture.width)}x${String(picture.height)}`;
}
