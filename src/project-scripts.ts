import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { declaredClassOf, eachScript } from './class-declarations.js';
import { Refusal } from './errors.js';
import { codeOf } from './gdscript-regions.js';
import { type ClassBody, shapeOf } from './gdscript-shape.js';
import { isRecord } from './records.js';
import { parseProjectGodot } from './resources.js';

export type TestRunner = 'gdunit4' | 'gut';

const SUITE_BASES: Readonly<Record<TestRunner, string>> = { gdunit4: 'GdUnitTestSuite', gut: 'GutTest' };
const GUT_SUITE_SCRIPT = 'res://addons/gut/test.gd';
const GUT_INNER_PREFIX = 'Test';
const GUT_CONFIG = '.gutconfig.json';
const CASE_PREFIX = 'test_';
const NEEDS_WINDOW = 'GDHARNESS_NEEDS_WINDOW';
const TOGETHER = 'GDHARNESS_TOGETHER';
const ACCESSIBILITY = 'GDHARNESS_ACCESSIBILITY';

function constantIn(code: string, name: string): string | undefined {
  return new RegExp(`^const\\s+${name}\\b[^=\\n]*=([^\\n]*)$`, 'm').exec(code)?.[1]?.trim();
}

export const TEST_DIRECTORIES = ['tests', 'test'];

