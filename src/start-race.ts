import { CONTROL_SEQUENCE } from './game-log.js';

export const ENGINE_STARTS = 3;
export const START_RETRY_MS = 500;

// Windows can take seconds to report a crash on a loaded machine.
export const START_WINDOW_MS = 30_000;

export const CONSOLE_CLOSED = 0xc000013a;

const NOT_A_START_RACE = new Set([CONSOLE_CLOSED, 0xc0000135]);

// Godot's input library hook raises this when a worker thread calls through a null procedure address.
const START_RACE = 0xc06d007f;

export const ENGINE_BANNER =
  /^Godot Engine v\d+\.\d+(?:\.\d+)?\.[a-z]+\d*(?:\.[\w-]+)* (?:\(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC\) )?- https:\/\/godotengine\.org$/;

const DISPLAY_DRIVER_LINE =
  /^(?:(?:Vulkan|D3D12|OpenGL API) .+ - Using Device(?: #\d+)?: |(?:warning: |WARNING: )?Your video card drivers seem not to support |\s*at: DisplayServer\w* \()/;

export function linesAsPrinted(text: string): string[] {
  const lines = text
    .replace(CONTROL_SEQUENCE, '')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '');
  return text === '' || lines.length > 0 ? lines : [text];
}

export function diedAsItStarted(code: number | null, printed: readonly string[]): boolean {
  if (code === null || code >>> 0 < 0xc0000000 || NOT_A_START_RACE.has(code >>> 0)) {
    return false;
  }
  return (
    printed.length === 0 ||
    (code >>> 0 === START_RACE &&
      ENGINE_BANNER.test(printed[0] ?? '') &&
      printed.slice(1).every((line) => DISPLAY_DRIVER_LINE.test(line)))
  );
}
