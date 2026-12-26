import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { askProcessTable } from '../../src/process-table.js';
import {
  couldStillBeTheRecordedRun,
  judgeRun,
  readWindowsCommandLine,
  runningAs,
  whyNotStillTheRecordedRun,
  whyNotTheRun,
} from '../../src/run-record.js';
import { spawnHidden } from '../../src/spawn.js';
import { delay } from '../support/regression/waiting.js';

export async function testAPidIsNotAnIdentity(): Promise<void> {
  const stillTheRecordedRun = async (
    record: Parameters<typeof whyNotStillTheRecordedRun>[0],
  ): Promise<boolean> => (await whyNotStillTheRecordedRun(record)) === null;
  const marker = join(tmpdir(), `gdharness-identity-${process.pid}`);
  const held = spawnHidden(process.execPath, ['--eval', 'setTimeout(() => {}, 120_000)', marker], {
    stdio: 'ignore',
  });
  const pid = held.pid ?? 0;
  assert.ok(pid > 0, 'the fixture needs a process to ask about');
  const record = {
    pid,
    transcript: join(tmpdir(), 'none.log'),
    startedAt: Date.now(),
    startedBy: Date.now(),
    projectPath: marker,
    arguments: [marker],
    command: process.execPath,
  };
  try {
    const until = Date.now() + 10_000;
    while ((await runningAs(pid)) === null && Date.now() < until) {
      await delay(100);
    }
    assert.ok(
      (await runningAs(pid)) !== null,
      `this platform never answered about pid ${pid}, so nothing below is askable`,
    );

    const began = (await runningAs(pid))?.startedAt;
    assert.ok(
      began !== undefined && Date.now() - began >= 0 && Date.now() - began < 120_000,
      `this platform should say when pid ${pid} started; it said ${String(began)}`,
    );

    // macOS's ps prints lstart in the caller's locale, which Date.parse cannot read.
    const locale = { all: process.env['LC_ALL'], lang: process.env['LANG'] };
    process.env['LC_ALL'] = 'ru_RU.UTF-8';
    process.env['LANG'] = 'ru_RU.UTF-8';
    try {
      assert.equal(
        (await runningAs(pid))?.startedAt,
        began,
        'and says it the same way under a locale whose dates are not in English',
      );
    } finally {
      for (const [name, value] of [
        ['LC_ALL', locale.all],
        ['LANG', locale.lang],
      ] as const) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }

    assert.equal(
      await stillTheRecordedRun(record),
      true,
      'the process the record describes is the one running',
    );
    assert.equal(
      await couldStillBeTheRecordedRun(record),
      true,
      'and it is one to go on calling running, which is the weaker question',
    );
    assert.equal(
      await couldStillBeTheRecordedRun({ ...record, endedAt: Date.now() }),
      false,
      'a run whose note says it ended is over, whatever runs under its pid now',
    );
    assert.equal(
      await stillTheRecordedRun({ ...record, command: join('nowhere', 'godot.exe') }),
      false,
      'a pid running something else is not this run, however alive it is',
    );
    if ((await runningAs(pid))?.kind === 'commandLine') {
      assert.equal(
        await stillTheRecordedRun({ ...record, projectPath: join(tmpdir(), 'another-project') }),
        false,
        'nor is the same engine on another project, which shares this record directory',
      );
    }
    assert.equal(
      await stillTheRecordedRun({ ...record, pid: 999_999_999 }),
      false,
      'and a pid nobody holds is nothing to signal',
    );

    const answers = { image: { kind: 'image', text: basename(process.execPath) } } as const;
    const elsewhere = { ...record, projectPath: join(tmpdir(), 'another-project') };
    assert.equal(
      judgeRun(elsewhere, answers.image, 'confirmed'),
      false,
      'an executable name is not a confirmation of which project it was started for',
    );
    assert.equal(
      judgeRun(elsewhere, answers.image, 'possible'),
      true,
      'and picking a run back up asks the weaker question, so a bench stays running',
    );
    assert.equal(
      judgeRun(elsewhere, null, 'possible'),
      false,
      'and an operating system that will not answer is never a yes',
    );
  } finally {
    held.kill();
    await new Promise((done) => {
      held.once('exit', done);
    });
  }

  assert.equal(await stillTheRecordedRun(record), false, 'a run that has ended is not still the run');
}

export async function testACommandLineNotGivenInTimeIsAskedAgain(): Promise<void> {
  const answer = '1790690400000\nGodot.exe\nGodot.exe --path C:/game res://main.tscn';
  const budgets: number[] = [];
  const slowThenAnswering = (_script: string, withinMs: number): Promise<string> => {
    budgets.push(withinMs);
    return budgets.length === 1
      ? Promise.reject(new Error(`PowerShell did not answer within ${withinMs}ms`))
      : Promise.resolve(answer);
  };
  assert.deepEqual(
    await readWindowsCommandLine(4242, slowThenAnswering),
    { answer },
    'a question that ran out of time is asked again and its answer taken',
  );
  assert.ok(
    budgets.length === 2 && (budgets[1] ?? 0) > (budgets[0] ?? 0),
    `the second with longer, since the first showed the machine is slow: ${budgets.join(', ')}`,
  );

  const never = (_script: string, withinMs: number): Promise<string> =>
    Promise.reject(new Error(`PowerShell did not answer within ${withinMs}ms`));
  assert.deepEqual(
    await readWindowsCommandLine(4242, never),
    { unread: 'PowerShell did not answer within 45000ms' },
    'and when neither answers, why is kept for the refusal to say',
  );

  let asked = 0;
  const empty = (): Promise<string> => {
    asked += 1;
    return Promise.resolve('');
  };
  assert.deepEqual(await readWindowsCommandLine(4242, empty), { answer: '' });
  assert.equal(asked, 1, 'an empty answer is Windows answering, so it is not asked again');
}