const SCENE_RUNNER = /\bscene_runner\s*\(/;

export const NOT_SEARCHED_SETTING = 'gdharness/tests/not_searched';
export const GUESS_WINDOW_SETTING = 'gdharness/tests/scene_runner_needs_window';

function within(path: string, folder: string): boolean {
  const [one, other] = [path, folder].map(foldCase);
  return one === other || (one ?? '').startsWith(`${other ?? ''}/`);
}

function foldCase(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

export interface DeclaredSuite {
  readonly path: string;
  readonly cases: readonly string[];
  readonly windowed: boolean;
  readonly headless: boolean;
  readonly together: boolean;
  readonly accessible: boolean;
  readonly keptRows?: Readonly<Record<string, readonly number[]>>;
  readonly classes?: readonly SuiteClass[];
}

interface SuiteClass {
  readonly name: string;
  readonly cases: readonly string[];
}

function gutFileNames(projectPath: string): { prefix: string; suffix: string } {
  let config: unknown = null;
  try {
    config = JSON.parse(readFileSync(join(projectPath, GUT_CONFIG), 'utf8'));
  } catch {
    // GUT's defaults stand.
  }
  const said = (key: string, otherwise: string): string => {
    const value = isRecord(config) ? config[key] : undefined;
    return typeof value === 'string' ? value : otherwise;
  };
  return { prefix: said('prefix', 'test_'), suffix: said('suffix', '.gd') };
}

interface ReadScript {
  readonly source: string;
  readonly extendsAs: string | null;
  readonly funcs: readonly string[];
  readonly code: string;
  readonly body: ClassBody;
}

interface Link {
  readonly path: string;
  readonly via: readonly string[];
}

type Base = (Link & { name?: never }) | { name: string };

interface SuiteConstants {
  said: boolean | undefined;
  together: boolean | undefined;
  accessible: boolean | undefined;
  guessed: boolean;
}

function caseFunctionsIn(body: ClassBody): string[] {
  return body.declarations
    .filter((one) => one.kind === 'func')
    .map((one) => one.name)
    .filter((func) => func.startsWith(CASE_PREFIX));
}

function suiteDeclared(
  path: string,
  cases: ReadonlySet<string>,
  declared: SuiteConstants,
): DeclaredSuite | null {
  const { said, together, accessible, guessed } = declared;
  if (cases.size === 0) {
    return null;
  }
  if (accessible === true && said === false) {
    throw new Refusal(
      `${path} declares ${ACCESSIBILITY} true and ${NEEDS_WINDOW} false. Godot builds the accessibility tree only with a window. Remove ${NEEDS_WINDOW}, since ${ACCESSIBILITY} already gives the suite one.`,
    );
  }
  return {
    path,
    cases: [...cases].toSorted(),
    windowed: accessible === true || (said ?? guessed),
    headless: said === false,
    together: together === true,
    accessible: accessible === true,
  };
}

export class ProjectScripts {
  readonly sources = new Map<string, string>();
  readonly classes = new Map<string, string>();
  private readonly read = new Map<string, ReadScript>();
  readonly projectPath: string;
  readonly notSearched: readonly string[];
  private readonly guessWindow: boolean;

  readonly runner: TestRunner;

  constructor(projectPath: string, runner: TestRunner = 'gdunit4') {
    this.runner = runner;
    this.projectPath = projectPath;
    let settings: Record<string, unknown> = {};
    try {
      settings =
        parseProjectGodot(readFileSync(join(projectPath, 'project.godot'), 'utf8'))['gdharness'] ?? {};
    } catch {
      // No settings to read.
    }
    const [section, key] = [NOT_SEARCHED_SETTING, GUESS_WINDOW_SETTING].map((setting) =>
      setting.slice('gdharness/'.length),
    );
    const listed = settings[section ?? ''];
    this.notSearched =
      typeof listed === 'string'
        ? [...listed.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((found) =>
            (found[1] ?? '').replace(/\/+$/, '').replace(/^(?!res:\/\/)/, 'res://'),
          )
        : [];
    this.guessWindow = settings[key ?? ''] !== false;
    eachScript(projectPath, (script, source) => {
      this.sources.set(script, source);
      const declared = declaredClassOf(source);
      if (declared !== null) {
        this.classes.set(declared, script);
      }
    });
  }

  script(path: string): ReadScript | undefined {
    const known = this.read.get(path);
    if (known !== undefined) {
      return known;
    }
    const source = this.sources.get(path);
    if (source === undefined) {
      return undefined;
    }
    const shape = shapeOf(source);
    const read: ReadScript = {
      source,
      extendsAs: shape.body.extendsAs,
      funcs: shape.body.declarations.filter((d) => d.kind === 'func').map((d) => d.name),
      code: codeOf(source),
      body: shape.body,
    };
    this.read.set(path, read);
    return read;
  }

  spelled(path: string): string {
    if (this.sources.has(path) || process.platform !== 'win32') {
      return path;
    }
    const folded = foldCase(path);
    return [...this.sources.keys()].find((key) => foldCase(key) === folded) ?? path;
  }

  holds(folder: string, path: string): boolean {
    return path !== folder && within(path, folder);
  }

  base(path: string): { readonly path: string } | { readonly name: string } | null {
    const extendsAs = this.script(path)?.extendsAs ?? null;
    if (extendsAs === null) {
      return null;
    }
    const quote = extendsAs[0];
    if (quote === '"' || quote === "'") {
      const target = extendsAs.slice(1, -1);
      return {
        path: target.startsWith('res://')
          ? target
          : `res://${posix.join(posix.dirname(path.slice(6)), target)}`,
      };
    }
    const name = extendsAs.split('.')[0] ?? extendsAs;
    const declaring = this.classes.get(name);
    return declaring === undefined ? { name } : { path: declaring };
  }

  private declared(suite: string, at: string, code: string, name: string): boolean | undefined {
    const value = constantIn(code, name);
    if (value === undefined || value === 'true' || value === 'false') {
      return value === undefined ? undefined : value === 'true';
    }
    const where = at === suite ? suite : `${at}, which ${suite} extends,`;
    const named = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/.exec(value);
    if (named === null) {
      throw new Refusal(
        `${where} declares ${name} as ${value}, which gdharness cannot read before the run. Declare it as true or false, or as <ClassName>.<CONSTANT> naming a constant declared true or false.`,
      );
    }
    const [, className = '', constant = ''] = named;
    const declaring = this.classes.get(className);
    if (declaring === undefined) {
      throw new Refusal(
        `${where} declares ${name} as ${value}, and no script in the project declares class_name ${className}.`,
      );
    }
    const held = constantIn(this.script(declaring)?.code ?? '', constant);
    if (held !== 'true' && held !== 'false') {
      throw new Refusal(
        `${where} declares ${name} as ${value}, and ${declaring} declares no ${constant} as true or false${held === undefined ? '' : `, but as ${held}`}.`,
      );
    }
    return held === 'true';
  }

  suite(path: string): DeclaredSuite | null {
    const declared: SuiteConstants = {
      said: undefined,
      together: undefined,
      accessible: undefined,
      guessed: false,
    };
    const own = this.casesAlong(path, { path, via: [] }, declared);
    if (own === null) {
      return null;
    }
    if (this.runner === 'gdunit4') {
      return suiteDeclared(path, own, declared);
    }
    const inner = (this.script(path)?.body.inner ?? []).flatMap(({ name }) => {
      if (name?.startsWith(GUT_INNER_PREFIX) !== true) {
        return [];
      }
      const cases = this.casesAlong(path, { path, via: [name] }, declared);
      return cases === null ? [] : [{ name, cases: [...cases].toSorted() }];
    });
    const classes = [{ name: '', cases: [...own].toSorted() }, ...inner].filter(
      (one) => one.cases.length > 0,
    );
    const suite = suiteDeclared(path, new Set(classes.flatMap((one) => one.cases)), declared);
    return suite === null ? null : { ...suite, classes };
  }

  private casesAlong(suite: string, start: Link, declared: SuiteConstants): Set<string> | null {
    const cases = new Set<string>();
    const seen = new Set<string>();
    let at = start;
    while (!seen.has(`${at.path}.${at.via.join('.')}`)) {
      seen.add(`${at.path}.${at.via.join('.')}`);
      const read = this.script(at.path);
      const body = read === undefined ? undefined : this.bodyOf(read.body, at.via);
      if (read === undefined || body === undefined) {
        return null;
      }
      for (const func of caseFunctionsIn(body)) {
        cases.add(func);
      }
      this.readConstants(suite, at.path, read.code, declared);
      const base = this.baseOf(at.path, body.extendsAs);
      if (base === null) {
        return null;
      }
      if (this.isSuiteBase(base)) {
        return cases;
      }
      if ('name' in base) {
        return null;
      }
      at = base;
    }
    return null;
  }

  private readConstants(suite: string, at: string, code: string, into: SuiteConstants): void {
    into.said ??= this.declared(suite, at, code, NEEDS_WINDOW);
    into.together ??= this.declared(suite, at, code, TOGETHER);
    into.accessible ??= this.declared(suite, at, code, ACCESSIBILITY);
    into.guessed ||= this.guessWindow && SCENE_RUNNER.test(code);
  }

  private isSuiteBase(base: Base): boolean {
    const name = SUITE_BASES[this.runner];
    if ('name' in base) {
      return base.name === name;
    }
    const script = this.runner === 'gut' ? GUT_SUITE_SCRIPT : undefined;
    return base.via.length === 0 && (base.path === this.classes.get(name) || base.path === script);
  }

  private bodyOf(body: ClassBody, via: readonly string[]): ClassBody | undefined {
    let found: ClassBody | undefined = body;
    for (const name of via) {
      found = found?.inner.find((one) => one.name === name);
    }
    return found;
  }

  baseOf(script: string, extendsAs: string | null): Base | null {
    if (extendsAs === null) {
      return null;
    }
    const quote = extendsAs[0];
    if (quote === '"' || quote === "'") {
      const target = extendsAs.slice(1, -1);
      return {
        path: target.startsWith('res://')
          ? target
          : `res://${posix.join(posix.dirname(script.slice(6)), target)}`,
        via: [],
      };
    }
    const [name = extendsAs, ...via] = extendsAs.split('.');
    const declaring = this.classes.get(name);
    return declaring === undefined ? { name: extendsAs } : { path: declaring, via };
  }

  // Only what --script runs: a script whose own chain ends at another class. One not read is left to
  // the engine to judge.
  nativeBaseNoMainLoop(path: string): string | null {
    const seen = new Set<string>();
    let at = this.spelled(path);
    while (this.script(at) !== undefined && !seen.has(at)) {
      seen.add(at);
      const base = this.base(at) ?? { name: 'RefCounted' };
      if ('name' in base) {
        return base.name === 'SceneTree' || base.name === 'MainLoop' ? null : base.name;
      }
      at = this.spelled(base.path);
    }
    return null;
  }

  suitesUnder(roots: readonly string[]): DeclaredSuite[] {
    const names = this.runner === 'gut' ? gutFileNames(this.projectPath) : null;
    return this.searched(roots)
      .filter((path) => {
        const file = path.slice(path.lastIndexOf('/') + 1);
        return names === null || (file.startsWith(names.prefix) && file.endsWith(names.suffix));
      })
      .flatMap((path) => this.suite(path) ?? []);
  }

  uncollectedUnder(roots: readonly string[]): { readonly path: string; readonly cases: readonly string[] }[] {
    if (this.runner === 'gut') {
      return [];
    }
    const named = roots
      .filter((root) => root.endsWith('.gd'))
      .map((root) => this.spelled(root))
      .filter((root) => this.sources.has(root));
    return [...new Set([...named, ...this.searched(roots)])].flatMap((path) => {
      const cases = this.script(path)?.funcs.filter((name) => name.startsWith(CASE_PREFIX)) ?? [];
      return cases.length === 0 || this.suite(path) !== null ? [] : [{ path, cases: [...cases].toSorted() }];
    });
  }

  private searched(roots: readonly string[]): string[] {
    const trimmed = roots.map((root) => root.replace(/\/+$/, ''));
    return [...this.sources.keys()]
      .filter((path) =>
        trimmed.some(
          (root) =>
            this.holds(root, path) &&
            !this.notSearched.some((folder) => within(path, folder) && !within(root, folder)),
        ),
      )
      .toSorted();
  }

  searchedAsTold(paths: readonly string[]): string[] {
    return [
      ...new Set(
        paths.flatMap((path) => {
          const root = path.replace(/\/+$/, '');
          return path.endsWith('.gd') || !this.notSearched.some((folder) => this.holds(root, folder))
            ? [path]
            : this.suitesUnder([root]).map((suite) => suite.path);
        }),
      ),
    ];
  }
}

export function windowNeedsOf(
  scripts: ProjectScripts,
  paths: readonly string[],
): { readonly needing: string[]; readonly headless: string[]; readonly accessible: string[] } {
  const suites = new Map(
    paths
      .flatMap((path) => (path.endsWith('.gd') ? (scripts.suite(path) ?? []) : scripts.suitesUnder([path])))
      .map((suite) => [suite.path, suite]),
  );
  const sorted = [...suites.values()].toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    needing: sorted.filter((suite) => suite.windowed).map((suite) => suite.path),
    headless: sorted.filter((suite) => suite.headless).map((suite) => suite.path),
    accessible: sorted.filter((suite) => suite.accessible).map((suite) => suite.path),
  };
}
