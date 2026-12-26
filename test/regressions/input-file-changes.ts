import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eachScript } from '../../src/class-declarations.js';
import { DIGESTS_FILE, digestOf, FileDigests } from '../../src/file-digests.js';
import { isLibraryCopy } from '../../src/library-copies.js';
import { bytesOf, entriesOf, contentOf as listedContentOf, statOf } from '../../src/listed-reads.js';
import { ProjectScripts } from '../../src/project-scripts.js';
import { spawnHidden } from '../../src/spawn.js';
import { EVERY_FILE, EVERY_NAME } from '../../src/suite-input-names.js';
import { FILE_TIME_LAG_MS, SuiteInputs } from '../../src/suite-inputs.js';
import { reachedAlsoSaid } from '../../src/suite-passes.js';
import { walkSeen } from '../../src/suite-walk.js';
import { asArray, asObject } from '../support/json.js';
import { JUDGED_PROJECT } from '../support/regression/judged-project.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

export function testAComputedReadFollowsLinksAndSkipsWhatTheEngineIgnores(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-ignored-'));
  const elsewhere = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-linked-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'raw/.gdignore': '',
      'raw/a.json': '1\n',
      'fake/f.json': '1\n',
      'fake/project.godot/x.txt': '1\n',
      'demo/project.godot': 'config_version=5\n',
      'demo/d.json': '1\n',
    });
    writeTree(elsewhere, { 'shared.json': '1\n' });
    symlinkSync(elsewhere, join(project, 'linked'), 'junction');
    symlinkSync(project, join(elsewhere, 'back'), 'junction');
    const print = (): string => new SuiteInputs(new ProjectScripts(project), ['1']).printOf([EVERY_FILE]);
    const before = print();
    writeFileSync(join(elsewhere, 'shared.json'), 'changed\n');
    const linked = print();
    assert.notEqual(linked, before, 'a file in a folder a link leads to is read by a computed path');
    writeFileSync(join(project, 'raw', 'a.json'), 'changed\n');
    assert.equal(print(), linked, 'and a file in a folder holding a .gdignore is not');
    const names: string[] = [];
    walkSeen(project, new FileDigests(project), (under) => names.push(under));
    assert.deepEqual(
      names,
      ['fake/f.json', 'fake/project.godot/x.txt', 'linked/shared.json', 'project.godot'],
      'a link back up the tree is not walked again, a folder named project.godot is no project and a nested project holds nothing',
    );
    const listing = (): string => new SuiteInputs(new ProjectScripts(project), ['1']).printOf([EVERY_NAME]);
    const listed = listing();
    writeFileSync(join(project, 'demo', 'e.json'), '1\n');
    assert.equal(listing(), listed, 'a file in a nested project is no name a listing sees');
    rmSync(join(project, 'demo'), { recursive: true });
    assert.notEqual(listing(), listed, 'while the nested project is itself named');
    assert.deepEqual(
      reachedAlsoSaid([join(project, 'raw')]),
      ['.gdignore\n\na.json\nchanged\n'],
      'a folder named with --reach-also is read whole, .gdignore or not',
    );
  } finally {
    sweep(project, elsewhere);
  }
}

export async function testAFileHeldShutReadsAsChangedNow(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('held-file regression skipped: only Windows holds a file shut against readers');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-'));
  const held = join(project, 'saves', 'slot.tmp');
  const exporting = join(project, 'export', 'game.pck.tmp');
  writeTree(project, {
    'project.godot': 'config_version=5\n',
    'saves/slot.tmp': 'partial',
    'export/.gdignore': '',
    'export/game.pck.tmp': 'partial',
  });
  const holding = `$a = [System.IO.File]::Open('${held}', 'Open', 'ReadWrite', 'None'); $b = [System.IO.File]::Open('${exporting}', 'Open', 'ReadWrite', 'None'); [Console]::Out.WriteLine('held'); Start-Sleep -Seconds 60`;
  const holder = spawnHidden(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(holding, 'utf16le').toString('base64')],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  try {
    await new Promise<void>((settle, fail) => {
      holder.stdout.on('data', (chunk: Buffer) => {
        if (chunk.toString().includes('held')) {
          settle();
        }
      });
      holder.once('exit', () => {
        fail(new Error('the holder ended before it held the file'));
      });
    });
    assert.throws(() => readFileSync(held), /EBUSY/, 'the file is held shut');
    const began = Date.now();
    const walked: [string, string, number][] = [];
    walkSeen(project, new FileDigests(project), (under, digest, modified) => {
      walked.push([under, digest, modified]);
    });
    assert.deepEqual(
      walked.map(([under, digest]) => [under, digest]),
      [
        ['project.godot', digestOf('config_version=5\n')],
        ['saves/slot.tmp', 'unopened'],
      ],
      'the walk passes the held file with no content it could read, and leaves the export alone',
    );
    const slot = walked[1]?.[2] ?? 0;
    assert.ok(slot >= began, `as modified now: ${String(slot)} against ${String(began)}`);
    const inputs = new SuiteInputs(new ProjectScripts(project), ['1']);
    assert.equal(inputs.modifiedAfter([EVERY_FILE], began - 1), true, 'a computed read counts it as changed');
    assert.equal(
      inputs.modifiedAfter(['res://saves/slot.tmp'], began - 1),
      true,
      'and so does a read naming it',
    );
    const [named] = reachedAlsoSaid([held]);
    assert.match(named ?? '', /^unopened at \d+$/, 'and so does --reach-also');
  } finally {
    holder.kill();
    await new Promise((settle) => {
      if (holder.exitCode !== null) {
        settle(null);
      } else {
        holder.once('exit', settle);
      }
    });
    sweep(project);
  }
}

