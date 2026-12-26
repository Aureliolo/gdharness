import type { ProjectScripts } from './project-scripts.js';
import {
  addedTo,
  argumentsAt,
  bodyAround,
  CONSTANT_ARGUMENT,
  calledIn,
  FUNCTION_DECLARED,
  insideLoop,
  isShadowed,
  loopsOver,
  receiverBefore,
  STRING_ARGUMENT,
  setAgain,
} from './suite-gd-text.js';
import type { ScriptNames } from './suite-script-names.js';

const JOINED_ARGUMENT =
  /^(?:"([^"]*)"|'([^']*)'|([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?))\s*(?:([+%])|\.path_join\()/;

export interface Held {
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
  readonly name: string;
}

function formattedWith(first: Held, values: Held[] | null): Held[] {
  if (!(first.whole && first.text.startsWith('%s')) || values === null) {
    return [{ text: first.text.split('%')[0] ?? '', whole: false }];
  }
  const after = first.text.slice(2).split('%')[0] ?? '';
  return values.map((part) => ({ text: part.whole ? part.text + after : part.text, whole: false }));
}

function jointOfItself(
  text: string,
  at: number,
  argument: string,
  caller: string,
  declared: Declared,
): string | null {
  if (caller !== declared.path) {
    return null;
  }
  const head = [...text.slice(0, at).matchAll(FUNCTION_DECLARED)].at(-1);
  const joined = JOINED_ARGUMENT.exec(argument);
  if (head?.index !== declared.at || joined === null || /\.\.|get_base_dir/.test(argument)) {
    return null;
  }
  const { name } = declared;
  const body = bodyAround(text, head, at);
  if (setAgain(name, body) || loopsOver(name, body).length > 0) {
    return null;
  }
  if (joined[4] !== '%') {
    return joined[3] !== name ? null : joined[4] === '+' ? '' : '/';
  }
  const pattern = joined[1] ?? joined[2] ?? '';
  const [first] = formatValues(argument.slice(joined[0].length));
  return pattern.startsWith('%s') && first === name ? (pattern.slice(2).split('%')[0] ?? '') : null;
}

function deeperIn(held: Held, joint: string): Held {
  const doubled = held.text.endsWith('/') && joint.startsWith('/');
  return held.whole ? { text: held.text + (doubled ? joint.slice(1) : joint), whole: false } : held;
}

function formatValues(values: string): string[] {
  const given = values.trim();
  return given.startsWith('[') ? argumentsAt(`${given.slice(1, given.lastIndexOf(']'))})`, 0) : [given];
}

const DECLARING = /\bfunc[ \t]+$/;

export function sharedStart(held: readonly Held[]): string {
  const [first, ...rest] = held.map((one) => one.text);
  let start = first ?? '';
  for (const text of rest) {
    while (!text.startsWith(start)) {
      start = start.slice(0, -1);
    }
  }
  return start;
}

export class HeldPaths {
  private readonly passed = new Map<string, Held[] | null>();
  private readonly scripts: ProjectScripts;
  private readonly names: ScriptNames;

  constructor(scripts: ProjectScripts, names: ScriptNames) {
    this.scripts = scripts;
    this.names = names;
  }

  heldPaths(argument: string, path: string, at: number, depth: number): Held[] | null {
    const literal = STRING_ARGUMENT.exec(argument);
    const constant = literal === null ? this.names.constantNamed(argument, path) : (literal[1] ?? literal[2]);
    if (constant !== undefined) {
      return [{ text: constant, whole: true }];
    }
    if (CONSTANT_ARGUMENT.test(argument)) {
      return depth < HELD_DEPTH ? this.heldIn(argument, path, at, depth + 1) : null;
    }
    const called = calledIn(argument);
    if (called !== null) {
      return depth < HELD_DEPTH ? this.returnedBy(called, path, depth + 1) : null;
    }
    if (argument === 'get_script().resource_path') {
      return this.isExtended(path) ? null : [{ text: path, whole: true }];
    }
    const globalized = GLOBALIZED.exec(argument);
    return globalized === null
      ? this.heldByJoin(argument, path, at, depth)
      : this.heldByGlobalizing(argument, globalized[0], { path, at, depth });
  }

  private heldByGlobalizing(
    argument: string,
    opened: string,
    { path, at, depth }: { path: string; at: number; depth: number },
  ): Held[] | null {
    const [inner] = argumentsAt(argument, opened.length);
    return inner !== undefined && argument === `${opened}${inner})`
      ? this.heldPaths(inner, path, at, depth)
      : null;
  }

  private heldByJoin(argument: string, path: string, at: number, depth: number): Held[] | null {
    const joined = JOINED_ARGUMENT.exec(argument);
    if (joined === null || /\selse\s/.test(argument)) {
      return null;
    }
    const firsts =
      joined[3] === undefined
        ? [{ text: joined[1] ?? joined[2] ?? '', whole: true }]
        : this.heldPaths(joined[3], path, at, depth);
    if (firsts === null) {
      return null;
    }
    if (joined[4] === '%') {
      const values = this.formattedFirst(argument.slice(joined[0].length), path, at, depth);
      return firsts.flatMap((first) => formattedWith(first, values));
    }
    return firsts.map((first) => {
      const joinedOn =
        joined[4] === undefined && first.whole && first.text !== '' && !first.text.endsWith('/');
      return { text: joinedOn ? `${first.text}/` : first.text, whole: false };
    });
  }

