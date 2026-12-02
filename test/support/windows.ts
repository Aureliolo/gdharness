import { runHidden } from '../../src/spawn.js';

export async function pidsWithCommandLine(image: string, fragment: string): Promise<number[]> {
  const { stdout } = await runHidden(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Get-CimInstance Win32_Process -Filter "Name like '${image}%'" | Where-Object { $_.CommandLine -like '*${fragment.replaceAll("'", "''")}*' } | ForEach-Object { $_.ProcessId }`,
    ],
    { timeout: 60_000 },
  );
  return stdout
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}
