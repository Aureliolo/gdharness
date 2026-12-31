import { type Document, isScalar, parseDocument } from 'yaml';
import { Refusal } from './errors.js';

export interface TomlEntry {
  readonly header: string;
  readonly identity?: string;
  readonly block: (launch: TomlLaunch) => string;
  readonly enable?: { readonly header: string; readonly line: string };
}

interface TomlLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

interface Header {
  readonly array: boolean;
  readonly path: readonly string[];
}

interface LineInfo {
  readonly header?: Header;
  readonly table: readonly string[];
  readonly key?: readonly string[];
  readonly inValue: boolean;
  readonly code: string;
}

interface ScanState {
  multi: string | null;
  depth: number;
}

export function tomlString(value: string): string {
  return JSON.stringify(value).replaceAll(String.fromCharCode(127), `${String.fromCharCode(92)}u007f`);
}

export function tomlBlock(existing: string, entry: TomlEntry): string | null {
  const lines = linesOf(splitText(existing));
  const [found] = findBlocks(scanToml(lines), entry);
  return found === undefined ? null : lines.slice(found.from, found.to).join('\n');
}

export function tomlStringAt(block: string, key: string): string | null {
  const found = new RegExp(`\\b${key}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|'([^']*)')`).exec(block);
  const basic = found?.[1];
  if (basic === undefined) {
    return found?.[2] ?? null;
  }
  // An earlier gdharness wrote Windows paths unescaped, and those are read as written.
  return /^(?:[^\\]|\\[\\"])*$/.test(basic) ? basic.replace(/\\([\\"])/g, '$1') : basic;
}

function endOfQuoted(text: string, start: number): number {
  const quote = text[start];
  for (let index = start + 1; index < text.length; index += 1) {
    if (quote === '"' && text[index] === '\\') {
      index += 1;
    } else if (text[index] === quote) {
      return index + 1;
    }
  }
  return text.length;
}

function closeOfMulti(text: string, from: number, delimiter: string): number {
  for (let index = from; index < text.length; index += 1) {
    if (delimiter.startsWith('"') && text[index] === '\\') {
      index += 1;
    } else if (text.startsWith(delimiter, index)) {
      return index;
    }
  }
  return -1;
}

function scanValue(text: string, state: ScanState): string {
  let index = 0;
  while (index < text.length) {
    if (state.multi !== null) {
      const close = closeOfMulti(text, index, state.multi);
      if (close < 0) {
        return text;
      }
      index = close + 3;
      state.multi = null;
      continue;
    }
    const char = text[index] ?? '';
    if (char === '#') {
      return text.slice(0, index);
    }
    if (char === '"' || char === "'") {
      index = afterOpeningQuote(text, index, state);
      continue;
    }
    countBracket(char, state);
    index += 1;
  }
  return text;
}

function countBracket(char: string, state: ScanState): void {
  if (char === '[' || char === '{') {
    state.depth += 1;
  } else if (char === ']' || char === '}') {
    state.depth = Math.max(0, state.depth - 1);
  }
}

function afterOpeningQuote(text: string, index: number, state: ScanState): number {
  const triple = (text[index] ?? '').repeat(3);
  if (text.startsWith(triple, index)) {
    state.multi = triple;
    return index + 3;
  }
  return endOfQuoted(text, index);
}

function readKeyPath(text: string, start: number): { path: string[]; end: number } {
  const path: string[] = [];
  let index = start;
  for (;;) {
    while (text[index] === ' ' || text[index] === '\t') {
      index += 1;
    }
    const first = text[index];
    if (first === '"' || first === "'") {
      const end = endOfQuoted(text, index);
      path.push(text.slice(index + 1, end - 1));
      index = end;
    } else {
      const bare = /^[A-Za-z0-9_-]*/.exec(text.slice(index))?.[0] ?? '';
      path.push(bare);
      index += bare.length;
    }
    while (text[index] === ' ' || text[index] === '\t') {
      index += 1;
    }
    if (text[index] !== '.') {
      return { path, end: index };
    }
    index += 1;
  }
}

function scanToml(lines: readonly string[]): LineInfo[] {
  const state: ScanState = { multi: null, depth: 0 };
  let table: readonly string[] = [];
  return lines.map((line): LineInfo => {
    if (state.multi !== null || state.depth > 0) {
      return { table, inValue: true, code: scanValue(line, state).trim() };
    }
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      const array = trimmed.startsWith('[[');
      const read = readKeyPath(trimmed, array ? 2 : 1);
      table = read.path;
      const rest = scanValue(trimmed.slice(read.end), { multi: null, depth: 0 }).trim();
      return {
        header: { array, path: read.path },
        table,
        inValue: false,
        code: `${trimmed.slice(0, read.end)}${rest}`,
      };
    }
    if (trimmed === '' || trimmed.startsWith('#')) {
      return { table, inValue: false, code: '' };
    }
    const read = readKeyPath(trimmed, 0);
    const code = scanValue(trimmed, state).trim();
    return trimmed[read.end] === '='
      ? { table, key: read.path, inValue: false, code }
      : { table, inValue: false, code };
  });
}

