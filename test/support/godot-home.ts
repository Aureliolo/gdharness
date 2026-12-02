/**
 * Points this test process and every engine it starts at a Godot data home of its own, as a side
 * effect of import, so a suite's editors never rewrite the editor settings others read. Set on the
 * process because fixtures start engines in a dozen ways. macOS reads only HOME, so it is left alone.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

if (process.platform !== 'darwin') {
  const home = mkdtempSync(join(tmpdir(), 'gdharness-test-godot-home-'));
  if (process.platform === 'win32') {
    process.env['APPDATA'] = home;
  } else {
    process.env['XDG_DATA_HOME'] = join(home, 'data');
    process.env['XDG_CONFIG_HOME'] = join(home, 'config');
  }
  process.once('exit', () => {
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {
      // An engine still running holds files in it, and the temporary folder is swept later.
    }
  });
}
