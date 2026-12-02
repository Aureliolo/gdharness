import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { applyFileMove, planFileMove } from '../../../src/file-move.js';
import { spawnSyncHidden } from '../../../src/spawn.js';

/**
 * A project for resource_edit move, holding every way a file is named: a scene's ext_resource, a
 * preload by res:// path and by a relative one, a path held in a string, the main scene and an
 * autoload in project.godot, an image's .import, a prose note and a scene saved in binary.
 */
export const MOVE_FIXTURE: Record<string, string | Buffer> = {
  'project.godot':
    'config_version=5\n\n[application]\n\nconfig/name="Move"\nrun/main_scene="res://scenes/main.tscn"\n\n[autoload]\n\nGame="*res://game.gd"\n',
  'scenes/main.tscn':
    '[gd_scene load_steps=2 format=3 uid="uid://bmain"]\n\n[ext_resource type="PackedScene" uid="uid://bhero" path="res://scenes/hero.tscn" id="1_hero"]\n\n[node name="Main" type="Node2D"]\n\n[node name="Hero" parent="." instance=ExtResource("1_hero")]\n',
  'scenes/hero.tscn':
    '[gd_scene load_steps=2 format=3 uid="uid://bhero"]\n\n[ext_resource type="Texture2D" uid="uid://bart" path="res://art/hero.png" id="1_art"]\n\n[node name="Hero" type="Sprite2D"]\ntexture = ExtResource("1_art")\n',
  'scenes/spawner.gd': 'extends Node\n\nconst HERO := preload("hero.tscn")\n',
  'scenes/spawner.gd.uid': 'uid://bspawner\n',
  'scenes/old.scn': Buffer.concat([
    Buffer.from('RSCC\0\0\0\0'),
    Buffer.from('res://scenes/hero.tscn'),
    Buffer.from('\0\0'),
  ]),
  'game.gd':
    'extends Node\n\nconst HERO_PATH := "res://scenes/hero.tscn"\nconst KEPT := ["res://scenes_old/hero.tscn", "res://scenes.bak/hero.tscn"]\n',
  'game.gd.uid': 'uid://bgame\n',
  'art/hero.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]),
  'art/hero.png.import':
    '[remap]\n\nimporter="texture"\ntype="CompressedTexture2D"\nuid="uid://bart"\npath="res://.godot/imported/hero.png-0123.ctex"\n\n[deps]\n\nsource_file="res://art/hero.png"\ndest_files=["res://.godot/imported/hero.png-0123.ctex"]\n',
  'notes.md': 'The hero lives at res://scenes/hero.tscn.\n',
};

export function moveProject(): string {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-move-'));
  for (const [path, content] of Object.entries(MOVE_FIXTURE)) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), content);
  }
  return project;
}

/** What a headless engine prints from `res://probe.gd` in [param project], or null without an engine. */
export function engineProbe(project: string): string | null {
  const godot = process.env['GODOT_PATH'];
  if (godot === undefined) {
    return null;
  }
  const loaded = spawnSyncHidden(godot, ['--headless', '--path', project, '-s', 'res://probe.gd'], {
    encoding: 'utf8',
    timeout: 120_000,
  });
  return `${loaded.stdout}${loaded.stderr}`;
}

export function movedIn(
  project: string,
  from: string,
  to: string,
): Extract<ReturnType<typeof planFileMove>, { ok: true }> {
  const outcome = planFileMove(project, join(project, from), join(project, to));
  assert.ok(outcome.ok, `the move of ${from} was refused: ${JSON.stringify(outcome)}`);
  applyFileMove(outcome);
  return outcome;
}