  private formattedFirst(values: string, path: string, at: number, depth: number): Held[] | null {
    const [first] = formatValues(values);
    return first === undefined ? null : this.heldPaths(first, path, at, depth);
  }

  private heldIn(name: string, path: string, at: number, depth: number): Held[] | null {
    const text = this.names.textOf(path);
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
    const body = bodyAround(text, declared, at);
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
      return this.passedFor(declared[2] ?? '', index, {
        fallback,
        path,
        at: declared.index,
        least,
        most,
        name,
      });
    }
    const locals = [...body.matchAll(new RegExp(`\\bvar[ \\t]+${name}\\b[^=\\n]*=[ \\t]*([^\\n]+)`, 'g'))];
    const local = locals[0];
    if (local === undefined && !setAgain(name, body)) {
      return this.listedUnder(name, path, { body, start: declared.index, at, depth });
    }
    if (
      locals.length !== 1 ||
      local === undefined ||
      setAgain(name, body) ||
      loopsOver(name, body).length > 0
    ) {
      return null;
    }
    return this.heldPaths((local[1] ?? '').trim(), path, declared.index + local.index, depth);
  }

  private isExtended(path: string): boolean {
    return this.names.lineOf(path).size > this.names.basesOf(path).length;
  }

  private onlyFunction(called: string, path: string): RegExpExecArray | null {
    const [found, ...others] = [path, ...this.names.lineOf(path)]
      .filter((script, index) => index === 0 || script !== path)
      .flatMap((script) => [...this.names.textOf(script).matchAll(FUNCTION_DECLARED)])
      .filter((each) => each[2] === called);
    return found === undefined ||
      others.length > 0 ||
      !this.names.textOf(path).startsWith(found[0], found.index)
      ? null
      : found;
  }

  private returnedBy(called: string, path: string, depth: number): Held[] | null {
    const maker = this.onlyFunction(called, path);
    if (maker === null) {
      return null;
    }
    const made = bodyAround(this.names.textOf(path), maker, maker.index + maker[0].length);
    const returns = [...made.matchAll(/\breturn\b[ \t]*([^\n]*)/g)];
    if (returns.length === 0 || made.slice(maker[0].length).includes(`${called}(`)) {
      return null;
    }
    const held = returns.map((each) =>
      this.heldPaths((each[1] ?? '').trim(), path, maker.index + each.index, depth),
    );
    return held.every((one) => one !== null) ? held.flat() : null;
  }

  private listedUnder(
    name: string,
    path: string,
    { body, start, at, depth }: { body: string; start: number; at: number; depth: number },
  ): Held[] | null {
    const [loop, ...others] = loopsOver(name, body);
    if (loop === undefined || others.length > 0 || !insideLoop(loop, body, at - start)) {
      return null;
    }
    const called = calledIn(loop[2] ?? '');
    const maker = called === null ? null : this.onlyFunction(called, path);
    if (called === null || maker === null) {
      return null;
    }
    const made = bodyAround(this.names.textOf(path), maker, maker.index + maker[0].length);
    const added = addedTo(made, called);
    if (added === null || added.length === 0) {
      return null;
    }
    const held = added.map((one) => this.heldPaths(one.argument, path, maker.index + one.at, depth));
    return held.every((one) => one !== null) ? held.flat() : null;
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
    if (this.names.sceneTexts().some((text) => sceneNamed.test(text))) {
      return null;
    }
    const line = this.names.lineOf(declared.path);
    const byName = new RegExp(
      `&["']${named}["']|\\b(?:call|call_deferred|callv|has_method|rpc|rpc_id|Callable|create)[ \\t]*\\([^()]*?["']${named}["']`,
    );
    const used = new RegExp(`(?<![\\w$%])${named}\\b`, 'g');
    const held: Held[] = [];
    const deeper: string[] = [];
    let calls = 0;
    for (const caller of this.scripts.sources.keys()) {
      const text = this.names.textOf(caller);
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
      deeper.push(...passed.deeper);
      calls += passed.calls;
    }
    return calls === 0
      ? null
      : [...held, ...held.flatMap((one) => deeper.map((joint) => deeperIn(one, joint)))];
  }

  private passedBy(
    caller: string,
    find: { used: RegExp; line: ReadonlySet<string>; index: number; declared: Declared },
  ): { held: Held[]; deeper: string[]; calls: number } | null {
    const { used, line, index, declared } = find;
    const text = this.names.textOf(caller);
    const code = this.names.codeOf(caller);
    const held: Held[] = [];
    const deeper: string[] = [];
    let calls = 0;
    for (const found of code.matchAll(used)) {
      if (
        DECLARING.test(code.slice(Math.max(0, found.index - 40), found.index)) ||
        !this.mayBeOnLine(receiverBefore(code, found.index), caller, line, found.index)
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
      const joint = jointOfItself(text, found.index, given[index] ?? '', caller, declared);
      if (joint !== null) {
        deeper.push(joint);
        continue;
      }
      calls += 1;
      const passed = this.heldForArgument(given[index], caller, found.index, declared);
      if (passed === null) {
        return null;
      }
      held.push(...passed);
    }
    return { held, deeper, calls };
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

  private mayBeOnLine(
    receiver: string | null,
    caller: string,
    line: ReadonlySet<string>,
    at: number,
  ): boolean {
    if (receiver === null || receiver === 'self' || receiver === 'super') {
      return line.has(caller);
    }
    return this.names.targetsOf(receiver, caller, at).some((target) => target === null || line.has(target));
  }
}
