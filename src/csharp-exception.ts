import { appendFileSync } from 'node:fs';
import type { GodotValue } from './godot-variant.js';
import { resourcePathOf } from './resource-paths.js';

const DOTNET_TYPE = /^[\p{L}\p{N}_.+`]+$/u;

interface ThrownFrame {
  readonly path: string;
  readonly func: string;
  readonly line: number;
}

interface Thrown {
  readonly printed: string;
  readonly said: string;
}

function framesIn(projectPath: string, stack: readonly GodotValue[]): ThrownFrame[] {
  const frames: ThrownFrame[] = [];
  for (let at = 0; at + 2 < stack.length; at += 3) {
    const [file, func, line] = stack.slice(at, at + 3);
    if (typeof file !== 'string' || typeof func !== 'string') {
      continue;
    }
    const path = file.replaceAll('\\', '/');
    if (path.includes('/.godot/mono/')) {
      continue;
    }
    frames.push({
      path: resourcePathOf(projectPath, path) ?? path,
      func,
      line: typeof line === 'number' ? line : 0,
    });
  }
  return frames;
}

function printedFrame({ path, func, line }: ThrownFrame): string {
  return path === '' ? func : `${func} (${path}:${line})`;
}

// Godot's .NET build gives an unhandled exception to the attached debugger and prints it nowhere,
// while GD.PushError, which it does print, comes with no description.
function csharpException(projectPath: string, data: readonly GodotValue[]): Thrown | null {
  const [, , , , file, func, line, type, described, warning, , ...stack] = data;
  if (
    typeof file !== 'string' ||
    !file.endsWith('.cs') ||
    typeof type !== 'string' ||
    !DOTNET_TYPE.test(type) ||
    typeof described !== 'string' ||
    warning === true ||
    !(described === type || described.startsWith(`${type}: `) || described.startsWith(`${type} ---`))
  ) {
    return null;
  }
  const [headline = type, ...rest] = described.split(/\r?\n/);
  const frames = framesIn(projectPath, stack);
  const top: ThrownFrame = {
    path: file,
    func: typeof func === 'string' ? func : '',
    line: typeof line === 'number' ? line : 0,
  };
  const at = [top, ...frames].find((frame) => frame.path.startsWith('res://'));
  const printed = [
    `ERROR: ${headline}`,
    ...rest.map((one) => `   ${one}`),
    ...(at === undefined ? [] : [`   at: ${printedFrame(at)}`]),
    ...(frames.length === 0 ? [] : ['   C# backtrace (most recent call first):']),
    ...frames.map((frame, index) => `       [${index}] ${printedFrame(frame)}`),
  ];
  const where = at === undefined ? '' : ` at ${at.path}:${at.line}`;
  return { printed: `${printed.join('\n')}\n`, said: `C# exception${where}: ${headline}` };
}

export function csharpExceptionsInto(
  projectPath: string,
  transcript: string,
): (data: readonly GodotValue[]) => string | null {
  return (data) => {
    const thrown = csharpException(projectPath, data);
    if (thrown === null) {
      return null;
    }
    try {
      appendFileSync(transcript, thrown.printed);
    } catch {
      // The run's errors then lack this one.
    }
    return thrown.said;
  };
}
