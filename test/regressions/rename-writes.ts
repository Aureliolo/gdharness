import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renameSymbol } from '../../src/rename-symbol.js';
import type { Rewrite } from '../../src/rewrites.js';
import { applyRewrites } from '../../src/rewrites.js';
import { asArray, get, text } from '../support/json.js';
import { heldOpenByAReader, metTheHold, untilTheReaderIsInTime } from '../support/regression/held-reader.js';
import {
  engineSaying,
  NO_LANGUAGE_SERVER,
  RENAME_FIXTURE,
  renameProject,
  renameProjectWith,
  renameReadings,
} from '../support/regression/rename-projects.js';

export async function testAnIgnoredFolderIsListedAndLeftUnchanged(): Promise<void> {
  const mod = ['extends "res://told.gd"', '', 'var made: Told = Told.new()', ''].join('\n');
  const project = renameProjectWith({ 'sdk/.gdignore': '', 'sdk/mod.gd': mod });
  try {
    const outcome = await renameSymbol(
      {
        projectPath: project,
        scriptPath: join(project, 'told.gd'),
        symbol: 'Told',
        newName: 'Phrasing',
        newScriptPath: join(project, 'speech', 'phrasing.gd'),
      },
      { namesTaken: engineSaying(), ...NO_LANGUAGE_SERVER },
    );
    assert.ok(outcome.ok, `the rename was refused: ${JSON.stringify(outcome)}`);
    const { changed, left } = renameReadings(outcome.report);
    assert.ok(changed.includes('res://told.gd:1'), `the declaration is changed: ${JSON.stringify(changed)}`);
    assert.ok(
      !changed.some((one) => one.startsWith('res://sdk/')),
      `nothing under sdk is changed: ${JSON.stringify(changed)}`,
    );
    assert.deepEqual(
      left.filter((one) => one.startsWith('res://sdk/')),
      ['res://sdk/mod.gd:1:ignored', 'res://sdk/mod.gd:3:ignored'],
      'the path the script moved from and the use of the class, each once',
    );
    const why = asArray(get(outcome.report, 'leftAlone'))
      .filter((one) => text(get(one, 'kind')) === 'ignored')
      .map((one) => text(get(one, 'why')));
    assert.equal(why.length, 2, `a line naming the class twice is listed once: ${JSON.stringify(why)}`);
    assert.ok(
      why.every((said) => said.includes('.gdignore')),
      `each says why it was left: ${JSON.stringify(why)}`,
    );
    applyRewrites(outcome.rewrites);
    assert.ok(existsSync(join(project, 'speech', 'phrasing.gd')), 'the script moved');
    assert.equal(readFileSync(join(project, 'sdk', 'mod.gd'), 'utf8'), mod);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export async function testAMovedScriptIsNamedByItsNewPathEverywhere(): Promise<void> {
  const project = renameProject();
  const linked = `${project}-linked`;
  symlinkSync(project, linked, 'junction');
  try {
    writeFileSync(join(project, 'helper.gd'), 'extends Node\n');
    writeFileSync(
      join(project, 'told.gd'),
      `${RENAME_FIXTURE['told.gd']}\nconst HELPER := preload("helper.gd")\n`,
    );
    const outcome = await renameSymbol(
      {
        projectPath: linked,
        scriptPath: join(linked, 'told.gd'),
        symbol: 'Told',
        newName: 'Phrasing',
        newScriptPath: join(linked, 'words', 'phrasing.gd'),
      },
      { namesTaken: engineSaying(), ...NO_LANGUAGE_SERVER },
    );
    assert.ok(outcome.ok, `the move was refused: ${JSON.stringify(outcome)}`);
    applyRewrites(outcome.rewrites);
    assert.ok(!existsSync(join(project, 'told.gd')) && !existsSync(join(project, 'told.gd.uid')));
    assert.equal(readFileSync(join(project, 'words', 'phrasing.gd.uid'), 'utf8'), 'uid://btold\n');
    const moved = readFileSync(join(project, 'words', 'phrasing.gd'), 'utf8');
    assert.match(moved, /^class_name Phrasing$/m);
    assert.match(
      moved,
      /preload\("\.\.\/helper\.gd"\)/,
      'a relative path in the moved script still names its file',
    );
    const user = readFileSync(join(project, 'user.gd'), 'utf8');
    assert.match(user, /preload\("res:\/\/words\/phrasing\.gd"\)/);
    assert.match(user, /preload\("words\/phrasing\.gd"\)/, 'a relative path stays relative');
    assert.match(
      readFileSync(join(project, 'project.godot'), 'utf8'),
      /Speaker="\*res:\/\/words\/phrasing\.gd"/,
    );
    assert.match(readFileSync(join(project, 'data.tres'), 'utf8'), /path="res:\/\/words\/phrasing\.gd"/);
    assert.match(
      readFileSync(join(project, 'notes.md'), 'utf8'),
      /res:\/\/told\.gd/,
      'prose keeps the old path',
    );
    assert.ok(
      asArray(get(outcome.report, 'leftAlone')).some(
        (one) =>
          text(get(one, 'file')) === 'res://notes.md' &&
          text(get(one, 'why')).includes('names res://told.gd'),
      ),
      'and says it did',
    );
  } finally {
    rmSync(linked, { force: true });
    rmSync(project, { recursive: true, force: true });
  }
}

export async function testARenameWritesEveryFileOrNone(): Promise<void> {
  const project = renameProject();
  try {
    const plan = async (): Promise<Rewrite[]> => {
      const outcome = await renameSymbol(
        {
          projectPath: project,
          scriptPath: join(project, 'told.gd'),
          symbol: 'Told',
          newName: 'Phrasing',
          newScriptPath: null,
        },
        { namesTaken: engineSaying(), ...NO_LANGUAGE_SERVER },
      );
      assert.ok(outcome.ok);
      return outcome.rewrites;
    };
    const first = await plan();
    writeFileSync(join(project, 'user.gd'), `${RENAME_FIXTURE['user.gd']}# edited meanwhile\n`);
    assert.throws(() => {
      applyRewrites(first);
    }, /res:\/\/user\.gd changed on disk while the rename was being worked out, so nothing was written/);
    assert.equal(
      readFileSync(join(project, 'loud.gd'), 'utf8'),
      RENAME_FIXTURE['loud.gd'],
      'nothing was written',
    );

    const second = await plan();
    const last = second.at(-1);
    assert.ok(last !== undefined);
    const blocked = { ...last, writeTo: join(project, 'blocked', 'file.gd') };
    writeFileSync(join(project, 'blocked'), 'a file where a directory has to be');
    assert.throws(() => {
      applyRewrites([...second.slice(0, -1), blocked]);
    });
    for (const rewrite of second.slice(0, -1)) {
      assert.equal(readFileSync(rewrite.absolute, 'utf8'), rewrite.before, `${rewrite.path} was put back`);
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

const HELD_RENAME = {
  'a.gd': 'old a\n',
  'b.gd': 'old b\n',
  'b.gd.uid': 'uid://b\n',
};

function heldRenameProject(): { project: string; rewrites: Rewrite[] } {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-rename-'));
  for (const [name, content] of Object.entries(HELD_RENAME)) {
    writeFileSync(join(project, name), content);
  }
  const rewrite = (name: string, writeTo: string, after: string): Rewrite => ({
    path: `res://${name}`,
    absolute: join(project, name),
    before: `old ${name[0] ?? ''}\n`,
    after,
    writeTo: join(project, writeTo),
  });
  return { project, rewrites: [rewrite('a.gd', 'a.gd', 'new a\n'), rewrite('b.gd', 'c.gd', 'new c\n')] };
}

function filesOf(project: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(project).map((name) => [name, readFileSync(join(project, name), 'utf8')]),
  );
}

export async function testAFileHeldForAMomentIsStillRenamed(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('held rename regression ran on Windows alone: elsewhere no rename is refused');
    return;
  }
  for (const held of Object.keys(HELD_RENAME)) {
    await untilTheReaderIsInTime(async () => await renamedPastAHold(held));
  }
}

async function renamedPastAHold(held: string): Promise<boolean> {
  const { project, rewrites } = heldRenameProject();
  const reached: [string, string] =
    held === 'a.gd' ? [join(project, 'a.gd.gdharness-rename'), 'new a'] : [join(project, 'c.gd'), 'new c'];
  try {
    const reader = await heldOpenByAReader(join(project, held), 'Read', 300, 'ReadWrite', {
      releases: { seen: reached },
    });
    const met = await metTheHold(reader, () => {
      applyRewrites(rewrites);
    });
    if (!met) {
      return false;
    }
    assert.deepEqual(
      filesOf(project),
      { 'a.gd': 'new a\n', 'c.gd': 'new c\n', 'c.gd.uid': 'uid://b\n' },
      `${held} held for a moment`,
    );
    return true;
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export async function testAFileThatStaysHeldRefusesTheRenameAndLeavesNothingHalfDone(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('stuck rename regression ran on Windows alone: elsewhere no rename is refused');
    return;
  }
  for (const held of Object.keys(HELD_RENAME)) {
    const { project, rewrites } = heldRenameProject();
    try {
      const reader = await heldOpenByAReader(join(project, held), 'Read', undefined, 'Read');
      try {
        assert.throws(
          () => {
            applyRewrites(rewrites);
          },
          /EPERM|EACCES|EBUSY/,
          `${held} stays held`,
        );
      } finally {
        await reader.letGo();
      }
      assert.deepEqual(filesOf(project), HELD_RENAME, `${held} stays held`);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  }
}

export async function testAWrittenFileHeldForAMomentIsStillPutBack(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('held put-back regression ran on Windows alone: elsewhere no rename is refused');
    return;
  }
  await untilTheReaderIsInTime(putBackMetTheHold);
}

// False when the reader says it was too late for the put-back to outlast its hold, or says nothing.
async function putBackMetTheHold(): Promise<boolean> {
  const { project, rewrites } = heldRenameProject();
  try {
    const stuck = await heldOpenByAReader(join(project, 'b.gd'), 'Read');
    const written = await heldOpenByAReader(join(project, 'a.gd'), 'Read', 1500, 'Read', {
      opensOnce: [join(project, 'a.gd'), 'new a'],
    });
    let took: number;
    try {
      written.calls();
      const began = Date.now();
      assert.throws(() => {
        applyRewrites(rewrites);
      }, /EPERM|EACCES|EBUSY/);
      took = Date.now() - began;
    } finally {
      await written.letGo();
      await stuck.letGo();
    }
    // The put-back gives up 2000 ms after the write, so a 1500 ms hold has to start well within 500.
    const lag = written.lagMs();
    if (lag === undefined || lag > 400) {
      console.log(`the reader was late (${String(lag ?? 'nothing said')}), trying again`);
      return false;
    }
    assert.ok(took > 1300, 'the put-back met the hold and waited it out');
    assert.deepEqual(filesOf(project), HELD_RENAME);
    return true;
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}
