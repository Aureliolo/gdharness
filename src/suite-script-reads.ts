import { classesNamedIn } from './class-declarations.js';
import type { ProjectScripts } from './project-scripts.js';
import { argumentsAt, CALLED, chainBefore, lineAt, resolvedFrom, STRING_ARGUMENT } from './suite-gd-text.js';
import { type Held, HeldPaths, sharedStart } from './suite-held-paths.js';
import { CACHE_HELD, EVERY_NAME, TREE } from './suite-input-names.js';
import type { ScriptNames } from './suite-script-names.js';

const PRELOAD = /\bpreload\(/g;

const FILE_READ =
  /(?:\b(?:FileAccess\.(?:open\w*|get_file_as_string|get_file_as_bytes|file_exists|get_md5|get_sha256|get_modified_time|get_size)|DirAccess\.(?:open|get_files_at|get_directories_at|dir_exists_absolute)|ResourceLoader\.(?:list_directory|exists)|Image\.load_from_file)|(?<!\bResourceLoader)\.(?:load|load_from_file|change_dir|open|load_dynamic_font|append_from_file))\(/g;

const NAMES_READ =
  /^(?:FileAccess\.file_exists|DirAccess\.(?:open|get_files_at|get_directories_at|dir_exists_absolute)|ResourceLoader\.(?:list_directory|exists)|\.change_dir)\($/;

const RESOURCE_LOAD = /(?:\bResourceLoader\.load(?:_threaded_request)?|(?<![\w.])(?<!\bfunc\s+)load)\(/g;

const WRITE_ONLY = /^FileAccess\.WRITE$/;

export interface Unfollowed {
  readonly line: number;
  readonly argument: string;
}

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

export class ScriptReads {
  readonly unfollowed = new Map<string, Unfollowed>();
  readonly folderReads = new Map<string, string>();
  private readonly scripts: ProjectScripts;
  private readonly names: ScriptNames;
  private readonly held: HeldPaths;

  constructor(scripts: ProjectScripts, names: ScriptNames) {
    this.scripts = scripts;
    this.names = names;
    this.held = new HeldPaths(scripts, names);
  }

  scriptReaches(asked: string): { follows: string[]; also: string[] } | null {
    const path = this.names.spelledAsRead(asked);
    const text = this.names.textOf(path);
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
      const named =
        literal !== null ? (literal[1] ?? literal[2]) : this.names.constantExpression(argument, path);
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
      const read = readUnder(this.held.heldPaths(first, path, found.index, 0));
      if (read !== null) {
        also.push(...read);
        this.keepFolderReads(read, `${path}:${String(lineAt(text, found.index))}`);
      } else if (NAMES_READ.test(found[0])) {
        also.push(EVERY_NAME);
      } else {
        this.unfollowed.set(path, { line: lineAt(text, found.index), argument: first });
        return null;
      }
    }
    return also;
  }

  private keepFolderReads(read: readonly string[], line: string): void {
    for (const folder of read) {
      if (folder.startsWith(TREE) && !this.folderReads.has(folder)) {
        this.folderReads.set(folder, line);
      }
    }
  }

  private callsOwnMethod(path: string, at: number, method: string): boolean {
    const chain = chainBefore(this.names.codeOf(path), at + 1);
    const [receiver, ...members] = chain ?? [];
    if (receiver === undefined) {
      return false;
    }
    if (members.length === 0 && this.ownInnerDeclares(path, at, receiver, method)) {
      return true;
    }
    let targets = receiver.endsWith(CALLED)
      ? this.names.memberTargets(path, receiver)
      : this.names.targetsOf(receiver, path, at);
    for (const member of members) {
      targets = targets.flatMap((target) =>
        target === null ? [null] : this.names.memberTargets(target, member),
      );
    }
    const declaring = new RegExp(`^[ \\t]*(?:static[ \\t]+)?func[ \\t]+${method}[ \\t]*\\(`, 'm');
    return (
      targets.length > 0 &&
      targets.every(
        (target) =>
          target !== null &&
          this.names.basesOf(target).some((script) => declaring.test(this.names.codeOf(script))),
      )
    );
  }

  private ownInnerDeclares(path: string, at: number, receiver: string, method: string): boolean {
    const given = this.names.parameterOf(this.names.codeOf(path), at, receiver) ?? '';
    const type = /^[ \t]*:[ \t]*([A-Za-z_]\w*)/.exec(given)?.[1];
    const inner = this.scripts.script(path)?.body.inner.find((body) => body.name === type);
    return inner?.declarations.some((one) => one.kind === 'func' && one.name === method) ?? false;
  }

  private loadsIn(text: string, path: string): { follows: string[]; also: string[] } {
    const follows: string[] = [];
    const also: string[] = [];
    for (const found of text.matchAll(RESOURCE_LOAD)) {
      const [first = ''] = argumentsAt(text, found.index + found[0].length);
      const literal = STRING_ARGUMENT.exec(first);
      const named = literal !== null ? (literal[1] ?? literal[2]) : this.names.constantNamed(first, path);
      if (named === undefined || named.startsWith('uid://')) {
        const start = sharedStart(this.held.heldPaths(first, path, found.index, 0) ?? []);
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
}
