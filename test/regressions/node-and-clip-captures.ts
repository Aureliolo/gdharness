import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnShown } from '../../src/spawn.js';
import { asArray, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import {
  ENGINE_CALL_TIMEOUT_MS,
  WINDOWED_BOOT_MS,
  windowedRunRefused,
} from '../support/regression/played-games.js';
import { FAKE_EDITOR_PID, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';

export async function testAClipShowsANodeMovingAfterAnInvoke(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('clip capture regression skipped (Godot not found)');
    return;
  }
  const refused = windowedRunRefused();
  if (refused !== null) {
    console.log(`clip capture regression skipped (${refused})`);
    return;
  }
  const held: { game: ChildProcess | null } = { game: null };
  const said: string[] = [];
  await withAPlayingEditor(
    ({ adapter, project, runtimeDir }) =>
      (tool) => {
        if (tool === 'play_scene') {
          held.game = spawnShown(engine, ['--path', project, '--rendering-method', 'gl_compatibility'], {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              ...process.env,
              GDHARNESS_RUNTIME_DIR: runtimeDir,
              GDHARNESS_EDITOR_PID: String(FAKE_EDITOR_PID),
            },
          });
          held.game.stdout?.on('data', (chunk: Buffer) => {
            said.push(String(chunk));
          });
          held.game.stderr?.on('data', (chunk: Buffer) => {
            said.push(String(chunk));
          });
          return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
        }
        if (tool === 'playing_status') {
          return {
            ok: true,
            playing: held.game?.exitCode === null,
            scenePath: 'res://main.tscn',
            debugPort: adapter,
          };
        }
        if (tool === 'stop_playing') {
          held.game?.kill();
        }
        return { ok: true };
      },
    async ({ server, project, start }) => {
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene format=3]\n\n' +
          '[node name="Main" type="ColorRect"]\nanchors_preset = 15\nanchor_right = 1.0\n' +
          'anchor_bottom = 1.0\ncolor = Color(0, 0, 1, 1)\n\n' +
          '[node name="Walker" type="ColorRect" parent="."]\noffset_left = 20.0\noffset_top = 40.0\n' +
          'offset_right = 40.0\noffset_bottom = 60.0\ncolor = Color(1, 0, 0, 1)\n',
      );
      const saved = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-clip-saved-'));
      const called = async (name: string, args: Record<string, unknown>): Promise<string> =>
        textOf(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ?? '';
      try {
        const started = await start(WINDOWED_BOOT_MS);
        assert.equal(
          get(started.answer, 'runtime', 'listening'),
          true,
          `${JSON.stringify(started.answer)}\nthe engine said:\n${said.join('')}`,
        );
        const begun = await called('runtime_capture', {
          op: 'clip',
          seconds: 2,
          onNextCall: true,
          region: { x: 0, y: 0, width: 200, height: 100 },
        });
        assert.match(begun, /"clip"/, begun);
        await called('runtime_invoke', {
          op: 'set',
          nodePath: '/root/Main/Walker',
          property: 'position:x',
          value: 160,
        });
        const collected = await called('runtime_capture', {
          op: 'collect',
          clip: get(JSON.parse(begun), 'clip'),
          outputPath: join(saved, 'walk.png'),
        });
        const frames = Number(/^Clip captured: (\d+) frames, on 1 sheet\./.exec(collected)?.[1] ?? 0);
        assert.ok(frames >= 2 && frames <= 16, collected);
        assert.match(collected, /Calls sent while it recorded: runtime_invoke set at 0\.00 s/, collected);

        const sheet = pngPixels(readFileSync(join(saved, 'walk-1.png')));
        const cellWidth = Math.floor((sheet.width - 20) / 4);
        const rows = Math.ceil(frames / 4);
        const cellHeight = Math.floor((sheet.height - 4 * (rows + 1)) / rows);
        const redAcross = (frame: number): number => {
          const left = 4 + (frame % 4) * (cellWidth + 4);
          const top = 4 + Math.floor(frame / 4) * (cellHeight + 4);
          let [sum, found] = [0, 0];
          for (let y = top; y < top + cellHeight; y += 1) {
            for (let x = left; x < left + cellWidth; x += 1) {
              if (isRed(sheet.rgb(x, y))) {
                sum += x - left;
                found += 1;
              }
            }
          }
          return found === 0 ? -1 : sum / found / cellWidth;
        };
        const [first, last] = [redAcross(0), redAcross(frames - 1)];
        assert.ok(Math.abs(first - 0.15) < 0.05, `the walker starts at the left: ${String(first)}`);
        assert.ok(Math.abs(last - 0.85) < 0.05, `and ends where the call put it: ${String(last)}`);
      } finally {
        await server.request(
          'tools/call',
          { name: 'editor_run', arguments: { op: 'stop' } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        rmSync(saved, { recursive: true, force: true });
      }
    },
    { realAddon: true, engine, held },
  );
}

export async function testACaptureOfOneNodeIsThatNodeAtItsOwnPixels(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('region capture regression skipped (Godot not found)');
    return;
  }
  const refused = windowedRunRefused();
  if (refused !== null) {
    console.log(`region capture regression skipped (${refused})`);
    return;
  }
  const held: { game: ChildProcess | null } = { game: null };
  const said: string[] = [];
  await withAPlayingEditor(
    ({ adapter, project, runtimeDir }) =>
      (tool) => {
        if (tool === 'play_scene') {
          held.game = spawnShown(engine, ['--path', project, '--rendering-method', 'gl_compatibility'], {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              ...process.env,
              GDHARNESS_RUNTIME_DIR: runtimeDir,
              GDHARNESS_EDITOR_PID: String(FAKE_EDITOR_PID),
            },
          });
          held.game.stdout?.on('data', (chunk: Buffer) => {
            said.push(String(chunk));
          });
          held.game.stderr?.on('data', (chunk: Buffer) => {
            said.push(String(chunk));
          });
          return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
        }
        if (tool === 'playing_status') {
          return {
            ok: true,
            playing: held.game?.exitCode === null,
            scenePath: 'res://main.tscn',
            debugPort: adapter,
          };
        }
        if (tool === 'stop_playing') {
          held.game?.kill();
          return { ok: true };
        }
        return { ok: true };
      },
    async ({ server, project, start }) => {
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene format=3]\n\n' +
          '[node name="Main" type="ColorRect"]\nanchors_preset = 15\nanchor_right = 1.0\n' +
          'anchor_bottom = 1.0\ncolor = Color(0, 0, 1, 1)\n\n' +
          '[node name="Target" type="ColorRect" parent="."]\noffset_left = 40.0\noffset_top = 30.0\n' +
          'offset_right = 60.0\noffset_bottom = 40.0\ncolor = Color(1, 0, 0, 1)\n\n' +
          '[node name="Corner" type="ColorRect" parent="Target"]\noffset_right = 2.0\noffset_bottom = 2.0\n' +
          'color = Color(0, 1, 0, 1)\n',
      );
      const saved = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-region-saved-'));
      let captures = 0;
      const capture = async (
        args: Record<string, unknown>,
      ): Promise<{ text: string; png: PngPixels | null }> => {
        captures += 1;
        const outputPath = join(saved, `capture-${String(captures)}.png`);
        const answered = await server.request(
          'tools/call',
          { name: 'runtime_capture', arguments: { op: 'screenshot', outputPath, ...args } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const answerText = textOf(answered) ?? '';
        const image = asArray(get(answered, 'result', 'content')).find(
          (chunk) => get(chunk, 'type') === 'image',
        );
        assert.equal(
          image !== undefined,
          existsSync(outputPath),
          `an image sent is an image saved: ${answerText}`,
        );
        return { text: answerText, png: existsSync(outputPath) ? pngPixels(readFileSync(outputPath)) : null };
      };
      const near = (actual: readonly number[], wanted: readonly number[]): boolean =>
        wanted.every((channel, index) => Math.abs((actual[index] ?? -1) - channel) <= 3);
      const [red, green, blue] = [
        [255, 0, 0],
        [0, 255, 0],
        [0, 0, 255],
      ] as const;
      try {
        const started = await start(WINDOWED_BOOT_MS);
        assert.equal(
          get(started.answer, 'runtime', 'listening'),
          true,
          `${JSON.stringify(started.answer)}\nthe engine said:\n${said.join('')}`,
        );

        const node = await capture({ nodePath: '/root/Main/Target' });
        assert.ok(node.png !== null, `a node capture should answer an image: ${node.text}`);
        assert.deepEqual([node.png.width, node.png.height], [20, 10], `the panel's own size: ${node.text}`);
        assert.ok(
          near(node.png.rgb(0, 0), green),
          `its corner is the green square: ${node.png.rgb(0, 0).join(',')}`,
        );
        assert.ok(
          near(node.png.rgb(10, 5), red),
          `and the rest is the panel: ${node.png.rgb(10, 5).join(',')}`,
        );
        assert.match(node.text, /of the window region at 40,30, 20x10 window pixels/, node.text);

        const rect = parseTextContent(
          await server.request(
            'tools/call',
            { name: 'runtime_inspect', arguments: { op: 'rect', nodePath: '/root/Main/Target' } },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        const region = await capture({ region: get(rect, 'window') });
        assert.ok(region.png !== null, `a region capture should answer an image: ${region.text}`);
        assert.deepEqual([region.png.width, region.png.height], [20, 10], region.text);
        assert.ok(near(region.png.rgb(0, 0), green), `the same corner: ${region.png.rgb(0, 0).join(',')}`);

        const zoomed = await capture({ nodePath: '/root/Main/Target', zoom: 3 });
        assert.ok(zoomed.png !== null, zoomed.text);
        assert.deepEqual([zoomed.png.width, zoomed.png.height], [60, 30], zoomed.text);
        assert.ok(
          near(zoomed.png.rgb(5, 5), green),
          `green up to the seam: ${zoomed.png.rgb(5, 5).join(',')}`,
        );
        assert.ok(near(zoomed.png.rgb(6, 6), red), `red from the seam: ${zoomed.png.rgb(6, 6).join(',')}`);
        assert.match(zoomed.text, /enlarged 3 times/, zoomed.text);

        const window = parseTextContent(
          await server.request(
            'tools/call',
            { name: 'runtime_inspect', arguments: { op: 'rect', nodePath: '/root/Main' } },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        const across = Math.round(Number(get(window, 'window', 'size', 'x')));
        const clipped = await capture({ region: { x: across - 5, y: 0, width: 20, height: 4 } });
        assert.ok(clipped.png !== null, clipped.text);
        assert.deepEqual([clipped.png.width, clipped.png.height], [5, 4], clipped.text);
        assert.ok(
          near(clipped.png.rgb(4, 3), blue),
          `what is in the window: ${clipped.png.rgb(4, 3).join(',')}`,
        );
        assert.match(clipped.text, /clipped to the window/, clipped.text);

        const outside = await capture({ region: { x: across + 10, y: 0, width: 20, height: 4 } });
        assert.equal(outside.png, null, outside.text);
        assert.match(outside.text, /is outside the window/, outside.text);
      } finally {
        await server.request(
          'tools/call',
          { name: 'editor_run', arguments: { op: 'stop' } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        rmSync(saved, { recursive: true, force: true });
      }
    },
    { realAddon: true, engine, held },
  );
}

function isRed([red = 0, green = 255, blue = 255]: readonly number[]): boolean {
  return red > 200 && green < 60 && blue < 60;
}

interface PngPixels {
  readonly width: number;
  readonly height: number;
  rgb(x: number, y: number): number[];
}

function pngPixels(png: Buffer): PngPixels {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const colourType = png[25];
  assert.ok(
    png[24] === 8 && (colourType === 2 || colourType === 6),
    `an 8-bit RGB or RGBA PNG, not ${png[24]}/${colourType}`,
  );
  const step = colourType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(imageDataChunksOf(png)));
  const stride = width * step;
  const pixels = Buffer.alloc(stride * height);
  for (let row = 0; row < height; row += 1) {
    const filter = raw[row * (stride + 1)];
    for (let index = 0; index < stride; index += 1) {
      const value = raw[row * (stride + 1) + 1 + index] ?? 0;
      const [left, up, corner] = neighboursOfAPngByte(pixels, row, index, stride, step);
      const predicted =
        [0, left, up, Math.floor((left + up) / 2), paethNeighbour(left, up, corner)][filter ?? 0] ?? 0;
      pixels[row * stride + index] = (value + predicted) & 0xff;
    }
  }
  return {
    width,
    height,
    rgb: (x, y) => [...pixels.subarray((y * width + x) * step, (y * width + x) * step + 3)],
  };
}

function imageDataChunksOf(png: Buffer): Buffer[] {
  const chunks: Buffer[] = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    if (png.toString('ascii', at + 4, at + 8) === 'IDAT') {
      chunks.push(png.subarray(at + 8, at + 8 + length));
    }
    at += 12 + length;
  }
  return chunks;
}

function paethNeighbour(left: number, up: number, corner: number): number {
  const guess = left + up - corner;
  if (Math.abs(guess - left) <= Math.abs(guess - up) && Math.abs(guess - left) <= Math.abs(guess - corner)) {
    return left;
  }
  return Math.abs(guess - up) <= Math.abs(guess - corner) ? up : corner;
}

function neighboursOfAPngByte(
  pixels: Buffer,
  row: number,
  index: number,
  stride: number,
  step: number,
): [number, number, number] {
  const left = index >= step ? (pixels[row * stride + index - step] ?? 0) : 0;
  const up = row > 0 ? (pixels[(row - 1) * stride + index] ?? 0) : 0;
  const corner = row > 0 && index >= step ? (pixels[(row - 1) * stride + index - step] ?? 0) : 0;
  return [left, up, corner];
}
