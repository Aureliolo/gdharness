import { readFileSync } from 'node:fs';

export function helperFailure(file: string): string | null {
  try {
    const said = readFileSync(file, 'utf8').trim();
    return said === '' ? null : said;
  } catch {
    return null;
  }
}

export function helperPid(file: string): number | undefined {
  try {
    const written = Number(readFileSync(file, 'utf8').trim());
    return Number.isInteger(written) && written > 0 ? written : undefined;
  } catch {
    return undefined;
  }
}

export interface HelperFiles {
  readonly spec: string;
  readonly pid: string;
  readonly error: string;
  readonly stop: string;
  readonly step: string;
  readonly exit: string;
}

/** Bun on Windows hands a parent only the low byte of a child's code, so the written code is used when the low bytes agree. */
export function helperExit(exitFile: string, told: number | null): number | null {
  if (told === null) {
    return null;
  }
  let written: number;
  try {
    written = Number(readFileSync(exitFile, 'utf8').trim());
  } catch {
    return told;
  }
  if (!Number.isInteger(written) || written < 0 || written > 0xffffffff) {
    return told;
  }
  return (written & 0xff) === (told & 0xff) ? written : told;
}

export function helperStep(stepFile: string): string {
  let step: string | null = null;
  try {
    step = readFileSync(stepFile, 'utf8').trim();
  } catch {
    // Never written.
  }
  return step === null || step === '' ? 'the helper had not begun' : `the helper was ${step}`;
}
