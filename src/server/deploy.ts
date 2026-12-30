import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, extname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ToolResponse } from '../answer-json.js';
import { errorMessage } from '../errors.js';
import { envValue } from '../launch.js';
import { resolveWithinProject } from '../paths.js';
import { settingKeys } from '../resources.js';
import type { GodotServer } from '../server.js';
import { runHidden, spawnHidden } from '../spawn.js';
import { type OperationParams, readNonEmptyString } from '../tool-args.js';
import { exportPresetRefusal, type Preset, presetsIn } from './export.js';
import { checkedProject } from './project-checks.js';

const LOG_LINES = 200;
const START_MS = 5000;
const ADB_MS = 60_000;
const INSTALL_MS = 300_000;

class Refusal extends Error {
  readonly solutions: string[];

  constructor(message: string, ...solutions: string[]) {
    super(message);
    this.solutions = solutions;
  }
}

function findAdb(): string {
  const name = process.platform === 'win32' ? 'adb.exe' : 'adb';
  const standard =
    process.platform === 'win32'
      ? join(envValue('LOCALAPPDATA') ?? join(homedir(), 'AppData', 'Local'), 'Android', 'Sdk')
      : process.platform === 'darwin'
        ? join(homedir(), 'Library', 'Android', 'sdk')
        : join(homedir(), 'Android', 'Sdk');
  const sdk = (folder: string | undefined): string[] =>
    folder === undefined ? [] : [join(folder, 'platform-tools')];
  const folders = [
    ...sdk(envValue('ANDROID_HOME')),
    ...sdk(envValue('ANDROID_SDK_ROOT')),
    ...(envValue('PATH') ?? '').split(delimiter).filter((folder) => folder !== ''),
    ...sdk(standard),
  ];
  const found = folders.map((folder) => join(folder, name)).find((path) => existsSync(path));
  if (found === undefined) {
    throw new Refusal(
      'adb was not found under ANDROID_HOME, ANDROID_SDK_ROOT, PATH or the standard Android SDK folder.',
      "Install Android's SDK Platform-Tools and set ANDROID_HOME to the SDK folder that holds platform-tools, as Godot's Editor Settings > Export > Android names it",
    );
  }
  return found;
}

interface Ran {
  readonly ok: boolean;
  readonly said: string;
}

async function ran(adb: string, args: readonly string[], timeout: number = ADB_MS): Promise<Ran> {
  try {
    const { stdout, stderr } = await runHidden(adb, args, { timeout, maxBuffer: 64 * 1024 * 1024 });
    return { ok: true, said: `${stdout}${stderr}` };
  } catch (error) {
    const { stdout, stderr } = (error ?? {}) as { stdout?: unknown; stderr?: unknown };
    const said = [stdout, stderr]
      .filter((part) => typeof part === 'string')
      .join('')
      .trim();
    return { ok: false, said: said === '' ? errorMessage(error) : said };
  }
}

// The server adb starts on its first call outlives it, and would hold that call's output pipes open.
async function startAdbServer(adb: string): Promise<void> {
  await new Promise<void>((resolve) => {
    const child = spawnHidden(adb, ['start-server'], { stdio: 'ignore', timeout: ADB_MS });
    child.once('error', () => {
      resolve();
    });
    child.once('exit', () => {
      resolve();
    });
  });
}

const NOT_READY: Readonly<Record<string, string>> = {
  unauthorized: 'Unlock the phone and accept its "Allow USB debugging" question',
  offline: 'Unplug the phone and plug it in again, or restart it',
  'no permissions':
    "Give your user access to the phone's USB device with Android's udev rules, then plug it in again",
};

