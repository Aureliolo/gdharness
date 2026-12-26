import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NOT_INHERITED, RESOLVED_ELSEWHERE } from './rename-member.js';
import type { Edit, EditKind, Mention } from './rename-plan.js';
import type { Rewrite } from './rewrites.js';

export function changedReport(
  edits: readonly Edit[],
  rewrites: readonly Rewrite[],
): Record<string, unknown>[] {
  return rewrites.map((rewrite) => {
    const lines = rewrite.after.split('\n');
    const byLine = new Map<number, Set<EditKind>>();
    const firstAt = new Map<number, number>();
    const starts: number[] = [0];
    for (let at = rewrite.before.indexOf('\n'); at !== -1; at = rewrite.before.indexOf('\n', at + 1)) {
      starts.push(at + 1);
    }
    let count = 0;
    for (const edit of edits) {
      if (edit.file !== rewrite.path) {
        continue;
      }
      count += 1;
      let line = 0;
      while (line + 1 < starts.length && (starts[line + 1] ?? 0) <= edit.offset) {
        line += 1;
      }
      byLine.set(line, (byLine.get(line) ?? new Set()).add(edit.kind));
      const column = edit.offset - (starts[line] ?? 0);
      firstAt.set(line, Math.min(firstAt.get(line) ?? column, column));
    }
    return {
      file: rewrite.path,
      edits: count,
      lines: [...byLine.entries()]
        .toSorted(([a], [b]) => a - b)
        .map(([line, kinds]) => ({
          line: line + 1,
          kinds: [...kinds],
          text: (() => {
            const whole = (lines[line] ?? '').replace(/\r$/, '');
            const indent = whole.length - whole.trimStart().length;
            return quoted(whole.trim(), (firstAt.get(line) ?? 0) - indent);
          })(),
        })),
    };
  });
}

export function stillWorded(
  mentions: readonly Mention[],
  rewrites: readonly Rewrite[],
  symbol: string,
): Mention[] {
  const after = new Map(rewrites.map((rewrite) => [rewrite.path, rewrite.after.split('\n')]));
  return mentions.filter((mention) => {
    const line = mention.line < 1 ? undefined : after.get(mention.file)?.[mention.line - 1];
    return mention.why !== undefined || line === undefined || line.includes(symbol);
  });
}

export function asWritten(mentions: readonly Mention[], rewrites: readonly Rewrite[]): Mention[] {
  const after = new Map(rewrites.map((rewrite) => [rewrite.path, rewrite.after.split('\n')]));
  return mentions.map((mention) => {
    const line = mention.line < 1 ? undefined : after.get(mention.file)?.[mention.line - 1];
    return line === undefined ? mention : { ...mention, text: line.replace(/\r$/, '').trim() };
  });
}

export function leftAloneReport(mentions: readonly Mention[], terms: readonly string[]): LeftAlone {
  const { full, prose, others, counts, textOf } = groupMentions(mentions, terms);
  const loudFirst = (mention: Mention): number =>
    mention.kind === 'string' && mention.why !== undefined ? 0 : 1;
  const leftAlone = full.toSorted((a, b) => loudFirst(a) - loudFirst(b));
  const inProse = [...prose.values()];
  const otherSymbols = [...others.entries()].map(([why, files]) => ({
    why,
    files: [...files.entries()].map(([file, lines]) => ({ file, lines })),
  }));
  const grouped =
    inProse.reduce((sum, group) => sum + group.lines.length, 0) +
    otherSymbols.reduce((sum, reason) => sum + reason.files.reduce((n, one) => n + one.lines.length, 0), 0);
  if (grouped <= LEFT_ALONE_ANSWER_LINES) {
    return {
      lists: {
        leftAlone,
        ...(inProse.length > 0 ? { leftAloneInProse: inProse } : {}),
        ...(otherSymbols.length > 0 ? { leftAloneOtherSymbols: otherSymbols } : {}),
      },
      counts,
      detail: null,
    };
  }
  const withText = (file: string, lines: readonly number[]): { line: number; text: string }[] =>
    lines.map((line) => ({ line, text: textOf.get(`${file}:${String(line)}`) ?? '' }));
  return {
    lists: {
      leftAlone,
      leftAloneDetail: {
        inProse: { files: new Set(inProse.map((group) => group.file)).size, occurrences: counts.inProse },
        otherSymbols: otherSymbols.map((reason) => ({
          why: reason.why,
          files: reason.files.length,
          occurrences: reason.files.reduce((n, one) => n + one.lines.length, 0),
        })),
      },
    },
    counts,
    detail: {
      leftAloneInProse: inProse.map((group) => ({
        file: group.file,
        kind: group.kind,
        lines: withText(group.file, group.lines),
      })),
      leftAloneOtherSymbols: otherSymbols.map((reason) => ({
        why: reason.why,
        files: reason.files.map((one) => ({ file: one.file, lines: withText(one.file, one.lines) })),
      })),
    },
  };
}

