import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { RenameServices } from '../../../src/rename-context.js';
import { asArray, asNumber, get, text } from '../json.js';

export const RENAME_FIXTURE: Readonly<Record<string, string>> = {
  'project.godot':
    'config_version=5\n\n[application]\n\nconfig/name="Rename"\n\n[autoload]\n\nSpeaker="*res://told.gd"\n',
  'told.gd': [
    'class_name Told',
    'extends Node',
    '## Told, because it is the whole of what was said. See [method say].',
    '',
    'signal spoken(text: String)',
    '',
    '@export var level: int = 0',
    '',
    '',
    'func say(times: int) -> String:',
    '\tspoken.emit("said")',
    '\treturn "x".repeat(times)',
    '',
    '',
    '# say it twice',
    'func again() -> void:',
    '\tsay(2)',
    '\tcall("say", 1)',
    '',
  ].join('\n'),
  'told.gd.uid': 'uid://btold\n',
  'loud.gd': [
    'class_name Loud',
    'extends Told',
    '## A [Told] that shouts: [method Told.say], [method Loud.say].',
    '',
    '# Told, because it is the whole of what Loud says.',
    '',
    '',
    'func say(times: int) -> String:',
    '\treturn super.say(times * 2)',
    '',
    '',
    'func shout() -> void:',
    '\tsay(1)',
    '\tagain()',
    '',
  ].join('\n'),
  'user.gd': [
    'extends Node',
    '',
    'const TOLD_SCRIPT := preload("res://told.gd")',
    'const SIBLING := preload("told.gd")',
    '',
    '## Read beside [member Holder.Told], which is a member and not the class.',
    'var typed: Told = Told.new()',
    'var found: Array[Node] = []',
    '',
    '',
    'func _ready() -> void:',
    '\ttyped.say(1)',
    '\tfound = find_children("*", "Told")',
    '\tprint($Told, %Told, typed.Told)',
    '\tget_node("X").say(8)',
    '\tvar kept: Told = $Told',
    '',
  ].join('\n'),
  'shadow.gd': [
    'extends Node',
    '',
    'var Told: int = 3',
    '',
    '',
    'func count() -> int:',
    '\treturn Told + 1',
    '',
  ].join('\n'),
  'other.gd': [
    'extends Node',
    '',
    '',
    'class Other:',
    '\tfunc say(times: int) -> String:',
    '\t\treturn str(times)',
    '',
  ].join('\n'),
  'main.tscn': [
    '[gd_scene load_steps=4 format=3]',
    '',
    '[ext_resource type="Script" path="res://user.gd" id="1"]',
    '[ext_resource type="Script" path="res://loud.gd" id="2"]',
    '[ext_resource type="PackedScene" path="res://told.tscn" id="3"]',
    '',
    '[node name="Main" type="Node"]',
    'script = ExtResource("1")',
    '',
    '[node name="Told" type="Node" parent="."]',
    'script = ExtResource("2")',
    'level = 4',
    '',
    '[node name="Instanced" parent="." instance=ExtResource("3")]',
    'level = 5',
    '',
    '[node name="Plain" type="Node" parent="."]',
    'level = 6',
    '',
    '[connection signal="spoken" from="Told" to="Told" method="say"]',
    '[connection signal="spoken" from="Plain" to="Plain" method="say"]',
    '',
  ].join('\n'),
  'told.tscn': [
    '[gd_scene load_steps=2 format=3]',
    '',
    '[ext_resource type="Script" uid="uid://btold" id="1"]',
    '',
    '[node name="Root" type="Node"]',
    'script = ExtResource("1")',
    '',
  ].join('\n'),
  'data.tres': [
    '[gd_resource type="Resource" script_class="Told" load_steps=2 format=3]',
    '',
    '[ext_resource type="Script" path="res://told.gd" id="1"]',
    '',
    '[resource]',
    'script = ExtResource("1")',
    'level = 7',
    '',
  ].join('\n'),
  'notes.md': 'Told is renamed here; see res://told.gd.\n',
};

export function renameProject(): string {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-rename-'));
  for (const [file, content] of Object.entries(RENAME_FIXTURE)) {
    writeFileSync(join(project, file), content);
  }
  return project;
}

export function engineSaying(
  taken: Record<string, { as?: string[]; declaredBy?: string }> = {},
): RenameServices['namesTaken'] {
  return async (names) =>
    await Promise.resolve(
      Object.fromEntries(
        names.map((name) => [
          name,
          { as: taken[name]?.as ?? [], declaredBy: taken[name]?.declaredBy ?? null },
        ]),
      ),
    );
}