function startsWithPath(path: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length <= path.length && prefix.every((part, index) => path[index] === part);
}

function samePath(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && startsWithPath(left, right);
}

function headerOf(text: string): Header | undefined {
  return scanToml([text])[0]?.header;
}

interface Range {
  readonly from: number;
  readonly to: number;
}

function findBlocks(infos: readonly LineInfo[], entry: TomlEntry): Range[] {
  const wanted = headerOf(entry.header);
  const found: Range[] = [];
  if (wanted === undefined) {
    return found;
  }
  let scan = 0;
  while (scan < infos.length) {
    const from = scan;
    scan += 1;
    const head = infos[from]?.header;
    if (head === undefined || head.array !== wanted.array || !samePath(head.path, wanted.path)) {
      continue;
    }
    scan = endOfTable(infos, scan, wanted);
    const to = withoutTrailingBlanks(infos, from, scan);
    const body = infos.slice(from + 1, to).map((info) => info.code);
    if (entry.identity === undefined || body.includes(entry.identity)) {
      found.push({ from, to });
    }
  }
  return found;
}

function endOfTable(infos: readonly LineInfo[], scan: number, wanted: Header): number {
  let end = scan;
  while (end < infos.length) {
    const next = infos[end]?.header;
    if (
      next !== undefined &&
      !(next.path.length > wanted.path.length && startsWithPath(next.path, wanted.path))
    ) {
      break;
    }
    end += 1;
  }
  return end;
}

function withoutTrailingBlanks(infos: readonly LineInfo[], from: number, end: number): number {
  let to = end;
  while (to > from + 1 && infos[to - 1]?.code === '' && infos[to - 1]?.inValue === false) {
    to -= 1;
  }
  return to;
}

interface Text {
  readonly bom: string;
  readonly eol: '\n' | '\r\n';
  readonly body: string;
}

function splitText(existing: string): Text {
  const bom = existing.startsWith('﻿') ? '﻿' : '';
  const raw = existing.slice(bom.length);
  return {
    bom,
    eol: raw.includes('\r\n') ? '\r\n' : '\n',
    body: raw.replace(/\r\n/g, '\n').replace(/\n+$/, ''),
  };
}

function joinText(text: Text, lines: readonly string[]): string {
  return lines.length === 0 ? '' : `${text.bom}${lines.join('\n').replace(/\n/g, text.eol)}${text.eol}`;
}

function linesOf(text: Text): string[] {
  return text.body === '' ? [] : text.body.split('\n');
}

function holdsOtherForm(infos: readonly LineInfo[], entry: TomlEntry): boolean {
  const wanted = headerOf(entry.header);
  if (wanted === undefined || wanted.array) {
    return false;
  }
  return infos.some(
    (info) =>
      info.key !== undefined &&
      startsWithPath([...info.table, ...info.key], wanted.path) &&
      !startsWithPath(info.table, wanted.path),
  );
}

function refuseOtherForm(entry: TomlEntry, action: string): Refusal {
  return new Refusal(
    `The file holds ${entry.header} as dotted keys or an inline table, so gdharness was not ${action}. ` +
      `Write it as a ${entry.header} table, or take it out by hand, and run this again.`,
  );
}

export function tomlHas(existing: string, entry: TomlEntry): boolean {
  const lines = linesOf(splitText(existing));
  return findBlocks(scanToml(lines), entry).length > 0;
}

export function writeToml(
  existing: string,
  entry: TomlEntry,
  launch: TomlLaunch,
  timeout?: { readonly key: string; readonly value: number },
): string {
  const text = splitText(existing);
  const lines = linesOf(text);
  const infos = scanToml(lines);
  if (holdsOtherForm(infos, entry)) {
    throw refuseOtherForm(entry, 'added to it');
  }
  const found = findBlocks(infos, entry);
  const block = entry.block(launch).split('\n');
  if (timeout !== undefined) {
    block.push(...timeoutLines(lines, found[0], timeout));
  }

  const next = withBlock(lines, found, block);
  addEnableTable(next, entry.enable);
  return joinText(text, next);
}

function timeoutLines(
  lines: readonly string[],
  held: Range | undefined,
  timeout: { readonly key: string; readonly value: number },
): readonly string[] {
  if (held === undefined) {
    return [`${timeout.key} = ${timeout.value}`];
  }
  const body = lines.slice(held.from + 1, held.to);
  const sub = body.findIndex((line) => line.trimStart().startsWith('['));
  const own = sub < 0 ? body : body.slice(0, sub);
  return own.filter((line) => line.trimStart().split(/[\s=]/)[0] === timeout.key);
}

