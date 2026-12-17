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
