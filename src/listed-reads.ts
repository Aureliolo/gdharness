/**
 * Reads of what a walk over a project has just listed. Another process can remove an entry between
 * listing and read (on Windows an engine deletes the `~` copy of each library it loads). An entry
 * gone by then reads as never listed, and every other failure still throws.
 */

import {
  closeSync,
  type Dirent,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  type Stats,
  statSync,
} from 'node:fs';
import { errorCode } from './errors.js';

export function entriesOf(directory: string): Dirent[] {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

export function statOf(file: string): Stats | undefined {
  return statSync(file, { throwIfNoEntry: false });
}

/** Whether [param error] says a file that is there cannot be opened now: EBUSY, EPERM or EACCES. */
export function cannotOpen(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
}

/**
 * The bytes of [param file] and its modified time from one open, or null when it has gone. An open
 * file stays readable when removed.
 */
export function contentOf(file: string): { bytes: Buffer; modified: number } | null {
  let descriptor: number;
  try {
    descriptor = openSync(file, 'r');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return null;
    }
    throw error;
  }
  try {
    return { bytes: readFileSync(descriptor), modified: fstatSync(descriptor).mtimeMs };
  } finally {
    closeSync(descriptor);
  }
}

export function bytesOf(file: string): Buffer | null {
  try {
    return readFileSync(file);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return null;
    }
    throw error;
  }
}
