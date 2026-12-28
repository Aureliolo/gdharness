import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { exitOf } from '../../../src/alive.js';
import { spawnHidden } from '../../../src/spawn.js';

type Mark = readonly [path: string, text: string];

interface HeldReader {
  // Starts the time a reporting reader counts from: the call it is held against comes next.
  calls(): void;
  letGo(): Promise<void>;
  // Its own report, in ms: from the call to letting go or giving up, or from the mark's write to opening.
  lagMs(): number | undefined;
}

export async function heldOpenByAReader(
  path: string,
  access: 'ReadWrite' | 'Read',
  forMs?: number,
  sharing: 'ReadWrite' | 'Read' | 'None' = 'ReadWrite',
  marks: { opensOnce?: Mark; releases?: { seen?: Mark } } = {},
): Promise<HeldReader> {
  const quoted = (value: string): string => `'${value.replaceAll("'", "''")}'`;
  const signals = mkdtempSync(join(tmpdir(), 'gdharness-reader-'));
  const [go, over] = [join(signals, 'go'), join(signals, 'over')];
  const open = `$f = [IO.File]::Open(${quoted(path)}, 'Open', '${access}', '${sharing}'); `;
  // A .NET sleep: Start-Sleep's first use loads its module, which lengthens the hold past the
  // second a removal waits on a slow runner.
  const sleep = (ms: number): string => `[System.Threading.Thread]::Sleep(${String(ms)}); `;
  const exists = (file: string): string => `[IO.File]::Exists(${quoted(file)})`;
  const written = (file: string): string => `[IO.File]::GetLastWriteTimeUtc(${quoted(file)})`;
  const since = (moment: string): string => `[int]([DateTime]::UtcNow - ${moment}).TotalMilliseconds; `;
  // Run once before 'held' as well, so no look or close the hold depends on is a first use.
  // The mark's own write time is read before its text, so the lag is never counted short.
  const look = ([marked, text]: Mark): string =>
    `$m = $false; try { $w = ${written(marked)}; $m = [IO.File]::ReadAllText(${quoted(marked)}).Contains(${quoted(text)}) } catch {}; `;
  const warmed = (due: string): string =>
    `$null = ${exists(over)}; $null = ${written(go)}; ${due}${open}$f.Close(); `;
  // Ends once the mark is due, or once the call is over and the mark was never seen.
  const awaits = (due: string): string =>
    `$end = [DateTime]::UtcNow.AddSeconds(30); do { ${sleep(2)}${due}} while (-not ($m -or ${exists(over)}) -and [DateTime]::UtcNow -lt $end); `;
  const script = (): string => {
    if (marks.opensOnce !== undefined) {
      const due = look(marks.opensOnce);
      const opened = `${open}${since('$w')}${sleep(forMs ?? 30_000)}$f.Close()`;
      return `${warmed(due)}'held'; ${awaits(due)}if ($m) { ${opened} } else { ${since(written(go))}}`;
    }
    if (marks.releases !== undefined) {
      const { seen } = marks.releases;
      const due = seen === undefined ? `$m = ${exists(go)}; ` : look(seen);
      return `${warmed(due)}${open}'held'; ${awaits(due)}if ($m) { ${sleep(forMs ?? 0)}}; $f.Close(); ${since(written(go))}`;
    }
    return `${open}'held'; ${sleep(forMs ?? 30_000)}$f.Close()`;
  };
  const reader = spawnHidden('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script()], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  let printed = '';
  reader.stdout.on('data', (chunk: Buffer) => {
    printed += chunk.toString();
  });
  const drained = once(reader.stdout, 'close');
  const calls = (): void => {
    writeFileSync(go, '');
  };
  const lagMs = (): number | undefined => {
    const lag = /^(-?\d+)\r?$/m.exec(printed)?.[1];
    return lag === undefined ? undefined : Number(lag);
  };
  // A reader that reports is let run until it has, so that it can say how late it was.
  const reported = async (): Promise<void> => {
    writeFileSync(over, '');
    for (let waited = 0; lagMs() === undefined && reader.exitCode === null && waited < 10_000; waited += 5) {
      await delay(5);
    }
  };
  const letGo = async (): Promise<void> => {
    if (existsSync(go)) {
      await reported();
    }
    reader.kill();
    await exitOf(reader);
    await drained;
    rmSync(signals, { recursive: true, force: true });
  };
  try {
    await new Promise<void>((settle, fail) => {
      reader.stdout.once('data', () => {
        settle();
      });
      reader.once('exit', () => {
        fail(new Error(`the reader of ${path} ended before it held the file`));
      });
    });
  } catch (error) {
    await letGo();
    throw error;
  }
  return { calls, letGo, lagMs };
}

// Short of the second the product waits, and not read from it: a product that stopped waiting must
// fail the case, not read as a late reader.
const HELD_TOO_LONG_MS = 800;

// Runs the call against a releasing reader. False when the reader says it held on too long for a
// call that waits to get past it, whatever the call did: otherwise what the call threw is thrown.
export async function metTheHold(reader: HeldReader, call: () => unknown): Promise<boolean> {
  let threw: { error: unknown } | undefined;
  reader.calls();
  try {
    await call();
  } catch (error) {
    threw = { error };
  } finally {
    await reader.letGo();
  }
  const lag = reader.lagMs();
  if (lag !== undefined && lag > HELD_TOO_LONG_MS) {
    console.log(`the reader was late (let go after ${String(lag)} ms), trying again`);
    return false;
  }
  if (threw !== undefined) {
    throw threw.error;
  }
  return true;
}

export async function untilTheReaderIsInTime(attempt: () => Promise<boolean>): Promise<void> {
  for (let tries = 1; tries <= 5; tries += 1) {
    if (await attempt()) {
      return;
    }
  }
  assert.fail('the reader was late every time');
}
