import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import process from 'node:process';
import pkg from '../package.json' with { type: 'json' };
import { Refusal } from '../src/errors.js';
import {
  DefectsSeen,
  defectReport,
  defectSignature,
  ENHANCEMENT_URL,
  feedbackNotice,
  withoutMachinePaths,
} from '../src/issues.js';
import { portFromEnv } from '../src/ports.js';
import { ownLine } from '../src/server-version.js';
import { spawnSyncHidden } from '../src/spawn.js';
import { asObject } from './support/json.js';

const report = defectReport('editor_scene op=open', new TypeError('Cannot read properties of undefined'));

assert.match(report, /editor_scene op=open/, 'the report should say which call failed');
assert.match(report, /Cannot read properties of undefined/, 'the report should carry the error');
assert.match(report, new RegExp(`gdharness ${pkg.version.replaceAll('.', '\\.')}`), 'and the version');
assert.match(report, new RegExp(process.platform), 'and the platform it happened on');

assert.match(report, /Send the call once more before anything else/, 'a first sighting is worth a retry');
assert.match(report, /Do not open an issue on your own initiative/, 'and hand the decision over');
assert.match(report, /ask whether you may report it/, 'by asking the user first');
assert.match(report, /no way to open an issue yourself/, 'with the case where it cannot file at all');

const twice = defectReport('editor_scene op=open', new Error('EBUSY: locked'), { seenBefore: 1 });
assert.match(twice, /Sending the call again will not change it/, 'a repeat says the retry is spent');
assert.match(twice, /this exact failure once in this session already/, 'and counts what it has seen');
assert.doesNotMatch(twice, /Send the call once more/, 'and does not also offer the retry');
assert.match(
  defectReport('editor_scene op=open', new Error('EBUSY: locked'), { seenBefore: 4 }),
  /this exact failure 4 times in this session already/,
  'and counts more than one as a number rather than as "once"',
);

const seen = new DefectsSeen();
assert.equal(seen.before('editor_scene op=open', 'EBUSY: locked'), 0, 'the first sighting is the first');
assert.equal(seen.before('editor_scene op=open', 'EBUSY: locked'), 1, 'and the second knows about it');
assert.equal(seen.before('editor_scene op=open', 'EBUSY: locked'), 2, 'and it goes on counting');
assert.equal(
  seen.before('editor_scene op=open', 'the bridge answered with no payload'),
  0,
  'a different failure in the same tool starts again',
);
assert.equal(
  seen.before('editor_script op=create', 'EBUSY: locked'),
  0,
  'and so does the same message from a different call, since the signature names both',
);
assert.equal(
  new DefectsSeen().before('editor_scene op=open', 'EBUSY: locked'),
  0,
  'and a fresh server has seen nothing, which is what makes this per session',
);

assert.match(
  defectReport('editor_scene op=open', new Error('EBUSY: locked'), { godotVersion: '4.7.2.stable' }),
  /Godot +4\.7\.2\.stable/,
  'a known engine version reaches the report',
);
assert.match(report, /Godot +not known at the point this failed/, 'and an unknown one says so');

assert.match(
  report,
  /Report it even when the cause was the project, the environment or the call, and say so/,
  'a misfiled failure should invite its own report',
);

