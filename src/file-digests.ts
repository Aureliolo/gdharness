import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, type Stats, writeFileSync } from 'node:fs';
import { stat as statWaitedOn } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { statOf } from './listed-reads.js';
import { isRecord } from './records.js';

type Stamp = readonly [size: number, mtimeMs: number, ctimeMs: number, digest: string];

export const DIGESTS_FILE = join('.godot', 'gdharness', 'input-digests.json');

const SETTLED_MS = 2000;

export function digestOf(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function stampOf(value: unknown): Stamp | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const [size, mtimeMs, ctimeMs, digest] = value as unknown[];
  return typeof size === 'number' &&
    typeof mtimeMs === 'number' &&
    typeof ctimeMs === 'number' &&
    typeof digest === 'string'
    ? [size, mtimeMs, ctimeMs, digest]
    : null;
}

export class FileDigests {
  private readonly stamps = new Map<string, Stamp>();
  private readonly used = new Set<string>();
  private readonly projectPath: string;
  private readonly glanced = new Map<string, Stats>();
  private fresh = false;

  constructor(projectPath: string) {
    this.projectPath = resolve(projectPath);
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(projectPath, DIGESTS_FILE), 'utf8'));
      for (const [file, value] of Object.entries(isRecord(parsed) ? parsed : {})) {
        const stamp = stampOf(value);
        if (stamp !== null) {
          this.stamps.set(file, stamp);
        }
      }
    } catch {
      // Costs only a rehash.
    }
  }

  async glance(): Promise<void> {
    await Promise.all(
      [...this.stamps.keys()].map(async (key) => {
        try {
          this.glanced.set(key, await statWaitedOn(join(this.projectPath, key)));
        } catch {
          // Left for statOf to say.
        }
      }),
    );
  }

  statOf(file: string): Stats | undefined {
    return this.glanced.get(this.keyOf(file)) ?? statOf(file);
  }

  known(file: string, stat: Stats): string | null {
    const key = this.keyOf(file);
    const stamp = this.stamps.get(key);
    if (
      stamp === undefined ||
      stamp[0] !== stat.size ||
      stamp[1] !== stat.mtimeMs ||
      stamp[2] !== stat.ctimeMs
    ) {
      return null;
    }
    this.used.add(key);
    return stamp[3];
  }

  // A file written twice within a clock tick keeps its stamp, so a file changed this recently is read again next time.
  keep(file: string, before: Stats, digest: string): void {
    if (Math.max(before.mtimeMs, before.ctimeMs) > Date.now() - SETTLED_MS) {
      return;
    }
    const key = this.keyOf(file);
    this.stamps.set(key, [before.size, before.mtimeMs, before.ctimeMs, digest]);
    this.used.add(key);
    this.fresh = true;
  }

  forgetGlance(): void {
    this.glanced.clear();
  }

  save(): void {
    if (!this.fresh || !existsSync(join(this.projectPath, '.godot'))) {
      return;
    }
    this.fresh = false;
    const kept: Record<string, Stamp> = {};
    for (const [key, stamp] of this.stamps) {
      if (this.used.has(key) || existsSync(join(this.projectPath, key))) {
        kept[key] = stamp;
      }
    }
    const file = join(this.projectPath, DIGESTS_FILE);
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(kept));
    } catch {
      // Keeps no digests.
    }
  }

  private keyOf(file: string): string {
    return file.startsWith(this.projectPath)
      ? file.slice(this.projectPath.length + 1).replaceAll('\\', '/')
      : file;
  }
}
