import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isRecord } from '../json-rpc.js';

export type ArgumentSchema = Readonly<Record<string, unknown>>;

/** [param schema] as an argument's schema, or one asking nothing where it is none. */
export function schemaOf(schema: unknown): ArgumentSchema {
  return isRecord(schema) ? schema : {};
}

export function requiredOf(schema: ArgumentSchema): string[] {
  const required = schema['required'];
  return Array.isArray(required) ? required.map(String) : [];
}

/** Writes [param files] under [param root], by path. */
export function writeTree(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** desk.tscn of the link-out cases, whose Top moves. */
export const LINKED_DESK =
  '[gd_scene format=3]\n\n[node name="Desk" type="Node3D"]\n\n[node name="Top" type="Node3D" parent="."]\n\n' +
  '[node name="Leg" type="Node3D" parent="."]\n\n[node name="Lamp" type="Node3D" parent="Top"]\n';

export function linkTo(target: string, path: string, kind: 'junction' | 'file' = 'junction'): boolean {
  try {
    symlinkSync(target, path, kind);
    return true;
  } catch {
    return false;
  }
}
