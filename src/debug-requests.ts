import { isRecord } from './records.js';

export const DEBUG_REQUESTS = {
  breakpoint: { script: 'string', line: 'number', set: 'boolean' },
  pause: {},
  resume: { how: ['continue', 'next', 'step', 'out'] },
  stack: {},
  variables: { frame: 'number' },
  evaluate: { frame: 'number', expression: 'string' },
  output: {},
  messages: {},
  snapshot: {},
} as const;

type FieldValue<Field> = Field extends 'string'
  ? string
  : Field extends 'number'
    ? number
    : Field extends 'boolean'
      ? boolean
      : Field extends readonly (infer One)[]
        ? One
        : never;

export type DebugRequest = {
  [Op in keyof typeof DEBUG_REQUESTS]: { readonly op: Op } & {
    readonly [Field in keyof (typeof DEBUG_REQUESTS)[Op]]: FieldValue<(typeof DEBUG_REQUESTS)[Op][Field]>;
  };
}[keyof typeof DEBUG_REQUESTS];

function isDebugOp(op: unknown): op is keyof typeof DEBUG_REQUESTS {
  return typeof op === 'string' && Object.hasOwn(DEBUG_REQUESTS, op);
}

function isFieldOf(field: string | readonly string[], value: unknown): boolean {
  return typeof field === 'string'
    ? typeof value === field
    : typeof value === 'string' && field.includes(value);
}

function isDebugRequest(request: Readonly<Record<string, unknown>>): request is DebugRequest {
  const { op } = request;
  if (!isDebugOp(op)) {
    return false;
  }
  const fields: Readonly<Record<string, string | readonly string[]>> = DEBUG_REQUESTS[op];
  return Object.entries(fields).every(([name, field]) => isFieldOf(field, request[name]));
}

export function debugRequestOf(asked: unknown): DebugRequest | null {
  if (!isRecord(asked) || !isDebugOp(asked['op'])) {
    return null;
  }
  const fields: Readonly<Record<string, string | readonly string[]>> = DEBUG_REQUESTS[asked['op']];
  const request: Record<string, unknown> = { op: asked['op'] };
  for (const name of Object.keys(fields)) {
    request[name] = asked[name];
  }
  return isDebugRequest(request) ? request : null;
}

export type DebugAnswer = Readonly<Record<string, unknown>>;

export const PAUSE_MS = 30_000;
export const STEP_MS = 10_000;
export const READ_MS = 5000;
export const EVALUATE_MS = 60_000;

export function evaluatesWithoutAnInstance(version: string | null): boolean {
  const parts = /^(\d+)\.(\d+)/u.exec(version ?? '');
  return parts !== null && (Number(parts[1]) > 4 || (Number(parts[1]) === 4 && Number(parts[2]) >= 8));
}