export async function testASystemProcessIsNamedAndDatedFromTheProcessTable(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const table = (await askProcessTable('Table()', 60_000)).split('\n');
  const hidden = table.flatMap((line) => {
    const found = /^(\d+) \d+ ([1-9]\d*) *\r?$/.exec(line);
    return found === null ? [] : [{ pid: Number(found[1]), startedAt: Number(found[2]) }];
  });
  const [one] = hidden;
  assert.ok(one !== undefined, 'Windows hides the command line of some system process');
  const said = await runningAs(one.pid);
  assert.equal(said?.kind, 'image', JSON.stringify(said));
  assert.match(said.text, /\S/);
  assert.equal(said.startedAt, one.startedAt, 'its start tells it from a run whose number it took');
}

export function testTheEditorHoldingAProjectIsNotARunOfIt(): void {
  const project = join(tmpdir(), 'gdharness-editor-vs-run');
  const engine = join(tmpdir(), 'engines', 'Godot_v4.5-stable_win64.exe');
  const now = Date.now();
  const record = {
    pid: 4242,
    transcript: join(tmpdir(), 'none.log'),
    startedAt: now,
    startedBy: now,
    projectPath: project,
    arguments: ['--path', project],
    command: engine,
  };
  const asked = (line: string): { kind: 'commandLine'; text: string } => ({
    kind: 'commandLine',
    text: line,
  });

  assert.equal(
    judgeRun(record, asked(`${engine} --path ${project} res://main.tscn`), 'confirmed'),
    true,
    'a game of this project under this record is the run, which is what makes the refusals below mean anything',
  );

  for (const flag of ['-e', '--editor']) {
    assert.equal(
      judgeRun(
        record,
        asked(`${engine} ${flag} --path ${project} --lsp-port 6005 --dap-port 6006`),
        'confirmed',
      ),
      false,
      `an editor of the same project (${flag}) is not the run, so nothing may be signalled at its pid`,
    );
    assert.equal(
      judgeRun(record, asked(`${engine} ${flag} --path ${project}`), 'possible'),
      false,
      `nor is it a run to be picked back up and reported as the game (${flag})`,
    );
  }

  const worker = `${engine} --headless --log-file user://slices/slice-7.log --path ${project} res://bench.tscn`;
  assert.equal(
    judgeRun(record, { ...asked(worker), startedAt: record.startedAt + 600_000 }, 'confirmed'),
    false,
    'a worker engine that started ten minutes into this run is not this run, so nothing may be signalled at it',
  );
  assert.equal(
    judgeRun(record, { ...asked(worker), startedAt: record.startedAt + 200 }, 'confirmed'),
    true,
    'and a process that started when this run did is still the run, whatever else it carries',
  );
  assert.equal(
    judgeRun(record, { ...asked(worker), startedAt: record.startedAt + 600_000 }, 'possible'),
    false,
    'nor is it a run to be picked back up and reported as still going',
  );
  assert.equal(
    judgeRun(record, { ...asked(worker), startedAt: record.startedAt + 200 }, 'possible'),
    true,
    'while the run itself is still one to pick back up',
  );
  assert.equal(
    judgeRun(record, { ...asked(worker), startedAt: record.startedAt + 30_000 }, 'confirmed'),
    false,
    'a worker that took the number half a minute in is not a five-second run, so nothing may be signalled at it',
  );
  assert.equal(
    judgeRun(record, asked(worker), 'confirmed'),
    true,
    'and a platform that gives no start time is no worse off than before it was asked',
  );

  const slow = { ...record, startedBy: record.startedAt + 14_000 };
  const launchedLate = { ...asked(worker), startedAt: record.startedAt + 13_500 };
  assert.equal(
    judgeRun(record, launchedLate, 'confirmed'),
    false,
    'measured from the ask alone, an engine a slow launch started late reads as another process',
  );
  assert.equal(
    judgeRun(slow, launchedLate, 'confirmed'),
    true,
    'and measured from when its pid came back it is the run, so its own stop ends it',
  );
  assert.equal(
    judgeRun(slow, { ...asked(worker), startedAt: slow.startedBy + 30_000 }, 'confirmed'),
    false,
    'while a process that took the number after the run is still not the run',
  );
  assert.match(
    whyNotTheRun(record, launchedLate, 'confirmed') ?? '',
    /^that process started 14 seconds after the run had$/,
    'and a refusal on the start says that is the property that disagreed',
  );

  assert.match(
    whyNotTheRun(
      record,
      { kind: 'image', text: engine, unread: 'PowerShell did not answer within 15000ms' },
      'confirmed',
    ) ?? '',
    /named only its executable and not its command line \(PowerShell did not answer within 15000ms\)/,
    'the refusal carries why the command line was not read',
  );

  const named = join(tmpdir(), 'gdharness--editor-demo');
  assert.equal(
    judgeRun(
      { ...record, projectPath: named, arguments: ['--path', named] },
      asked(`${engine} --path ${named} res://main.tscn`),
      'confirmed',
    ),
    true,
    'a project named for the flag is not an editor, and its game is still endable',
  );
}
