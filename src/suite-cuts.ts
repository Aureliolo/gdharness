import { closeSync, fstatSync, openSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { suiteOpenedBy } from './game-log.js';
import { bytesAt, owned } from './log-read.js';

const SUITE_MARK = Buffer.from('Run Test Suite:');

const CARRY_MOST = 64 * 1024;

export class SuiteCuts {
  suite: string | null = null;
  taken = 0;
  past: { readonly suite: string | null } | null = null;
  private opened = 0;
  private elsewhere = 0;
  private carry: Buffer | null = Buffer.alloc(0);

  private readonly limit: number;
  private readonly whenOpened: (() => void) | undefined;

  constructor(limit = Number.POSITIVE_INFINITY, onOpen?: () => void) {
    this.limit = limit;
    this.whenOpened = onOpen;
  }

  get printed(): number {
    return this.taken - this.opened + this.elsewhere;
  }

  add(bytes: number): void {
    this.elsewhere += bytes;
    this.judge();
  }

  private judge(): void {
    if (this.past === null && this.printed > this.limit) {
      this.past = { suite: this.suite };
    }
  }

  take(chunk: Buffer): void {
    this.readCuts(chunk);
    this.judge();
  }

  private readCuts(chunk: Buffer): void {
    const kept = this.carry ?? Buffer.alloc(0);
    const joined = kept.length === 0 ? chunk : Buffer.concat([kept, chunk]);
    const base = this.taken - kept.length;
    this.taken += chunk.length;
    let from = 0;
    if (this.carry === null) {
      const newline = joined.indexOf(0x0a);
      if (newline < 0) {
        return;
      }
      from = newline + 1;
    }
    for (let found = joined.indexOf(SUITE_MARK, from); found >= 0; found = joined.indexOf(SUITE_MARK, from)) {
      const start = Math.max(from, joined.lastIndexOf(0x0a, found) + 1);
      const end = joined.indexOf(0x0a, found);
      if (end < 0) {
        break;
      }
      const path =
        end - start > CARRY_MOST
          ? null
          : suiteOpenedBy(stripVTControlCharacters(joined.toString('utf8', start, end)));
      if (path !== null) {
        this.opens(path, base + start);
      }
      from = end + 1;
    }
    const rest = joined.subarray(Math.max(from, joined.lastIndexOf(0x0a) + 1));
    this.carry = rest.length > CARRY_MOST ? null : Buffer.from(rest);
  }

  private opens(path: string, at: number): void {
    if (this.past === null && at - this.opened + this.elsewhere > this.limit) {
      this.past = { suite: this.suite };
    }
    const before = this.suite;
    this.suite = owned(path);
    this.opened = at;
    this.elsewhere = 0;
    if (before !== null) {
      this.whenOpened?.();
    }
  }

  takeFrom(path: string): void {
    let fd: number;
    try {
      fd = openSync(path, 'r');
    } catch {
      return;
    }
    try {
      for (const size = fstatSync(fd).size; this.taken < size; ) {
        const chunk = bytesAt(fd, this.taken, Math.min(TAKE_BYTES, size - this.taken));
        if (chunk.length === 0) {
          break;
        }
        this.take(chunk);
      }
    } finally {
      closeSync(fd);
    }
  }
}

const TAKE_BYTES = 1024 * 1024;
