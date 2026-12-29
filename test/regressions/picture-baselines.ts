import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { changedAreas, markedPicture } from '../../src/picture-compare.js';
import { decodePng } from '../../src/png.js';
import { RUNTIME_PROTOCOL } from '../../src/runtime-announcements.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { shippedRuntimeDigest } from '../../src/setup.js';
import { spawnHidden } from '../../src/spawn.js';
import { asArray, get, text } from '../support/json.js';
import { textOf } from '../support/json-rpc.js';
import { pixelPng, readPng } from '../support/png.js';
import { portOf } from '../support/regression/fake-language-server.js';
import { listenOnAReservedPort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

type Box = readonly [left: number, top: number, width: number, height: number];

function greyWith(boxes: readonly Box[], size = 100, shade = 100): Buffer {
  return pixelPng(size, size, (x, y) =>
    boxes.some(([left, top, width, height]) => x >= left && x < left + width && y >= top && y < top + height)
      ? [255, 0, 0, 255]
      : [shade, shade, shade, 255],
  );
}

export function testChangedAreasAreFoundWithTheirPlaceAndSize(): void {
  const saved = decodePng(greyWith([]));
  const taken = decodePng(
    greyWith([
      [10, 10, 30, 4],
      [70, 80, 5, 6],
    ]),
  );
  const areas = changedAreas(saved, taken, 0);
  assert.deepEqual(areas, [
    { x: 10, y: 10, width: 30, height: 4, pixels: 120 },
    { x: 70, y: 80, width: 5, height: 6, pixels: 30 },
  ]);
  assert.deepEqual(changedAreas(saved, saved, 0), []);
  assert.deepEqual(changedAreas(saved, decodePng(greyWith([], 100, 103)), 3), []);
  assert.equal(changedAreas(saved, decodePng(greyWith([], 100, 103)), 2).length, 1);
  const marked = markedPicture(taken, areas);
  const at = (x: number, y: number): number[] => [
    ...marked.rgba.subarray((y * 100 + x) * 4, (y * 100 + x) * 4 + 4),
  ];
  assert.deepEqual(at(6, 6), [255, 0, 255, 255], 'a box stands around the area');
  assert.deepEqual(at(10, 10), [255, 0, 0, 255], 'and leaves what changed to be seen');
}

export async function testACaptureIsComparedWithItsSavedPicture(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-baseline-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  const outside = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-baseline-out-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-baseline-rt-'));
  let drawn = greyWith([]);
  const game = createServer((socket) => {
    socket.setEncoding('utf8');
    socket.write(`${JSON.stringify({ type: 'welcome', protocol: RUNTIME_PROTOCOL })}\n`);
    let buffered = '';
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      for (let at = buffered.indexOf('\n'); at !== -1; at = buffered.indexOf('\n')) {
        const asked: unknown = JSON.parse(buffered.slice(0, at));
        buffered = buffered.slice(at + 1);
        const id = get(asked, 'id');
        if (get(asked, 'command') !== 'capture_screenshot') {
          socket.write(`${JSON.stringify({ id, type: 'pong' })}\n`);
          continue;
        }
        const path = text(get(asked, 'params', 'output_path'));
        writeFileSync(path, drawn);
        const { width, height } = readPng(drawn);
        socket.write(
          `${JSON.stringify({ id, type: 'screenshot_file', path, width, height, format: 'png' })}\n`,
        );
      }
    });
    socket.on('error', () => undefined);
  });
  const holder = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtimeDir },
  });
  try {
    await listenOnAReservedPort(game, '127.0.0.1');
    const pid = holder.pid ?? 0;
    writeFileSync(
      join(runtimeDir, `runtime-${pid}.json`),
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid,
        port: portOf(game),
        address: '127.0.0.1',
        project: { name: basename(project), path: project },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
      }),
      'utf8',
    );
    await server.initialize('regression-test');
    const baseline = join(outside, 'menu.png');
    const capture = async (more: Record<string, unknown> = {}) =>
      await server.request('tools/call', {
        name: 'runtime_capture',
        arguments: { op: 'screenshot', baseline, ...more },
      });

    const missing = await capture();
    assert.equal(get(missing.result, 'isError'), true, textOf(missing) ?? '');
    assert.match(textOf(missing) ?? '', /^There is no saved picture at .*did not pass\. createMissing: true/);
    assert.equal(existsSync(baseline), false);

    const created = textOf(await capture({ createMissing: true })) ?? '';
    assert.match(created, /this one is saved as .*menu\.png and nothing was compared/);
    assert.deepEqual(readFileSync(baseline), drawn);

    assert.match(textOf(await capture({ inline: false })) ?? '', /\. MATCHES .*menu\.png\. Not sent/);

    drawn = greyWith([[20, 30, 8, 9]]);
    const differs = await capture({ createMissing: true });
    assert.match(
      textOf(differs) ?? '',
      /DIFFERS from .*menu\.png: 72 pixels \(0\.72%\) in 1 area: 8x9 at 20,30\. The picture sent marks/,
    );
    const sent = asArray(get(differs.result, 'content')).find((block) => get(block, 'type') === 'image');
    assert.deepEqual(
      readPng(Buffer.from(text(get(sent, 'data')), 'base64')).pixel(16, 26),
      [255, 0, 255, 255],
    );
    assert.deepEqual(readFileSync(baseline), greyWith([]), 'the saved picture is never written over');

    drawn = greyWith([], 50);
    assert.match(textOf(await capture()) ?? '', /NOT COMPARED: .* is 100x100 and this capture is 50x50\./);
  } finally {
    await server.stop();
    holder.kill();
    await new Promise<void>((closed) => {
      game.close(() => {
        closed();
      });
    });
    sweep(runtimeDir);
    sweep(project);
    sweep(outside);
  }
}
