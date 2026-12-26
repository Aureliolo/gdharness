import { posix } from 'node:path';

export interface MissingMember {
  readonly member: string;
  readonly type: string;
  readonly kind: 'method' | 'property' | 'member' | 'static method' | 'enum member';
  readonly enum?: string;
}

export function missingMemberIn(message: string): MissingMember | null {
  const inferred =
    /The (method|property) "([^"(]+)(?:\(\))?" is not present on the inferred type "([^"]+)"/.exec(message);
  if (inferred !== null) {
    return {
      kind: inferred[1] === 'property' ? 'property' : 'method',
      member: inferred[2] ?? '',
      type: inferred[3] ?? '',
    };
  }
  const called = /Static function "([A-Za-z_]\w*)\(\)" not found in base "([A-Za-z_]\w*)"/.exec(message);
  if (called !== null) {
    return { kind: 'static method', member: called[1] ?? '', type: called[2] ?? '' };
  }
  const inBase = /Cannot find member "([A-Za-z_]\w*)" in base "([A-Za-z_]\w*)(?:\.([A-Za-z_]\w*))?"/.exec(
    message,
  );
  if (inBase === null) {
    return null;
  }
  const member = inBase[1] ?? '';
  const type = inBase[2] ?? '';
  const enumName = inBase[3];
  return enumName === undefined
    ? { kind: 'member', member, type }
    : { kind: 'enum member', member, type, enum: enumName };
}

export const EXTERNAL_MEMBER = 'Could not resolve external class member "';

export function externalMemberIn(
  message: string,
  line: string | undefined,
  classes: ReadonlyMap<string, string>,
): MissingMember | null {
  const member = new RegExp(String.raw`${EXTERNAL_MEMBER}([A-Za-z_]\w*)"`).exec(message)?.[1];
  if (member === undefined || line === undefined) {
    return null;
  }
  for (const [, type] of line.matchAll(new RegExp(String.raw`\b([A-Za-z_]\w*)\s*\.\s*${member}\b`, 'g'))) {
    if (type !== undefined && classes.has(type)) {
      return { kind: 'member', member, type };
    }
  }
  return null;
}

function baseScriptOf(
  source: string,
  from: string,
  classes: ReadonlyMap<string, string>,
): string | undefined {
  const found =
    /^(?:@\w+(?:\([^)]*\))?\s+)*(?:class_name\s+\w+\s+)?extends\s+(?:"([^"]+)"|'([^']+)'|([A-Za-z_]\w*))/m.exec(
      source,
    );
  const quoted = found?.[1] ?? found?.[2];
  if (quoted !== undefined) {
    return quoted.startsWith('res://')
      ? quoted
      : posix.join(posix.dirname(from), quoted).replace(/^res:\/(?!\/)/, 'res://');
  }
  const named = found?.[3];
  return named === undefined ? undefined : classes.get(named);
}

export function declaresMember(source: string, missing: MissingMember): boolean {
  const name = missing.member.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const top = String.raw`^(?:@\w+(?:\([^)]*\))?\s+)*`;
  const declared = (kinds: string): boolean =>
    new RegExp(String.raw`${top}(?:${kinds})\s+${name}\b`, 'm').test(source);
  if (missing.kind === 'method') {
    return new RegExp(String.raw`${top}(?:static\s+)?func\s+${name}\s*\(`, 'm').test(source);
  }
  if (missing.kind === 'static method') {
    return new RegExp(String.raw`${top}static\s+func\s+${name}\s*\(`, 'm').test(source);
  }
  if (missing.kind === 'enum member') {
    return enumValues(source, missing.enum ?? '').includes(missing.member);
  }
  const kinds =
    missing.kind === 'property'
      ? String.raw`(?:static\s+)?(?:var|func)|const|enum|class|signal`
      : String.raw`static\s+(?:var|func)|const|enum|class`;
  return declared(kinds) || enumValues(source, null).includes(missing.member);
}

function enumValues(source: string, named: string | null): string[] {
  const opening =
    named === null
      ? /^enum\s*\{([^}]*)\}/gm
      : new RegExp(String.raw`^enum\s+${named.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\s*\{([^}]*)\}`, 'gm');
  const values: string[] = [];
  for (const [, body] of source.matchAll(opening)) {
    const uncommented = (body ?? '')
      .split('\n')
      .map((line) => line.replace(/#.*$/, ''))
      .join('\n');
    for (const part of uncommented.split(',')) {
      const value = /^\s*([A-Za-z_]\w*)/.exec(part)?.[1];
      if (value !== undefined) {
        values.push(value);
      }
    }
  }
  return values;
}

export interface Contradicted extends MissingMember {
  readonly declaredIn: string;
}

export function contradictedDiagnostics(
  messages: readonly string[],
  classes: ReadonlyMap<string, string>,
  sourceOf: (resourcePath: string) => string | null,
  alsoDenied: readonly MissingMember[] = [],
): Contradicted[] {
  const keyOf = (missing: MissingMember): string =>
    [missing.type, missing.enum ?? '', missing.member].join('.');
  const denials = [
    ...messages
      .map((message) => missingMemberIn(message))
      .filter((missing): missing is MissingMember => missing !== null),
    ...alsoDenied,
  ];
  const calledOnTheClass = new Set(
    denials.filter((missing) => missing.kind === 'static method').map((missing) => keyOf(missing)),
  );
  const read = new Map<string, string | null>();
  const sourceAt = (path: string): string | null => {
    if (!read.has(path)) {
      read.set(path, sourceOf(path));
    }
    return read.get(path) ?? null;
  };
  const found = new Map<string, Contradicted>();
  for (const missing of denials) {
    const key = keyOf(missing);
    if (found.has(key) || (missing.kind === 'method' && calledOnTheClass.has(key))) {
      continue;
    }
    const seen = new Set<string>();
    let at = classes.get(missing.type);
    while (at !== undefined && !seen.has(at)) {
      seen.add(at);
      const source = sourceAt(at);
      if (source === null) {
        break;
      }
      if (declaresMember(source, missing)) {
        found.set(key, { ...missing, declaredIn: at });
        break;
      }
      at = baseScriptOf(source, at, classes);
    }
  }
  return [...found.values()];
}