async function pickedDevice(adb: string, asked: string | undefined): Promise<string> {
  const listed = await ran(adb, ['devices']);
  if (!listed.ok) {
    throw new Refusal(`adb could not list the devices: ${listed.said}`, `Run "${adb} devices" to see why`);
  }
  const devices = [...listed.said.matchAll(/^(\S+)\t(no permissions|\S+)/gm)].map((found) => ({
    serial: found[1] ?? '',
    state: found[2] ?? '',
  }));
  const ready = devices.filter((one) => one.state === 'device').map((one) => one.serial);
  const wanted = asked === undefined ? devices : devices.filter((one) => one.serial === asked);
  if (asked === undefined && ready.length > 1) {
    throw new Refusal(
      `${String(ready.length)} devices are connected: ${ready.join(', ')}.`,
      'Give device the one to use',
    );
  }
  const serial = asked === undefined ? ready[0] : ready.find((one) => one === asked);
  if (serial !== undefined) {
    return serial;
  }
  const [held] = wanted;
  if (held !== undefined) {
    throw new Refusal(
      `The device ${held.serial} is ${held.state}.`,
      NOT_READY[held.state] ?? 'Start the phone normally and connect it again',
    );
  }
  if (devices.length > 0) {
    throw new Refusal(
      `No device ${String(asked)} is connected. Connected: ${devices.map((one) => one.serial).join(', ')}.`,
      'Give device one of those',
    );
  }
  throw new Refusal(
    'No Android device is connected.',
    'On the phone, turn on Developer options > USB debugging, plug it in and accept its "Allow USB debugging" question',
  );
}

/** Godot's own reading of $genname in a package name. */
function packageOf(projectPath: string, preset: Preset): string {
  let name: unknown;
  try {
    name = settingKeys(readFileSync(join(projectPath, 'project.godot'), 'utf8')).get(
      'application/config/name',
    );
  } catch {
    name = undefined;
  }
  const basename = (typeof name === 'string' ? name : '')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '')
    .replace(/^[0-9]+/, '');
  const written = preset.packageName === '' ? 'com.example.$genname' : preset.packageName;
  const packageName = written.replace('$genname', basename === '' ? 'noname' : basename);
  if (!/^[A-Za-z]\w*(\.[A-Za-z_]\w*)+$/.test(packageName)) {
    throw new Refusal(
      `The preset's package/unique_name is "${packageName}", which is no Android package name.`,
      'Set one such as com.yourname.game with project_export set_preset',
    );
  }
  return packageName;
}

interface Target {
  readonly adb: string;
  readonly device: string;
  readonly preset: Preset;
  readonly packageName: string;
}

async function targetOf(projectPath: string, args: OperationParams): Promise<Target> {
  const name = readNonEmptyString(args, 'preset') ?? '';
  const noPreset = exportPresetRefusal(projectPath, name);
  const preset = presetsIn(projectPath)?.find((one) => one.name === name);
  if (noPreset !== null || preset === undefined) {
    throw new Refusal(noPreset ?? '', 'project_export add_preset adds one with platform Android');
  }
  if (preset.platform !== 'Android') {
    throw new Refusal(
      `Preset '${name}' exports for ${preset.platform}, not Android.`,
      'Name an Android preset, or add one with project_export add_preset',
    );
  }
  const packageName = packageOf(projectPath, preset);
  const adb = findAdb();
  await startAdbServer(adb);
  const device = await pickedDevice(adb, readNonEmptyString(args, 'device'));
  return { adb, device, preset, packageName };
}

async function onDevice(target: Target, args: readonly string[], timeout?: number): Promise<Ran> {
  return await ran(target.adb, ['-s', target.device, ...args], timeout);
}

async function appUid(target: Target): Promise<string> {
  const listed = await onDevice(target, ['shell', 'pm', 'list', 'packages', '-U', target.packageName]);
  const line = listed.said.split(/\r?\n/).find((one) => one.startsWith(`package:${target.packageName} uid:`));
  const uid = /uid:(\d+)/.exec(line ?? '')?.[1];
  if (uid === undefined) {
    throw new Refusal(
      `${target.packageName} is not installed on ${target.device}${listed.ok ? '' : `: ${listed.said}`}.`,
      'project_export deploy installs it',
      "If the build's package has another name, give the preset's package/unique_name that name with project_export set_preset",
    );
  }
  return uid;
}

async function appLog(
  target: Target,
  uid: string,
  since: string | null,
): Promise<{ running: boolean; log: string[]; linesLeftOut?: number }> {
  const read = await onDevice(target, [
    'logcat',
    '-d',
    `--uid=${uid}`,
    ...(since === null ? [] : ['-T', `${since}.000`]),
  ]);
  if (!read.ok) {
    throw new Refusal(
      `The log of ${target.packageName} could not be read: ${read.said}`,
      "Reading one app's log takes a device whose logcat has --uid, so try a newer Android",
    );
  }
  const lines = read.said.split(/\r?\n/).filter((line) => line !== '' && !line.startsWith('--------- '));
  const pid = await onDevice(target, ['shell', 'pidof', target.packageName]);
  return {
    running: pid.ok && /\d/.test(pid.said),
    log: lines.slice(-LOG_LINES),
    ...(lines.length > LOG_LINES ? { linesLeftOut: lines.length - LOG_LINES } : {}),
  };
}

