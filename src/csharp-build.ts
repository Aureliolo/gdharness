import { existsSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { resourcePathOf } from './resource-paths.js';
import { spawnHidden } from './spawn.js';

export interface BuildDiagnostic {
  readonly file: string | null;
  readonly severity: 'error' | 'warning';
  readonly code: string;
  readonly message: string;
  readonly line?: number;
  readonly column?: number;
}

export type Built =
  { ok: true; diagnostics: BuildDiagnostic[] } | { ok: false; reason: string; next: string };

const BUILD_LIMIT_MS = 600_000;
const REPORTED = /^\s*(.+?)(?:\((\d+),(\d+)\))?\s*: (error|warning) (\w+)\s*: (.*?)(?: \[[^\]]*proj\])?\s*$/;

export function csprojOf(projectPath: string): string | null {
  const found = readdirSync(projectPath).filter((name) => name.toLowerCase().endsWith('.csproj'));
  return found.toSorted()[0] ?? null;
}

function dotnetProgram(): string {
  const root = process.env['DOTNET_ROOT'];
  const own = root ? join(root, process.platform === 'win32' ? 'dotnet.exe' : 'dotnet') : '';
  return own !== '' && existsSync(own) ? own : 'dotnet';
}

// dotnet may print the project folder in another spelling: a short name, or past a junction.
function printedFile(projectPath: string, source: string): string {
  const absolute = resolve(projectPath, source);
  return (
    resourcePathOf(projectPath, absolute) ?? `res://${relative(projectPath, absolute).replaceAll('\\', '/')}`
  );
}

export function diagnosticsIn(projectPath: string, printed: string): BuildDiagnostic[] {
  const found = new Map<string, BuildDiagnostic>();
  for (const line of printed.split(/\r?\n/)) {
    const [, source = '', row, column, severity, code = '', message = ''] = REPORTED.exec(line) ?? [];
    if (severity !== 'error' && severity !== 'warning') {
      continue;
    }
    const at = row === undefined ? {} : { line: Number(row), column: Number(column) };
    const file = /\.cs$/i.test(source) ? printedFile(projectPath, source) : null;
    found.set(`${source}${row}${column}${code}${message}`, { file, severity, code, message, ...at });
  }
  return [...found.values()];
}

function ran(
  projectPath: string,
  csproj: string,
  signal: AbortSignal | undefined,
): Promise<{ status: number | null; printed: string; missing: boolean }> {
  return new Promise((done) => {
    const args = ['build', csproj, '--no-incremental', '--nologo', '-v:q', '-tl:off', '-nodeReuse:false'];
    const child = spawnHidden(dotnetProgram(), [...args, '-p:UseSharedCompilation=false'], {
      cwd: projectPath,
      env: { ...process.env, DOTNET_CLI_UI_LANGUAGE: 'en' },
      timeout: BUILD_LIMIT_MS,
      ...(signal === undefined ? {} : { signal }),
    });
    let printed = '';
    let missing = false;
    const keep = (chunk: Buffer): void => {
      printed += chunk.toString();
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', (error: NodeJS.ErrnoException) => {
      missing = error.code === 'ENOENT';
      printed += error.message;
    });
    child.on('close', (status) => {
      done({ status, printed, missing });
    });
  });
}

export async function buildCsharp(projectPath: string, signal: AbortSignal | undefined): Promise<Built> {
  const csproj = csprojOf(projectPath);
  if (csproj === null) {
    return {
      ok: false,
      reason: 'The project has no .csproj beside project.godot, so there is nothing for dotnet to build.',
      next: 'Make one in the .NET build of Godot (https://godotengine.org/download) with Project > Tools > C# > Create C# solution',
    };
  }
  const build = await ran(projectPath, csproj, signal);
  if (build.missing) {
    return {
      ok: false,
      reason: 'C# is checked by dotnet build, and no dotnet is on PATH or under DOTNET_ROOT.',
      next: 'Install the .NET SDK from https://dotnet.microsoft.com/download',
    };
  }
  const diagnostics = diagnosticsIn(projectPath, build.printed);
  if (build.status !== 0 && !diagnostics.some((one) => one.severity === 'error')) {
    return {
      ok: false,
      reason: `dotnet build of ${csproj} failed and named no error:\n${build.printed.trim().slice(-2000)}`,
      next: 'Run dotnet build in the project folder to see all of it',
    };
  }
  return { ok: true, diagnostics };
}
