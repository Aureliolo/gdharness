import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { exitOf } from '../../src/alive.js';
import { processTree } from '../../src/process-children.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { get } from '../support/json.js';
import { MetProcesses } from '../support/met.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

const FAIL_CRITICAL = 0x1;

const NO_FAULT_BOX = 0x2;

const NO_OPEN_FILE_BOX = 0x8000;

async function errorModes(): Promise<{
  of: (pid: number) => number | null;
  own: () => number;
  set: (mode: number) => void;
  close: () => void;
}> {
  const { dlopen, FFIType, ptr } = await import('bun:ffi');
  const kernel32 = dlopen('kernel32.dll', {
    GetErrorMode: { args: [], returns: FFIType.u32 },
    SetErrorMode: { args: [FFIType.u32], returns: FFIType.u32 },
    OpenProcess: { args: [FFIType.u32, FFIType.bool, FFIType.u32], returns: FFIType.ptr },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.bool },
  });
  const ntdll = dlopen('ntdll.dll', {
    NtQueryInformationProcess: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr],
      returns: FFIType.i32,
    },
  });
  const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const PROCESS_DEFAULT_HARD_ERROR_MODE = 12;
  return {
    of: (pid) => {
      const handle = kernel32.symbols.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
      if (handle === null) {
        return null;
      }
      try {
        const read = new Uint32Array(1);
        const status = ntdll.symbols.NtQueryInformationProcess(
          handle,
          PROCESS_DEFAULT_HARD_ERROR_MODE,
          ptr(read),
          4,
          null,
        );
        return status === 0 ? (read[0] ?? 0) ^ FAIL_CRITICAL : null;
      } finally {
        kernel32.symbols.CloseHandle(handle);
      }
    },
    own: () => kernel32.symbols.GetErrorMode(),
    set: (mode) => {
      kernel32.symbols.SetErrorMode(mode);
    },
    close: () => {
      kernel32.close();
      ntdll.close();
    },
  };
}

export async function testAnEngineGdharnessStartsCanHaveItsCrashReported(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('error mode regression skipped (the error mode is Windows only)');
    return;
  }
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('error mode regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const modes = await errorModes();
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-error-mode-'));
  const project = join(scratch, 'project');
  const runtime = join(scratch, 'runtime');
  const started = new MetProcesses();
  const children: ChildProcess[] = [];
  const before = modes.own();
  try {
    modes.set(before | NO_FAULT_BOX | FAIL_CRITICAL | NO_OPEN_FILE_BOX);
    assert.equal(modes.of(process.pid), modes.own(), 'the reading from outside agrees with GetErrorMode');
    assert.equal(
      (modes.of(process.pid) ?? 0) & NO_FAULT_BOX,
      NO_FAULT_BOX,
      'and sees the bit where it is set',
    );
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="ErrorMode"\n',
      'wait.gd': [
        'extends SceneTree',
        '',
        '',
        'func _initialize() -> void:',
        '\tvar at := OS.get_environment("GDHARNESS_ERROR_MODE_READY")',
        '\tvar ready := FileAccess.open(at + ".part", FileAccess.WRITE)',
        '\tready.store_string(str(OS.get_process_id()))',
        '\tready.close()',
        '\tvar _moved := DirAccess.rename_absolute(at + ".part", at)',
        '\tcreate_timer(60.0).timeout.connect(quit)',
        '',
      ].join('\n'),
      'tests/read_test.gd': [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_waits_to_be_read() -> void:',
        '\tvar at := OS.get_environment("GDHARNESS_ERROR_MODE_READY")',
        '\tvar ready := FileAccess.open(at + ".part", FileAccess.WRITE)',
        '\tready.store_string(str(OS.get_process_id()))',
        '\tready.close()',
        '\tvar _moved := DirAccess.rename_absolute(at + ".part", at)',
        '\tvar read := OS.get_environment("GDHARNESS_ERROR_MODE_READ")',
        '\tvar until := Time.get_ticks_msec() + 60000',
        '\twhile not FileAccess.file_exists(read) and Time.get_ticks_msec() < until:',
        '\t\tawait get_tree().create_timer(0.1).timeout',
        '\tassert_bool(FileAccess.file_exists(read)).is_true()',
        '',
      ].join('\n'),
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(runtime, 'runs'), { recursive: true });
    const readyPid = async (ready: string, what: string): Promise<number> => {
      for (let waited = 0; waited < 4 * ENGINE_CALL_TIMEOUT_MS && !existsSync(ready); waited += 100) {
        await delay(100);
      }
      const pid = existsSync(ready) ? Number(readFileSync(ready, 'utf8').trim()) : 0;
      assert.ok(pid > 0, `${what}: the engine started and said its pid`);
      await started.meet(pid);
      return pid;
    };
    const assertReportable = (pid: number, what: string): void => {
      const mode = modes.of(pid);
      assert.ok(mode !== null, `${what}: the platform answers for pid ${String(pid)}`);
      assert.equal(mode & NO_FAULT_BOX, 0, `${what}: a crash is reported (mode 0x${mode.toString(16)})`);
      assert.equal(
        mode & (FAIL_CRITICAL | NO_OPEN_FILE_BOX),
        FAIL_CRITICAL | NO_OPEN_FILE_BOX,
        `${what}: and no box can open (mode 0x${mode.toString(16)})`,
      );
    };
    const assertStartedBy = async (pid: number, parent: RegExp, what: string): Promise<void> => {
      const tree = await processTree();
      const parentPid = tree?.get(pid)?.parent;
      const command = parentPid === undefined ? undefined : tree?.get(parentPid)?.command;
      assert.match(
        command ?? '',
        parent,
        `${what}: started by ${String(parentPid)} ${command ?? '(not listed)'}`,
      );
    };

    const fixture: CrashReportFixture = {
      scratch,
      project,
      runtime,
      godotPath,
      started,
      children,
      readyPid,
      assertReportable,
      assertStartedBy,
    };
    for (const [runtimeName, interpreter] of [
      ['Bun', process.execPath],
      ['Node', 'node'],
    ] as const) {
      await checksAnEngineLaunchedWithAndWithoutAKeeper(fixture, runtimeName, interpreter);
      await checksTheEngineOfATestRun(fixture, runtimeName, interpreter);
    }
  } finally {
    modes.set(before);
    modes.close();
    await started.end();
    for (const child of children) {
      child.kill();
    }
    sweep(scratch);
  }
}

