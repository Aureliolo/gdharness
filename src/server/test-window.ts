import type { windowNeedsOf } from '../project-scripts.js';
import { named } from '../run-printed.js';
import { caseIgnored } from '../test-split.js';

const WINDOW_NEEDED_WHY =
  'A suite needs one when it declares GDHARNESS_NEEDS_WINDOW or GDHARNESS_ACCESSIBILITY as true. It needs one too when it calls scene_runner and declares nothing. One that uses the scene runner only to stand a scene up declares GDHARNESS_NEEDS_WINDOW false and runs headless.';

function headlessWindowNote(needing: readonly string[], accessible: readonly string[]): string {
  const one = needing.length === 1;
  const noTree =
    accessible.length === 0
      ? ''
      : ` No accessibility tree was built, so what ${named(accessible)} ${accessible.length === 1 ? 'checks' : 'check'} in it never ran.`;
  return `${named(needing)} ${one ? 'needs' : 'need'} a window, as gdharness test reads ${one ? 'it' : 'them'}. This machine has no display, so the run was headless. Input events went nowhere.${noTree} ${WINDOW_NEEDED_WHY} Run under xvfb-run to give it a display.`;
}

export function windowedNeeds(
  needs: ReturnType<typeof windowNeedsOf>,
  casesOf: (path: string) => readonly string[],
  ignore: readonly string[],
): { needing: string[]; accessible: string[] } {
  const kept = (paths: readonly string[]): string[] =>
    paths.filter((path) => casesOf(path).some((test) => !caseIgnored(path, test, ignore)));
  return { needing: kept(needs.needing), accessible: kept(needs.accessible) };
}

export function windowNoteFor(
  needing: readonly string[],
  sharing: readonly string[] | null,
  accessible: readonly string[],
): string {
  const one = needing.length === 1;
  const why = WINDOW_NEEDED_WHY;
  if (sharing === null) {
    return headlessWindowNote(needing, accessible);
  }
  const tree =
    accessible.length === 0
      ? ''
      : ` The engine also ran with --accessibility always, since ${named(accessible)} ${accessible.length === 1 ? 'declares' : 'declare'} GDHARNESS_ACCESSIBILITY.`;
  const shared =
    sharing.length === 0
      ? ''
      : ` ${named(sharing)} ${sharing.length === 1 ? 'says it runs' : 'say they run'} headless, and ${sharing.length === 1 ? 'every case of it was' : 'every case of each was'} left out, so ${sharing.length === 1 ? 'it' : 'none'} ran no case in the window.`;
  return `${named(needing)} ${one ? 'needs' : 'need'} a window, as gdharness test reads ${one ? 'it' : 'them'}, so the run had one. The engine ran without --headless, at the size project.godot gives its viewport, with no sound.${process.platform === 'win32' ? ' Its window sat on a desktop of its own, so it neither showed nor took the keyboard.' : ''}${tree} ${why}${shared}`;
}

export function displayArguments(
  windowed: boolean,
  viewport: { width: number; height: number } | null,
): string[] {
  if (!windowed) {
    return ['--headless'];
  }
  return viewport === null ? [] : ['--resolution', `${String(viewport.width)}x${String(viewport.height)}`];
}
