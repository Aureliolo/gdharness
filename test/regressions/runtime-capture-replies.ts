import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { RUNTIME_PROTOCOL } from '../../src/runtime-announcements.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { shippedRuntimeDigest } from '../../src/setup.js';
import { spawnHidden } from '../../src/spawn.js';
import { asArray, get, text } from '../support/json.js';
import { textOf } from '../support/json-rpc.js';
import { portOf } from '../support/regression/fake-language-server.js';
import { delay } from '../support/regression/waiting.js';
import { listenOnAReservedPort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testACaptureTheWaitRanOutOnKeepsItsFolder(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-late-capture-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-late-capture-rt-'));
  const saved: { into: string; folderWasThere: boolean | null } = { into: '', folderWasThere: null };
  let answered: () => void = () => undefined;
  const lateAnswer = new Promise<void>((settle) => {
    answered = settle;
  });
  const game = createServer((socket) => {
    socket.setEncoding('utf8');
    socket.write(`${JSON.stringify({ type: 'welcome', protocol: RUNTIME_PROTOCOL })}\n`);
    let buffered = '';
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      for (let at = buffered.indexOf('\n'); at !== -1; at = buffered.indexOf('\n')) {
        const asked: unknown = JSON.parse(buffered.slice(0, at));
        buffered = buffered.slice(at + 1);
        if (get(asked, 'command') !== 'capture_screenshot') {
          socket.write(`${JSON.stringify({ id: get(asked, 'id'), type: 'pong' })}\n`);
          continue;
        }
        const path = text(get(asked, 'params', 'output_path'));
        setTimeout(() => {
          saved.into = path;
          saved.folderWasThere = existsSync(dirname(path));
          if (saved.folderWasThere) {
            writeFileSync(path, 'png');
          }
          socket.write(
            `${JSON.stringify({ id: get(asked, 'id'), type: 'screenshot_file', path, width: 1, height: 1, format: 'png' })}\n`,
          );
          answered();
        }, 1_500);
      }
    });
    socket.on('error', () => undefined);
  });
  const holder = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const server = new ServerProcess({
    env: {
      GDHARNESS_PROJECT: project,
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GDHARNESS_RUNTIME_TIMEOUT_MS: '500',
    },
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
    const timedOut =
      textOf(
        await server.request('tools/call', { name: 'runtime_capture', arguments: { op: 'screenshot' } }),
      ) ?? '';
    assert.match(
      timedOut,
      /Nothing was cancelled: the game runs it when it gets to it, and what it answers then is not kept, so ask again once the game answers\./,
      timedOut,
    );
    await lateAnswer;
    assert.equal(
      saved.folderWasThere,
      true,
      `the folder outlived the wait, for the game to save into: ${saved.into}`,
    );
    let gone = false;
    for (let waited = 0; !gone && waited < 5_000; waited += 100) {
      await delay(100);
      gone = saved.into !== '' && !existsSync(dirname(saved.into));
    }
    assert.ok(gone, `and went once the game had answered: ${saved.into}`);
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
  }
}

export async function testAnEditorCaptureIsHeldToTheCapturePlaceRules(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-editor-capture-place-'));
  const outside = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-editor-capture-out-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  writeFileSync(join(outside, 'taken.png'), 'x');
  const server = new ServerProcess({ env: { GDHARNESS_PROJECT: project } });
  try {
    await server.initialize('regression-test');
    const said = async (args: Record<string, unknown>): Promise<string> =>
      textOf(
        await server.request('tools/call', {
          name: 'editor_capture',
          arguments: { projectPath: project, scenePath: 'sample.tscn', ...args },
        }),
      ) ?? '';
    assert.match(
      await said({ inline: false }),
      /^inline: false sends no picture back, so it needs outputPath to save one to\./,
    );
    assert.match(
      await said({ outputPath: join(outside, 'taken.png', 'view.png') }),
      /is a file, not a directory/,
    );
    assert.match(await said({ outputPath: join(outside, 'taken.png') }), /already exists/);
    assert.match(await said({ outputPath: join(project, 'view.png') }), /is inside the project/);
  } finally {
    await server.stop();
    sweep(project, outside);
  }
}

