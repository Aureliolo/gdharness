import { join, posix } from 'node:path';
import { regionsOf } from './gdscript-regions.js';
import { bytesOf } from './listed-reads.js';
import { projectFiles } from './project-scan.js';
import type { ProjectScripts } from './project-scripts.js';
import { parseProjectGodot } from './resources.js';
import { autoloadPaths } from './setup.js';
import {
  argumentsAt,
  CALLED,
  CONSTANT_ARGUMENT,
  constantsDeclared,
  FUNCTION_DECLARED,
  joinedString,
  uncommented,
} from './suite-gd-text.js';

const CLASS_CONSTANT = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/;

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

export class ScriptNames {
  private readonly constants = new Map<string, Map<string, string>>();
  private readonly texts = new Map<string, string>();
  private readonly codes = new Map<string, string>();
  private readonly lines = new Map<string, ReadonlySet<string>>();
  private autoloadPaths: ReadonlyMap<string, string> | null = null;
  private scenes: readonly string[] | null = null;
  private lowered: ReadonlyMap<string, string> | null = null;
  private readonly scripts: ProjectScripts;

  constructor(scripts: ProjectScripts) {
    this.scripts = scripts;
  }

  spelledAsRead(path: string): string {
    if (this.scripts.sources.has(path)) {
      return path;
    }
    this.lowered ??= new Map([...this.scripts.sources.keys()].map((key) => [key.toLowerCase(), key]));
    return this.lowered.get(path.toLowerCase()) ?? path;
  }

  constantExpression(expression: string, path: string): string | undefined {
    return joinedString(expression, (part) => this.constantNamed(part, path));
  }

  constantNamed(name: string, path: string): string | undefined {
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

  parameterOf(text: string, at: number, name: string): string | undefined {
    const head = [...text.slice(0, at).matchAll(FUNCTION_DECLARED)].at(-1);
    if (head === undefined) {
      return undefined;
    }
    const parameter = argumentsAt(text, head.index + head[0].length).find(
      (each) => /^\w+/.exec(each)?.[0] === name,
    );
    return parameter?.slice(name.length);
  }

  memberTargets(script: string, member: string): (string | null)[] {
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

  targetsOf(receiver: string, caller: string, at?: number): (string | null)[] {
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
    const head = [...before.matchAll(FUNCTION_DECLARED)].at(-1);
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

  lineOf(path: string): ReadonlySet<string> {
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

  basesOf(path: string): string[] {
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

  autoloads(): ReadonlyMap<string, string> {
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

  sceneTexts(): readonly string[] {
    this.scenes ??= projectFiles(this.scripts.projectPath, ['.tscn', '.tres']).map(
      (file) => bytesOf(join(this.scripts.projectPath, file))?.toString('utf8') ?? '',
    );
    return this.scenes;
  }

  codeOf(path: string): string {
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

  textOf(path: string): string {
    const known = this.texts.get(path);
    if (known !== undefined) {
      return known;
    }
    const text = uncommented(this.scripts.sources.get(path) ?? '');
    this.texts.set(path, text);
    return text;
  }
}
