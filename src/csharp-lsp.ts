import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { Duplex } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Refusal } from './errors.js';
import { waitFromEnv } from './launch.js';
import { statOf } from './listed-reads.js';
import { GodotLSPClient } from './lsp_client.js';
import { projectFiles } from './project-scan.js';
import { asRecord } from './records.js';
import { spawnHidden } from './spawn.js';

export const CSHARP_SERVER_INSTALL = 'dotnet tool install --global roslyn-language-server --prerelease';

const PROGRAM = 'roslyn-language-server';

// Roslyn watches the files itself and reports a change about a second or two after it is written.
const WATCHER_SETTLE_MS = 3000;

const QUIET_MS = 1000;
const POLL_MS = 100;

// A dotnet tool installed for one platform is a .cmd shim on Windows, which only a shell can start.
function behindShim(path: string): string {
  if (!path.toLowerCase().endsWith('.cmd')) {
    return path;
  }
  const [, target] = /"%~dp0([^"]+\.exe)"/i.exec(readFileSync(path, 'utf8')) ?? [];
  return target === undefined ? path : join(dirname(path), target);
}

export function csharpServerProgram(): string | null {
  const asked = process.env['GDHARNESS_CSHARP_LSP'];
  if (asked !== undefined && asked !== '') {
    return existsSync(asked) ? behindShim(asked) : null;
  }
  const names = process.platform === 'win32' ? [`${PROGRAM}.exe`, `${PROGRAM}.cmd`] : [PROGRAM];
  const folders = [...(process.env['PATH'] ?? '').split(delimiter), join(homedir(), '.dotnet', 'tools')];
  for (const folder of folders.filter((one) => one !== '')) {
    for (const name of names) {
      if (existsSync(join(folder, name))) {
        return behindShim(join(folder, name));
      }
    }
  }
  return null;
}

export interface LspEdit {
  readonly uri: string;
  readonly start: { line: number; character: number };
  readonly end: { line: number; character: number };
  readonly newText: string;
}

function positionIn(value: unknown): { line: number; character: number } {
  const { line, character } = asRecord(value);
  return { line: Number(line), character: Number(character) };
}

function editsIn(result: unknown): LspEdit[] {
  const edit = asRecord(result);
  const documents = Array.isArray(edit['documentChanges'])
    ? (edit['documentChanges'] as unknown[]).map((one) => {
        const change = asRecord(one);
        return [asRecord(change['textDocument'])['uri'], change['edits']] as const;
      })
    : Object.entries(asRecord(edit['changes']));
  return documents.flatMap(([uri, edits]) =>
    (Array.isArray(edits) ? (edits as unknown[]) : []).map((one) => {
      const { range, newText } = asRecord(one);
      return {
        uri: String(uri),
        start: positionIn(asRecord(range)['start']),
        end: positionIn(asRecord(range)['end']),
        newText: String(newText),
      };
    }),
  );
}

export class CsharpLspClient extends GodotLSPClient {
  override readonly extension = '.cs';
  protected override readonly languageId = 'csharp';
  readonly project: string;
  private readonly program: string;
  private starting: Promise<unknown> | null = null;
  private loaded = false;
  private heardAt = 0;
  private readonly working = new Set<unknown>();
  private printed = '';
  private files = new Map<string, number>();

  constructor(program: string, project: string) {
    super(0);
    this.program = program;
    this.project = project;
  }

