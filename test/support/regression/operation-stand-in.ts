import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSyncHidden } from '../../../src/spawn.js';
import { isRecord } from '../json-rpc.js';

let operationStandInBuilt: string | null = null;

export function operationStandIn(): string {
  if (operationStandInBuilt !== null) {
    return operationStandInBuilt;
  }
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-operation-stand-in-'));
  const source = join(directory, 'stand-in.ts');
  const program = join(directory, process.platform === 'win32' ? 'godot-stand-in.exe' : 'godot-stand-in');
  writeFileSync(
    source,
    [
      "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
      'const args = process.argv.slice(2);',
      "if (args.includes('--version')) {",
      "  process.stdout.write('4.7.2.stable.custom_build\\n');",
      '  process.exit(0);',
      '}',
      "const at = args.findIndex((arg) => arg.startsWith('@file:'));",
      'const operation = args[at - 1] ?? "";',
      "const params = JSON.parse(readFileSync(args[at]!.slice('@file:'.length), 'utf8'));",
      'const paths: string[] = params.paths ?? [];',
      'const log = (event: string): void => {',
      "  appendFileSync(process.env.GDH_STAND_IN_LOG!, JSON.stringify({ event, operation, paths, at: Date.now(), held: process.env.GODOT_ENGINE_HELD }) + '\\n');",
      '};',
      "log('start');",
      'const pause = process.env["GDH_STAND_IN_PAUSE_MS_" + operation] ?? process.env.GDH_STAND_IN_PAUSE_MS ?? 0;',
      'await new Promise((done) => setTimeout(done, Number(pause)));',
      'if (process.env.GDH_STAND_IN_CRASH === operation) {',
      "  log('end');",
      '  process.exit(1);',
      '}',
      "const broken = paths.findIndex((path) => path.includes('broken'));",
      "if (operation === 'create_script') {",
      "  const made = String(params.scriptPath ?? params.script_path).replace('res://', '');",
      "  writeFileSync(process.env.GDH_STAND_IN_PROJECT + '/' + made, 'class_name ' + (params.className ?? params.class_name) + '\\nextends Node\\n');",
      '}',
      'const answer =',
      "  operation === 'create_script'",
      '    ? { full_path: params.scriptPath ?? params.script_path, class_name: params.className ?? params.class_name, parses: true }',
      "    : operation === 'check_scripts'",
      '    ? {',
      '        checked: paths,',
      '        failed: broken < 0 ? [] : [paths[broken]],',
      '        scripts: broken < 0 ? [] : [{ path: paths[broken], errors: [{ message: "Parse Error: stand-in", line: 1 }] }],',
      '      }',
      '    : { scripts: [] };',
      'writeFileSync(args[at + 1]!, JSON.stringify(answer));',
      "log('end');",
      '',
    ].join('\n'),
  );
  const built = spawnSyncHidden(process.execPath, ['build', '--compile', source, '--outfile', program], {
    encoding: 'utf8',
  });
  assert.equal(built.status, 0, `the operation stand-in is compiled: ${built.stdout}${built.stderr}`);
  process.once('exit', () => {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      // Left for the temp sweep.
    }
  });
  operationStandInBuilt = program;
  return program;
}

export interface StandInEntry {
  readonly event: string;
  readonly operation: string;
  readonly at: number;
  readonly held?: string;
}

export function standInEntries(logFile: string): StandInEntry[] {
  return readFileSync(logFile, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const entry: unknown = JSON.parse(line);
      assert.ok(isRecord(entry), `a log line of the stand-in engine: ${line}`);
      const held = entry['held'];
      return {
        event: String(entry['event']),
        operation: String(entry['operation']),
        at: Number(entry['at']),
        ...(typeof held === 'string' ? { held } : {}),
      };
    });
}
