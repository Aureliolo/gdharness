import { RUNTIME_ADDON } from './debug-stepping.js';
import { RUNTIME_AUTOLOAD } from './setup.js';

export const UNNAMED_PREFIX = '#';

export function isEngineMethod(signature: string): boolean {
  const { line, function: name } = signatureParts(signature);
  return line === 0 && signature.split('::').length >= 3 && !bareName(name).startsWith('@');
}

export function propertyOf(fn: string): string | null {
  return /^@(.+)_(?:getter|setter)$/.exec(bareName(fn))?.[1] ?? null;
}

export function signatureParts(signature: string): { script: string; line: number; function: string } {
  const parts = signature.split('::');
  if (parts.length < 3) {
    return { script: '', line: 0, function: signature };
  }
  const name = parts.at(-1) ?? '';
  const line = Number(parts.at(-2));
  return { script: parts.slice(0, -2).join('::'), line: Number.isFinite(line) ? line : 0, function: name };
}

export const RUNTIME_SCRIPT = 'gdharness_runtime/runtime_autoload.gd';
export const PROFILER_PROBE = '_profiler_probe';
const PROFILER_CALIBRATOR = '_calibrate_the_profiler';

const RUNTIME_LOADER = `res://${RUNTIME_AUTOLOAD.path}`;

export function isRuntimeAddon(signature: string): boolean {
  const { script } = signatureParts(signature);
  return script.startsWith(RUNTIME_ADDON) || script === RUNTIME_LOADER;
}

export function isCalibration(signature: string): boolean {
  const parts = signatureParts(signature);
  return (
    parts.script.endsWith(RUNTIME_SCRIPT) &&
    (parts.function === PROFILER_PROBE || parts.function === PROFILER_CALIBRATOR)
  );
}

export function bareName(fn: string): string {
  return fn.slice(fn.lastIndexOf('.') + 1);
}
