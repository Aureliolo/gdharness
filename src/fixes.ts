import { type Occurrence, occurrencesOf } from './gdscript-occurrences.js';
import { codeOf } from './gdscript-regions.js';
import { asParams, type OperationParams, readString } from './tool-args.js';

export interface Fix {
  readonly line: number;
  readonly warning: string;
  readonly was: string;
  readonly now: string;
}

export interface LeftWarning {
  readonly line: number;
  readonly message: string;
  readonly why: string;
}

const UNUSED = [
  { warning: 'UNUSED_VARIABLE', says: /The local variable "([^"]+)" is declared but never used/, as: 'var' },
  {
    warning: 'UNUSED_LOCAL_CONSTANT',
    says: /The local constant "([^"]+)" is declared but never used/,
    as: 'const',
  },
  {
    warning: 'UNUSED_PARAMETER',
    says: /The parameter "([^"]+)" is never used in the function/,
    as: 'parameter',
  },
] as const;

const MEMBER_LINE = /^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:static\s+)?(?:func|var|const|signal|class|enum)\b/;

// Where the name a declaration introduces stops being visible, as an offset. It errs long, which only
// leaves a warning unfixed.
function scopeEnd(code: string, declared: Occurrence): number {
  const starts = [0, ...[...code.matchAll(/\n/g)].map((match) => match.index + 1)];
  const at = starts.findLastIndex((start) => start <= declared.offset);
  const lines = code.split('\n');
  const indent = (lines[at] ?? '').search(/\S|$/);
  const ends = lines.findIndex((text, index) => {
    if (index <= at || text.trim() === '' || text.search(/\S/) > indent) {
      return false;
    }
    return declared.declaredAs === 'parameter' ? MEMBER_LINE.test(text) : text.search(/\S/) < indent;
  });
  return ends === -1 ? code.length : (starts[ends] ?? code.length);
}

// The declaration a warning's fix prefixes, or why it has none. Null for what is not a warning to name.
function judged(
  source: string,
  code: string,
  diagnostic: OperationParams,
): { offset: number; warning: string } | { why: string } | null {
  const message = readString(diagnostic, 'message') ?? '';
  const { line } = diagnostic;
  const kind = UNUSED.find(({ says }) => says.test(message));
  const name = kind?.says.exec(message)?.[1];
  if (kind === undefined || name === undefined) {
    return diagnostic['severity'] === 'error'
      ? null
      : { why: 'no fix that is sure to keep what the script does' };
  }
  const lineOf = (offset: number): number => source.slice(0, offset).split('\n').length;
  const uses = occurrencesOf(source, name).filter((one) => one.kind === 'code');
  const declared = uses.find((one) => one.declaredAs === kind.as && lineOf(one.offset) === line);
  if (declared === undefined) {
    return { why: `no declaration of ${name} was found on that line` };
  }
  if (occurrencesOf(source, `_${name}`).some((one) => one.kind === 'code')) {
    return { why: `_${name} is already a name in this script` };
  }
  const end = scopeEnd(code, declared);
  if (uses.some((one) => !one.afterDot && one.offset > declared.offset && one.offset < end)) {
    return {
      why: `${name} appears again where it is visible, so renaming the declaration may change what that means`,
    };
  }
  return { offset: declared.offset, warning: kind.warning };
}

export function fixWarnings(
  source: string,
  diagnostics: readonly unknown[],
): { text: string; fixed: Fix[]; left: LeftWarning[] } {
  const code = codeOf(source);
  const inserts = new Map<number, { line: number; warning: string }>();
  const left: LeftWarning[] = [];
  for (const diagnostic of diagnostics.map(asParams)) {
    const verdict = judged(source, code, diagnostic);
    const line = Number(diagnostic['line']);
    if (verdict === null) {
      continue;
    }
    if ('why' in verdict) {
      left.push({ line, message: readString(diagnostic, 'message') ?? '', why: verdict.why });
    } else {
      inserts.set(verdict.offset, { line, warning: verdict.warning });
    }
  }
  const offsets = [...inserts.keys()].toSorted((a, b) => b - a);
  const text = offsets.reduce((done, offset) => `${done.slice(0, offset)}_${done.slice(offset)}`, source);
  const before = source.split('\n');
  const after = text.split('\n');
  const fixed = [...inserts.values()]
    .toSorted((a, b) => a.line - b.line)
    .map(({ line, warning }) => ({
      line,
      warning,
      was: (before[line - 1] ?? '').trim(),
      now: (after[line - 1] ?? '').trim(),
    }));
  return { text, fixed, left };
}
