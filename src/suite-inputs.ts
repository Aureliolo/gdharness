import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { digestOf, FileDigests } from './file-digests.js';
import { bytesOf, cannotOpen, entriesOf, statOf } from './listed-reads.js';
import type { ProjectScripts } from './project-scripts.js';
import {
  ADDON,
  CACHE_HELD,
  EVERY_FILE,
  EVERY_NAME,
  EXTENSION_LIST,
  inputPath,
  isScript,
  listed,
  TREE,
} from './suite-input-names.js';
import type { SuiteReached } from './suite-reached.js';
import { ScriptNames } from './suite-script-names.js';
import { ScriptReads, type Unfollowed } from './suite-script-reads.js';
import {
  type Digested,
  digestedNow,
  digestWaitedOn,
  namesSeen,
  UNREAD,
  unopened,
  walkSeen,
} from './suite-walk.js';

export const FILE_TIME_LAG_MS = 50;

export interface PassedSuite {
  readonly print: string;
  readonly inputs: readonly string[];
}

const RES_LITERAL = /"(res:\/\/[^"\r\n]*)"|'(res:\/\/[^'\r\n]*)'|(res:\/\/[^"'\s)\]<>]*)/g;

const BINARY_RES_LITERAL = /res:\/\/[\w./-]+/g;

const TEXT_RESOURCE = /\.(?:tscn|tres|gdextension|gdshader|gdshaderinc|import|res|scn)$/;

const BINARY_RESOURCE = /\.(?:res|scn)$/;

const OVERRIDE_CFG = 'res://override.cfg';

interface Links {
  readonly follows: readonly string[];
  readonly also: readonly string[];
}

interface Read {
  readonly digest: string;
  readonly modified: number;
  readonly newest?: string;
  readonly links?: () => Links;
}

const NO_LINKS: Links = { follows: [], also: [] };

interface WholeTreeRead extends Unfollowed {
  readonly path: string;
  readonly suites: number;
}

const NOTHING = Buffer.alloc(0);

function extensionsOf(projectPath: string): string[] {
  return (bytesOf(join(projectPath, '.godot', 'extension_list.cfg'))?.toString('utf8') ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('res://'));
}

export class SuiteInputs {
  private readonly reads = new Map<string, Read>();
  private readonly said = new Map<string, string>();
  readonly counts = { parsed: [] as string[], walks: 0 };
  private readonly widened = new Map<string, string>();
  private readonly names: ScriptNames;
  private readonly scriptReads: ScriptReads;
  private readonly scripts: ProjectScripts;
  private readonly alwaysDigest: string;
  private readonly everywhere: string[];
  private readonly digests: FileDigests;

  constructor(
    scripts: ProjectScripts,
    always: readonly string[],
    digests: FileDigests = new FileDigests(scripts.projectPath),
  ) {
    this.scripts = scripts;
    this.names = new ScriptNames(scripts);
    this.scriptReads = new ScriptReads(scripts, this.names);
    this.digests = digests;
    this.alwaysDigest = createHash('sha256').update(always.join('\n')).digest('hex');
    this.everywhere = [
      'res://project.godot',
      OVERRIDE_CFG,
      EXTENSION_LIST,
      ...extensionsOf(scripts.projectPath),
    ];
  }

  inputsOfSuite(suite: string, reached: SuiteReached, suites: ReadonlySet<string>): string[] {
    const widened = (script: string): void => {
      if (this.scriptReads.unfollowed.has(script)) {
        this.widened.set(suite, script);
      }
    };
    const inputs = this.reach([suite, ...reached.autoloads, ...reached.during], true, widened);
    for (let under: string[] = []; !inputs.has(EVERY_FILE); ) {
      const held = [...inputs]
        .filter((path) => path.startsWith(CACHE_HELD))
        .map((path) => path.slice(CACHE_HELD.length));
      const next = reached.resident.filter(
        (path) => !suites.has(path) && held.some((start) => path.startsWith(start)),
      );
      if (next.length === under.length) {
        break;
      }
      under = next;
      for (const path of this.reach(under, true, widened)) {
        inputs.add(path);
      }
    }
    return listed(inputs);
  }

  inputsOf(reached: readonly string[]): string[] {
    return listed(this.reach(reached, true));
  }