function groupMentions(
  mentions: readonly Mention[],
  terms: readonly string[],
): {
  full: Mention[];
  prose: Map<string, { file: string; kind: string; lines: number[] }>;
  others: Map<string, Map<string, number[]>>;
  counts: { quoted: number; inProse: number; otherSymbols: number };
  textOf: Map<string, string>;
} {
  const full: Mention[] = [];
  const prose = new Map<string, { file: string; kind: string; lines: number[] }>();
  const others = new Map<string, Map<string, number[]>>();
  const counts = { quoted: 0, inProse: 0, otherSymbols: 0 };
  const add = (lines: number[], line: number): void => {
    if (!lines.includes(line)) {
      lines.push(line);
    }
  };
  const textOf = new Map<string, string>();
  for (const mention of mentions) {
    textOf.set(`${mention.file}:${String(mention.line)}`, mention.text);
  }
  for (const mention of mentions) {
    if (PROSE_KINDS.has(mention.kind) && mention.why === undefined) {
      const key = `${mention.file}\n${mention.kind}`;
      const group = prose.get(key) ?? { file: mention.file, kind: mention.kind, lines: [] };
      add(group.lines, mention.line);
      prose.set(key, group);
      counts.inProse += 1;
    } else if (
      mention.kind === 'code' &&
      (mention.why === NOT_INHERITED || mention.why === RESOLVED_ELSEWHERE)
    ) {
      const files = others.get(mention.why) ?? new Map<string, number[]>();
      const lines = files.get(mention.file) ?? [];
      add(lines, mention.line);
      files.set(mention.file, lines);
      others.set(mention.why, files);
      counts.otherSymbols += 1;
    } else {
      full.push({ ...mention, text: quotedAround(mention.text, terms) });
      counts.quoted += 1;
    }
  }
  return { full, prose, others, counts, textOf };
}

export const LEFT_ALONE_ANSWER_LINES = 300;

export interface LeftAloneDetail {
  readonly leftAloneInProse: { file: string; kind: string; lines: { line: number; text: string }[] }[];
  readonly leftAloneOtherSymbols: {
    why: string;
    files: { file: string; lines: { line: number; text: string }[] }[];
  }[];
}

let detailWrites = 0;

export function writeLeftAloneDetail(projectPath: string, symbol: string, detail: LeftAloneDetail): string {
  const directory = join(projectPath, '.godot', 'gdharness-renames');
  mkdirSync(directory, { recursive: true });
  detailWrites += 1;
  const path = join(
    directory,
    `${String(Date.now())}-${String(detailWrites).padStart(6, '0')}-${String(process.pid)}-${symbol}.json`,
  );
  writeFileSync(path, `${JSON.stringify(detail, null, 2)}\n`, 'utf8');
  const kept = readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .toSorted()
    .toReversed();
  for (const old of kept.slice(10)) {
    rmSync(join(directory, old), { force: true });
  }
  return path;
}

const PROSE_KINDS: ReadonlySet<string> = new Set(['comment', 'doc', 'string', 'text']);

const QUOTED_CHARS = 240;

function quoted(line: string, at: number): string {
  if (line.length <= QUOTED_CHARS) {
    return line;
  }
  const start = Math.max(0, Math.min(at - Math.floor(QUOTED_CHARS / 3), line.length - QUOTED_CHARS));
  const end = start + QUOTED_CHARS;
  return `${start > 0 ? '...' : ''}${line.slice(start, end)}${end < line.length ? '...' : ''}`;
}

function quotedAround(text: string, terms: readonly string[]): string {
  const at = terms.map((term) => text.indexOf(term)).filter((found) => found >= 0);
  return quoted(text, at.length > 0 ? Math.min(...at) : 0);
}

interface LeftAlone {
  readonly lists: Record<string, unknown>;
  readonly detail: LeftAloneDetail | null;
  readonly counts: { readonly quoted: number; readonly inProse: number; readonly otherSymbols: number };
}

export function summaryOf(
  edits: readonly Edit[],
  mentions: readonly Mention[],
  rewrites: readonly Rewrite[],
  left: LeftAlone['counts'],
): Record<string, unknown> {
  const count = (values: readonly string[]): Record<string, number> => {
    const counted: Record<string, number> = {};
    for (const value of values) {
      counted[value] = (counted[value] ?? 0) + 1;
    }
    return counted;
  };
  return {
    filesChanged: rewrites.length,
    edits: edits.length,
    editsByKind: count(edits.map((edit) => edit.kind)),
    leftAlone: { total: mentions.length, ...left },
    leftAloneByKind: count(mentions.map((mention) => mention.kind)),
  };
}
