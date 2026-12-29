import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ProjectText } from './project-scan.js';
import { noteWrite } from './recording.js';
import type { Edit, Plan } from './rename-plan.js';
import { actOnHeld, removeWhole } from './whole-file.js';

export interface Rewrite {
  readonly path: string;
  readonly absolute: string;
  readonly before: string;
  readonly after: string;
  readonly writeTo: string;
}

export function rewritesOf(
  plan: Plan,
  texts: readonly ProjectText[],
  move: { from: string; to: string; absoluteTo: string } | null,
): Rewrite[] {
  const byPath = new Map(texts.map((file) => [file.path, file]));
  const byFile = new Map<string, Edit[]>();
  for (const edit of plan.edits) {
    byFile.set(edit.file, [...(byFile.get(edit.file) ?? []), edit]);
  }
  if (move !== null && !byFile.has(move.from)) {
    byFile.set(move.from, []);
  }
  const rewrites: Rewrite[] = [];
  for (const [path, edits] of byFile) {
    const file = byPath.get(path);
    if (file === undefined) {
      continue;
    }
    let after = file.text;
    let lastStart = Number.POSITIVE_INFINITY;
    for (const edit of [...edits].toSorted((a, b) => b.offset - a.offset)) {
      if (edit.offset + edit.length > lastStart) {
        throw new Error(`two edits overlap in ${path} at offset ${edit.offset}`);
      }
      after = after.slice(0, edit.offset) + edit.replacement + after.slice(edit.offset + edit.length);
      lastStart = edit.offset;
    }
    rewrites.push({
      path,
      absolute: file.absolute,
      before: file.text,
      after,
      writeTo: move?.from === path ? move.absoluteTo : file.absolute,
    });
  }
  return rewrites.toSorted((a, b) => a.path.localeCompare(b.path));
}

export function applyRewrites(rewrites: readonly Rewrite[]): void {
  for (const rewrite of rewrites) {
    refuseIfStale(rewrite);
  }
  noteWrite(...rewrites.flatMap((rewrite) => [rewrite.absolute, rewrite.writeTo]));
  const done: { rewrite: Rewrite; movedUid: boolean }[] = [];
  try {
    for (const rewrite of rewrites) {
      done.push({ rewrite, movedUid: writeRewrite(rewrite) });
    }
  } catch (error) {
    for (const { rewrite, movedUid } of done.toReversed()) {
      putBack(rewrite, movedUid);
    }
    throw error;
  }
}

function refuseIfStale(rewrite: Rewrite): void {
  const now = readFileSync(rewrite.absolute, 'utf8');
  if (now !== rewrite.before) {
    throw new Error(
      `${rewrite.path} changed on disk while the rename was being worked out, so nothing was written`,
    );
  }
  if (rewrite.writeTo !== rewrite.absolute && existsSync(rewrite.writeTo)) {
    throw new Error(`${rewrite.writeTo} already exists, so nothing was written`);
  }
}

function writeRewrite(rewrite: Rewrite): boolean {
  mkdirSync(dirname(rewrite.writeTo), { recursive: true });
  swapIn(rewrite.writeTo, rewrite.after);
  if (rewrite.writeTo === rewrite.absolute) {
    return false;
  }
  try {
    removeHeld(rewrite.absolute);
    if (!existsSync(`${rewrite.absolute}.uid`)) {
      return false;
    }
    renameHeld(`${rewrite.absolute}.uid`, `${rewrite.writeTo}.uid`);
    return true;
  } catch (error) {
    putBack(rewrite, false);
    throw error;
  }
}

function putBack(rewrite: Rewrite, movedUid: boolean): void {
  try {
    if (!existsSync(rewrite.absolute) || readFileSync(rewrite.absolute, 'utf8') !== rewrite.before) {
      actOnHeld(rewrite.absolute, () => {
        writeFileSync(rewrite.absolute, rewrite.before, 'utf8');
      });
    }
    if (rewrite.writeTo !== rewrite.absolute) {
      removeHeld(rewrite.writeTo);
      if (movedUid) {
        renameHeld(`${rewrite.writeTo}.uid`, `${rewrite.absolute}.uid`);
      }
    }
  } catch {
    // Best effort.
  }
}

function swapIn(path: string, text: string): void {
  const staging = `${path}.gdharness-rename`;
  try {
    writeFileSync(staging, text, 'utf8');
    renameHeld(staging, path);
  } catch (error) {
    removeWhole(staging);
    throw error;
  }
}

function renameHeld(from: string, to: string): void {
  actOnHeld(to, () => {
    renameSync(from, to);
  });
}

function removeHeld(path: string): void {
  actOnHeld(path, () => {
    unlinkSync(path);
  });
}
