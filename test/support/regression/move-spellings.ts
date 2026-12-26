import { existsSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scriptsOf } from '../../../src/class-graph.js';
import { planMove } from '../../../src/path-moves.js';
import type { ProjectText } from '../../../src/project-scan.js';
import { writeTree } from './scene-trees.js';

export function caseMoveProject(
  files: Record<string, string>,
  probe: string,
): { project: string; folds: boolean } {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-move-case-'));
  writeTree(project, { 'project.godot': 'config_version=5\n', ...files });
  mkdirSync(join(project, 'newdir'));
  return { project, folds: existsSync(join(project, probe)) };
}

export function sceneNaming(path: string): string {
  return `[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="${path}" id="1_desk"]\n\n[node name="N" type="Node3D"]\n`;
}

export function plannedTexts(
  files: Readonly<Record<string, string>>,
  moves: readonly (readonly [string, string])[],
  exists: (path: string) => boolean = () => true,
): Record<string, string> {
  const texts: ProjectText[] = Object.entries(files).map(([name, written]) => ({
    path: `res://${name}`,
    absolute: `/project/${name}`,
    text: written,
  }));
  const plan = planMove(
    {
      projectPath: '/project',
      texts,
      scripts: scriptsOf(texts),
      moves: new Map(moves),
      named: [],
      exists,
    },
    { edits: [], mentions: [] },
  );
  return Object.fromEntries(
    texts.map((file) => [
      file.path.slice('res://'.length),
      plan.edits
        .filter((edit) => edit.file === file.path)
        .toSorted((a, b) => b.offset - a.offset)
        .reduce(
          (source, edit) =>
            source.slice(0, edit.offset) + edit.replacement + source.slice(edit.offset + edit.length),
          file.text,
        ),
    ]),
  );
}
