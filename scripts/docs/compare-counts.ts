import { readFileSync, writeFileSync } from 'node:fs';
import { wrapped } from './readme-tools.js';

const ROWS = [
  'Click a button by its text',
  'Freeze and step the clock',
  'Stack and variables',
  'A broken test run fails',
  "Undo the agent's edits",
  'Comes out in one command',
];
const COUNT = /\d+(\s+of\s+the\s+)\d+(\s+others)/g;

export function withCompareCounts(page: string): string {
  const table = page.split(/\r?\n/).map((line) => line.split('|').map((cell) => cell.trim()));
  const counts = ROWS.map((label) => {
    const row = table.find((cells) => cells[1] === label);
    if (row === undefined) {
      throw new Error(`docs/compare.md has no row "${label}"`);
    }
    const others = row.slice(3, -1);
    const short = others.filter((cell) => cell.startsWith('❌') || cell.startsWith('🟡'));
    return { short: short.length, others: others.length };
  });
  let at = 0;
  const written = page.replace(COUNT, (said, of: string, tail: string) => {
    const count = counts[at];
    at += 1;
    return count === undefined ? said : `${count.short}${of}${count.others}${tail}`;
  });
  if (at !== ROWS.length) {
    throw new Error(`docs/compare.md states ${at} counts and ${ROWS.length} are expected`);
  }
  const [head = '', rest = ''] = written.split('## Why gdharness');
  const [why = '', ...after] = rest.split('\n## ');
  const reflowed = why.replace(/^- [^\n]*(\n {2}[^\n]*)*/gm, (point) =>
    wrapped(point.slice(2).split(/\s+/).join(' ')),
  );
  return [`${head}## Why gdharness${reflowed}`, ...after].join('\n## ');
}

if (import.meta.main) {
  writeFileSync('docs/compare.md', withCompareCounts(readFileSync('docs/compare.md', 'utf8')), 'utf8');
}
