import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function getLocalVersion(): string {
  const currentDirectory = dirname(fileURLToPath(import.meta.url));
  const packageCandidates = [
    join(currentDirectory, '..', 'package.json'),
    join(currentDirectory, '..', '..', 'package.json'),
  ] as const;

  for (const packagePath of packageCandidates) {
    try {
      const value: unknown = JSON.parse(readFileSync(packagePath, 'utf8'));
      if (
        typeof value === 'object' &&
        value !== null &&
        'name' in value &&
        value.name === 'gdharness' &&
        'version' in value &&
        typeof value.version === 'string'
      ) {
        return value.version;
      }
    } catch {
      // Try the next candidate.
    }
  }

  return '0.0.0';
}