export function testAnInputChangedDuringARunIsSeenWhateverItsTimeStamp(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-during-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      's.gd': 'extends Node\nconst T = preload("res://t.tres")\nconst U = preload("res://u.tres")\n',
      't.tres': 'one\n',
      'u.tres': 'two\n',
    });
    const longAgo = new Date(Date.now() - 86_400_000);
    for (const name of ['project.godot', 's.gd', 't.tres', 'u.tres']) {
      utimesSync(join(project, name), longAgo, longAgo);
    }
    const inputs = (): SuiteInputs => new SuiteInputs(new ProjectScripts(project), ['1']);
    const named = inputs().inputsOf(['res://s.gd']);
    const settled = (): number => {
      const at = Date.now() + FILE_TIME_LAG_MS + 25;
      while (Date.now() < at) {
        // busy wait
      }
      return Date.now();
    };
    const since = settled();
    assert.equal(inputs().modifiedAfter(named, since), false, 'nothing is changed since');
    writeFileSync(join(project, 't.tres'), 'new!\n');
    utimesSync(join(project, 't.tres'), longAgo, longAgo);
    assert.equal(
      inputs().modifiedAfter(named, since),
      true,
      'a file replaced with the old modification time is changed',
    );
    const after = settled();
    rmSync(join(project, 'u.tres'));
    const tick = new Date(after - 16);
    utimesSync(project, tick, tick);
    assert.equal(
      inputs().modifiedAfter(named, after),
      true,
      'and a file deleted is, its folder stamped a tick early',
    );
  } finally {
    sweep(project);
  }
}

