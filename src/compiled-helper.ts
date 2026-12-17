import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { alive } from './alive.js';
import { cacheHome } from './cache-home.js';
import { errorCode, errorMessage } from './errors.js';
import { spawnHidden } from './spawn.js';

const HELPER_STORE = 'helpers';

const DIGEST_SUFFIX = '.sha256';

export interface HelperKind {
  readonly program?: boolean;
  readonly cached?: boolean;
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function writeWhole(path: string, bytes: Buffer | string): void {
  const dot = path.lastIndexOf('.');
  const partial = `${path.slice(0, dot)}.${String(process.pid)}.copy${path.slice(dot)}`;
  try {
    writeFileSync(partial, bytes);
    renameSync(partial, path);
  } finally {
    rmSync(partial, { force: true });
  }
}

function wholeAssembly(path: string): Buffer | undefined {
  try {
    const bytes = readFileSync(path);
    return readFileSync(`${path}${DIGEST_SUFFIX}`, 'utf8').trim() === sha256(bytes) ? bytes : undefined;
  } catch {
    return undefined;
  }
}

function replaceStored(stored: string, compiled: string): void {
  try {
    const bytes = readFileSync(compiled);
    writeWhole(stored, bytes);
    writeWhole(`${stored}${DIGEST_SUFFIX}`, sha256(bytes));
  } catch {
    // Compiled in its own directory instead.
  }
}

export const HELPER_COMPILE_MS = 180_000;

function claimLock(lock: string): 'mine' | 'taken' | { refused: string } {
  try {
    const held = openSync(lock, 'wx');
    writeSync(held, String(process.pid));
    closeSync(held);
    return 'mine';
  } catch (error) {
    return errorCode(error) === 'EEXIST' ? 'taken' : { refused: errorMessage(error) };
  }
}

function removedDeadLock(lock: string, budgetMs: number): boolean {
  try {
    const holder = Number(readFileSync(lock, 'utf8').trim());
    const old = Date.now() - statSync(lock).mtimeMs > budgetMs;
    if (old || (Number.isInteger(holder) && holder > 0 && !alive(holder))) {
      rmSync(lock, { force: true });
      return true;
    }
  } catch {
    // Gone already.
  }
  return false;
}

export class CompiledHelper {
  private readonly named: string;
  private readonly file: string;
  private readonly source: string;
  private readonly digest: string;
  private readonly program: boolean;
  private readonly cached: boolean;

  constructor(named: string, file: string, source: string, kind: HelperKind = {}) {
    this.named = named;
    this.file = file;
    this.source = source;
    this.program = kind.program ?? false;
    this.cached = kind.cached ?? false;
    this.digest = sha256(source).slice(0, 16);
  }

  assembly(directory = tmpdir()): string {
    return join(directory, `${this.file}-${this.digest}.${this.program ? 'exe' : 'dll'}`);
  }

  async ensure(directory = tmpdir(), budgetMs = HELPER_COMPILE_MS, wait = true): Promise<string | null> {
    if (!isAbsolute(directory)) {
      return `the ${this.named} cannot be compiled into ${directory}, which is not an absolute folder`;
    }
    const assembly = this.assembly(directory);
    const lock = `${assembly}.compiling`;
    const until = Date.now() + budgetMs;
    while (Date.now() < until) {
      if (existsSync(assembly)) {
        return null;
      }
      const claim = claimLock(lock);
      if (claim === 'mine') {
        try {
          return await this.compile(directory, assembly, until - Date.now());
        } finally {
          rmSync(lock, { force: true });
        }
      }
      if (claim !== 'taken') {
        return `the ${this.named} cannot be compiled into ${directory}: ${claim.refused}`;
      }
      if (removedDeadLock(lock, budgetMs)) {
        continue;
      }
      if (!wait) {
        return null;
      }
      await delay(200);
    }
    return `the ${this.named} was not compiled within ${String(budgetMs)} ms`;
  }

  private async compile(directory: string, assembly: string, budgetMs: number): Promise<string | null> {
    const until = Date.now() + budgetMs;
    const store = join(cacheHome(), HELPER_STORE);
    if (!this.cached) {
      return await this.compileIn(directory, assembly, budgetMs);
    }
    if (directory === store) {
      const failed = await this.compileIn(directory, assembly, budgetMs);
      if (failed === null) {
        writeWhole(`${assembly}${DIGEST_SUFFIX}`, sha256(readFileSync(assembly)));
      }
      return failed;
    }
    let bad = false;
    try {
      mkdirSync(store, { recursive: true });
      if ((await this.ensure(store, budgetMs)) === null) {
        const stored = wholeAssembly(this.assembly(store));
        if (stored !== undefined) {
          writeWhole(assembly, stored);
          return null;
        }
        bad = true;
      }
    } catch {
      // Compiled in place instead.
    }
    const failed = await this.compileIn(directory, assembly, Math.max(until - Date.now(), 1));
    if (failed === null && bad) {
      replaceStored(this.assembly(store), assembly);
    }
    return failed;
  }

  private async compileIn(directory: string, assembly: string, budgetMs: number): Promise<string | null> {
    const scratch = mkdtempSync(join(directory, `${this.file}-source-`));
    const source = join(scratch, 'helper.cs');
    writeFileSync(source, this.source, 'utf8');
    const literal = (path: string): string => `'${path.replaceAll("'", "''")}'`;
    const script = [
      "$ErrorActionPreference = 'Stop'",
      'try {',
      `  $partial = ${literal(assembly.slice(0, -4))} + '.' + $PID + ${literal(assembly.slice(-4))}`,
      `  Add-Type -TypeDefinition ([IO.File]::ReadAllText(${literal(source)}, [Text.Encoding]::UTF8)) -OutputAssembly $partial${this.program ? ' -OutputType ConsoleApplication' : ''}`,
      `  Move-Item -LiteralPath $partial -Destination ${literal(assembly)}`,
      '} catch {',
      '  [Console]::Error.WriteLine($_.Exception.Message)',
      '  exit 1',
      '}',
    ].join('\n');
    try {
      return await new Promise<string | null>((resolve) => {
        const compiler = spawnHidden(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-EncodedCommand',
            Buffer.from(script, 'utf16le').toString('base64'),
          ],
          { stdio: ['ignore', 'ignore', 'pipe'] },
        );
        let complained = '';
        compiler.stderr.on('data', (chunk: Buffer) => {
          complained += chunk.toString();
        });
        const timer = setTimeout(() => {
          compiler.kill();
        }, budgetMs);
        compiler.once('error', (error: Error) => {
          clearTimeout(timer);
          resolve(`Windows PowerShell did not start: ${error.message}`);
        });
        compiler.once('close', (code) => {
          clearTimeout(timer);
          resolve(
            existsSync(assembly)
              ? null
              : `Windows PowerShell could not compile the ${this.named}${code === null ? ' in time' : ''}: ${complained.trim() || `exit code ${String(code)}`}`,
          );
        });
      });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}