  protected override dial(): Duplex {
    const root = process.env['DOTNET_ROOT'];
    const child = spawnHidden(this.program, ['--stdio', '--autoLoadProjects'], {
      cwd: this.project,
      env: {
        ...process.env,
        DOTNET_CLI_UI_LANGUAGE: 'en',
        ...(root ? { PATH: `${root}${delimiter}${process.env['PATH'] ?? ''}` } : {}),
      },
    });
    const stream = new Duplex({
      read() {
        child.stdout.resume();
      },
      write(chunk: Buffer, _encoding, done) {
        child.stdin.write(chunk, done);
      },
      final(done) {
        child.stdin.end();
        done();
      },
      destroy(error, done) {
        child.kill();
        done(error);
      },
    });
    this.printed = '';
    // A server that died takes its pipe with it, and the close below already ends the connection.
    child.stdin.on('error', () => stream.destroy());
    child.stdout.on('data', (chunk: Buffer) => stream.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      this.printed = (this.printed + chunk.toString()).slice(-2000);
    });
    child.on('spawn', () => stream.emit('connect'));
    child.on('error', (error) => stream.destroy(error));
    child.on('close', () => stream.destroy());
    return stream;
  }

  protected override capabilities(): Record<string, unknown> {
    return {
      window: { workDoneProgress: true },
      workspace: { configuration: true, workspaceEdit: { documentChanges: true } },
      textDocument: {
        hover: { contentFormat: ['markdown', 'plaintext'] },
        documentSymbol: { hierarchicalDocumentSymbolSupport: true },
        rename: {},
      },
    };
  }

  protected override heard(method: string, params: unknown): { result: unknown } | undefined {
    const given = asRecord(params);
    if (method === 'workspace/projectInitializationComplete') {
      this.loaded = true;
      this.heardAt = Date.now();
    }
    if (method === '$/progress') {
      const { kind } = asRecord(given['value']);
      if (kind === 'begin') {
        this.working.add(given['token']);
      }
      if (kind === 'end') {
        this.working.delete(given['token']);
      }
      this.heardAt = Date.now();
    }
    if (method === 'workspace/configuration') {
      const items = Array.isArray(given['items']) ? (given['items'] as unknown[]) : [];
      return { result: items.map(() => null) };
    }
    return { result: null };
  }

  override async initialize(rootPath: string): Promise<unknown> {
    if (!this.isConnected()) {
      this.starting = null;
    }
    this.starting ??= this.start(rootPath).catch(async (error: unknown) => {
      this.starting = null;
      await this.disconnect();
      throw error;
    });
    const answer = await this.starting;
    await this.settled();
    return answer;
  }

  private async start(rootPath: string): Promise<unknown> {
    this.loaded = false;
    this.working.clear();
    this.files = this.stamps();
    const limit = waitFromEnv('GDHARNESS_LSP_INITIALIZE_TIMEOUT_MS', 180_000);
    const until = Date.now() + limit;
    const answer = await super.initialize(rootPath);
    while (!this.ready()) {
      if (!this.isConnected() || Date.now() > until) {
        throw new Refusal(
          `The C# language server ${this.isConnected() ? `had not loaded the project after ${String(limit / 1000)}s` : 'stopped while loading the project'}. ${this.printed.trim()}`,
        );
      }
      await delay(POLL_MS);
    }
    return answer;
  }

  private ready(): boolean {
    return this.loaded && this.working.size === 0 && Date.now() - this.heardAt >= QUIET_MS;
  }

  private stamps(): Map<string, number> {
    return new Map(
      projectFiles(this.project, ['.cs', '.csproj']).map((file) => [
        file,
        statOf(join(this.project, file))?.mtimeMs ?? 0,
      ]),
    );
  }

  private async settled(): Promise<void> {
    const now = this.stamps();
    const changed = [...now].filter(([file, at]) => this.files.get(file) !== at).map(([, at]) => at);
    const gone = [...this.files.keys()].some((file) => !now.has(file));
    this.files = now;
    if (changed.length === 0 && !gone) {
      return;
    }
    const newest = gone ? Date.now() : Math.max(...changed);
    await delay(Math.max(0, Math.min(WATCHER_SETTLE_MS, newest + WATCHER_SETTLE_MS - Date.now())));
  }

  async rename(
    filePath: string,
    content: string,
    position: { line: number; character: number },
    newName: string,
  ): Promise<LspEdit[]> {
    return await this.withDocument(filePath, async () => {
      this.syncDocument(filePath, content);
      const uri = pathToFileURL(filePath).href;
      try {
        return editsIn(
          await this.sendRequest(
            'textDocument/rename',
            { textDocument: { uri }, position, newName },
            180_000,
          ),
        );
      } finally {
        this.closeDocument(uri);
      }
    });
  }

  override explain(error: unknown): string {
    const said =
      error instanceof Error ? error.message.replaceAll('Godot LSP', 'C# language server') : String(error);
    return this.printed === '' || this.isConnected() ? said : `${said} ${this.printed.trim()}`;
  }
}