export function testAFileGoneBetweenTheListingAndTheReadIsPassedOver(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-gone-'));
  const tree = { 'a.gd': 'a', 'b.gd': 'b', 'c.gd': 'c', 'd/e.gd': 'e' };
  const takeTheRest = (kept: string): void => {
    for (const name of ['a.gd', 'b.gd', 'c.gd', 'd'].filter((one) => one !== kept)) {
      rmSync(join(project, name), { recursive: true });
    }
  };
  try {
    writeTree(project, tree);
    const walked: string[] = [];
    walkSeen(project, new FileDigests(project), (under, digest) => {
      if (walked.length === 0) {
        takeTheRest(under);
      }
      walked.push(`${under}=${digest}`);
    });
    assert.deepEqual(walked, [`a.gd=${digestOf('a')}`], 'the walk a suite print reads');

    writeTree(project, tree);
    const scripts: string[] = [];
    eachScript(project, (script, source) => {
      if (scripts.length === 0) {
        takeTheRest(script.slice('res://'.length));
      }
      scripts.push(`${script}=${source}`);
    });
    assert.equal(scripts.length, 1, `the walk over every script: ${JSON.stringify(scripts)}`);

    assert.equal(statOf(join(project, 'gone.gd')), undefined);
    assert.equal(bytesOf(join(project, 'gone.gd')), null);
    assert.equal(listedContentOf(join(project, 'gone.gd')), null);
    assert.deepEqual(entriesOf(join(project, 'gone')), []);
    const unreadable = join(project, 'a\0.gd');
    assert.throws(() => entriesOf(unreadable), { code: 'ERR_INVALID_ARG_VALUE' });
    assert.throws(() => bytesOf(unreadable), { code: 'ERR_INVALID_ARG_VALUE' });

    const copies = ['~lib.dll', '~LIB.DLL', '~lib_0.pdb', '~lib_12.pdb', '~lib.dll.aside-40-1700000000000'];
    const kept = ['lib.dll', '~notes.txt', '~lib_x.pdb', '~lib.pdb', '~other.dll', 'lib_0.pdb'];
    assert.deepEqual(
      [...copies, ...kept].filter((name) => isLibraryCopy(name, ['lib.dll', 'notes.txt'])),
      copies,
    );

    writeTree(project, { 'project.godot': 'config_version=5\n', 'bin/lib.dll': 'dll', 'bin/notes.txt': 'n' });
    const print = (): string => new SuiteInputs(new ProjectScripts(project), ['1']).printOf([EVERY_FILE]);
    const before = print();
    writeTree(project, { 'bin/~lib.dll': 'dll', 'bin/~lib_0.pdb': 'pdb' });
    assert.equal(print(), before, "an engine's copies of a library are no input");
    writeTree(project, { 'bin/~notes.txt': 'n' });
    assert.notEqual(print(), before, 'a file of the project whose name starts with ~ is one');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export async function testAnAddonIsHashedWithoutHoldingTheLoop(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-warm-'));
  try {
    const files: Record<string, string> = {
      'project.godot': 'config_version=5\n',
      'game.gd': 'extends Node\n',
    };
    for (let index = 0; index < 40; index++) {
      files[`addons/big/part${index}.tres`] = `[gd_resource type="Resource" format=3]\n# ${index}\n`;
    }
    writeTree(project, files);
    const reached = new Map([
      ['res://tests/a_test.gd', { autoloads: [], during: ['res://addons/big/part1.tres'], resident: [] }],
    ]);
    const warmed = new SuiteInputs(new ProjectScripts(project), ['1']);
    let turns = 0;
    const ticking = setInterval(() => {
      turns++;
    }, 0);
    await warmed.warm(reached);
    clearInterval(ticking);
    assert.ok(turns > 0, 'the loop ran between the addon files');
    const cold = new SuiteInputs(new ProjectScripts(project), ['1']);
    const inputs = ['res://addons/big/', 'res://game.gd'];
    assert.equal(warmed.printOf(inputs), cold.printOf(inputs), 'a warmed addon hashes as a cold one does');
    assert.equal(warmed.modifiedAfter(inputs, 0), cold.modifiedAfter(inputs, 0));
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testJudgingAPassParsesNoFileForItsLinks(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-judged-'));
  try {
    writeTree(project, JUDGED_PROJECT);
    const listing = new SuiteInputs(new ProjectScripts(project), ['1']);
    const list = listing.inputsOf(['res://tests/a_test.gd']);
    assert.ok(
      listing.counts.parsed.includes('res://tests/a_test.gd'),
      'listing what a suite reads parses its script',
    );
    const judging = new SuiteInputs(new ProjectScripts(project), ['1']);
    const print = judging.printOf(list);
    assert.equal(print, listing.printOf(list), 'the print is the same, whoever listed the files');
    assert.equal(judging.modifiedAfter(list, Date.now() + 60_000), false, 'nothing is newer than the future');
    assert.equal(judging.modifiedAfter(list, 0), true, 'and everything is newer than the start of time');
    assert.deepEqual(judging.counts.parsed, [], 'judging a pass parses no file for its links');
  } finally {
    sweep(project);
  }
}

export async function testAnUnchangedFileIsJudgedWithoutReadingItAgain(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-digests-'));
  const kept = join(project, DIGESTS_FILE);
  const table = join(project, 'data', 'table.tres');
  const lists = [[EVERY_FILE], ['res://data/table.tres', 'res://gone.gd'], ['tree:res://data/']];
  const judged = async (): Promise<string[]> => {
    const digests = new FileDigests(project);
    await digests.glance();
    const inputs = new SuiteInputs(new ProjectScripts(project), ['1'], digests);
    const prints = lists.map((list) => inputs.printOf(list));
    digests.save();
    return prints;
  };
  const dated = (): void => {
    utimesSync(table, 1_700_000_000, 1_700_000_000);
  };
  try {
    writeTree(project, { ...JUDGED_PROJECT, '.godot/keep': '' });
    dated();
    const first = await judged();
    assert.deepEqual(
      existsSync(kept) ? Object.keys(asObject(JSON.parse(readFileSync(kept, 'utf8')))) : [],
      [],
      'a file changed in the last two seconds is kept by no digest',
    );
    await delay(2_100);
    assert.deepEqual(await judged(), first, 'reading again prints the same');
    const stamps = asObject(JSON.parse(readFileSync(kept, 'utf8')));
    assert.ok('data/table.tres' in stamps, `the settled files are kept: ${Object.keys(stamps).join(', ')}`);
    assert.deepEqual(await judged(), first, 'the kept digests print the same as the bytes');

    const [size, modified, changed] = asArray(stamps['data/table.tres']);
    writeFileSync(
      kept,
      JSON.stringify({ ...stamps, 'data/table.tres': [size, modified, changed, 'another'] }),
    );
    const told = await judged();
    assert.ok(
      told.every((print, at) => print !== first[at]),
      'an unchanged file is taken at its kept digest, so no byte of it was read',
    );
    writeFileSync(kept, JSON.stringify(stamps));

    const content = readFileSync(table, 'utf8');
    writeFileSync(table, content.replace(/.$/su, '~'));
    dated();
    const edited = await judged();
    assert.ok(
      edited.every((print, at) => print !== first[at]),
      'a file rewritten at the same size is read again, though its modification time was put back',
    );
    writeFileSync(table, content);
    assert.deepEqual(await judged(), first, 'and put back, it prints as before');
    rmSync(table);
    assert.ok(
      (await judged()).every((print, at) => print !== first[at]),
      'a file gone since it was kept is missing',
    );
    writeFileSync(kept, 'not json');
    writeFileSync(table, content);
    assert.deepEqual(await judged(), first, 'a kept file that cannot be parsed costs a reading, no answer');
  } finally {
    sweep(project);
  }
}
