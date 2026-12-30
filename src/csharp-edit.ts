import { type CsType, scriptClassOf } from './csharp.js';
import { isRecord, type JsonRecord } from './records.js';

export type CsWritten = { ok: true; text: string } | { ok: false; reason: string };

const VIRTUALS = new Set([
  '_Draw',
  '_EnterTree',
  '_ExitTree',
  '_GuiInput',
  '_Input',
  '_Notification',
  '_PhysicsProcess',
  '_Process',
  '_Ready',
  '_ShortcutInput',
  '_UnhandledInput',
  '_UnhandledKeyInput',
]);

export function newCsScript(name: string, base: string, template: string): string {
  const global = template === 'resource' ? '[GlobalClass]\n' : '';
  return `using Godot;\n\n${global}public partial class ${name} : ${base}\n{\n}\n`;
}

function textOf(change: JsonRecord, key: string): string {
  const value = change[key];
  return typeof value === 'string' ? value : '';
}

function needs(change: JsonRecord, key: string, example: string): string {
  const value = textOf(change, key);
  if (value === '') {
    throw new Error(
      `${textOf(change, 'name')}: a C# ${textOf(change, 'type')} needs ${key}, such as ${example}.`,
    );
  }
  return value;
}

function exportAttributes(change: JsonRecord): string[] {
  const hint = textOf(change, 'exportHint');
  const group = textOf(change, 'exportGroup');
  if (change['isExport'] !== true && hint === '' && group === '') {
    return [];
  }
  const range = /^range\(([^)]*)\)$/.exec(hint.trim())?.[1]?.replace(/\s+/g, '');
  if (hint !== '' && range === undefined) {
    throw new Error(
      `exportHint "${hint}" is not written for C#, which takes "range(0, 100)". Write another attribute into the file.`,
    );
  }
  return [
    ...(group === '' ? [] : [`[ExportGroup(${JSON.stringify(group)})]`]),
    range === undefined ? '[Export]' : `[Export(PropertyHint.Range, "${range}")]`,
  ];
}

function variableLines(change: JsonRecord): string[] {
  if (change['isOnready'] === true) {
    throw new Error('C# has no @onready: add the field, and assign it in _Ready.');
  }
  const value = textOf(change, 'defaultValue');
  const scope = change['isStatic'] === true ? 'public static' : 'public';
  return [
    ...exportAttributes(change),
    `${scope} ${needs(change, 'varType', '"int"')} ${textOf(change, 'name')}${value === '' ? '' : ` = ${value}`};`,
  ];
}

function functionLines(change: JsonRecord): string[] {
  const name = textOf(change, 'name');
  const returns = textOf(change, 'returnType') || 'void';
  const override = VIRTUALS.has(name) ? ' override' : '';
  const scope = change['isStatic'] === true ? 'public static' : `public${override}`;
  const body = textOf(change, 'body');
  return [
    `${scope} ${returns} ${name}(${textOf(change, 'params')})`,
    '{',
    ...(body === '' ? [] : body.split(/\r?\n/).map((line) => (line === '' ? '' : `    ${line}`))),
    '}',
  ];
}

function enumLines(change: JsonRecord): string[] {
  const values = Array.isArray(change['values']) ? change['values'].map(String) : [];
  if (values.length === 0) {
    throw new Error(`${textOf(change, 'name')}: an enum needs values.`);
  }
  return [`public enum ${textOf(change, 'name')}`, '{', ...values.map((value) => `    ${value},`), '}'];
}

const MEMBER_LINES: Readonly<Record<string, (change: JsonRecord) => string[]>> = {
  add_function: functionLines,
  add_variable: variableLines,
  add_signal: (change) => [
    '[Signal]',
    `public delegate void ${textOf(change, 'name')}EventHandler(${textOf(change, 'params')});`,
  ],
  add_constant: (change) => [
    `public const ${needs(change, 'varType', '"int"')} ${textOf(change, 'name')} = ${needs(change, 'defaultValue', '"5"')};`,
  ],
  add_enum: enumLines,
};

function namesIn(type: CsType): Set<string> {
  return new Set(
    [
      ...type.signals,
      ...type.variables,
      ...type.functions,
      ...type.constants,
      ...type.enums,
      ...type.inner_classes,
    ].map((member) => member.name),
  );
}

function offsetOfLine(text: string, line: number): number {
  let at = 0;
  for (let passed = 1; passed < line; passed += 1) {
    at = text.indexOf('\n', at) + 1;
  }
  return at;
}

function indentAt(text: string, at: number): string {
  return /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', at - 1) + 1))?.[0] ?? '';
}

// After the block of the method or constructor, or null when the class has none.
function afterMember(text: string, type: CsType, name: string): number | null {
  const member = type.functions.find((one) => one.name === name);
  if (member === undefined) {
    return null;
  }
  const from = offsetOfLine(text, member.line);
  const closed = new RegExp(`^${indentAt(text, from)}\\}[^\\n]*\\n`, 'm').exec(text.slice(from));
  return closed === null ? null : from + closed.index + closed[0].length;
}

function inserted(text: string, type: CsType, change: JsonRecord, lines: readonly string[]): string {
  const close = type.body?.close ?? text.length;
  const outer = indentAt(text, close);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const first = text
    .slice((type.body?.open ?? 0) + 1, close)
    .split(/\r?\n/)
    .find((line) => line.trim() !== '');
  const indent = /^[ \t]*/.exec(first ?? '')?.[0] ?? '';
  const inner = indent === '' ? `${outer}    ` : indent;
  const block = lines.map((line) => (line === '' ? '' : inner + line)).join(eol);
  const after = change['position'] === 'after_ready' ? afterMember(text, type, '_Ready') : null;
  const at = after ?? text.lastIndexOf('\n', close) + 1;
  const before = text.slice(0, at).replace(/[ \t]*(\r?\n)*$/, '');
  const gap = before.endsWith('{') ? eol : eol + eol;
  const rest = text.slice(at).replace(/^(?:[ \t]*\r?\n)+/, '');
  return `${before}${gap}${block}${eol}${rest.trimStart().startsWith('}') ? '' : eol}${rest}`;
}

function changed(text: string, fileName: string, change: unknown): string {
  if (!isRecord(change)) {
    throw new Error('Each modification is an object with type and name.');
  }
  const type = scriptClassOf(text, fileName);
  if (type?.body == null || type.kind !== 'class') {
    throw new Error(
      `The file declares no class to add to. Write one as "public partial class ${fileName} : Node".`,
    );
  }
  const lines = MEMBER_LINES[textOf(change, 'type')]?.(change);
  if (lines === undefined) {
    throw new Error(`Unknown modification type: ${textOf(change, 'type')}.`);
  }
  const name = textOf(change, 'name');
  if (namesIn(type).has(name)) {
    throw new Error(`${type.name} already declares ${name}.`);
  }
  return inserted(text, type, change, lines);
}

export function modifiedCsScript(text: string, fileName: string, changes: readonly unknown[]): CsWritten {
  try {
    return { ok: true, text: changes.reduce<string>((now, change) => changed(now, fileName, change), text) };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
