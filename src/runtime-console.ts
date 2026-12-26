import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { runtimeDirectories } from './runtime-directories.js';

export function errorReportOf(
  pid: number,
  directories: readonly string[] = runtimeDirectories(),
): string | null {
  for (const directory of directories) {
    const path = join(directory, `runtime-${pid}.log`);
    if (existsSync(path)) {
      return path;
    }
  }
  return null;
}

export const CONSOLE_BOUNDARY = '[gdharness] runtime listening on ';

export function consoleBoundaryAt(bytes: Buffer): number {
  const wanted = Buffer.from(CONSOLE_BOUNDARY);
  for (let at = bytes.indexOf(wanted); at !== -1; at = bytes.indexOf(wanted, at + 1)) {
    if (at === 0 || bytes[at - 1] === 0x0a) {
      return at;
    }
  }
  return -1;
}

export function reportAlreadyInTranscript(transcript: Buffer, report: Buffer): number {
  const boundary = consoleBoundaryAt(report);
  if (boundary === -1) {
    return 0;
  }
  const inTranscript = consoleBoundaryAt(transcript);
  if (inTranscript === -1) {
    return boundary;
  }
  const copied = transcript.subarray(inTranscript);
  const end = boundary + copied.length;
  return end <= report.length && report.subarray(boundary, end).equals(copied) ? end : report.length;
}
