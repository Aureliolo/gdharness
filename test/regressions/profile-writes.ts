import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { profileFileWriter, readProfileFile, writeProfileFile } from '../../src/profile-files.js';
import { profilePath, runRecordPath, writeRunRecord } from '../../src/run-record.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { asObject, assertHolds, get, text } from '../support/json.js';
import { textOf } from '../support/json-rpc.js';
import { heldOpenByAReader, metTheHold, untilTheReaderIsInTime } from '../support/regression/held-reader.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { answeredWithin, delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

async function aReaderHolding(path: string, ms: number): Promise<ChildProcess> {
  const holder = spawnHidden(
    process.execPath,
    [
      '-e',
      `const fs = require('fs'); const fd = fs.openSync(${JSON.stringify(path)}, 'r'); console.log('held'); setTimeout(() => fs.closeSync(fd), ${String(ms)});`,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  await new Promise<void>((settle, reject) => {
    holder.stdout.once('data', () => {
      settle();
    });
    holder.once('exit', () => {
      reject(new Error('the holder exited before it held the file'));
    });
  });
  return holder;
}

export async function testAProfileIsWrittenPastAReader(): Promise<void> {
  const holding = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-profile-held-'));
  const path = join(holding, 'profile.json');
  const waiting = { connected: false, listeningSince: 1 } as const;
  const summed = (frames: number): Parameters<typeof writeProfileFile>[1] => ({
    connected: true,
    startedAt: 1,
    lastFrameAt: 2,
    frames,
    complete: false,
    functions: {},
    unreadable: 0,
  });
  const heldFor = async (ms: number): Promise<ChildProcess> => await aReaderHolding(path, ms);
  const finished = async (holder: ChildProcess): Promise<void> => {
    if (holder.exitCode === null) {
      await new Promise((settle) => {
        holder.once('exit', settle);
      });
    }
  };
  try {
    assert.equal(writeProfileFile(path, waiting), true, 'a file nobody holds is written');

    const writtenPast = (): void => {
      assert.equal(
        writeProfileFile(path, summed(5)),
        true,
        'a reader holding the file briefly is waited out',
      );
    };
    if (process.platform === 'win32') {
      await untilTheReaderIsInTime(
        async () =>
          await metTheHold(
            await heldOpenByAReader(path, 'Read', 300, 'ReadWrite', { releases: {} }),
            writtenPast,
          ),
      );
    } else {
      writtenPast();
    }
    assert.equal(get(readProfileFile(path), 'frames'), 5, 'and the file is the one written');

    const long = await heldFor(4000);
    const began = Date.now();
    const written = writeProfileFile(path, summed(9));
    const tookMs = Date.now() - began;
    await finished(long);
    assert.equal(
      written,
      process.platform !== 'win32',
      `held past the wait: refused on Windows, written elsewhere (${String(tookMs)}ms)`,
    );
    assert.equal(
      get(readProfileFile(path), 'frames'),
      process.platform === 'win32' ? 5 : 9,
      'a refused write leaves the file as it was, whole',
    );
    assert.ok(tookMs < 3000, `and gives up within its wait rather than with the holder: ${String(tookMs)}ms`);
    assert.deepEqual(
      readdirSync(holding).filter((name) => name.endsWith('.partial')),
      [],
      'leaving nothing half-written beside it',
    );
  } finally {
    sweep(holding);
  }
}

export async function testAProfiledRunsKeeperNeverSleepsForAHeldProfile(): Promise<void> {
  const holding = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-profile-writer-'));
  const path = join(holding, 'profile.json');
  const summed = (frames: number): Parameters<ReturnType<typeof profileFileWriter>['changed']>[0] => ({
    startedAt: 1,
    lastFrameAt: 2,
    frames,
    complete: false,
    functions: {},
    unreadable: 0,
  });
  const frames = (): unknown => get(readProfileFile(path), 'frames');
  let longestGapMs = 0;
  let turned = Date.now();
  const beat = setInterval(() => {
    longestGapMs = Math.max(longestGapMs, Date.now() - turned);
    turned = Date.now();
  }, 10);
  try {
    assert.equal(writeProfileFile(path, { connected: false, listeningSince: 1 }), true, 'the file is there');
    const writer = profileFileWriter(path);
    const reader = await aReaderHolding(path, 2500);
    longestGapMs = 0;
    turned = Date.now();
    writer.changed(summed(3));
    assert.ok(
      await answeredWithin(() => (frames() === 3 ? true : undefined), 15_000),
      'the totals a reader held off reach the file once it lets go',
    );
    assert.ok(
      longestGapMs < 700,
      `and the thread never slept for the held file: ${String(longestGapMs)}ms between two turns`,
    );
    if (reader.exitCode === null) {
      await new Promise((settle) => {
        reader.once('exit', settle);
      });
    }

    writer.changed(summed(4));
    writer.finish(null);
    assert.equal(frames(), 4, 'totals still waiting for their write are written as the game exits');

    const second = profileFileWriter(path);
    second.changed(summed(6));
    second.finish(summed(9));
    assert.equal(frames(), 9, 'and the totals given as it exits are the ones the file ends on');
    await delay(700);
    assert.equal(frames(), 9, 'with no earlier ones written after them');
  } finally {
    clearInterval(beat);
    sweep(holding);
  }
}

export async function testAProfiledGameIsNotHeldByAReaderOfItsProfile(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('profiled game beside a held profile regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-profile-reader-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-profile-reader-rt-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="HeldProfile"\n' +
        'run/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      [
        'extends Node',
        '',
        'var line: String = "x".repeat(4000)',
        'var started: int = 0',
        'var printed: int = 0',
        '',
        '',
        'func _ready() -> void:',
        '\tstarted = Time.get_ticks_msec()',
        '',
        '',
        'func _process(_delta: float) -> void:',
        '\tvar now: int = Time.get_ticks_msec()',
        '\tif now - printed >= 10:',
        '\t\tprinted = now',
        '\t\tprint("tick %d %s" % [now, line])',
        '\tif now - started > 6000:',
        '\t\tget_tree().quit()',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    const server = new ServerProcess({
      env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
    });
    try {
      await server.initialize('regression-test');
      const call = async (args: Record<string, unknown>): Promise<string> =>
        textOf(
          await server.request('tools/call', { name: 'editor_run', arguments: args }, ENGINE_CALL_TIMEOUT_MS),
        ) ?? '';
      const answer = await call({
        op: 'start',
        projectPath: project,
        headless: true,
        profile: true,
        runtimeWaitMs: 0,
      });
      assertHolds(answer, { started: true });
      const transcript = text(get(JSON.parse(answer) as unknown, 'transcript'));
      const path = profilePath(transcript);
      assert.ok(
        await answeredWithin(() => (readProfileFile(path)?.connected === true ? true : undefined), 30_000),
        `the game's totals reach the profile: ${answer}`,
      );
      const reader = await aReaderHolding(path, 2500);
      const waited = await call({ op: 'wait', timeoutMs: 60_000 });
      assertHolds(waited, { running: false }, `the run ended: ${waited}`);
      if (reader.exitCode === null) {
        await new Promise((settle) => {
          reader.once('exit', settle);
        });
      }
      const ticks = [...readFileSync(transcript, 'utf8').matchAll(/^tick (\d+) /gmu)].map((m) =>
        Number(m[1]),
      );
      assert.ok(ticks.length > 100, `the game printed as it ran: ${String(ticks.length)} lines`);
      const settled = ticks.filter((tick) => tick - (ticks[0] ?? 0) >= 500);
      const longest = Math.max(...settled.slice(1).map((tick, index) => tick - (settled[index] ?? tick)));
      assert.ok(
        longest < 700,
        `the game never waited for the held file: ${String(longest)}ms between two lines`,
      );
    } finally {
      await server.stop();
    }
  } finally {
    sweep(project);
    sweep(runtimeDir);
  }
}

export async function testARunNoteIsNeverReadHalfWritten(): Promise<void> {
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-whole-note-'));
  const project = join(runtimeDir, 'project');
  const had = process.env['GDHARNESS_RUNTIME_DIR'];
  process.env['GDHARNESS_RUNTIME_DIR'] = runtimeDir;
  try {
    const record = {
      pid: process.pid,
      transcript: join(runtimeDir, 'run.log'),
      startedAt: Date.now(),
      startedBy: Date.now(),
      projectPath: project,
      arguments: ['--headless', '--path', project],
      command: process.execPath,
    };
    writeRunRecord(record);
    const runs = dirname(runRecordPath(project, runtimeDir));
    const entry = join(runtimeDir, 'rewrite.ts');
    writeFileSync(
      entry,
      'import { recordRunEnded, writeEditorRunNote, writeLatestRun, writeRunRecord } from ' +
        `${JSON.stringify(resolve('src', 'run-record.ts'))};\n` +
        "import { existsSync } from 'node:fs';\n" +
        'const record = JSON.parse(process.argv[2]);\n' +
        'const stop = process.argv[3];\n' +
        'let rewrites = 0;\n' +
        'for (const end = Date.now() + 60000; Date.now() < end && !existsSync(stop); rewrites += 1) {\n' +
        '  const startedAt = record.startedAt + rewrites;\n' +
        '  writeRunRecord({ ...record, startedAt });\n' +
        '  recordRunEnded({ ...record, startedAt }, { exitCode: 0, exitSignal: null });\n' +
        '  writeEditorRunNote({ projectPath: record.projectPath, transcript: record.transcript, startedAt });\n' +
        '  writeLatestRun(record.projectPath, { projectPath: record.projectPath, pid: record.pid, startedAt });\n' +
        "  if (rewrites === 0) console.log('rewriting');\n" +
        '}\n' +
        'console.log(rewrites);\n',
    );
    const stop = join(runtimeDir, 'stop');
    const began = Date.now();
    const phases: string[] = [];
    const mark = (phase: string): void => {
      phases.push(`${phase} at ${String(Date.now() - began)}ms`);
    };
    const built = await Bun.build({
      entrypoints: [entry],
      target: 'node',
      outdir: join(runtimeDir, 'built'),
    });
    assert.ok(built.success, `the rewriter bundles: ${built.logs.map(String).join('\n')}`);
    mark('bundled');
    const rewriter = spawnHidden(
      'node',
      [join(runtimeDir, 'built', 'rewrite.js'), JSON.stringify(record), stop],
      {
        env: { ...process.env, GDHARNESS_RUNTIME_DIR: runtimeDir },
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    );
    let rewrites = '';
    const rewriting = new Promise<void>((started, failed) => {
      rewriter.stdout.on('data', (chunk: Buffer) => {
        rewrites += chunk.toString();
        if (rewrites.includes('rewriting\n')) {
          started();
        }
      });
      rewriter.once('close', () => {
        failed(new Error(`the rewriter ended before it rewrote: ${rewrites}`));
      });
    });
    const rewritten = new Promise((settle) => {
      rewriter.once('close', settle);
    });
    await rewriting;
    mark('rewriting');
    const reader = spawnHidden(
      process.execPath,
      [
        '-e',
        `const fs = require('fs'); const path = require('path'); const dir = ${JSON.stringify(runs)}; const seen = { parsed: 0 }; const notes = new Set(); const versions = new Set(); const least = Date.now() + 2000; const end = Date.now() + 30000; while (Date.now() < end && (Date.now() < least || versions.size < 10)) { for (const name of fs.readdirSync(dir)) { if (!name.endsWith('.json')) continue; try { const note = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); seen.parsed += 1; notes.add(name.split('-')[0]); versions.add(name.split('-')[0] + note.startedAt); } catch (e) { const kind = name.split('-')[0] + ' ' + (e.code ?? 'torn'); seen[kind] = (seen[kind] ?? 0) + 1; } } } seen.notes = notes.size; seen.versions = versions.size; console.log(JSON.stringify(seen));`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    let said = '';
    reader.stdout.on('data', (chunk: Buffer) => {
      said += chunk.toString();
    });
    await new Promise((settle) => {
      reader.once('close', settle);
    });
    mark('read');
    writeFileSync(stop, '');
    await rewritten;
    mark('rewriter ended');
    const count = Number(rewrites.replace('rewriting\n', ''));
    const timing = `${String(count)} rounds of rewrites; ${phases.join(', ')}`;
    if (Date.now() - began > 10_000) {
      console.log(`run note race regression took long: ${timing}`);
    }
    const seen = asObject(JSON.parse(said), 'what the reader saw');
    assert.ok(Number(seen['parsed'] ?? 0) > 100, `the reader read the notes throughout: ${said}; ${timing}`);
    assert.equal(seen['notes'], 3, `the run note, the editor-played run's and the latest run's: ${said}`);
    assert.ok(
      Number(seen['versions'] ?? 0) >= 10,
      `the reader met the notes as they were rewritten: ${said}; ${timing}`,
    );
    assert.deepEqual(
      Object.keys(seen),
      ['parsed', 'notes', 'versions'],
      `and every read parsed: ${said}; ${timing}`,
    );
  } finally {
    if (had === undefined) {
      delete process.env['GDHARNESS_RUNTIME_DIR'];
    } else {
      process.env['GDHARNESS_RUNTIME_DIR'] = had;
    }
    sweep(runtimeDir);
  }
}