function withBlock(lines: readonly string[], found: readonly Range[], block: readonly string[]): string[] {
  if (found.length === 0) {
    return [...lines, ...(lines.length > 0 ? [''] : []), ...block];
  }
  const next: string[] = [];
  let cursor = 0;
  for (const [count, range] of found.entries()) {
    next.push(...lines.slice(cursor, range.from), ...(count === 0 ? block : []));
    cursor = range.to;
  }
  next.push(...lines.slice(cursor));
  return next;
}

function addEnableTable(next: string[], enable: TomlEntry['enable']): void {
  const enableHeader = enable === undefined ? undefined : headerOf(enable.header);
  if (
    enable === undefined ||
    enableHeader === undefined ||
    scanToml(next).some((info) => info.header !== undefined && samePath(info.header.path, enableHeader.path))
  ) {
    return;
  }
  let at = scanToml(next).findIndex((info) => info.header !== undefined);
  at = at < 0 ? next.length : at;
  while (at > 0 && (next[at - 1] ?? '').trim().startsWith('#')) {
    at -= 1;
  }
  next.splice(at, 0, enable.header, enable.line, ...(at < next.length ? [''] : []));
  if (at > 0 && (next[at - 1] ?? '').trim() !== '') {
    next.splice(at, 0, '');
  }
}

export function removeToml(existing: string, entry: TomlEntry): string {
  const text = splitText(existing);
  const lines = linesOf(text);
  const infos = scanToml(lines);
  if (holdsOtherForm(infos, entry)) {
    throw refuseOtherForm(entry, 'removed from it');
  }
  const found = findBlocks(infos, entry);
  if (found.length === 0) {
    return existing;
  }
  const kept: string[] = [];
  let cursor = 0;
  for (const range of found) {
    kept.push(...lines.slice(cursor, range.from));
    cursor = range.to;
    if ((kept.length === 0 || (kept.at(-1) ?? '').trim() === '') && (lines[cursor] ?? 'x').trim() === '') {
      cursor += 1;
    }
  }
  kept.push(...lines.slice(cursor));
  while (kept.length > 0 && (kept.at(-1) ?? '').trim() === '') {
    kept.pop();
  }
  return joinText(text, kept);
}

function refuseBrokenYaml(document: Document, action: string): void {
  const first = document.errors[0];
  if (first !== undefined) {
    throw new Refusal(
      `The YAML config does not parse (${first.message.split('\n')[0]}), so gdharness was not ${action}.`,
    );
  }
}

export function writeYaml(existing: string, path: readonly string[], entry: unknown): string {
  const text = splitText(existing);
  const document = parseDocument(text.body === '' ? '{}' : text.body);
  refuseBrokenYaml(document, 'added to it');
  for (let length = 1; length < path.length; length += 1) {
    const held: unknown = document.getIn(path.slice(0, length), true);
    if (isScalar(held) && held.value === null) {
      document.setIn(path.slice(0, length), document.createNode({}));
    }
  }
  try {
    document.setIn([...path], entry);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Refusal(
      `The YAML config has a value where gdharness needs a mapping (${reason}), so it was not added.`,
      {
        cause: error,
      },
    );
  }
  return `${text.bom}${String(document).replace(/\n/g, text.eol)}`;
}

export function parsedYamlHas(existing: string, path: readonly string[]): boolean {
  const { body } = splitText(existing);
  if (body.trim() === '') {
    return false;
  }
  const document = parseDocument(body);
  return document.errors.length === 0 && document.hasIn([...path]);
}

export function parsedYaml(existing: string): unknown {
  const document = parseDocument(splitText(existing).body);
  return document.errors.length === 0 ? document.toJS() : undefined;
}

export function removeYaml(existing: string, path: readonly string[]): string {
  const text = splitText(existing);
  const document = parseDocument(text.body);
  refuseBrokenYaml(document, 'removed from it');
  if (!document.hasIn([...path])) {
    return existing;
  }
  document.deleteIn([...path]);
  const container = path.slice(0, -1);
  if (container.length > 0) {
    const held: unknown = document.getIn([...container], true);
    if (held !== undefined && held !== null && isEmptyCollection(held)) {
      document.deleteIn([...container]);
    }
  }
  return `${text.bom}${String(document).replace(/\n/g, text.eol)}`;
}

function isEmptyCollection(node: unknown): boolean {
  return (
    typeof node === 'object' &&
    node !== null &&
    'items' in node &&
    Array.isArray(node.items) &&
    node.items.length === 0
  );
}
