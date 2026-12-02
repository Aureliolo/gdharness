import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { alive } from '../../../src/alive.js';
import type { DesktopStart } from '../../../src/desktop.js';
import { HIDDEN_DESKTOP, spawnOnDesktop } from '../../../src/desktop.js';
import { spawnSyncHidden } from '../../../src/spawn.js';
import { answeredWithin } from './waiting.js';

/**
 * A console program compiled into [param scratch] that writes, to the path it is given, the startup
 * information Windows gave it and whether it has a console window: `flags=… show=… console=0|1
 * desktop=…`. Compiled rather than asked of PowerShell, since Windows PowerShell started detached
 * runs nothing, and PowerShell's own startup information would be the one read.
 */
export function startupProbe(scratch: string): string {
  const probe = join(scratch, 'probe.exe');
  const source = [
    'using System;',
    'using System.IO;',
    'using System.Runtime.InteropServices;',
    'public static class Probe {',
    // Pointers rather than strings: the structure is the system's, and a marshalled string would be
    // freed on the way back, which corrupts the heap.
    '  [StructLayout(LayoutKind.Sequential)]',
    '  struct StartupInfo {',
    '    public int cb; public IntPtr reserved, desktop, title;',
    '    public int x, y, xSize, ySize, xCount, yCount, fill, flags;',
    '    public short show, reservedSize;',
    '    public IntPtr reservedBytes, input, output, error;',
    '  }',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern void GetStartupInfoW(ref StartupInfo info);',
    '  [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();',
    '  public static void Main(string[] args) {',
    '    StartupInfo info = new StartupInfo();',
    '    info.cb = Marshal.SizeOf(typeof(StartupInfo));',
    '    GetStartupInfoW(ref info);',
    '    string console = GetConsoleWindow() == IntPtr.Zero ? "0" : "1";',
    // Written beside and moved into place, because the wait below is for the file to exist and
    // WriteAllText creates it before it writes: a Windows runner read it empty in between.
    '    File.WriteAllText(args[0] + ".part", "flags=" + info.flags + " show=" + info.show + " console=" + console + " desktop=" + Marshal.PtrToStringUni(info.desktop));',
    '    File.Move(args[0] + ".part", args[0]);',
    '  }',
    '}',
  ].join('\n');
  const compiled = spawnSyncHidden(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Add-Type -TypeDefinition @'\n${source}\n'@ -OutputAssembly '${probe}' -OutputType ConsoleApplication`,
    ],
    { encoding: 'utf8' },
  );
  assert.ok(existsSync(probe), `the probe should compile: ${compiled.stdout} ${compiled.stderr}`);
  return probe;
}

/** Whether [param child] has exited within [param ms]. */
export async function exitedWithin(child: DesktopStart['child'], ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return true;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      new Promise<boolean>((settle) => {
        child.once('exit', () => {
          settle(true);
        });
      }),
      new Promise<boolean>((settle) => {
        timer = setTimeout(() => {
          settle(false);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Kills [param helper], and waits until it has gone. */
export async function killTheHelper(helper: number): Promise<void> {
  process.kill(helper);
  assert.ok(await answeredWithin(() => (alive(helper) ? undefined : true), 30_000), 'the helper is killed');
}

/** An engine that prints one line, waits [param ms] and exits with [param code]. */
export function lineThenExit(index: number, ms: number, code: number): string[] {
  return [
    '-e',
    `console.log('engine ${String(index)}'); setTimeout(() => process.exit(${String(code)}), ${String(ms)})`,
  ];
}

/** A start of [param command] through the helper in a folder of its own under [param root], its output collected. */
export function collectedStart(
  root: string,
  name: string,
  command: string,
  args: readonly string[],
  how: { desktop?: boolean; kept?: boolean } = {},
): { start: DesktopStart; text: () => string; outputEnded: Promise<void> } {
  const scratch = join(root, name);
  mkdirSync(scratch);
  const start = spawnOnDesktop(
    {
      ...(how.desktop === true ? { desktop: HIDDEN_DESKTOP } : {}),
      directory: root,
      ...(how.kept === true ? {} : { endsWithHelper: true }),
      scratch,
      exit: join(scratch, 'exit'),
    },
    command,
    args,
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let collected = '';
  const output = start.child.stdout;
  output?.on('data', (chunk: Buffer) => {
    collected += chunk.toString();
  });
  const outputEnded = new Promise<void>((settle) => {
    if (output === null) {
      settle();
      return;
    }
    output.once('end', () => {
      settle();
    });
  });
  return { start, text: () => collected, outputEnded };
}

/** Whether [param promise] settles within [param ms]. */
export async function settledWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((settle) => {
        timer = setTimeout(() => {
          settle(false);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** What a launch of [param spec] through the launcher and keeper the server uses answers. */
export function launchedThroughTheKeeper(folder: string, runtime: string, spec: object): unknown {
  mkdirSync(folder, { recursive: true });
  const answer = join(folder, 'answer.json');
  const launcher = join(folder, 'launch.mjs');
  writeFileSync(
    launcher,
    [
      `import { writeFileSync } from 'node:fs';`,
      `import { launchOutsideTheTree } from ${JSON.stringify(pathToFileURL(resolve('build', 'outside.js')).href)};`,
      `const launched = await launchOutsideTheTree(${JSON.stringify(spec)}, process.execPath, ${JSON.stringify(resolve('build', 'keeper.js'))});`,
      `writeFileSync(${JSON.stringify(answer)}, JSON.stringify(launched));`,
    ].join('\n'),
  );
  const ran = spawnSyncHidden(process.execPath, [launcher], {
    encoding: 'utf8',
    env: { ...process.env, GDHARNESS_RUNTIME_DIR: runtime },
    timeout: 90_000,
  });
  return existsSync(answer)
    ? JSON.parse(readFileSync(answer, 'utf8'))
    : { noAnswer: `${String(ran.error ?? '')} ${ran.stdout} ${ran.stderr}` };
}
