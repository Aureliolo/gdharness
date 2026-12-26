import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureDestinationRefusal } from '../../src/server/capture.js';
import { movieRefusal } from '../../src/server/project-checks.js';
import { get } from '../support/json.js';
import { ENGINE_CALL_TIMEOUT_MS, windowedRunRefused } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { sweep } from '../support/sweep.js';

export function testACaptureIsSavedOnlyWhereItMayBe(): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-capture-place-'));
  const project = join(root, 'project');
  const outside = join(root, 'outside');
  mkdirSync(project);
  mkdirSync(outside);
  writeFileSync(join(outside, 'taken.png'), 'x');
  try {
    const refused = (path: string): string => captureDestinationRefusal(path, [project]) ?? 'accepted';
    assert.equal(refused(join(outside, 'screen.png')), 'accepted', 'a new PNG outside the project');
    assert.match(refused('res://screen.png'), /is a Godot path/);
    assert.match(refused('user://screen.png'), /is a Godot path/);
    assert.match(refused('screen.png'), /is not absolute/);
    assert.match(refused(join(outside, 'screen.jpg')), /does not end in \.png/);
    assert.match(
      refused(join(outside, 'missing', 'screen.png')),
      /does not exist\. A capture creates no directories/,
    );
    assert.match(refused(join(project, 'screen.png')), /is inside the project/);
    assert.match(refused(join(outside, 'taken.png')), /already exists/);
    assert.match(
      refused(join(outside, 'taken.png', 'screen.png')),
      /is a file, not a directory/,
      'a path under a file',
    );
  } finally {
    sweep(root);
  }
}

// A headless engine has no renderer for Movie Maker to read and crashes when asked.
export async function testAWindowedRunWritesItsMovie(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('movie regression skipped (Godot not found)');
    return;
  }
  const refused = windowedRunRefused();
  if (refused !== null) {
    console.log(`movie regression skipped (${refused})`);
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-movie-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-movie-rt-'));
  const out = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-movie-out-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Movie"\nrun/main_scene="res://main.tscn"\n\n' +
        '[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Node2D\n\nvar frames := 0\n\n\nfunc _process(_delta: float) -> void:\n\tframes += 1\n\tqueue_redraw()\n' +
        '\tif frames >= 30:\n\t\tget_tree().quit()\n\n\nfunc _draw() -> void:\n\tdraw_rect(Rect2(frames * 4, 40, 60, 60), Color.ORANGE)\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node2D"]\nscript = ExtResource("1")\n',
    );
    await withStdioServer(
      async (call) => {
        const filmed = async (file: string): Promise<unknown> => {
          const started: unknown = JSON.parse(
            await call(
              'editor_run',
              {
                projectPath: project,
                op: 'start',
                headless: false,
                engineArgs: ['--write-movie', join(out, file), '--fixed-fps', '30'],
              },
              ENGINE_CALL_TIMEOUT_MS,
            ),
          );
          assert.equal(get(started, 'started'), true, JSON.stringify(started));
          const ended: unknown = JSON.parse(
            await call('editor_run', { op: 'wait', timeoutMs: 120_000 }, ENGINE_CALL_TIMEOUT_MS),
          );
          assert.equal(get(ended, 'running'), false, JSON.stringify(ended));
          return ended;
        };
        const avi = await filmed('clip.avi');
        assert.ok(
          existsSync(join(out, 'clip.avi')) && statSync(join(out, 'clip.avi')).size > 1000,
          `the AVI is written: ${readdirSync(out).join(', ')} ${JSON.stringify(avi)}`,
        );
        const png = await filmed('shot.png');
        assert.ok(
          existsSync(join(out, 'shot00000000.png')) && existsSync(join(out, 'shot.wav')),
          `the PNG sequence and its sound are written: ${readdirSync(out).join(', ')} ${JSON.stringify(png)}`,
        );
      },
      { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir },
    );
  } finally {
    sweep(project);
    sweep(runtimeDir);
    sweep(out);
  }
}

export function testAMovieIsWrittenOnlyWhereACaptureCouldBe(): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-movie-place-'));
  const project = join(root, 'project');
  const outside = join(root, 'outside');
  mkdirSync(project);
  mkdirSync(outside);
  try {
    const refused = (path: string, headless = false): string =>
      movieRefusal(['--verbose', '--write-movie', path], [project], headless) ?? 'accepted';
    assert.equal(
      movieRefusal(['--verbose'], [project], true),
      null,
      'no movie asked for is nothing to refuse',
    );
    assert.equal(refused(join(outside, 'trailer.avi')), 'accepted', 'a new AVI outside the project');
    assert.equal(refused(join(outside, 'frame.png')), 'accepted', 'a new PNG sequence outside the project');
    assert.match(
      refused(join(outside, 'trailer.avi'), true),
      /needs a run that draws, and this one is headless/,
    );
    assert.match(
      refused(join(outside, 'trailer.mp4')),
      /--write-movie .* does not end in \.avi or \.png, which is what a movie is/,
    );
    assert.match(refused('trailer.avi'), /is not absolute/);
    assert.match(refused('res://trailer.avi'), /is a Godot path/);
    assert.match(refused(join(project, 'trailer.avi')), /is inside the project/);
    assert.match(
      refused(join(outside, 'gone', 'trailer.avi')),
      /does not exist\. A movie creates no directories/,
    );
    writeFileSync(join(outside, 'kept.avi'), 'x');
    assert.match(refused(join(outside, 'kept.avi')), /already exists\. A movie is not written over a file/);
    assert.match(refused(join(outside, 'kept.avi', 'trailer.avi')), /is a file, not a directory/);
    writeFileSync(join(outside, 'shot00000000.png'), 'x');
    assert.match(refused(join(outside, 'shot.png')), /would write .*shot00000000\.png, which already exists/);
    writeFileSync(join(outside, 'scene.wav'), 'x');
    assert.match(refused(join(outside, 'scene.png')), /would write .*scene\.wav, which already exists/);
  } finally {
    sweep(root);
  }
}