  private reach(
    reached: readonly string[],
    stopAtEveryFile = false,
    widened?: (script: string) => void,
  ): Set<string> {
    const inputs = new Set<string>();
    const pending = [...reached, ...this.everywhere]
      .map(inputPath)
      .filter((path): path is string => path !== null);
    for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
      if (inputs.has(path)) {
        continue;
      }
      inputs.add(path);
      if (stopAtEveryFile && path === EVERY_FILE) {
        break;
      }
      if (path === EVERY_FILE || path === EVERY_NAME || path.startsWith(CACHE_HELD)) {
        continue;
      }
      const links = this.read(path).links?.() ?? NO_LINKS;
      if (links.also.includes(EVERY_FILE)) {
        widened?.(path);
      }
      pending.push(...links.follows, ...links.also);
    }
    return inputs;
  }

  wholeTreeReads(suites: readonly string[]): WholeTreeRead[] {
    const roots = [...this.names.autoloads().values()];
    const reached = new Map<string, number>();
    for (const suite of suites) {
      for (const path of this.reach([suite, ...roots])) {
        if (this.scriptReads.unfollowed.has(path)) {
          reached.set(path, (reached.get(path) ?? 0) + 1);
        }
      }
    }
    return this.worstFirst(reached);
  }

  widenedReads(suites: ReadonlySet<string>): WholeTreeRead[] {
    const reached = new Map<string, number>();
    for (const suite of suites) {
      const path = this.widened.get(suite);
      if (path !== undefined) {
        reached.set(path, (reached.get(path) ?? 0) + 1);
      }
    }
    return this.worstFirst(reached);
  }

  private worstFirst(reached: ReadonlyMap<string, number>): WholeTreeRead[] {
    return [...reached]
      .map(([path, count]) => ({
        path,
        suites: count,
        ...(this.scriptReads.unfollowed.get(path) ?? { line: 0, argument: '' }),
      }))
      .toSorted((one, other) => other.suites - one.suites || one.path.localeCompare(other.path));
  }

  printOf(inputs: readonly string[]): string {
    let said = this.alwaysDigest;
    for (const path of inputs) {
      let line = this.said.get(path);
      if (line === undefined) {
        line = digestOf(`${path}\n${this.read(path).digest}`);
        this.said.set(path, line);
      }
      said += line;
    }
    return createHash('sha256').update(said).digest('hex');
  }

  modifiedAfter(inputs: readonly string[], since: number): boolean {
    return inputs.some((path) => this.isModified(path, since));
  }

  changesSaid(suite: string, inputs: readonly string[], since: number): string[] {
    return inputs
      .filter((path) => this.isModified(path, since))
      .map((path) => {
        const { newest } = this.read(path);
        if (path === EVERY_NAME) {
          return `a file added or removed under res://${newest ?? ''}`;
        }
        const root = path.startsWith(TREE) ? path.slice(TREE.length) : path;
        if (newest === undefined) {
          return root;
        }
        const by = path === EVERY_FILE ? this.widenedAt(suite) : this.scriptReads.folderReads.get(path);
        return `${root}${newest}${by === undefined ? '' : `, under ${root} that ${by} reads`}`;
      });
  }

  private widenedAt(suite: string): string | undefined {
    const script = this.widened.get(suite);
    const read = script === undefined ? undefined : this.scriptReads.unfollowed.get(script);
    return read === undefined ? undefined : `${script ?? ''}:${String(read.line)}`;
  }

  private isModified(path: string, since: number): boolean {
    return this.read(path).modified > since - FILE_TIME_LAG_MS;
  }

  private read(path: string): Read {
    const known = this.reads.get(path);
    if (known !== undefined) {
      return known;
    }
    const read =
      path === EVERY_FILE
        ? this.everyFile()
        : path === EVERY_NAME
          ? this.everyName()
          : path.startsWith(TREE)
            ? this.tree(path.slice(TREE.length))
            : ADDON.exec(path)?.[0] === path
              ? this.tree(path, isScript)
              : this.readAnew(path);
    this.reads.set(path, read);
    return read;
  }

  private everyFile(): Read {
    this.counts.walks += 1;
    return this.walked(this.scripts.projectPath);
  }

  private everyName(): Read {
    const hash = createHash('sha256');
    let modified = statOf(this.scripts.projectPath)?.mtimeMs ?? 0;
    let newest = '';
    namesSeen(this.scripts.projectPath, (under, file, folder) => {
      hash.update(`${under}\n`);
      const at = folder ? (statOf(file)?.mtimeMs ?? 0) : 0;
      if (at > modified) {
        modified = at;
        newest = under;
      }
    });
    return { digest: hash.digest('hex'), modified, newest };
  }

  async warm(reached: ReadonlyMap<string, SuiteReached>): Promise<void> {
    const roots = new Set<string>();
    for (const { autoloads, during, resident } of reached.values()) {
      for (const path of [...autoloads, ...during, ...resident]) {
        const root = ADDON.exec(path)?.[0];
        if (root !== undefined && !this.reads.has(root)) {
          roots.add(root);
        }
      }
    }
    for (const root of roots) {
      if (!this.reads.has(root)) {
        this.reads.set(root, await this.treeWithoutBlocking(root));
      }
    }
  }

  private async treeWithoutBlocking(root: string): Promise<Read> {
    const hash = createHash('sha256');
    let modified = 0;
    let newest = '';
    const directory = join(this.scripts.projectPath, root.slice('res://'.length));
    if (existsSync(directory)) {
      const files: { under: string; file: string }[] = [];
      namesSeen(directory, (under, file, folder) => {
        if (!folder) {
          files.push({ under, file });
        }
      });
      for (const { under, file } of files) {
        const content = isScript(under) ? UNREAD : await digestWaitedOn(file, this.digests);
        if (content !== null) {
          hash.update(`${under}\n${content.digest}\n`);
          newest = content.modified > modified ? under : newest;
          modified = Math.max(modified, content.modified);
        }
      }
    }
    return { digest: hash.digest('hex'), modified, newest };
  }

  private tree(root: string, unread?: (under: string) => boolean): Read {
    return this.walked(join(this.scripts.projectPath, root.slice('res://'.length)), unread);
  }

  private walked(directory: string, unread?: (under: string) => boolean): Read {
    const hash = createHash('sha256');
    let modified = 0;
    let newest = '';
    if (existsSync(directory)) {
      walkSeen(
        directory,
        this.digests,
        (under, digest, at) => {
          hash.update(`${under}\n${digest}\n`);
          newest = at > modified ? under : newest;
          modified = Math.max(modified, at);
        },
        unread,
      );
    }
    return { digest: hash.digest('hex'), modified, newest };
  }

  private readAnew(path: string): Read {
    const file = join(this.scripts.projectPath, path.slice('res://'.length));
    const guarded = path !== EXTENSION_LIST;
    const missing: Read = {
      digest: 'missing',
      modified: guarded ? (statOf(dirname(file))?.mtimeMs ?? 0) : 0,
    };
    const stat = this.digests.statOf(file);
    if (stat === undefined) {
      return missing;
    }
    const modified = guarded ? Math.max(stat.mtimeMs, stat.ctimeMs) : 0;
    if (stat.isDirectory()) {
      const inside = entriesOf(file)
        .map((entry) => entry.name)
        .filter((name) => !name.startsWith('.'))
        .toSorted();
      return { digest: inside.join('\n'), modified };
    }
    let content: Digested | null;
    try {
      content = digestedNow(file, this.digests, stat);
    } catch (error) {
      return unopened(error);
    }
    if (content === null) {
      return missing;
    }
    let links: Links | undefined;
    const parsed = (): Links => {
      if (links === undefined) {
        this.counts.parsed.push(path);
        const also = [`${path}.import`, `${path}.uid`].filter((beside) =>
          existsSync(join(this.scripts.projectPath, beside.slice('res://'.length))),
        );
        const addon = ADDON.exec(path)?.[0];
        const reached = addon === undefined ? this.reachedIn(path, file) : { follows: [], also: [addon] };
        links = {
          follows: reached.follows
            .map(inputPath)
            .filter((named): named is string => named !== null && named !== path),
          also: [...also, ...reached.also].map(inputPath).filter((named): named is string => named !== null),
        };
      }
      return links;
    };
    return { digest: content.digest, modified, links: parsed };
  }

  private reachedIn(path: string, file: string): { follows: string[]; also: string[] } {
    try {
      return this.reachedFrom(path, bytesOf(file) ?? NOTHING);
    } catch (error) {
      if (!cannotOpen(error)) {
        throw error;
      }
      return { follows: [], also: [EVERY_FILE] };
    }
  }

  private reachedFrom(path: string, bytes: Buffer): { follows: string[]; also: string[] } {
    const follows: string[] = [];
    const also: string[] = [];
    if (TEXT_RESOURCE.test(path)) {
      const binary = BINARY_RESOURCE.test(path);
      for (const found of bytes.toString('latin1').matchAll(binary ? BINARY_RES_LITERAL : RES_LITERAL)) {
        const named = found[1] ?? found[2] ?? found[3] ?? found[0];
        const target = join(this.scripts.projectPath, named.slice('res://'.length));
        (statOf(target)?.isDirectory() === true ? also : follows).push(named);
      }
    } else if (path.endsWith('.gd')) {
      const reaches = this.scriptReads.scriptReaches(path);
      if (reaches === null) {
        also.push(EVERY_FILE);
      } else {
        follows.push(...reaches.follows);
        also.push(...reaches.also);
      }
    }
    return { follows, also };
  }
}
