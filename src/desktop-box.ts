import type { LogEntry } from './game-log.js';
import { isRecord } from './records.js';

const BOX_MARKER = '[gdharness] desktop-box ';

const VIDEO_DRIVER_TITLE = 'Unable to initialize video driver';

const QUOTED_ERRORS = 4;

function boxSaid(
  printed: readonly LogEntry[],
): { title: string; text: string; engine: boolean; before: readonly LogEntry[] } | null {
  const at = printed.findLastIndex((entry) => entry.text.startsWith(BOX_MARKER));
  if (at < 0) {
    return null;
  }
  let box: unknown;
  try {
    box = JSON.parse((printed[at]?.text ?? '').slice(BOX_MARKER.length));
  } catch {
    return null;
  }
  if (!isRecord(box)) {
    return null;
  }
  const { title, text, engine } = box;
  return typeof title === 'string' && typeof text === 'string'
    ? { title, text, engine: engine !== false, before: printed.slice(0, at) }
    : null;
}

export function isBoxVerdict(text: string): boolean {
  return (
    text.includes('on the hidden desktop, where nobody can press it') ||
    text.includes('on the hidden desktop, so it was ended')
  );
}

export function childBoxNote(printed: readonly LogEntry[]): string | null {
  const box = boxSaid(printed);
  return box === null || box.engine
    ? null
    : `a process the engine started opened a message box on the hidden desktop, where nobody can press it, so that process was ended: "${box.title}", ${box.text}`;
}

export function desktopBoxEnding(
  printed: readonly LogEntry[],
  engineLines?: readonly LogEntry[],
): string | null {
  const box = boxSaid(printed);
  if (box === null || (!box.engine && engineLines === undefined)) {
    return null;
  }
  if (box.title !== VIDEO_DRIVER_TITLE) {
    return `the engine opened a message box on the hidden desktop, where nobody can press it, so it was ended: "${box.title}", ${box.text}`;
  }
  const failures = [
    ...new Set(
      (engineLines ?? box.before)
        .filter((entry) => entry.severity !== 'info')
        .map((entry) => `${entry.severity === 'error' ? 'ERROR' : 'WARNING'}: ${entry.text}`),
    ),
  ].slice(-QUOTED_ERRORS);
  const after = failures.length === 0 ? '' : `, after printing ${failures.join(' | ')}`;
  return `the windowed engine could not create a renderer on the hidden desktop, so it was ended: it opened a box titled "${box.title}", which nobody can press there${after}. Run the suites headless, or check the machine's graphics driver, which a lost GPU needs a reboot to recover.`;
}
