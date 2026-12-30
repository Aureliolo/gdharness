import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { announcementPath, readAnnouncement } from '../../src/bridge-announce.js';
import { callsInFlight, LIFECYCLE_LOG_LIMIT, writeLifecycle } from '../../src/lifecycle-log.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { skillFiles } from '../../src/skill.js';
import { asObject, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testTheLifecycleLogSaysHowAServerEnded(): Promise<void> {
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-lifecycle-'));
  const project = join(runtime, 'project');
  mkdirSync(project);
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  const log = join(runtime, 'servers.log');
  const linesOf = (pid: number | undefined): Record<string, unknown>[] =>
    (existsSync(log) ? readFileSync(log, 'utf8') : '')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => asObject(JSON.parse(line), `the log line ${line}`))
      .filter((line) => line['pid'] === pid);
  const exited = (server: ServerProcess): Promise<void> =>
    server.exited
      ? Promise.resolve()
      : new Promise((done) => {
          server.child.once('exit', () => {
            done();
          });
        });
  const servers: ServerProcess[] = [];
  const start = async (): Promise<ServerProcess> => {
    const server = new ServerProcess({ env: { GDHARNESS_RUNTIME_DIR: runtime, GDHARNESS_PROJECT: project } });
    servers.push(server);
    await server.initialize('regression-test');
    return server;
  };
  try {
    const closed = await start();
    const status = parseTextContent(
      await closed.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    assert.equal(
      get(status, 'server', 'lifecycleLog'),
      log,
      `editor_status names the log: ${JSON.stringify(get(status, 'server'))}`,
    );
    closed.child.stdin?.end();
    await exited(closed);
    const told = linesOf(closed.child.pid).filter((line) => line['event'] !== 'parent');
    assert.deepEqual(
      told.map((line) => line['event']),
      ['started', 'client', 'ended'],
      `a server whose client closed its end: ${JSON.stringify(told)}`,
    );
    const [started, client, ended] = told;
    assert.equal(get(started, 'project'), project, JSON.stringify(started));
    assert.equal(get(started, 'ppid'), process.pid, `started by this process: ${JSON.stringify(started)}`);
    assert.equal(get(client, 'client', 'name'), 'gdharness-test', JSON.stringify(client));
    assert.equal(
      get(client, 'version'),
      SERVER_VERSION,
      `the line's version is the server's: ${JSON.stringify(client)}`,
    );
    assert.equal(get(ended, 'cause'), 'stdin:end', JSON.stringify(ended));
    assert.equal(get(ended, 'client'), 'gdharness-test 1.0.0', JSON.stringify(ended));
    assert.deepEqual(get(ended, 'inFlight'), [], JSON.stringify(ended));

    if (process.platform !== 'win32') {
      const signalled = await start();
      signalled.child.kill('SIGTERM');
      await exited(signalled);
      const last = linesOf(signalled.child.pid).at(-1);
      assert.equal(get(last, 'cause'), 'SIGTERM', `a server ended by a signal: ${JSON.stringify(last)}`);
    }

    const older = await start();
    for (
      let waited = 0;
      waited < 10_000 && readAnnouncement(announcementPath(project))?.pid !== older.child.pid;
      waited += 100
    ) {
      await delay(100);
    }
    const newer = await start();
    const replaced = linesOf(newer.child.pid).find((line) => line['event'] === 'replaced');
    assert.equal(
      get(replaced, 'predecessor'),
      older.child.pid,
      `the newer names the older: ${JSON.stringify(linesOf(newer.child.pid))}`,
    );
    const wrote = (): boolean => linesOf(older.child.pid).some((line) => line['event'] === 'stoodDown');
    for (let waited = 0; waited < 30_000 && !wrote(); waited += 250) {
      await delay(250);
    }
    const superseded = linesOf(older.child.pid).at(-1);
    assert.deepEqual(
      [get(superseded, 'event'), get(superseded, 'successor')],
      ['stoodDown', newer.child.pid],
      `and the older names the newer: ${JSON.stringify(superseded)}`,
    );

    assert.deepEqual(
      callsInFlight(
        [
          { tool: 'editor_run', op: 'check', startedAt: 1_000 },
          { tool: 'editor_status', op: '', startedAt: 2_500 },
        ],
        4_000,
      ),
      [
        { tool: 'editor_run', op: 'check', runningMs: 3_000 },
        { tool: 'editor_status', runningMs: 1_500 },
      ],
      'calls in flight are named with how long each had run',
    );

    const kept = process.env['GDHARNESS_RUNTIME_DIR'];
    process.env['GDHARNESS_RUNTIME_DIR'] = runtime;
    try {
      writeFileSync(log, `${'x'.repeat(LIFECYCLE_LOG_LIMIT)}\n`);
      writeLifecycle('probe');
    } finally {
      if (kept === undefined) {
        delete process.env['GDHARNESS_RUNTIME_DIR'];
      } else {
        process.env['GDHARNESS_RUNTIME_DIR'] = kept;
      }
    }
    assert.equal(statSync(`${log}.1`).size, LIFECYCLE_LOG_LIMIT + 1, 'the full log is moved aside');
    assert.deepEqual(
      linesOf(process.pid).map((line) => line['event']),
      ['probe'],
      'and the next line starts a fresh one',
    );

    process.env['GDHARNESS_RUNTIME_DIR'] = runtime;
    try {
      writeLifecycle('real', { pid: 1, version: '0.0.0', event: 'forged', project: 'p' });
      const real = linesOf(process.pid).at(-1);
      assert.deepEqual(
        [get(real, 'event'), get(real, 'pid'), get(real, 'version') === '0.0.0', get(real, 'project')],
        ['real', process.pid, false, 'p'],
        `the line's own fields win and a free one is kept: ${JSON.stringify(real)}`,
      );
      const blocker = join(runtime, 'not-a-folder');
      writeFileSync(blocker, '');
      process.env['GDHARNESS_RUNTIME_DIR'] = join(blocker, 'inside');
      assert.doesNotThrow(() => {
        writeLifecycle('unwritable');
      }, 'a log that cannot be written is not thrown');
    } finally {
      if (kept === undefined) {
        delete process.env['GDHARNESS_RUNTIME_DIR'];
      } else {
        process.env['GDHARNESS_RUNTIME_DIR'] = kept;
      }
    }
  } finally {
    for (const server of servers) {
      await server.stop();
    }
    sweep(runtime);
  }
}

export function testTheSkillWritesNoEscapedBackticks(): void {
  const written = skillFiles('0.0.0');
  assert.ok(written.size >= 2, `the skill should write the page and its reference: ${written.size}`);
  for (const [name, contents] of written) {
    const offending = contents.split('\n').filter((line) => line.includes('\\`'));
    assert.deepEqual(offending, [], `${name} renders backslashes where it means code spans`);
    if (name.endsWith('pitfalls.md')) {
      continue;
    }
    const sentence = contents.split('\n').find((line) => line.includes('Every call takes'));
    assert.ok(sentence, `${name} should carry the generated sentence`);
    assert.match(sentence, /`projectPath`/, `${name} should render its code spans as code spans`);
  }
}

export async function testAnUnknownArgumentSaysWhichServerSaysSo(): Promise<void> {
  const server = new ServerProcess();
  try {
    await server.initialize('regression-test');
    const response = await server.request('tools/call', {
      name: 'project_settings',
      arguments: { projectPath: '/p', op: 'get', setting: 'a/b', nosuchargument: 1 },
    });
    const said = text(get(parseTextContent(response), 'error') ?? JSON.stringify(response));
    assert.match(said, /nosuchargument/, `the refusal names what was not taken: ${said}`);
    assert.match(said, /project_settings get does not take/, `and names the op it was asked of: ${said}`);
    assert.match(
      said,
      new RegExp(SERVER_VERSION.replaceAll('.', '\\.')),
      `and which server says so: ${said}`,
    );
    assert.match(said, /prefix/, `the list is what the op takes: ${said}`);
    assert.doesNotMatch(said, /frames/, `and nothing from another tool: ${said}`);

    const guessed =
      textOf(
        await server.request('tools/call', {
          name: 'project_test',
          arguments: { projectPath: '/p', suites: ['tests/a_test.gd'] },
        }),
      ) ?? '';
    assert.match(guessed, /project_test does not take suites\. It takes: /, guessed);
    assert.match(guessed, /\bpath \(string or array of strings\)/, guessed);
    assert.match(guessed, /\bfailFast \(boolean\)/, guessed);
    const unasked =
      textOf(
        await server.request('tools/call', { name: 'project_settings', arguments: { nosuchargument: 1 } }),
      ) ?? '';
    assert.match(unasked, /\bop \(get, create_project, set[^)]*\)/, unasked);
    const snaked =
      textOf(
        await server.request('tools/call', {
          name: 'project_settings',
          arguments: { project_path: '/p', op: 'get', setting: 'a/b', no_such_key: 1 },
        }),
      ) ?? '';
    assert.match(
      snaked,
      /^project_settings get does not take project_path, no_such_key\. project_path is spelled projectPath\. It takes: /,
      snaked,
    );
    for (const inherited of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
      const refusal =
        textOf(
          await server.request('tools/call', {
            name: 'project_settings',
            arguments: { projectPath: '/p', op: inherited, nosuchargument: 1 },
          }),
        ) ?? '';
      assert.match(refusal, /^project_settings does not take nosuchargument\. It takes: /, refusal);
      assert.match(
        refusal,
        /\bop \(get, create_project, set[^)]*\)/,
        `${inherited} is not an op, so the ops are listed: ${refusal}`,
      );
    }
  } finally {
    await server.stop();
  }
}
