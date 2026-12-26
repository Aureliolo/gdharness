import { fileURLToPath } from 'node:url';
import { asRecord, type JsonRecord } from './records.js';

export function locationsIn(result: unknown): { file: string; line: number; character: number }[] {
  const entries = Array.isArray(result)
    ? (result as unknown[])
    : result === null || result === undefined
      ? []
      : [result];
  const found: { file: string; line: number; character: number }[] = [];
  for (const entry of entries) {
    const location = asRecord(entry);
    const uri = location['uri'] ?? location['targetUri'];
    const start = asRecord(
      asRecord(location['range'])['start'] ?? asRecord(location['targetSelectionRange'])['start'],
    );
    const { line, character } = start;
    if (typeof uri !== 'string' || typeof line !== 'number' || typeof character !== 'number') {
      continue;
    }
    try {
      found.push({ file: fileURLToPath(uri), line, character });
    } catch {
      // A location that is not a file is nothing a rename can write.
    }
  }
  return found;
}

const SEVERITIES = ['error', 'warning', 'information', 'hint'];

const SYMBOL_KINDS = [
  'file',
  'module',
  'namespace',
  'package',
  'class',
  'method',
  'property',
  'field',
  'constructor',
  'enum',
  'interface',
  'function',
  'variable',
  'constant',
  'string',
  'number',
  'boolean',
  'array',
  'object',
  'key',
  'null',
  'enum member',
  'struct',
  'event',
  'operator',
  'type parameter',
];

const COMPLETION_KINDS = [
  'text',
  'method',
  'function',
  'constructor',
  'field',
  'variable',
  'class',
  'interface',
  'module',
  'property',
  'unit',
  'value',
  'enum',
  'keyword',
  'snippet',
  'color',
  'file',
  'reference',
  'folder',
  'enum member',
  'constant',
  'struct',
  'event',
  'operator',
  'type parameter',
];

function named(value: unknown, names: readonly string[]): unknown {
  return typeof value === 'number' && Number.isInteger(value) ? (names[value - 1] ?? value) : value;
}

function shownPosition(position: unknown): { line: number; column: number } | null {
  const { line, character } = asRecord(position);
  return typeof line === 'number' && typeof character === 'number'
    ? { line: line + 1, column: character + 1 }
    : null;
}

function shownRange(range: unknown): Record<string, number> {
  const start = shownPosition(asRecord(range)['start']);
  const end = shownPosition(asRecord(range)['end']);
  return {
    ...(start === null ? {} : { line: start.line, column: start.column }),
    ...(end === null ? {} : { endLine: end.line, endColumn: end.column }),
  };
}

const WARNING_NAME = /^[A-Z][A-Z0-9_]*$/;

export function shownDiagnostic(entry: unknown): JsonRecord {
  const { range, severity, message, code } = asRecord(entry);
  const namedInCode = typeof code === 'string' && WARNING_NAME.test(code);
  const text =
    typeof message === 'string' && namedInCode && !message.startsWith(`(${code}): `)
      ? `(${code}): ${message}`
      : message;
  return {
    ...shownRange(range),
    severity: named(severity, SEVERITIES),
    message: text,
    ...(code === undefined || code === null || code === 0 || code === '' || namedInCode ? {} : { code }),
  };
}

export function linesIn(content: string): number {
  const lines = content.split('\n');
  return Math.max(1, content.endsWith('\n') ? lines.length - 1 : lines.length);
}

function lastLineOf(whole: JsonRecord, lastOfDocument: number): number | null {
  const end = shownPosition(whole['end']);
  if (end === null) {
    return null;
  }
  const start = shownPosition(whole['start']);
  const exclusive = end.column === 1 && (start === null || end.line > start.line);
  return Math.min(exclusive ? end.line - 1 : end.line, lastOfDocument);
}

export function shownSymbol(entry: unknown, lastOfDocument: number): JsonRecord {
  const symbol = asRecord(entry);
  const whole = asRecord(symbol['range'] ?? asRecord(symbol['location'])['range']);
  const at = shownPosition(asRecord(symbol['selectionRange'] ?? whole)['start']);
  const last = lastLineOf(whole, lastOfDocument);
  const children = Array.isArray(symbol['children']) ? (symbol['children'] as unknown[]) : [];
  const { documentation, native_class: nativeClass, deprecated, detail } = symbol;
  return {
    name: symbol['name'],
    kind: named(symbol['kind'], SYMBOL_KINDS),
    ...(typeof detail === 'string' && detail !== '' ? { detail } : {}),
    ...(at === null ? {} : { line: at.line, column: at.column }),
    ...(last === null ? {} : { lastLine: last }),
    ...(typeof documentation === 'string' && documentation !== '' ? { documentation } : {}),
    ...(typeof nativeClass === 'string' && nativeClass !== '' ? { nativeClass } : {}),
    ...(deprecated === true ? { deprecated } : {}),
    ...(children.length > 0 ? { children: children.map((child) => shownSymbol(child, lastOfDocument)) } : {}),
  };
}

const MOST_COMPLETIONS = 100;

export function typedBefore(content: string, line: number, character: number): string {
  const text = content.split(/\r?\n/)[line] ?? '';
  return /[\p{L}\p{N}_]*$/u.exec(text.slice(0, character))?.[0] ?? '';
}

export function narrowedCompletions(completions: readonly unknown[], typed: string): JsonRecord {
  const wanted = typed.toLowerCase();
  const matching =
    wanted === ''
      ? completions
      : completions.filter((entry) => {
          const record = asRecord(entry);
          const name = typeof record['filterText'] === 'string' ? record['filterText'] : record['label'];
          return typeof name === 'string' && name.toLowerCase().startsWith(wanted);
        });
  const shown = matching.slice(0, MOST_COMPLETIONS);
  return {
    ...(typed === '' ? {} : { typed }),
    completions: shown.map(shownCompletion),
    total: matching.length,
    ...(matching.length > shown.length
      ? {
          omitted: matching.length - shown.length,
          note: `${matching.length - shown.length} more are offered here than one answer carries. Ask at a position after more of the name to narrow them.`,
        }
      : {}),
  };
}

function shownCompletion(entry: unknown): JsonRecord {
  const { data: _request, kind, ...rest } = asRecord(entry);
  return { ...rest, kind: named(kind, COMPLETION_KINDS) };
}

export function shownHover(hover: unknown): unknown {
  if (hover === null || typeof hover !== 'object') {
    return hover;
  }
  const { range, ...rest } = asRecord(hover);
  return { ...rest, ...shownRange(range) };
}
