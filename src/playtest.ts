import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { isRecord } from './records.js';
import { RUNTIME_TOOLS } from './tools/runtime.js';

interface PlayStep {
  readonly label: string;
  readonly command: string;
  readonly params: Record<string, unknown>;
}

export interface PlayPlan {
  readonly steps: readonly PlayStep[];
  readonly watch: ReadonlyArray<{ readonly path: string; readonly property: string }>;
  readonly scene: string | null;
  readonly seed: number | null;
  readonly maxPausedFrames: number | null;
}

export class PlayTestError extends Error {}

const STEP_KINDS = ['input', 'frames', 'seconds', 'expect', 'capture'] as const;
const NOT_A_STEP = new Set(['record', 'save_recording', 'sequence']);
const PLAN_KEYS = new Set(['steps', 'watch', 'scene', 'seed', 'maxPausedFrames']);
const EXPECT_KEYS = new Set(['nodePath', 'property', 'value', 'compare', 'says', 'includeHidden']);
export const MOST_FRAMES = 600;

export function playPlanFile(file: string): PlayPlan {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new PlayTestError(
      `${file} cannot be read as a play test: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return playPlanOf(parsed, dirname(resolve(file)));
}

export function playPlanOf(given: unknown, folder: string | null): PlayPlan {
  if (!isRecord(given) || !Array.isArray(given['steps']) || given['steps'].length === 0) {
    throw new PlayTestError('A play test is an object with steps, a list of at least one step.');
  }
  const unknown = Object.keys(given).find((key) => !PLAN_KEYS.has(key));
  if (unknown !== undefined) {
    throw new PlayTestError(`A play test takes ${[...PLAN_KEYS].join(', ')}, not ${unknown}.`);
  }
  const { scene, seed, maxPausedFrames } = given;
  return {
    steps: given['steps'].map((step, at) => stepOf(step, at + 1, folder)),
    watch: watchOf(given['watch']),
    scene: typeof scene === 'string' ? scene : null,
    seed: typeof seed === 'number' ? seed : null,
    maxPausedFrames: typeof maxPausedFrames === 'number' ? maxPausedFrames : null,
  };
}

function watchOf(given: unknown): PlayPlan['watch'] {
  if (given === undefined) {
    return [];
  }
  if (!Array.isArray(given)) {
    throw new PlayTestError('watch is a list of {"nodePath", "property"}.');
  }
  return given.map((one) => {
    if (!isRecord(one) || typeof one['nodePath'] !== 'string' || typeof one['property'] !== 'string') {
      throw new PlayTestError('Every entry of watch is {"nodePath", "property"}.');
    }
    return { path: one['nodePath'], property: one['property'] };
  });
}

function stepOf(given: unknown, at: number, folder: string | null): PlayStep {
  const step = isRecord(given) ? given : {};
  const kinds = STEP_KINDS.filter((kind) => step[kind] !== undefined);
  const [kind] = kinds;
  if (kind === undefined || kinds.length > 1) {
    throw new PlayTestError(`Step ${at} takes exactly one of ${STEP_KINDS.join(', ')}.`);
  }
  if (kind === 'input') {
    return inputStep(step, at, folder);
  }
  if (kind === 'expect') {
    return expectStep(step, at);
  }
  return kind === 'capture' ? captureStep(step, at) : waitStep(step, at, kind);
}

function onlyKeys(step: Record<string, unknown>, at: number, allowed: ReadonlySet<string>): void {
  const unknown = Object.keys(step).find((key) => !allowed.has(key));
  if (unknown !== undefined) {
    throw new PlayTestError(`Step ${at} takes ${[...allowed].join(', ')}, not ${unknown}.`);
  }
}

function inputStep(step: Record<string, unknown>, at: number, folder: string | null): PlayStep {
  const tool = RUNTIME_TOOLS.find((one) => one.name === 'runtime_input');
  const ops = Object.keys(tool?.operations ?? {}).filter((op) => !NOT_A_STEP.has(op));
  const { input, ...params } = step;
  const op = typeof input === 'string' ? input : '';
  if (!ops.includes(op)) {
    throw new PlayTestError(`Step ${at}: input is one of ${ops.join(', ')}.`);
  }
  const taken = Object.entries(tool?.parameters ?? {})
    .filter(([, schema]) => schema.ops?.includes(op))
    .map(([name]) => name);
  onlyKeys(params, at, new Set(taken));
  const missing = (tool?.operations?.[op]?.requires ?? []).find((name) => params[name] === undefined);
  if (missing !== undefined) {
    throw new PlayTestError(`Step ${at}: input ${op} needs ${missing}.`);
  }
  const label = `input ${op}`;
  if (op === 'replay') {
    return { label, command: 'inject_replay', params: { file: besideTheTest(params['file'], folder) } };
  }
  if (op === 'click') {
    const { nodePath, doubleClick, ...rest } = params;
    if (nodePath === undefined && rest['says'] === undefined) {
      throw new PlayTestError(`Step ${at}: input click needs nodePath or says.`);
    }
    return {
      label,
      command: 'click',
      params: { ...rest, path: nodePath ?? '', double: doubleClick === true },
    };
  }
  if (op === 'choose') {
    const { nodePath, ...rest } = params;
    return { label, command: 'choose', params: { text: '', ...rest, path: nodePath } };
  }
  return { label, command: `inject_${op}`, params };
}

function besideTheTest(file: unknown, folder: string | null): string {
  const named = typeof file === 'string' ? file : '';
  if (folder === null || isAbsolute(named) || /^(res|user):\/\//.test(named)) {
    return named;
  }
  return resolve(folder, named).replaceAll('\\', '/');
}

function expectStep(step: Record<string, unknown>, at: number): PlayStep {
  onlyKeys(step, at, new Set(['expect', 'timeoutMs']));
  const expect = isRecord(step['expect']) ? step['expect'] : {};
  onlyKeys(expect, at, EXPECT_KEYS);
  const { nodePath, property, value, compare, says, includeHidden } = expect;
  const asksProperty = typeof nodePath === 'string' && typeof property === 'string' && value !== undefined;
  if (typeof says !== 'string' && !asksProperty) {
    throw new PlayTestError(`Step ${at}: expect takes nodePath, property and value, or says.`);
  }
  const label =
    typeof says === 'string'
      ? `expect the words ${JSON.stringify(says)}`
      : `expect ${String(nodePath)}:${String(property)} ${typeof compare === 'string' ? compare : '=='} ${JSON.stringify(value)}`;
  return {
    label,
    command: 'wait_until',
    params: {
      path: nodePath ?? '/root',
      property: property ?? '',
      value,
      ...(compare === undefined ? {} : { compare }),
      ...(says === undefined ? {} : { says }),
      ...(includeHidden === undefined ? {} : { include_hidden: includeHidden }),
      timeout_ms: step['timeoutMs'] ?? 1,
    },
  };
}

function captureStep(step: Record<string, unknown>, at: number): PlayStep {
  onlyKeys(step, at, new Set(['capture']));
  const path = step['capture'];
  if (typeof path !== 'string' || !path.toLowerCase().endsWith('.png')) {
    throw new PlayTestError(`Step ${at}: capture is the .png file to save the picture to.`);
  }
  return { label: `capture ${path}`, command: 'capture_screenshot', params: { output_path: path } };
}

function waitStep(step: Record<string, unknown>, at: number, kind: 'frames' | 'seconds'): PlayStep {
  onlyKeys(step, at, new Set([kind]));
  const amount = step[kind];
  const whole = kind === 'frames';
  const fits =
    typeof amount === 'number' &&
    amount > 0 &&
    (!whole || (Number.isInteger(amount) && amount <= MOST_FRAMES));
  if (!fits) {
    throw new PlayTestError(
      whole ? `Step ${at}: frames is 1 to ${MOST_FRAMES}.` : `Step ${at}: seconds is over 0.`,
    );
  }
  return {
    label: `${kind} ${amount}`,
    command: whole ? 'wait_physics' : 'wait_seconds',
    params: { [kind]: amount },
  };
}