export async function testACaptureSendsTheSmallerPicture(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-capture-size-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-capture-size-rt-'));
  const outside = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-capture-size-out-'));
  const png = Buffer.alloc(2_000, 1);
  const smallJpeg = Buffer.alloc(500, 2);
  const elsewhere = join(outside, 'elsewhere.jpg');
  writeFileSync(elsewhere, Buffer.alloc(10, 3));
  const jpegs: Array<{ bytes: Buffer | null; named: 'beside' | 'elsewhere' }> = [
    { bytes: smallJpeg, named: 'beside' },
    { bytes: Buffer.alloc(3_000, 4), named: 'beside' },
    { bytes: null, named: 'elsewhere' },
    { bytes: smallJpeg, named: 'beside' },
  ];
  let asked = 0;
  const game = createServer((socket) => {
    socket.setEncoding('utf8');
    socket.write(`${JSON.stringify({ type: 'welcome', protocol: RUNTIME_PROTOCOL })}\n`);
    let buffered = '';
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      for (let at = buffered.indexOf('\n'); at !== -1; at = buffered.indexOf('\n')) {
        const request: unknown = JSON.parse(buffered.slice(0, at));
        buffered = buffered.slice(at + 1);
        if (get(request, 'command') !== 'capture_screenshot') {
          socket.write(`${JSON.stringify({ id: get(request, 'id'), type: 'pong' })}\n`);
          continue;
        }
        const jpeg = jpegs[asked] ?? { bytes: null, named: 'beside' };
        asked += 1;
        answerACaptureWithTwoFiles(socket, request, jpeg, png, elsewhere);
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
    const capture = async (args: Record<string, unknown>): Promise<{ text: string; image: unknown }> => {
      const answered = await server.request('tools/call', {
        name: 'runtime_capture',
        arguments: { op: 'screenshot', ...args },
      });
      return {
        text: textOf(answered) ?? '',
        image: asArray(get(answered, 'result', 'content')).find((chunk) => get(chunk, 'type') === 'image'),
      };
    };

    const smaller = await capture({});
    assert.deepEqual(
      [get(smaller.image, 'mimeType'), get(smaller.image, 'data')],
      ['image/jpeg', smallJpeg.toString('base64')],
      `the JPEG is sent when it is the smaller: ${smaller.text}`,
    );
    assert.match(smaller.text, /\. Sent as JPEG, 1 KB against the PNG's 2 KB$/, smaller.text);

    const larger = await capture({});
    assert.deepEqual(
      [get(larger.image, 'mimeType'), get(larger.image, 'data')],
      ['image/png', png.toString('base64')],
      `and the PNG when the JPEG is not: ${larger.text}`,
    );
    assert.doesNotMatch(larger.text, /Sent as JPEG/, larger.text);

    const misnamed = await capture({});
    assert.deepEqual(
      [get(misnamed.image, 'mimeType'), get(misnamed.image, 'data')],
      ['image/png', png.toString('base64')],
      `a JPEG named anywhere but beside the PNG is not read, however small: ${misnamed.text}`,
    );

    const refused = await capture({ inline: false });
    assert.match(refused.text, /^inline: false sends no picture back, so it needs outputPath/, refused.text);
    assert.equal(asked, 3, 'and the game was not asked for a capture nobody would get');

    const savedAt = join(outside, 'kept.png');
    const unsent = await capture({ inline: false, outputPath: savedAt });
    assert.equal(unsent.image, undefined, `inline false sends no picture: ${unsent.text}`);
    assert.match(
      unsent.text,
      new RegExp(
        `^Screenshot captured: 40x25 png\\. Saved to ${savedAt.replace(/[\\.]/g, '\\$&')}\\. Not sent, as inline: false asked$`,
      ),
      unsent.text,
    );
    assert.deepEqual(readFileSync(savedAt), png, 'and saves the lossless PNG where it was asked to');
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

export async function testAClipIsStartedCalledBesideAndCollected(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-clip-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-clip-rt-'));
  const outside = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-clip-out-'));
  const sheets = [Buffer.alloc(2_000, 1), Buffer.alloc(2_000, 2)];
  const commands: string[] = [];
  const game = createServer((socket) => {
    socket.setEncoding('utf8');
    socket.write(`${JSON.stringify({ type: 'welcome', protocol: RUNTIME_PROTOCOL })}\n`);
    let buffered = '';
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      for (let at = buffered.indexOf('\n'); at !== -1; at = buffered.indexOf('\n')) {
        const request: unknown = JSON.parse(buffered.slice(0, at));
        buffered = buffered.slice(at + 1);
        const command = text(get(request, 'command'));
        const id = get(request, 'id');
        commands.push(command);
        if (command === 'capture_clip' && get(request, 'params', 'onNextCall') === true) {
          socket.write(`${JSON.stringify({ id, type: 'clip_waiting', clip: 1 })}\n`);
        } else if (command === 'capture_clip' || command === 'collect_clip') {
          answerAClip(socket, request, sheets);
        } else {
          socket.write(`${JSON.stringify({ id, type: 'input_sent' })}\n`);
        }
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
    const call = async (
      name: string,
      args: Record<string, unknown>,
    ): Promise<{ text: string; images: unknown[] }> => {
      const answered = await server.request('tools/call', { name, arguments: args });
      return {
        text: textOf(answered) ?? '',
        images: asArray(get(answered, 'result', 'content'))
          .filter((chunk) => get(chunk, 'type') === 'image')
          .map((chunk) => get(chunk, 'data')),
      };
    };
    const capture = (args: Record<string, unknown>): Promise<{ text: string; images: unknown[] }> =>
      call('runtime_capture', args);
    const sent = sheets.map((sheet) => sheet.toString('base64'));

    const early = await capture({
      op: 'clip',
      seconds: 2,
      onNextCall: true,
      outputPath: join(outside, 'a.png'),
    });
    assert.match(early.text, /^A clip with onNextCall sends no sheets yet/, early.text);

    writeFileSync(join(outside, 'taken-2.png'), 'kept');
    const taken = await capture({ op: 'clip', seconds: 3, outputPath: join(outside, 'taken.png') });
    assert.match(taken.text, /taken-2\.png, which already exists/, taken.text);
    const inside = await capture({ op: 'clip', seconds: 2, outputPath: join(project, 'walk.png') });
    assert.match(inside.text, /walk\.png is inside the project/, inside.text);
    assert.deepEqual(commands, [], 'and the game was asked for none of them');

    const inOneCall = await capture({ op: 'clip', seconds: 2 });
    assert.deepEqual(inOneCall.images, sent, inOneCall.text);
    assert.match(
      inOneCall.text,
      /^Clip captured: 2 frames, on 2 sheets\. Read each left to right and top to bottom\. The number over a frame is its time in seconds of the game's own time\.\nSheet 1, 1600x900: 0\.00, 0\.13\nSheet 2, 1600x900: \nCalls sent while it recorded: runtime_input key at 0\.10 s \(keycode "Space"\)\nAt 0\.13 s: \/root\/Walker was freed$/,
      inOneCall.text,
    );

    const started = await capture({ op: 'clip', seconds: 2, onNextCall: true });
    assert.equal(get(JSON.parse(started.text), 'clip'), 1, started.text);
    await call('runtime_input', { op: 'key', keycode: 'Space' });
    const collected = await capture({ op: 'collect', clip: 1, outputPath: join(outside, 'walk.png') });
    assert.deepEqual(collected.images, sent, collected.text);
    assert.deepEqual(
      [1, 2].map((number) => readFileSync(join(outside, `walk-${String(number)}.png`))),
      sheets,
      `the sheets are saved numbered: ${collected.text}`,
    );
    assert.match(
      collected.text,
      /Sheet 1, .*Saved to .*walk-1\.png\nSheet 2, .*Saved to .*walk-2\.png/,
      collected.text,
    );
    assert.deepEqual(commands.slice(-3), ['capture_clip', 'inject_key', 'collect_clip']);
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

function answerAClip(socket: Socket, request: unknown, sheets: readonly Buffer[]): void {
  const base = text(get(request, 'params', 'output_path')).replace(/\.png$/, '');
  const saved = sheets.map((sheet, at) => {
    const path = `${base}-${String(at + 1)}.png`;
    writeFileSync(path, sheet);
    return { type: 'screenshot_file', width: 1600, height: 900, path };
  });
  socket.write(
    `${JSON.stringify({
      id: get(request, 'id'),
      type: 'clip_sheets',
      clip: 1,
      sheets: saved,
      times: [0, 0.13],
      calls: [{ call: 'runtime_input key', keycode: 'Space', at: 0.1 }],
      notes: ['At 0.13 s: /root/Walker was freed'],
    })}\n`,
  );
}

function answerACaptureWithTwoFiles(
  socket: Socket,
  request: unknown,
  jpeg: { readonly bytes: Buffer | null; readonly named: 'beside' | 'elsewhere' },
  png: Buffer,
  elsewhere: string,
): void {
  const path = text(get(request, 'params', 'output_path'));
  writeFileSync(path, png);
  const beside = path.replace(/\.png$/, '.jpg');
  if (jpeg.bytes !== null) {
    writeFileSync(beside, jpeg.bytes);
  }
  socket.write(
    `${JSON.stringify({
      id: get(request, 'id'),
      type: 'screenshot_file',
      path,
      jpegPath: jpeg.named === 'beside' ? beside : elsewhere,
      width: 40,
      height: 25,
      format: 'png',
    })}\n`,
  );
}
