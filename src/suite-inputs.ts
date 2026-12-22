import { createHash } from 'node:crypto';
import { type Dirent, existsSync, readFileSync, realpathSync, type Stats } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { classesNamedIn } from './class-cache.js';
import { digestOf, FileDigests } from './file-digests.js';
import { regionsOf } from './gdscript-source.js';
import { isLibraryCopy } from './library-copies.js';
import { bytesOf, cannotOpen, contentOf, contentWaitedOn, entriesOf, statOf } from './listed-reads.js';
import { isGodotProject } from './paths.js';
import { projectFiles } from './project-scan.js';
import { isRecord } from './records.js';
import { parseProjectGodot } from './resources.js';
import { autoloadPaths } from './setup.js';
import type { ProjectScripts } from './suite-plan.js';

export const EVERY_FILE = 'res://';

export const EVERY_NAME = 'names:';

const CACHE_HELD = 'cache:';

const TREE = 'tree:';

const UNOPENED = 'unopened';

export const FILE_TIME_LAG_MS = 50;

export interface PassedSuite {
  readonly print: string;
  readonly inputs: readonly string[];
}

const RES_LITERAL = /"(res:\/\/[^"\r\n]*)"|'(res:\/\/[^'\r\n]*)'|(res:\/\/[^"'\s)\]<>]*)/g;
const BINARY_RES_LITERAL = /res:\/\/[\w./-]+/g;
const PRELOAD = /\bpreload\(/g;
const FILE_READ =
  /(?:\b(?:FileAccess\.(?:open\w*|get_file_as_string|get_file_as_bytes|file_exists|get_md5|get_sha256|get_modified_time|get_size)|DirAccess\.(?:open|get_files_at|get_directories_at|dir_exists_absolute)|ResourceLoader\.(?:list_directory|exists)|Image\.load_from_file)|(?<!\bResourceLoader)\.(?:load|load_from_file|change_dir|open|load_dynamic_font|append_from_file))\(/g;
const NAMES_READ =
  /^(?:FileAccess\.file_exists|DirAccess\.(?:open|get_files_at|get_directories_at|dir_exists_absolute)|ResourceLoader\.(?:list_directory|exists)|\.change_dir)\($/;
const RESOURCE_LOAD = /(?:\bResourceLoader\.load(?:_threaded_request)?|(?<![\w.])(?<!\bfunc\s+)load)\(/g;
const STRING_ARGUMENT = /^(?:"([^"]*)"|'([^']*)')$/;
const CONSTANT_ARGUMENT = /^[A-Za-z_]\w*$/;
const CLASS_CONSTANT = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/;
const JOINED_ARGUMENT =
  /^(?:"([^"]*)"|'([^']*)'|([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?))\s*(?:([+%])|\.path_join\()/;
const WRITE_ONLY = /^FileAccess\.WRITE$/;
const isScript = (under: string): boolean => under.endsWith('.gd');
const ADDON = /^res:\/\/addons\/[^/]+\//;
const TEXT_RESOURCE = /\.(?:tscn|tres|gdextension|gdshader|gdshaderinc|import|res|scn)$/;
const BINARY_RESOURCE = /\.(?:res|scn)$/;
const OVERRIDE_CFG = 'res://override.cfg';
const EXTENSION_LIST = 'res://.godot/extension_list.cfg';

interface Links {
  readonly follows: readonly string[];
  readonly also: readonly string[];
}

interface Read {
  readonly digest: string;
  readonly modified: number;
  readonly links?: () => Links;
}

const NO_LINKS: Links = { follows: [], also: [] };

interface SuiteReached {
  readonly autoloads: readonly string[];
  readonly during: readonly string[];
  readonly resident: readonly string[];
}

function recordOf(line: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function reachedBySuite(file: string): Map<string, SuiteReached> {
  const bySuite = new Map<string, SuiteReached>();
  if (!existsSync(file)) {
    return bySuite;
  }
  const paths = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((path): path is string => typeof path === 'string') : [];
  let autoloads: string[] = [];
  const resident = new Map<string, string[]>();
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '') {
      continue;
    }
    const recorded = recordOf(line);
    const { began, suite } = recorded;
    if (recorded['autoloads'] === true) {
      autoloads = paths(recorded['reached']);
    } else if (typeof began === 'string') {
      resident.set(began, paths(recorded['resident']));
    } else if (typeof suite === 'string') {
      const held = resident.get(suite);
      if (held !== undefined) {
        bySuite.set(suite, { autoloads, during: paths(recorded['reached']), resident: held });
      }
    }
  }
  for (const [suite, reached] of bySuite) {
    bySuite.set(suite, { ...reached, resident: reached.resident.filter((path) => !resident.has(path)) });
  }
  return bySuite;
}

export class SuiteInputs {
  private readonly reads = new Map<string, Read>();
  private readonly said = new Map<string, string>();
  private readonly constants = new Map<string, Map<string, string>>();
  private readonly texts = new Map<string, string>();
  private readonly codes = new Map<string, string>();
  private readonly passed = new Map<string, Held[] | null>();
  private readonly lines = new Map<string, ReadonlySet<string>>();
  private readonly unfollowed = new Map<string, Unfollowed>();
  readonly counts = { parsed: [] as string[], walks: 0 };
  private autoloadPaths: ReadonlyMap<string, string> | null = null;
  private scenes: readonly string[] | null = null;
  private lowered: ReadonlyMap<string, string> | null = null;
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
    const inputs = this.reach([suite, ...reached.autoloads, ...reached.during], true);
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
      for (const path of this.reach(under, true)) {
        inputs.add(path);
      }
    }
    return listed(inputs);
  }

  inputsOf(reached: readonly string[]): string[] {
    return listed(this.reach(reached, true));
  }

  private reach(reached: readonly string[], stopAtEveryFile = false): Set<string> {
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
      pending.push(...links.follows, ...links.also);
    }
    return inputs;
  }

  wholeTreeReads(suites: readonly string[]): WholeTreeRead[] {
    const roots = [...this.autoloads().values()];
    const reached = new Map<string, number>();
    for (const suite of suites) {
      for (const path of this.reach([suite, ...roots])) {
        if (this.unfollowed.has(path)) {
          reached.set(path, (reached.get(path) ?? 0) + 1);
        }
      }
    }
    return [...reached]
      .map(([path, count]) => ({
        path,
        suites: count,
        ...(this.unfollowed.get(path) ?? { line: 0, argument: '' }),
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
    return inputs.some((path) => this.read(path).modified > since - FILE_TIME_LAG_MS);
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
    const hash = createHash('sha256');
    let modified = 0;
    walkSeen(this.scripts.projectPath, this.digests, (under, digest, at) => {
      hash.update(`${under}\n${digest}\n`);
      modified = Math.max(modified, at);
    });
    return { digest: hash.digest('hex'), modified };
  }

  private everyName(): Read {
    const hash = createHash('sha256');
    let modified = statOf(this.scripts.projectPath)?.mtimeMs ?? 0;
    namesSeen(this.scripts.projectPath, (under, file, folder) => {
      hash.update(`${under}\n`);
      if (folder) {
        modified = Math.max(modified, statOf(file)?.mtimeMs ?? 0);
      }
    });
    return { digest: hash.digest('hex'), modified };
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
          modified = Math.max(modified, content.modified);
        }
      }
    }
    return { digest: hash.digest('hex'), modified };
  }

  private tree(root: string, unread?: (under: string) => boolean): Read {
    const hash = createHash('sha256');
    let modified = 0;
    const directory = join(this.scripts.projectPath, root.slice('res://'.length));
    if (existsSync(directory)) {
      walkSeen(
        directory,
        this.digests,
        (under, digest, at) => {
          hash.update(`${under}\n${digest}\n`);
          modified = Math.max(modified, at);
        },
        unread,
      );
    }
    return { digest: hash.digest('hex'), modified };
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
      const reaches = this.scriptReaches(path);
      if (reaches === null) {
        also.push(EVERY_FILE);
      } else {
        follows.push(...reaches.follows);
        also.push(...reaches.also);
      }
    }
    return { follows, also };
  }

  private scriptReaches(asked: string): { follows: string[]; also: string[] } | null {
    const path = this.spelledAsRead(asked);
    const text = this.textOf(path);
    const preloaded = this.preloadsIn(text, path);
    if (preloaded === null) {
      return null;
    }
    const read = this.readsIn(text, path);
    if (read === null) {
      return null;
    }
    const loaded = this.loadsIn(text, path);
    return {
      follows: [...preloaded, ...loaded.follows, ...this.basesAndClassesOf(path)],
      also: [...read, ...loaded.also],
    };
  }

  private preloadsIn(text: string, path: string): string[] | null {
    const follows: string[] = [];
    for (const found of text.matchAll(PRELOAD)) {
      const [argument = ''] = argumentsAt(text, found.index + found[0].length);
      const literal = STRING_ARGUMENT.exec(argument);
      const named = literal !== null ? (literal[1] ?? literal[2]) : this.constantExpression(argument, path);
      if (named === undefined || named.startsWith('uid://')) {
        this.unfollowed.set(path, {
          line: lineAt(text, found.index),
          argument: `${found[0]}${argument})`,
        });
        return null;
      }
      follows.push(resolvedFrom(path, named));
    }
    return follows;
  }

  private readsIn(text: string, path: string): string[] | null {
    const also: string[] = [];
    for (const found of text.matchAll(FILE_READ)) {
      if (found[0].startsWith('.') && this.callsOwnMethod(path, found.index, found[0].slice(1, -1))) {
        continue;
      }
      const [first, second] = argumentsAt(text, found.index + found[0].length);
      if (first === undefined || (found[0].startsWith('FileAccess.open') && WRITE_ONLY.test(second ?? ''))) {
        continue;
      }
      const read = readUnder(this.heldPaths(first, path, found.index, 0));
      if (read !== null) {
        also.push(...read);
      } else if (NAMES_READ.test(found[0])) {
        also.push(EVERY_NAME);
      } else {
        this.unfollowed.set(path, { line: lineAt(text, found.index), argument: first });
        return null;
      }
    }
    return also;
  }

  private callsOwnMethod(path: string, at: number, method: string): boolean {
    const chain = chainBefore(this.codeOf(path), at + 1);
    const [receiver, ...members] = chain ?? [];
    if (receiver === undefined) {
      return false;
    }
    if (members.length === 0 && this.ownInnerDeclares(path, at, receiver, method)) {
      return true;
    }
    let targets = receiver.endsWith(CALLED)
      ? this.memberTargets(path, receiver)
      : this.targetsOf(receiver, path, at);
    for (const member of members) {
      targets = targets.flatMap((target) => (target === null ? [null] : this.memberTargets(target, member)));
    }
    const declaring = new RegExp(`^[ \\t]*(?:static[ \\t]+)?func[ \\t]+${method}[ \\t]*\\(`, 'm');
    return (
      targets.length > 0 &&
      targets.every(
        (target) =>
          target !== null && this.basesOf(target).some((script) => declaring.test(this.codeOf(script))),
      )
    );
  }

  private ownInnerDeclares(path: string, at: number, receiver: string, method: string): boolean {
    const given = this.parameterOf(this.codeOf(path), at, receiver) ?? '';
    const type = /^[ \t]*:[ \t]*([A-Za-z_]\w*)/.exec(given)?.[1];
    const inner = this.scripts.script(path)?.body.inner.find((body) => body.name === type);
    return inner?.declarations.some((one) => one.kind === 'func' && one.name === method) ?? false;
  }

  private parameterOf(text: string, at: number, name: string): string | undefined {
    const heads = [...text.slice(0, at).matchAll(/^(?:static[ \t]+)?func\b[ \t]*\w*[ \t]*\(/gm)];
    const head = heads.at(-1);
    if (head === undefined) {
      return undefined;
    }
    const parameter = argumentsAt(text, head.index + head[0].length).find(
      (each) => /^\w+/.exec(each)?.[0] === name,
    );
    return parameter?.slice(name.length);
  }

  private memberTargets(script: string, member: string): (string | null)[] {
    const declared = member.endsWith(CALLED)
      ? new RegExp(
          `^(?:static[ \\t]+)?func[ \\t]+${member.slice(0, -CALLED.length)}[ \\t]*\\([^\\n]*\\)[ \\t]*->[ \\t]*([A-Za-z_]\\w*)[ \\t]*:`,
          'm',
        )
      : new RegExp(
          `^[ \\t]*(?:@\\w+(?:\\([^)\\n]*\\))?[ \\t]+)*var[ \\t]+${member}[ \\t]*:[ \\t]*([A-Za-z_]\\w*)`,
          'm',
        );
    for (const base of this.basesOf(script)) {
      const type = declared.exec(this.codeOf(base))?.[1];
      if (type !== undefined) {
        const named = this.scriptNamed(type, base);
        return [named ?? null];
      }
    }
    return [null];
  }

  private loadsIn(text: string, path: string): { follows: string[]; also: string[] } {
    const follows: string[] = [];
    const also: string[] = [];
    for (const found of text.matchAll(RESOURCE_LOAD)) {
      const [first = ''] = argumentsAt(text, found.index + found[0].length);
      const literal = STRING_ARGUMENT.exec(first);
      const named = literal !== null ? (literal[1] ?? literal[2]) : this.constantNamed(first, path);
      if (named === undefined || named.startsWith('uid://')) {
        const start = sharedStart(this.heldPaths(first, path, found.index, 0) ?? []);
        also.push(`${CACHE_HELD}${start.startsWith('res://') ? start : ''}`);
      } else {
        follows.push(resolvedFrom(path, named));
      }
    }
    return { follows, also };
  }

  private basesAndClassesOf(path: string): string[] {
    const follows: string[] = [];
    const pending = [this.scripts.script(path)?.body];
    for (let body = pending.pop(); body !== undefined; body = pending.pop()) {
      const base = this.scripts.baseOf(path, body.extendsAs);
      if (base !== null && 'path' in base) {
        follows.push(base.path);
      }
      pending.push(...body.inner);
    }
    const code = this.scripts.script(path)?.code ?? '';
    for (const name of classesNamedIn(code, this.scripts.classes)) {
      follows.push(this.scripts.classes.get(name) ?? '');
    }
    for (const [name, declaring] of this.scripts.classes) {
      if (!/^[A-Z]/.test(name) && new RegExp(`\\b${name}\\b`).test(code)) {
        follows.push(declaring);
      }
    }
    return follows;
  }

  private spelledAsRead(path: string): string {
    if (this.scripts.sources.has(path)) {
      return path;
    }
    this.lowered ??= new Map([...this.scripts.sources.keys()].map((key) => [key.toLowerCase(), key]));
    return this.lowered.get(path.toLowerCase()) ?? path;
  }

  private constantExpression(expression: string, path: string): string | undefined {
    return joinedString(expression, (part) => this.constantNamed(part, path));
  }

  private constantNamed(name: string, path: string): string | undefined {
    const qualified = CLASS_CONSTANT.exec(name);
    if (qualified !== null) {
      const declaring = this.scripts.classes.get(qualified[1] ?? '');
      return declaring === undefined ? undefined : this.constantsOf(declaring).get(qualified[2] ?? '');
    }
    return CONSTANT_ARGUMENT.test(name) ? this.constantsOf(path).get(name) : undefined;
  }

  private constantsOf(path: string): ReadonlyMap<string, string> {
    const known = this.constants.get(path);
    if (known !== undefined) {
      return known;
    }
    const constants = new Map<string, string>();
    this.constants.set(path, constants);
    const base = this.scripts.base(path);
    if (base !== null && 'path' in base) {
      for (const [name, value] of this.constantsOf(base.path)) {
        constants.set(name, value);
      }
    }
    for (const [name, expression] of constantsDeclared(uncommented(this.scripts.sources.get(path) ?? ''))) {
      const value = joinedString(expression, (part) =>
        part.includes('.') ? this.constantNamed(part, path) : constants.get(part),
      );
      if (value === undefined) {
        constants.delete(name);
      } else {
        constants.set(name, value);
      }
    }
    return constants;
  }

  private heldPaths(argument: string, path: string, at: number, depth: number): Held[] | null {
    const literal = STRING_ARGUMENT.exec(argument);
    const constant = literal === null ? this.constantNamed(argument, path) : (literal[1] ?? literal[2]);
    if (constant !== undefined) {
      return [{ text: constant, whole: true }];
    }
    if (CONSTANT_ARGUMENT.test(argument)) {
      return depth < HELD_DEPTH ? this.heldIn(argument, path, at, depth + 1) : null;
    }
    const globalized = GLOBALIZED.exec(argument);
    if (globalized !== null) {
      const [inner] = argumentsAt(argument, globalized[0].length);
      const whole = inner !== undefined && argument === `${globalized[0]}${inner})`;
      return whole ? this.heldPaths(inner, path, at, depth) : null;
    }
    const joined = JOINED_ARGUMENT.exec(argument);
    if (joined === null) {
      return null;
    }
    const firsts =
      joined[3] === undefined
        ? [{ text: joined[1] ?? joined[2] ?? '', whole: true }]
        : this.heldPaths(joined[3], path, at, depth);
    if (firsts === null) {
      return null;
    }
    const formatted =
      joined[4] === '%' ? this.formattedFirst(argument.slice(joined[0].length), path, at, depth) : null;
    return firsts.flatMap((first): Held[] => {
      if (joined[4] === '%') {
        if (first.whole && first.text.startsWith('%s') && formatted !== null) {
          const after = first.text.slice(2).split('%')[0] ?? '';
          return formatted.map((part) => ({
            text: part.whole ? part.text + after : part.text,
            whole: false,
          }));
        }
        return [{ text: first.text.split('%')[0] ?? '', whole: false }];
      }
      const joinedOn =
        joined[4] === undefined && first.whole && first.text !== '' && !first.text.endsWith('/');
      return [{ text: joinedOn ? `${first.text}/` : first.text, whole: false }];
    });
  }

  private formattedFirst(values: string, path: string, at: number, depth: number): Held[] | null {
    const given = values.trim();
    const [first] = given.startsWith('[')
      ? argumentsAt(`${given.slice(1, given.lastIndexOf(']'))})`, 0)
      : [given];
    return first === undefined ? null : this.heldPaths(first, path, at, depth);
  }

  private heldIn(name: string, path: string, at: number, depth: number): Held[] | null {
    const text = this.textOf(path);
    let declared: RegExpExecArray | undefined;
    for (const found of text.matchAll(FUNCTION_DECLARED)) {
      if (found.index > at) {
        break;
      }
      declared = found;
    }
    if (declared === undefined) {
      return null;
    }
    const indent = declared[1]?.length ?? 0;
    const after = new RegExp(`\\n[ \\t]{0,${String(indent)}}(?=\\S)`, 'g');
    after.lastIndex = at;
    const body = text.slice(declared.index, after.exec(text)?.index ?? text.length);
    const parameters = argumentsAt(text, declared.index + declared[0].length);
    const index = parameters.findIndex((parameter) => /^\w+/.exec(parameter)?.[0] === name);
    if (isShadowed(name, body, declared[0].length, index !== -1)) {
      return null;
    }
    if (index !== -1) {
      const fallback = /[=]\s*(.+)$/s.exec(parameters[index] ?? '')?.[1];
      const most = parameters.some((parameter) => parameter.startsWith('...'))
        ? Number.POSITIVE_INFINITY
        : parameters.length;
      const least = parameters.filter(
        (parameter) => !parameter.includes('=') && !parameter.startsWith('...'),
      ).length;
      return this.passedFor(declared[2] ?? '', index, { fallback, path, at: declared.index, least, most });
    }
    const locals = [...body.matchAll(new RegExp(`\\bvar[ \\t]+${name}\\b[^=\\n]*=[ \\t]*([^\\n]+)`, 'g'))];
    const setAgain = new RegExp(
      `(?<!\\bvar[ \\t]+)(?<![\\w.])${name}[ \\t]*(?:[-+*/%&|^]|<<|>>)?=(?!=)|\\bfor[ \\t]+${name}\\b`,
    );
    const local = locals[0];
    if (locals.length !== 1 || local === undefined || setAgain.test(body)) {
      return null;
    }
    return this.heldPaths((local[1] ?? '').trim(), path, declared.index + local.index, depth);
  }

  private passedFor(named: string, index: number, declared: Declared): Held[] | null {
    const key = `${declared.path}\n${named}\n${String(index)}`;
    if (this.passed.has(key)) {
      return this.passed.get(key) ?? null;
    }
    this.passed.set(key, null);
    const held = this.passedAnew(named, index, declared);
    this.passed.set(key, held);
    return held;
  }

  private passedAnew(named: string, index: number, declared: Declared): Held[] | null {
    const sceneNamed = new RegExp(`\\bmethod="${named}"|&"${named}"`);
    if (this.sceneTexts().some((text) => sceneNamed.test(text))) {
      return null;
    }
    const line = this.lineOf(declared.path);
    const byName = new RegExp(
      `&["']${named}["']|\\b(?:call|call_deferred|callv|has_method|rpc|rpc_id|Callable|create)[ \\t]*\\([^()]*?["']${named}["']`,
    );
    const used = new RegExp(`(?<![\\w$%])${named}\\b`, 'g');
    const held: Held[] = [];
    let calls = 0;
    for (const caller of this.scripts.sources.keys()) {
      const text = this.textOf(caller);
      if (!text.includes(named)) {
        continue;
      }
      if (byName.test(text)) {
        return null;
      }
      const passed = this.passedBy(caller, { used, line, index, declared });
      if (passed === null) {
        return null;
      }
      held.push(...passed.held);
      calls += passed.calls;
    }
    return calls === 0 ? null : held;
  }

  private passedBy(
    caller: string,
    find: { used: RegExp; line: ReadonlySet<string>; index: number; declared: Declared },
  ): { held: Held[]; calls: number } | null {
    const { used, line, index, declared } = find;
    const text = this.textOf(caller);
    const code = this.codeOf(caller);
    const held: Held[] = [];
    let calls = 0;
    for (const found of code.matchAll(used)) {
      if (
        DECLARING.test(code.slice(Math.max(0, found.index - 40), found.index)) ||
        !this.mayBeOnLine(receiverBefore(code, found.index), caller, line)
      ) {
        continue;
      }
      const opened = /^[ \t]*\(/.exec(code.slice(found.index + found[0].length));
      if (opened === null) {
        return null;
      }
      const given = argumentsAt(text, found.index + found[0].length + opened[0].length);
      if (given.length < declared.least || given.length > declared.most) {
        continue;
      }
      calls += 1;
      const passed = this.heldForArgument(given[index], caller, found.index, declared);
      if (passed === null) {
        return null;
      }
      held.push(...passed);
    }
    return { held, calls };
  }

  private heldForArgument(
    argument: string | undefined,
    caller: string,
    at: number,
    declared: Declared,
  ): Held[] | null {
    if (argument !== undefined) {
      return this.heldPaths(argument, caller, at, 0);
    }
    return declared.fallback === undefined
      ? null
      : this.heldPaths(declared.fallback.trim(), declared.path, declared.at, 0);
  }

  private mayBeOnLine(receiver: string | null, caller: string, line: ReadonlySet<string>): boolean {
    if (receiver === null || receiver === 'self' || receiver === 'super') {
      return line.has(caller);
    }
    return this.targetsOf(receiver, caller).some((target) => target === null || line.has(target));
  }

  private targetsOf(receiver: string, caller: string, at?: number): (string | null)[] {
    if (receiver === '') {
      return [null];
    }
    const named = this.scriptNamed(receiver, caller);
    if (named !== undefined) {
      return [named];
    }
    const text = this.declaringText(receiver, caller, at);
    const own = at === undefined ? undefined : this.parameterOf(this.codeOf(caller), at, receiver);
    const rests =
      own !== undefined
        ? [own]
        : [...text.matchAll(new RegExp(`\\b(?:var|for)[ \\t]+${receiver}\\b`, 'g'))].map((found) =>
            text.slice(found.index + found[0].length),
          );
    for (const found of own !== undefined ? [] : text.matchAll(/\bfunc\b[ \t]*\w*[ \t]*\(/g)) {
      for (const parameter of argumentsAt(text, found.index + found[0].length)) {
        if (/^\w+/.exec(parameter)?.[0] === receiver) {
          rests.push(parameter.slice(receiver.length));
        }
      }
    }
    if (rests.length === 0) {
      return this.memberTargets(caller, receiver);
    }
    return rests.flatMap((rest) => {
      const type =
        /^[ \t]*:[ \t]*([A-Za-z_]\w*)/.exec(rest)?.[1] ??
        /^[ \t]*:=[ \t]*([A-Za-z_]\w*)\.new\(/.exec(rest)?.[1];
      if (type === undefined) {
        return [null];
      }
      const script = this.scriptNamed(type, caller);
      return script !== undefined ? [script] : VALUE_TYPES.has(type) ? [] : [null];
    });
  }

  private declaringText(receiver: string, caller: string, at?: number): string {
    const text = this.textOf(caller);
    const before = text.slice(0, at);
    const head = [...before.matchAll(/^(?:static[ \t]+)?func\b/gm)].at(-1);
    const within = at === undefined || head === undefined ? '' : before.slice(head.index);
    return new RegExp(`\\b(?:var|for)[ \\t]+${receiver}\\b`).test(within) ? within : text;
  }

  private scriptNamed(name: string, caller: string): string | null | undefined {
    const global = this.scripts.classes.get(name);
    if (global !== undefined) {
      return global;
    }
    const autoload = this.autoloads().get(name);
    if (autoload !== undefined) {
      return autoload.endsWith('.gd') ? autoload : null;
    }
    const preloaded = new RegExp(
      `\\bconst[ \\t]+${name}\\b[^=\\n]*=[ \\t]*preload\\([ \\t]*["']([^"']+)["']`,
    ).exec(this.textOf(caller))?.[1];
    if (preloaded === undefined) {
      return undefined;
    }
    return preloaded.startsWith('res://')
      ? preloaded
      : `res://${posix.join(posix.dirname(caller.slice(6)), preloaded)}`;
  }

  private lineOf(path: string): ReadonlySet<string> {
    const known = this.lines.get(path);
    if (known !== undefined) {
      return known;
    }
    const line = new Set(this.basesOf(path));
    for (const script of this.scripts.sources.keys()) {
      if (this.basesOf(script).includes(path)) {
        line.add(script);
      }
    }
    this.lines.set(path, line);
    return line;
  }

  private basesOf(path: string): string[] {
    const chain = [path];
    for (
      let base = this.scripts.base(path);
      base !== null && 'path' in base;
      base = this.scripts.base(base.path)
    ) {
      if (chain.includes(base.path)) {
        break;
      }
      chain.push(base.path);
    }
    return chain;
  }

  private autoloads(): ReadonlyMap<string, string> {
    if (this.autoloadPaths === null) {
      const settings = bytesOf(join(this.scripts.projectPath, 'project.godot'))?.toString('utf8') ?? '';
      this.autoloadPaths = new Map(
        [...autoloadPaths(parseProjectGodot(settings), this.scripts.projectPath)].map(
          ([name, path]) => [name, `res://${path}`] as const,
        ),
      );
    }
    return this.autoloadPaths;
  }

  private sceneTexts(): readonly string[] {
    this.scenes ??= projectFiles(this.scripts.projectPath, ['.tscn', '.tres']).map(
      (file) => bytesOf(join(this.scripts.projectPath, file))?.toString('utf8') ?? '',
    );
    return this.scenes;
  }

  private codeOf(path: string): string {
    const known = this.codes.get(path);
    if (known !== undefined) {
      return known;
    }
    const source = this.scripts.sources.get(path) ?? '';
    let code = '';
    for (const region of regionsOf(source)) {
      const part = source.slice(region.start, region.end);
      code += region.kind === 'code' ? part : part.replace(/[^\n]/g, ' ');
    }
    this.codes.set(path, code);
    return code;
  }

  private textOf(path: string): string {
    const known = this.texts.get(path);
    if (known !== undefined) {
      return known;
    }
    const text = uncommented(this.scripts.sources.get(path) ?? '');
    this.texts.set(path, text);
    return text;
  }
}

interface Held {
  readonly text: string;
  readonly whole: boolean;
}

const GLOBALIZED = /^ProjectSettings\.globalize_path\(/;

const HELD_DEPTH = 16;

interface Declared {
  readonly fallback: string | undefined;
  readonly path: string;
  readonly at: number;
  readonly least: number;
  readonly most: number;
}

interface Unfollowed {
  readonly line: number;
  readonly argument: string;
}

interface WholeTreeRead extends Unfollowed {
  readonly path: string;
  readonly suites: number;
}

const DECLARING = /\bfunc[ \t]+$/;

const VALUE_TYPES = new Set([
  'bool',
  'int',
  'float',
  'String',
  'StringName',
  'NodePath',
  'Array',
  'Dictionary',
  'Callable',
  'Signal',
  'RID',
  'Color',
  'Vector2',
  'Vector2i',
  'Vector3',
  'Vector3i',
  'Vector4',
  'Vector4i',
  'Rect2',
  'Rect2i',
  'Transform2D',
  'Transform3D',
  'Basis',
  'Quaternion',
  'AABB',
  'Plane',
  'Projection',
  'PackedByteArray',
  'PackedInt32Array',
  'PackedInt64Array',
  'PackedFloat32Array',
  'PackedFloat64Array',
  'PackedStringArray',
  'PackedVector2Array',
  'PackedVector3Array',
  'PackedVector4Array',
  'PackedColorArray',
]);

function receiverBefore(code: string, at: number): string | null {
  let index = at - 1;
  while (code[index] === ' ' || code[index] === '\t') {
    index -= 1;
  }
  if (code[index] !== '.') {
    return null;
  }
  const end = index;
  index -= 1;
  while (index >= 0 && /\w/.test(code[index] ?? '')) {
    index -= 1;
  }
  const name = code.slice(index + 1, end);
  return /^[A-Za-z_]\w*$/.test(name) && code[index] !== '.' ? name : '';
}

const CALLED = '()';

function openingOf(code: string, closing: number): number {
  let depth = 0;
  for (let index = closing; index >= 0; index -= 1) {
    if (code[index] === ')') {
      depth += 1;
    } else if (code[index] === '(') {
      depth -= 1;
    }
    if (depth === 0) {
      return index;
    }
  }
  return -1;
}

function chainBefore(code: string, at: number): string[] | null {
  let index = at - 1;
  while (code[index] === ' ' || code[index] === '\t') {
    index -= 1;
  }
  const chain: string[] = [];
  while (code[index] === '.') {
    const called = code[index - 1] === ')';
    const end = called ? openingOf(code, index - 1) : index;
    index = end - 1;
    while (index >= 0 && /\w/.test(code[index] ?? '')) {
      index -= 1;
    }
    const name = code.slice(index + 1, Math.max(end, 0));
    if (!/^[A-Za-z_]\w*$/.test(name)) {
      return null;
    }
    chain.unshift(called ? `${name}${CALLED}` : name);
  }
  return chain.length > 0 ? chain : null;
}

const FUNCTION_DECLARED = /^([ \t]*)(?:static[ \t]+)?func[ \t]+(\w+)[ \t]*\(/gm;

function readUnder(held: readonly Held[] | null): string[] | null {
  if (held === null) {
    return null;
  }
  const read: string[] = [];
  for (const one of held) {
    if (one.text.startsWith('user://')) {
      continue;
    }
    const folder = one.text.slice(0, one.text.lastIndexOf('/') + 1);
    if (one.whole ? !one.text.startsWith('res://') : !folder.startsWith('res://') || folder === 'res://') {
      return null;
    }
    read.push(one.whole ? one.text : `${TREE}${folder}`);
  }
  return read;
}

function sharedStart(held: readonly Held[]): string {
  const [first, ...rest] = held.map((one) => one.text);
  let start = first ?? '';
  for (const text of rest) {
    while (!text.startsWith(start)) {
      start = start.slice(0, -1);
    }
  }
  return start;
}

function listed(inputs: ReadonlySet<string>): string[] {
  return inputs.has(EVERY_FILE)
    ? [EVERY_FILE]
    : [...inputs].filter((path) => !path.startsWith(CACHE_HELD)).toSorted();
}

function inputPath(path: string): string | null {
  if (path === EVERY_FILE || path === EVERY_NAME || path.startsWith(CACHE_HELD) || path.startsWith(TREE)) {
    return path;
  }
  if (path === EXTENSION_LIST) {
    return path;
  }
  if (!path.startsWith('res://') || path.startsWith('res://.godot/') || path === '') {
    return null;
  }
  const addon = ADDON.exec(path)?.[0];
  if (addon !== undefined && !isScript(path)) {
    return addon;
  }
  return path.replace(/\/+$/, '');
}

function argumentsAt(text: string, at: number): string[] {
  const found: string[] = [];
  let depth = 0;
  let start = at;
  for (let index = at; index < text.length; index += 1) {
    const character = text[index] ?? '';
    if (character === '"' || character === "'") {
      index = stringEnd(text, index);
    } else if (depthAfter(character, depth) !== depth) {
      depth = depthAfter(character, depth);
    } else if (endsArgument(character, depth)) {
      found.push(text.slice(start, index).trim());
      start = index + 1;
      if (character === ')') {
        break;
      }
    }
  }
  return found.length === 1 && found[0] === '' ? [] : found;
}

function endsArgument(character: string, depth: number): boolean {
  return character === ')' || (character === ',' && depth === 0);
}

function depthAfter(character: string, depth: number): number {
  if ('([{'.includes(character)) {
    return depth + 1;
  }
  return ')]}'.includes(character) && depth > 0 ? depth - 1 : depth;
}

function stringEnd(text: string, open: number): number {
  const quote = text[open];
  for (let index = open + 1; index < text.length; index += 1) {
    if (text[index] === '\\') {
      index += 1;
    } else if (text[index] === quote) {
      return index;
    }
  }
  return text.length;
}

function isShadowed(name: string, body: string, head: number, isParameter: boolean): boolean {
  const lambdas = [...body.slice(head).matchAll(/\bfunc\b[ \t]*\w*[ \t]*\(/g)];
  return (
    lambdas.some((lambda) =>
      argumentsAt(body, head + lambda.index + lambda[0].length).some(
        (parameter) => /^\w+/.exec(parameter)?.[0] === name,
      ),
    ) || [...body.matchAll(new RegExp(`\\bvar[ \\t]+${name}\\b`, 'g'))].length > (isParameter ? 0 : 1)
  );
}

function resolvedFrom(path: string, named: string): string {
  return named.startsWith('res://') ? named : `res://${posix.join(posix.dirname(path.slice(6)), named)}`;
}

function lineAt(text: string, at: number): number {
  let line = 1;
  for (let index = text.indexOf('\n'); index !== -1 && index < at; index = text.indexOf('\n', index + 1)) {
    line += 1;
  }
  return line;
}

function uncommented(source: string): string {
  let text = '';
  for (const region of regionsOf(source)) {
    const part = source.slice(region.start, region.end);
    text += region.kind === 'comment' || region.kind === 'doc' ? part.replace(/[^\n]/g, ' ') : part;
  }
  return text;
}

function constantsDeclared(text: string): [string, string][] {
  return [...text.matchAll(/^\s*const\s+([A-Za-z_]\w*)\s*(?::\s*\w+\s*)?:?=\s*(.+?)\s*$/gm)].map((found) => [
    found[1] ?? '',
    found[2] ?? '',
  ]);
}

function joinedString(expression: string, named: (name: string) => string | undefined): string | undefined {
  const part = /\s*(?:"([^"]*)"|'([^']*)'|([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?))\s*(\+|$)/y;
  let value = '';
  for (let found = part.exec(expression); found !== null; found = part.exec(expression)) {
    const piece = found[1] ?? found[2] ?? named(found[3] ?? '');
    if (piece === undefined) {
      return undefined;
    }
    value += piece;
    if (found[4] === '') {
      return value;
    }
  }
  return undefined;
}

export function walkSeen(
  root: string,
  digests: FileDigests,
  seen: (under: string, digest: string, modified: number) => void,
  unread?: (under: string) => boolean,
): void {
  namesSeen(root, (under, file, folder) => {
    if (folder) {
      return;
    }
    if (unread?.(under) === true) {
      seen(under, UNREAD.digest, UNREAD.modified);
      return;
    }
    let content: Digested | null;
    try {
      content = digestedNow(file, digests);
    } catch (error) {
      content = unopened(error);
    }
    if (content !== null) {
      seen(under, content.digest, content.modified);
    }
  });
}

interface Digested {
  readonly digest: string;
  readonly modified: number;
}

const UNREAD: Digested = { digest: '', modified: 0 };
const NOTHING = Buffer.alloc(0);

function unopened(error: unknown): Digested {
  if (!cannotOpen(error)) {
    throw error;
  }
  return { digest: UNOPENED, modified: Date.now() };
}

function digestedNow(
  file: string,
  digests: FileDigests,
  stat: Stats | undefined = digests.statOf(file),
): Digested | null {
  if (stat === undefined) {
    return null;
  }
  const known = digests.known(file, stat);
  if (known !== null) {
    return { digest: known, modified: stat.mtimeMs };
  }
  const content = contentOf(file);
  if (content === null) {
    return null;
  }
  const digest = digestOf(content.bytes);
  digests.keep(file, stat, digest);
  return { digest, modified: content.modified };
}

function namesSeen(root: string, seen: (under: string, file: string, folder: boolean) => void): void {
  const real = realPathOf(root) ?? root;
  walkNames(root, '', real, new Set([real]), seen);
}

function realFolder(entry: Dirent, file: string, realParent: string): string | null {
  return entry.isSymbolicLink() ? realPathOf(file) : join(realParent, entry.name);
}

function walkedInto(folder: string): boolean {
  return !existsSync(join(folder, '.gdignore')) && !isGodotProject(folder);
}

function walkNames(
  directory: string,
  under: string,
  realHere: string,
  above: ReadonlySet<string>,
  seen: (under: string, file: string, folder: boolean) => void,
): void {
  const entries = entriesOf(directory).toSorted((a, b) => codeUnitOrder(a.name, b.name));
  const names = entries.map((entry) => entry.name);
  for (const entry of entries) {
    const file = join(directory, entry.name);
    const kind = entryKindOf(entry, file, names);
    if (kind === 'file') {
      seen(`${under}${entry.name}`, file, false);
    } else if (kind === 'folder') {
      const real = realFolder(entry, file, realHere);
      if (!entry.name.startsWith('.') && real !== null && !above.has(real)) {
        seen(`${under}${entry.name}/`, file, true);
        if (walkedInto(file)) {
          walkNames(file, `${under}${entry.name}/`, real, new Set([...above, real]), seen);
        }
      }
    }
  }
}

async function digestWaitedOn(file: string, digests: FileDigests): Promise<Digested | null> {
  try {
    const stat = statOf(file);
    if (stat === undefined) {
      return null;
    }
    const known = digests.known(file, stat);
    if (known !== null) {
      return { digest: known, modified: stat.mtimeMs };
    }
    const content = await contentWaitedOn(file);
    if (content === null) {
      return null;
    }
    const digest = digestOf(content.bytes);
    digests.keep(file, stat, digest);
    return { digest, modified: content.modified };
  } catch (error) {
    return unopened(error);
  }
}

function codeUnitOrder(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

function realPathOf(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function entryKindOf(
  entry: ReturnType<typeof entriesOf>[number],
  file: string,
  names: readonly string[],
): 'file' | 'folder' | null {
  const linked = entry.isSymbolicLink() ? statOf(file) : undefined;
  if (linked?.isDirectory() ?? entry.isDirectory()) {
    return 'folder';
  }
  return (linked?.isFile() ?? entry.isFile()) && !isLibraryCopy(entry.name, names) ? 'file' : null;
}

function extensionsOf(projectPath: string): string[] {
  return (bytesOf(join(projectPath, '.godot', 'extension_list.cfg'))?.toString('utf8') ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('res://'));
}