export function renameReadings(report: Record<string, unknown>): { changed: string[]; left: string[] } {
  const changed = asArray(get(report, 'changed')).flatMap((file) =>
    asArray(get(file, 'lines')).map((line) => `${text(get(file, 'file'))}:${asNumber(get(line, 'line'))}`),
  );
  const left = [
    ...asArray(get(report, 'leftAlone')).map(
      (one) => `${text(get(one, 'file'))}:${asNumber(get(one, 'line'))}:${text(get(one, 'kind'))}`,
    ),
    ...asArray(get(report, 'leftAloneInProse') ?? []).flatMap((group) =>
      asArray(get(group, 'lines')).map(
        (line) => `${text(get(group, 'file'))}:${asNumber(line)}:${text(get(group, 'kind'))}`,
      ),
    ),
    ...asArray(get(report, 'leftAloneOtherSymbols') ?? []).flatMap((reason) =>
      asArray(get(reason, 'files')).flatMap((group) =>
        asArray(get(group, 'lines')).map((line) => `${text(get(group, 'file'))}:${asNumber(line)}:code`),
      ),
    ),
  ];
  return { changed: changed.toSorted(), left: [...new Set(left)].toSorted() };
}

export const NO_LANGUAGE_SERVER: Pick<RenameServices, 'references' | 'definitions'> = {
  references: async () => await Promise.reject(new Error('a class rename asked the language server')),
  definitions: async () => await Promise.reject(new Error('a class rename asked the language server')),
};

export function renameProjectWith(extra: Readonly<Record<string, string>>): string {
  const project = renameProject();
  for (const [file, contents] of Object.entries(extra)) {
    mkdirSync(dirname(join(project, file)), { recursive: true });
    writeFileSync(join(project, file), contents);
  }
  return project;
}

export function fixtureLine(file: string, needle: string, nth = 0): number {
  const lines = (RENAME_FIXTURE[file] ?? '').split('\n');
  const found = lines
    .map((line, index) => (line.includes(needle) ? index + 1 : 0))
    .filter((line) => line > 0);
  const line = found[nth];
  assert.ok(line !== undefined, `${file} holds ${needle}`);
  return line;
}

export function fakeLanguageServer(project: string): Pick<RenameServices, 'references' | 'definitions'> {
  const at = (
    file: string,
    needle: string,
    within: string,
  ): { file: string; line: number; character: number } => {
    const line = fixtureLine(file, needle) - 1;
    const text_ = (RENAME_FIXTURE[file] ?? '').split('\n')[line] ?? '';
    return { file: join(project, file), line, character: text_.indexOf(needle) + needle.indexOf(within) };
  };
  const key = (place: { file: string; line: number; character: number }): string =>
    `${place.file.replace(/\\/g, '/').toLowerCase()}:${place.line}:${place.character}`;
  const toldSay = at('told.gd', 'func say', 'say');
  const loudSay = at('loud.gd', 'func say', 'say');
  const otherSay = at('other.gd', 'func say', 'say');
  const methodSet = [
    toldSay,
    at('told.gd', '[method say]', 'say'),
    at('told.gd', '# say it', 'say'),
    at('told.gd', '\tsay(2)', 'say'),
    at('told.gd', 'call("say"', 'say'),
    loudSay,
    at('loud.gd', 'super.say', 'say'),
    at('user.gd', 'typed.say', 'say'),
  ];
  const overrideSet = [at('loud.gd', '\tsay(1)', 'say')];
  const references = new Map<string, { file: string; line: number; character: number }[]>([
    [key(toldSay), methodSet],
    [key(at('loud.gd', '\tsay(1)', 'say')), overrideSet],
    [key(otherSay), [otherSay]],
    [key(at('told.gd', 'var level', 'level')), [at('told.gd', 'var level', 'level')]],
    [
      key(at('told.gd', 'signal spoken', 'spoken')),
      [at('told.gd', 'signal spoken', 'spoken'), at('told.gd', 'spoken.emit', 'spoken')],
    ],
  ]);
  const definitions = new Map<string, { file: string; line: number; character: number }[]>([
    [key(at('loud.gd', '\tsay(1)', 'say')), [loudSay]],
    [key(otherSay), [otherSay]],
    [key(at('user.gd', 'get_node("X").say', 'say')), [toldSay, otherSay]],
  ]);
  return {
    references: async (absolute, _text, position) =>
      await Promise.resolve(references.get(key({ file: absolute, ...position })) ?? []),
    definitions: async (absolute, _text, position) =>
      await Promise.resolve(definitions.get(key({ file: absolute, ...position })) ?? []),
  };
}