const link = /(https:\/\/github\.com\/\S+)/.exec(report)?.[1];
assert.ok(link !== undefined, 'the report should carry a link');
const url = new URL(link);
assert.equal(url.pathname, '/Aureliolo/gdharness/issues/new', 'the link should open a new issue');
assert.equal(url.searchParams.get('template'), 'bug_report.md', 'against the bug template');
const body = url.searchParams.get('body') ?? '';
assert.match(body, /Cannot read properties of undefined/, 'the prefilled body should carry the error');
assert.match(body, /## What you did/, 'and the headings the template asks for');
assert.match(
  body,
  /gdharness should have refused with what would have worked/,
  'and leave a place to say the message itself was the mistake',
);
assert.match(
  url.searchParams.get('title') ?? '',
  /^Defect [0-9a-f]{8}: editor_scene op=open$/,
  'the title should name the signature and the call',
);

const machine = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-report-'));
try {
  const project = join(machine, 'checkout', 'secret-game');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  const gone = join(project, 'addons', 'x', '~lib.dll');
  const said = `ENOENT: no such file or directory, stat '${gone}'`;
  const filed = defectReport('gdharness test', new Error(said));
  const inside = `'<project>${sep}addons${sep}x${sep}~lib.dll'`;
  assert.ok(filed.includes(inside), `the report names the file inside the project: ${filed}`);
  assert.ok(!filed.includes(machine) && !filed.includes('secret-game'), 'and not the folders above it');
  const filedBody = new URL(/(https:\/\/github\.com\/\S+)/.exec(filed)?.[1] ?? 'about:blank').searchParams;
  assert.ok((filedBody.get('body') ?? '').includes(inside), 'and so does the link');
  assert.ok(!(filedBody.get('body') ?? '').includes(machine), 'without the folders above it');
  assert.equal(
    filedBody.get('title'),
    `Defect ${defectSignature('gdharness test', said)}: gdharness test`,
    'the signature is the one the unwritten message gives',
  );

  const cached = join(homedir(), '.cache', 'thing.json');
  assert.equal(
    withoutMachinePaths(`read ${cached}`),
    `read ~${sep}.cache${sep}thing.json`,
    'the home folder',
  );
  const outside = join(machine, 'elsewhere', 'notes.txt');
  assert.ok(
    !withoutMachinePaths(outside).startsWith('<project>') &&
      withoutMachinePaths(outside).endsWith('notes.txt'),
    'a path in no project keeps its file',
  );
  assert.equal(
    withoutMachinePaths('3/4 of addons/x.gd'),
    '3/4 of addons/x.gd',
    'and text with no absolute path',
  );
} finally {
  rmSync(machine, { recursive: true, force: true });
}

const windows = defectSignature('editor_scene op=open', 'ENOENT: C:\\Users\\ana\\game\\main.tscn line 42');
const linux = defectSignature('editor_scene op=open', 'ENOENT: /home/bo/game/main.tscn line 7');
assert.equal(windows, linux, 'one defect on two machines should sign the same');
assert.match(windows, /^[0-9a-f]{8}$/, 'a signature should be eight hex characters');
assert.notEqual(
  windows,
  defectSignature('editor_scene op=open', 'the bridge answered with no payload'),
  'two different failures should not sign the same',
);
assert.notEqual(
  windows,
  defectSignature('editor_script op=create', 'ENOENT: /home/bo/game/main.tscn line 7'),
  'the same message from two calls should not sign the same',
);

const notice: unknown = JSON.parse(feedbackNotice(250));
assert.ok(
  typeof notice === 'object' && notice !== null && 'gdharness_feedback' in notice,
  'the feedback notice should be a JSON block under one named key',
);
const feedback = asObject(notice.gdharness_feedback, 'the feedback block');
assert.match(
  String(feedback['why_here']),
  /once every 250 answers, whatever the call was\. It is not about the answer it comes with/,
  'the notice says it is periodic and not about the answer it rides on',
);
assert.equal(feedback['enhancement_url'], ENHANCEMENT_URL, 'and carry the link to open');
assert.equal(
  new URL(ENHANCEMENT_URL).searchParams.get('template'),
  'feature_request.md',
  'which should open the enhancement template',
);
assert.match(
  String(feedback['what_to_do']),
  /offer to open an enhancement issue/,
  'it should offer, not file',
);
assert.match(String(feedback['what_to_do']), /Only if they say yes/, 'and wait for a yes');
assert.match(
  String(feedback['what_to_do']),
  /a call you got wrong is not one/,
  'and say what does not count as a gap, since everything else here invites reporting',
);

process.env['GDHARNESS_TEST_PORT'] = 'banana';
assert.throws(
  () => portFromEnv('GDHARNESS_TEST_PORT', 6005),
  Refusal,
  'a port variable holding nonsense is the caller"s to fix, not a defect',
);
delete process.env['GDHARNESS_TEST_PORT'];
assert.ok(new Refusal('x') instanceof Error, 'a refusal is still an Error wherever one is caught');

const mistyped = spawnSyncHidden(process.execPath, ['src/cli.ts', 'nonsense-command'], {
  cwd: join(import.meta.dirname, '..'),
});
const said = mistyped.stderr.toString();
assert.equal(mistyped.status, 2, `a mistyped command should exit 2, said: ${said}`);
assert.match(said, /Unknown command/, 'and name what was wrong with it');
assert.doesNotMatch(said, /Do not open an issue/, 'and never read as a defect in gdharness');
const nearly = spawnSyncHidden(process.execPath, ['src/cli.ts', 'doctr'], {
  cwd: join(import.meta.dirname, '..'),
}).stderr.toString();
assert.ok(nearly.includes(`Unknown command: doctr. Did you mean doctor? Run  ${ownLine('help')}.`), nearly);

const log = join(tmpdir(), 'run', 'engine.log');
const noRoom = (code: string, path?: string): Error =>
  Object.assign(new Error(`${code}: no space left on device, rename '${log}' -> '${log}.whole'`), {
    code,
    ...(path === undefined ? {} : { path }),
  });
for (const code of ['ENOSPC', 'EDQUOT']) {
  const full = defectReport('gdharness test', noRoom(code, log), { seenBefore: 3 });
  assert.ok(
    full.startsWith(
      `No space is left on the disk holding ${log}. Free space there, then send the call again.`,
    ),
    `${code} names the disk and the fix: ${full}`,
  );
  assert.ok(full.includes(`${code}: no space left on device`), `${code} keeps the error itself`);
  assert.doesNotMatch(full, /defect|issues\/new|this exact failure/u, `${code} is no defect: ${full}`);
}
assert.ok(
  defectReport('gdharness test', noRoom('ENOSPC')).startsWith(
    'No space is left on a disk gdharness writes to. Free space there',
  ),
  'a full disk without a path still names the fix',
);
assert.match(
  defectReport('gdharness test', Object.assign(new Error('EIO: i/o error'), { code: 'EIO', path: log })),
  /That is a gdharness defect/u,
  'another failed write is still a defect',
);

console.log('issue reporting checks passed');
