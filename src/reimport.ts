import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

export function forceNextImport(projectPath: string, resourcePath: string): void {
  const relative = resourcePath.replace(/^res:\/\//, '');
  const sidecar = join(projectPath, `${relative}.import`);
  if (!existsSync(sidecar)) {
    return;
  }
  const { atime, mtimeMs } = statSync(sidecar);
  writeFileSync(sidecar, readFileSync(sidecar, 'utf8').replace(/^valid=false\r?\n/m, ''));
  utimesSync(sidecar, atime, new Date(mtimeMs + 2000));
  rmSync(importRecord(projectPath, resourcePath), { force: true });
}

export function importRecord(projectPath: string, resourcePath: string): string {
  const digest = createHash('md5').update(resourcePath).digest('hex');
  return join(projectPath, '.godot', 'imported', `${basename(resourcePath)}-${digest}.md5`);
}