interface CrashReportFixture {
  scratch: string;
  project: string;
  runtime: string;
  godotPath: string;
  started: MetProcesses;
  children: ChildProcess[];
  readyPid: (ready: string, what: string) => Promise<number>;
  assertReportable: (pid: number, what: string) => void;
  assertStartedBy: (pid: number, parent: RegExp, what: string) => Promise<void>;
}

async function checksAnEngineLaunchedWithAndWithoutAKeeper(
  fixture: CrashReportFixture,
  runtimeName: string,
  interpreter: string,
): Promise<void> {
  const { scratch, project, runtime, godotPath, started, readyPid, assertReportable, assertStartedBy } =
    fixture;
  const launchOne = async (kept: boolean): Promise<void> => {
    const what = `${runtimeName}, ${kept ? 'a run its keeper holds' : 'a launch nothing holds'}`;
    const ready = join(scratch, `ready-${runtimeName}-${String(kept)}`);
    const answer = join(scratch, `launched-${runtimeName}-${String(kept)}.json`);
    const launcher = join(scratch, `launch-${runtimeName}-${String(kept)}.mjs`);
    const spec = {
      command: godotPath,
      args: ['--headless', '--path', project, '-s', 'res://wait.gd'],
      env: { ...process.env, GDHARNESS_ERROR_MODE_READY: ready },
      ...(kept
        ? {
            run: {
              transcript: join(runtime, 'runs', `${runtimeName}.log`),
              startedAt: Date.now(),
              projectPath: project,
              debugged: false,
            },
          }
        : {}),
    };
    writeFileSync(
      launcher,
      [
        `import { writeFileSync } from 'node:fs';`,
        `import { launchOutsideTheTree } from ${JSON.stringify(pathToFileURL(resolve('build', 'outside.js')).href)};`,
        `const launched = await launchOutsideTheTree(${JSON.stringify(spec)}, process.execPath, ${JSON.stringify(resolve('build', 'keeper.js'))});`,
        `writeFileSync(${JSON.stringify(answer)}, JSON.stringify(launched));`,
      ].join('\n'),
    );
    const ran = spawnSyncHidden(interpreter, [launcher], {
      encoding: 'utf8',
      timeout: 4 * ENGINE_CALL_TIMEOUT_MS,
      env: { ...process.env, GDHARNESS_RUNTIME_DIR: runtime },
    });
    const said: unknown = existsSync(answer) ? JSON.parse(readFileSync(answer, 'utf8')) : null;
    const pid = get(said, 'pid');
    assert.ok(
      typeof pid === 'number',
      `${what}: launched ${JSON.stringify(said)} ${ran.stdout} ${ran.stderr}`,
    );
    await started.meet(pid);
    assert.equal(await readyPid(ready, what), pid, `${what}: the engine is the process launched`);
    assertReportable(pid, what);
    if (kept) {
      await assertStartedBy(pid, /gdharness-desktop-[0-9a-f]{16}\.exe/i, what);
    }
  };
  for (const kept of [true, false]) {
    await launchOne(kept);
  }
}

async function checksTheEngineOfATestRun(
  fixture: CrashReportFixture,
  runtimeName: string,
  interpreter: string,
): Promise<void> {
  const { scratch, project, godotPath, children, readyPid, assertReportable, assertStartedBy } = fixture;
  const what = `${runtimeName}, gdharness test`;
  const ready = join(scratch, `ready-test-${runtimeName}`);
  const read = join(scratch, `read-test-${runtimeName}`);
  let printed = '';
  const run = spawnHidden(
    interpreter,
    [
      'build/cli.js',
      'test',
      project,
      '--slots',
      join(scratch, 'slots'),
      '--silence',
      '120',
      ...(runtimeName === 'Bun' ? ['--import'] : []),
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GODOT_PATH: godotPath,
        GDHARNESS_ERROR_MODE_READY: ready,
        GDHARNESS_ERROR_MODE_READ: read,
      },
    },
  );
  children.push(run);
  run.stdout.on('data', (chunk: Buffer) => {
    printed += chunk.toString();
  });
  run.stderr.on('data', (chunk: Buffer) => {
    printed += chunk.toString();
  });
  const exited = exitOf(run);
  const pid = await readyPid(ready, what);
  assertReportable(pid, what);
  await assertStartedBy(pid, /gdharness-desktop-[0-9a-f]{16}\.exe/i, what);
  writeFileSync(read, '');
  const { code } = await exited;
  assert.equal(code, 0, `${what}: the suite was let go and passed: ${printed}`);
}
