import { once } from 'node:events';
import { exitOf } from '../../../src/alive.js';
import { spawnHidden } from '../../../src/spawn.js';

export async function heldOpenByAReader(
  path: string,
  access: 'ReadWrite' | 'Read',
  forMs?: number,
  sharing: 'ReadWrite' | 'Read' | 'None' = 'ReadWrite',
  marks: { opensOnce?: readonly [string, string]; countsFrom?: readonly [string, string] } = {},
): Promise<{ letGo(): Promise<void>; openedAfterMs(): number | undefined }> {
  const quoted = (value: string): string => `'${value.replaceAll("'", "''")}'`;
  const file = quoted(path);
  const seen = (mark: readonly [string, string] | undefined): string =>
    mark === undefined
      ? ''
      : `while (-not $(try { [IO.File]::ReadAllText(${quoted(mark[0])}).Contains(${quoted(mark[1])}) } catch { $false })) { [System.Threading.Thread]::Sleep(2) }; `;
  const open = `$f = [IO.File]::Open(${file}, 'Open', '${access}', '${sharing}'); `;
  // The mark's own write time is read before its text, so the lag is never counted short.
  const opensAfter = ([marked, text]: readonly [string, string]): string => {
    const look = `$w = [IO.File]::GetLastWriteTimeUtc(${quoted(marked)}); $m = [IO.File]::ReadAllText(${quoted(marked)}).Contains(${quoted(text)})`;
    const walked = `$m = $false; try { ${look} } catch {}; `;
    return `${walked}${open}$f.Close(); 'held'; do { [System.Threading.Thread]::Sleep(2); ${walked}} while (-not $m); ${open}[int]([DateTime]::UtcNow - $w).TotalMilliseconds; `;
  };
  const said = marks.opensOnce === undefined ? `${open}'held'; ` : opensAfter(marks.opensOnce);
  const held = `${said}${seen(marks.countsFrom)}`;
  const reader = spawnHidden(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      // A .NET sleep: Start-Sleep's first use loads its module, which lengthens the hold past the
      // second a removal waits on a slow runner.
      `${held}[System.Threading.Thread]::Sleep(${String(forMs ?? 30_000)}); $f.Close()`,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  let printed = '';
  reader.stdout.on('data', (chunk: Buffer) => {
    printed += chunk.toString();
  });
  const drained = once(reader.stdout, 'close');
  const letGo = async (): Promise<void> => {
    reader.kill();
    await exitOf(reader);
    await drained;
  };
  const openedAfterMs = (): number | undefined => {
    const lag = /^(\d+)\r?$/m.exec(printed)?.[1];
    return lag === undefined ? undefined : Number(lag);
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
  return { letGo, openedAfterMs };
}
