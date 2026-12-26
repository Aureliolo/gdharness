import type { Script } from './class-graph.js';
import type { ProjectText } from './project-scan.js';
import type { LanguageServerTook, Located, RenameServices } from './rename-context.js';
import type { Resolved } from './rename-member.js';
import { resourcePathOf } from './resource-paths.js';

// The topmost declaration's references miss an override's own uses, so each other occurrence is asked
// where it is declared.
export async function resolveMember(
  projectPath: string,
  texts: readonly ProjectText[],
  scripts: ReadonlyMap<string, Script>,
  family: readonly Resolved[],
  name: string,
  services: RenameServices,
  took: LanguageServerTook,
  heirFiles: ReadonlySet<string>,
): Promise<Resolution | null> {
  const asking: Asking = {
    projectPath,
    scripts,
    absoluteOf: new Map(texts.map((file) => [file.path, file.absolute])),
    keptUnder: new Map(texts.map((file) => [file.realPath ?? file.path, file.path])),
    services,
    took,
  };
  const ours = new Map<string, Resolved>();
  const elsewhere = new Set<string>();
  const root = family[0];
  if (root === undefined) {
    return { ours: [], elsewhere };
  }
  const seeded = await askServer(asking, 'references', root);
  if (seeded.length === 0) {
    return null;
  }
  for (const place of seeded) {
    ours.set(placeKey(place), place);
  }
  await sweepDefinitions(asking, {
    name,
    declarations: new Set(family.map(placeKey)),
    heirFiles,
    ours,
    elsewhere,
  });
  return { ours: [...ours.values()], elsewhere };
}

async function sweepDefinitions(
  asking: Asking,
  sweep: {
    name: string;
    declarations: ReadonlySet<string>;
    heirFiles: ReadonlySet<string>;
    ours: Map<string, Resolved>;
    elsewhere: Set<string>;
  },
): Promise<void> {
  for (const script of asking.scripts.values()) {
    for (const occurrence of script.occurrences(sweep.name)) {
      await sortOccurrence(asking, sweep, { file: script.path, offset: occurrence.offset }, occurrence);
    }
  }
}

async function sortOccurrence(
  asking: Asking,
  sweep: {
    declarations: ReadonlySet<string>;
    heirFiles: ReadonlySet<string>;
    ours: Map<string, Resolved>;
    elsewhere: Set<string>;
  },
  place: Resolved,
  occurrence: { kind: string; afterDot: boolean },
): Promise<void> {
  const { declarations, heirFiles, ours, elsewhere } = sweep;
  if (occurrence.kind !== 'code' || ours.has(placeKey(place))) {
    return;
  }
  if (!occurrence.afterDot && !heirFiles.has(place.file)) {
    return;
  }
  const only = soleDefinition(await askServer(asking, 'definitions', place));
  if (only === undefined) {
    return;
  }
  if (declarations.has(placeKey(only))) {
    ours.set(placeKey(place), place);
  } else {
    elsewhere.add(placeKey(place));
  }
}

interface Asking {
  readonly projectPath: string;
  readonly scripts: ReadonlyMap<string, Script>;
  readonly absoluteOf: ReadonlyMap<string, string>;
  readonly keptUnder: ReadonlyMap<string, string>;
  readonly services: RenameServices;
  readonly took: LanguageServerTook;
}

function placeKey(place: Resolved): string {
  return `${place.file}:${place.offset}`;
}

function soleDefinition(declared: readonly Resolved[]): Resolved | undefined {
  return declared.length === 1 ? declared[0] : undefined;
}

function resolvedPlace(asking: Asking, located: Located): Resolved | null {
  const real = resourcePathOf(asking.projectPath, located.file);
  const file = real === null ? null : (asking.keptUnder.get(real) ?? null);
  const offset = file === null ? null : asking.scripts.get(file)?.lines.offsetOf(located);
  return file === null || offset === null || offset === undefined ? null : { file, offset };
}

async function askServer(
  asking: Asking,
  question: 'references' | 'definitions',
  place: Resolved,
): Promise<Resolved[]> {
  const script = asking.scripts.get(place.file);
  const absolute = asking.absoluteOf.get(place.file);
  if (script === undefined || absolute === undefined) {
    return [];
  }
  const started = performance.now();
  try {
    const answered = await asking.services[question](
      absolute,
      script.text,
      script.lines.positionOf(place.offset),
    );
    return answered.map((one) => resolvedPlace(asking, one)).filter((one): one is Resolved => one !== null);
  } finally {
    asking.took[question].asked += 1;
    asking.took[question].ms += Math.round(performance.now() - started);
  }
}

export interface Resolution {
  readonly ours: Resolved[];
  readonly elsewhere: ReadonlySet<string>;
}
