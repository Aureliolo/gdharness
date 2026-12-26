import assert from 'node:assert/strict';

export interface OperationsRig {
  godotPath: string;
  projectDir: string;
  projectFile: string;
  operation: (name: string, params: unknown) => unknown;
  named: (entries: unknown, name: string) => unknown;
}

export function keptWhole(original: string, rewritten: string, what: string): void {
  assert.match(rewritten, /^; Engine configuration file\.$/m, `${what} should keep the editor's header`);
  const rewrittenLines = rewritten.split('\n');
  let from = 0;
  for (const line of original.split('\n')) {
    const at = rewrittenLines.indexOf(line, from);
    assert.notEqual(at, -1, `${what} should keep the line ${JSON.stringify(line)}`);
    from = at + 1;
  }
}
