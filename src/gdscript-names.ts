const IDENTIFIER_START = /[\p{L}_]/u;

const IDENTIFIER_PART = /[\p{L}\p{N}_]/u;

export function isIdentifierStart(character: string | undefined): boolean {
  return character !== undefined && IDENTIFIER_START.test(character);
}

export function isIdentifierPart(character: string | undefined): boolean {
  return character !== undefined && IDENTIFIER_PART.test(character);
}

export const NAME = '[\\p{L}_][\\p{L}\\p{N}_]*';

export const ANNOTATIONS = '(?:@[\\p{L}_][\\p{L}\\p{N}_]*(?:\\([^)]*\\))?\\s+)*';

export const KEYWORDS: ReadonlySet<string> = new Set([
  'and',
  'as',
  'assert',
  'await',
  'break',
  'breakpoint',
  'class',
  'class_name',
  'const',
  'continue',
  'elif',
  'else',
  'enum',
  'extends',
  'false',
  'for',
  'func',
  'if',
  'in',
  'is',
  'match',
  'namespace',
  'not',
  'null',
  'or',
  'pass',
  'preload',
  'return',
  'self',
  'signal',
  'static',
  'super',
  'trait',
  'true',
  'var',
  'void',
  'when',
  'while',
  'yield',
  'INF',
  'NAN',
  'PI',
  'TAU',
]);

export function isIdentifier(name: string): boolean {
  return new RegExp(`^${NAME}$`, 'u').test(name) && !KEYWORDS.has(name);
}
