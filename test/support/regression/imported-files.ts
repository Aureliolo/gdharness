import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Writes the record of an import by hand, as the engine leaves it: the sidecar, the imported output
 * and the hash of the source, each left out on request.
 */
export function writeImported(
  project: string,
  name: string,
  bytes: string,
  options: {
    readonly sidecarName?: string;
    readonly uid?: boolean;
    readonly output?: boolean;
    readonly listed?: boolean;
    readonly record?: string | false;
    readonly sourceFile?: string;
    readonly importer?: string;
    readonly valid?: boolean;
  } = {},
): void {
  const digest = (value: string): string => createHash('md5').update(value).digest('hex');
  const resPath = `res://${name}`;
  const out = `${name}-${digest(resPath)}`;
  mkdirSync(join(project, '.godot', 'imported'), { recursive: true });
  writeFileSync(join(project, name), bytes);
  const listed = options.listed ?? true;
  writeFileSync(
    join(project, options.sidecarName ?? `${name}.import`),
    [
      '[remap]',
      '',
      `importer="${options.importer ?? 'texture'}"`,
      ...(options.valid === false ? ['valid=false'] : []),
      ...(options.uid === false ? [] : ['uid="uid://b1"']),
      ...(listed ? [`path="res://.godot/imported/${out}.ctex"`] : []),
      '',
      '[deps]',
      '',
      `source_file="${options.sourceFile ?? resPath}"`,
      ...(listed ? [`dest_files=["res://.godot/imported/${out}.ctex"]`] : []),
      '',
    ].join('\n'),
  );
  if (options.output !== false) {
    writeFileSync(join(project, '.godot', 'imported', `${out}.ctex`), 'x');
  }
  if (options.record !== false) {
    writeFileSync(
      join(project, '.godot', 'imported', `${out}.md5`),
      `source_md5="${digest(options.record ?? bytes)}"\ndest_md5="0"\n`,
    );
  }
}

/** A class list as Godot writes it: `list=[`, the entries joined by `, `, then `]` and a newline. */
export function godotClassList(
  classes: readonly (readonly [name: string, base: string, path: string])[],
): string {
  const entries = classes.map(
    ([name, base, path]) =>
      `{\n"base": &"${base}",\n"class": &"${name}",\n"icon": "",\n"is_abstract": false,\n"is_tool": false,\n"language": &"GDScript",\n"path": "${path}"\n}`,
  );
  return `list=[${entries.join(', ')}]\n`;
}