const INSTALL_STEPS: readonly (readonly [RegExp, string])[] = [
  [
    /UPDATE_INCOMPATIBLE|INCONSISTENT_CERTIFICATES/,
    'The installed app is signed with another key: uninstall it on the phone, which deletes its saved data, or sign with the same keystore',
  ],
  [/VERSION_DOWNGRADE/, 'Raise version/code with project_export set_preset, or uninstall the app'],
  [
    /USER_RESTRICTED|Install canceled by user/,
    'Allow "Install via USB" in Developer options and accept the phone\'s question',
  ],
  [/INSUFFICIENT_STORAGE/, 'Free some storage on the phone'],
  [
    /NO_MATCHING_ABIS/,
    "Turn on the phone's architectures/ option with project_export set_preset and export again",
  ],
  [/NO_CERTIFICATES/, 'Turn on package/signed with project_export set_preset and export again'],
];

function apkOf(projectPath: string, preset: Preset, args: OperationParams): string {
  const given = readNonEmptyString(args, 'outputPath') ?? preset.path;
  const output = resolveWithinProject(projectPath, given, { forTheEngine: true });
  if (given === '' || !output.ok) {
    throw new Refusal(
      output.ok ? `Preset '${preset.name}' stores no export path.` : output.reason,
      'Give outputPath the .apk inside the project',
    );
  }
  if (extname(output.relativePath).toLowerCase() !== '.apk') {
    throw new Refusal(
      `${output.relativePath} is not an .apk, and adb installs only those.`,
      'Export an .apk with project_export run and name it in outputPath',
    );
  }
  if (!existsSync(output.absolutePath)) {
    throw new Refusal(
      `There is no ${output.relativePath} to install.`,
      'Export it first with project_export run',
    );
  }
  return output.absolutePath;
}

async function deploy(projectPath: string, args: OperationParams): Promise<object> {
  const target = await targetOf(projectPath, args);
  const apk = apkOf(projectPath, target.preset, args);
  const installed = await onDevice(target, ['install', '-r', apk], INSTALL_MS);
  if (!installed.ok || /^Failure/m.test(installed.said)) {
    const step = INSTALL_STEPS.find(([pattern]) => pattern.test(installed.said))?.[1];
    throw new Refusal(
      `Installing on ${target.device} failed: ${installed.said.trim()}`,
      step ?? 'Check the phone for a question or a warning, then deploy again',
    );
  }
  const uid = await appUid(target);
  await onDevice(target, ['shell', 'am', 'force-stop', target.packageName]);
  const clock = await onDevice(target, ['shell', 'date', '+%s']);
  const started = await onDevice(target, [
    'shell',
    'monkey',
    '-p',
    target.packageName,
    '-c',
    'android.intent.category.LAUNCHER',
    '1',
  ]);
  if (!started.ok) {
    throw new Refusal(
      `${target.packageName} was installed but did not start: ${started.said.trim()}`,
      'Unlock the phone and deploy again',
    );
  }
  await delay(START_MS);
  const since = /^\d+/.exec(clock.said.trim())?.[0] ?? null;
  return {
    deployed: true,
    device: target.device,
    package: target.packageName,
    ...(await appLog(target, uid, since)),
  };
}

async function deviceLog(projectPath: string, args: OperationParams): Promise<object> {
  const target = await targetOf(projectPath, args);
  const uid = await appUid(target);
  return { device: target.device, package: target.packageName, ...(await appLog(target, uid, null)) };
}

export async function handleAndroid(
  server: GodotServer,
  op: 'deploy' | 'device_log',
  args: OperationParams,
): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  try {
    const run = op === 'deploy' ? deploy : deviceLog;
    return server.jsonTextResponse(await run(project.value.path, args));
  } catch (error) {
    if (error instanceof Refusal) {
      return server.createErrorResponse(error.message, error.solutions);
    }
    throw error;
  }
}
