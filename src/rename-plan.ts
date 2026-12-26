import type { Script } from './class-graph.js';
import { type Occurrence, occurrencesOf } from './gdscript-occurrences.js';
import { Lines, type RegionKind } from './gdscript-regions.js';
import type { IgnoredText, ProjectText } from './project-scan.js';
import { sceneOrText } from './scene-text.js';

export type EditKind =
  'declaration' | 'code' | 'doc link' | 'scene property' | 'scene connection' | 'resource class' | 'path';

export interface Edit {
  readonly file: string;
  readonly offset: number;
  readonly length: number;
  readonly replacement: string;
  readonly kind: EditKind;
}

export type MentionKind = RegionKind | 'scene' | 'text' | 'ignored' | 'binary';

export interface Mention {
  readonly file: string;
  readonly line: number;
  readonly kind: MentionKind;
  readonly text: string;
  readonly why?: string;
}

export interface Plan {
  readonly edits: Edit[];
  readonly mentions: Mention[];
}

export class PlanBuilder {
  private readonly edits = new Map<string, Edit>();
  private readonly mentions: Mention[] = [];
  private readonly oldName: string;
  private readonly newName: string;

  constructor(oldName: string, newName: string) {
    this.oldName = oldName;
    this.newName = newName;
  }

  edit(
    file: string,
    offset: number,
    kind: EditKind,
    length = this.oldName.length,
    replacement = this.newName,
  ): void {
    const key = `${file}:${offset}`;
    if (!this.edits.has(key)) {
      this.edits.set(key, { file, offset, length, replacement, kind });
    }
  }

  edited(file: string, offset: number): boolean {
    return this.edits.has(`${file}:${offset}`);
  }

  mention(file: string, lines: Lines, offset: number, kind: MentionKind, why?: string): void {
    this.mentions.push({
      file,
      line: lines.positionOf(offset).line + 1,
      kind,
      text: lines.lineAt(offset).trim(),
      ...(why === undefined ? {} : { why }),
    });
  }

  mentionTheRest(texts: readonly ProjectText[], scripts: ReadonlyMap<string, Script>, whyFor: WhyFor): void {
    const already = new Set(this.mentions.map((one) => `${one.file}:${one.line}:${one.kind}:${one.text}`));
    for (const file of texts) {
      const script = scripts.get(file.path);
      const lines = script?.lines ?? new Lines(file.text);
      for (const occurrence of this.unedited(file, script)) {
        const kind: MentionKind = script !== undefined ? occurrence.kind : sceneOrText(file.path);
        const why = whyFor(file.path, occurrence, kind);
        const key = `${file.path}:${lines.positionOf(occurrence.offset).line + 1}:${kind}:${lines.lineAt(occurrence.offset).trim()}`;
        if (already.has(key)) {
          continue;
        }
        already.add(key);
        this.mention(file.path, lines, occurrence.offset, kind, why);
      }
    }
  }

  private unedited(file: ProjectText, script: Script | undefined): Occurrence[] {
    const occurrences =
      script?.occurrences(this.oldName) ??
      occurrencesOf(file.text, this.oldName, [{ kind: 'code', start: 0, end: file.text.length }]);
    return occurrences.filter((occurrence) => !this.edited(file.path, occurrence.offset));
  }

  build(): Plan {
    const edits = [...this.edits.values()].toSorted(
      (a, b) => a.file.localeCompare(b.file) || a.offset - b.offset,
    );
    const mentions = [...this.mentions].toSorted((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
    return { edits, mentions };
  }
}

type WhyFor = (file: string, occurrence: Occurrence, kind: MentionKind) => string | undefined;

export function isWholeString(text: string, offset: number, name: string): boolean {
  const before = text[offset - 1];
  if ((before !== '"' && before !== "'") || text[offset + name.length] !== before) {
    return false;
  }
  let after = offset + name.length + 1;
  while (text[after] === ' ' || text[after] === '\t') {
    after += 1;
  }
  return text[after] !== ':';
}

export function isWrittenKey(text: string, offset: number, name: string): boolean {
  let before = offset - 1;
  while (before >= 0 && /\s/.test(text[before] ?? '')) {
    before -= 1;
  }
  let after = offset + name.length;
  while (after < text.length && (text[after] === ' ' || text[after] === '\t')) {
    after += 1;
  }
  return (text[before] === '{' || text[before] === ',') && text[after] === '=' && text[after + 1] !== '=';
}

export function mentionIgnored(
  plan: Plan,
  ignored: readonly IgnoredText[],
  name: string | null,
  movedFrom: readonly string[],
  linksOut: readonly string[],
): Plan {
  const mentions = [...plan.mentions];
  const whys: Record<IgnoredText['why'], string> = {
    gdignore: 'under a directory holding a .gdignore, which the engine does not load, so it was not changed',
    project:
      'in a folder holding a project.godot of its own, which the engine does not load as part of this project, so it was not changed',
  };
  for (const link of linksOut) {
    mentions.push({
      file: link,
      line: 0,
      kind: 'ignored',
      text: '',
      why: 'a link that leads out of the project, so nothing behind it was read or changed',
    });
  }
  for (const file of ignored) {
    const why = whys[file.why];
    const lines = new Lines(file.text);
    const offsets =
      name === null
        ? []
        : occurrencesOf(file.text, name, [{ kind: 'code', start: 0, end: file.text.length }]).map(
            (one) => one.offset,
          );
    for (const path of movedFrom) {
      let at = file.text.indexOf(path);
      while (at >= 0) {
        offsets.push(at);
        at = file.text.indexOf(path, at + path.length);
      }
    }
    const seen = new Set<number>();
    for (const offset of offsets) {
      const line = lines.positionOf(offset).line + 1;
      if (!seen.has(line)) {
        seen.add(line);
        mentions.push({ file: file.path, line, kind: 'ignored', text: lines.lineAt(offset).trim(), why });
      }
    }
  }
  return {
    edits: plan.edits,
    mentions: mentions.toSorted((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
  };
}
