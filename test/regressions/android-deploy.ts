import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSyncHidden } from '../../src/spawn.js';
import { get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

const ADB = [
  "import { appendFileSync, readFileSync } from 'node:fs';",
  "import { dirname, join } from 'node:path';",
  'const args = process.argv.slice(2);',
  "appendFileSync(join(dirname(process.execPath), 'calls.txt'), args.join(' ') + '\\n');",
  "const asked = args[0] === '-s' ? args.slice(2).join(' ') : args.join(' ');",
  "if (asked === 'devices') console.log('List of devices attached\\n' + readFileSync(join(dirname(process.execPath), 'devices.txt'), 'utf8'));",
  "else if (asked.startsWith('shell pm list')) console.log('package:com.example.mygame uid:10123');",
  "else if (asked.startsWith('logcat')) console.log('--------- beginning of main\\nI godot: hello');",
  "else if (asked.startsWith('shell date')) console.log('1700000000');",
  "else if (asked.startsWith('shell pidof')) console.log('4321');",
  "else if (asked.startsWith('install')) console.log('Success');",
  '',
].join('\n');

export async function testAnApkIsDeployedToTheAskedForAndroidDevice(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-android-'));
  const project = join(root, 'game');
  const sdk = join(root, 'sdk', 'platform-tools');
  mkdirSync(sdk, { recursive: true });
  const adb = join(sdk, process.platform === 'win32' ? 'adb.exe' : 'adb');
  writeFileSync(join(root, 'adb.ts'), ADB);
  const built = spawnSyncHidden(
    process.execPath,
    ['build', '--compile', join(root, 'adb.ts'), '--outfile', adb],
    {
      encoding: 'utf8',
    },
  );
  assert.equal(built.status, 0, `the stand-in adb is compiled: ${built.stdout}${built.stderr}`);
  chmodSync(adb, 0o755);
  writeTree(project, {
    'project.godot': 'config_version=5\n\n[application]\nconfig/name="My Game"\n',
    'export_presets.cfg':
      '[preset.0]\n\nname="Phone"\nplatform="Android"\nexport_path="build/game.apk"\n\n[preset.0.options]\n\npackage/unique_name="com.example.$genname"\n',
    'build/game.apk': '',
  });
  const devices = (listed: string): void => {
    writeFileSync(join(sdk, 'devices.txt'), listed);
  };
  const server = new ServerProcess({ env: { ANDROID_HOME: join(root, 'sdk') } });
  const bare = new ServerProcess({
    env: { ANDROID_HOME: root, ANDROID_SDK_ROOT: root, PATH: '', LOCALAPPDATA: root, HOME: root },
  });
  const call = async (args: Record<string, unknown>, asked: ServerProcess = server) =>
    await asked.request('tools/call', {
      name: 'project_export',
      arguments: { projectPath: project, preset: 'Phone', ...args },
    });
  try {
    await server.initialize('android');
    await bare.initialize('android without adb');
    assert.match(
      textOf(await call({ op: 'deploy' }, bare)) ?? '',
      /adb was not found[\s\S]*set ANDROID_HOME/,
    );
    devices('');
    assert.match(textOf(await call({ op: 'deploy' })) ?? '', /No Android device[\s\S]*USB debugging/);
    devices('one\tunauthorized\n');
    assert.match(textOf(await call({ op: 'device_log' })) ?? '', /unauthorized[\s\S]*Unlock the phone/);
    devices('one\tdevice\ntwo\tdevice\n');
    const unpicked = textOf(await call({ op: 'deploy' })) ?? '';
    assert.match(unpicked, /2 devices are connected: one, two\./);
    assert.match(unpicked, /Give device the one to use/);

    const deployed = parseTextContent(await call({ op: 'deploy', device: 'two' }));
    assert.equal(get(deployed, 'package'), 'com.example.mygame');
    assert.equal(get(deployed, 'running'), true);
    assert.deepEqual(get(deployed, 'log'), ['I godot: hello']);

    const calls = readFileSync(join(sdk, 'calls.txt'), 'utf8').split('\n');
    assert.ok(calls.includes(`-s two install -r ${join(project, 'build', 'game.apk')}`), calls.join('\n'));
    assert.ok(calls.includes('-s two logcat -d --uid=10123 -T 1700000000.000'), calls.join('\n'));
  } finally {
    await Promise.all([server.stop(), bare.stop()]);
    sweep(root);
  }
}
