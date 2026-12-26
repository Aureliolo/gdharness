import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { defectReport, defectSignature, withoutMachinePaths } from '../../src/issues.js';

export function testADefectReportHidesTheFoldersOfTheMachine(): void {
  const made = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-redaction-'));
  // Bun on Linux and macOS reads the home folder from the user database, not HOME.
  const fakeHome = join(made, 'Users', 'Jane Doe');
  const redact = (message: string): string => withoutMachinePaths(message, fakeHome);
  try {
    const plain = join(made, 'janedoe', 'secret-game');
    const spaced = join(made, 'Jane Doe', 'secret game');
    for (const project of [plain, spaced]) {
      mkdirSync(join(project, 'scenes'), { recursive: true });
      writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    }
    mkdirSync(fakeHome, { recursive: true });
    const slashes = (path: string): string => path.replaceAll('\\', '/');
    const scene = (project: string): string => join(project, 'scenes', 'a.tscn');

    for (const [label, project] of [
      ['without a space', plain],
      ['with a space', spaced],
    ] as const) {
      assert.equal(
        redact(`ENOENT: open '${scene(project)}'`),
        `ENOENT: open '<project>${sep}scenes${sep}a.tscn'`,
        `a quoted file in a project ${label}`,
      );
      assert.equal(
        redact(`ENOENT: open ${scene(project)}`),
        `ENOENT: open <project>${sep}scenes${sep}a.tscn`,
        `a file at the end of the line in a project ${label}`,
      );
      assert.equal(
        redact(`ENOENT: scandir '${project}'`),
        "ENOENT: scandir '<project>'",
        `the project folder itself, ${label}`,
      );
      assert.equal(
        redact(`cannot list ${project}.`),
        'cannot list <project>.',
        `the project folder before a full stop, ${label}`,
      );
      assert.equal(
        redact(`ENOENT: open '${slashes(scene(project))}'`),
        `ENOENT: open '<project>/scenes/a.tscn'`,
        `a forward-slash spelling, ${label}`,
      );
    }

    const outside = join(made, 'elsewhere', 'notes.txt');
    assert.equal(
      redact(`copy ${scene(spaced)} to '${outside}'`),
      `copy <project>${sep}scenes${sep}a.tscn to '${outside}'`,
      'two paths in one line are each read for themselves',
    );

    const cache = join(fakeHome, '.cache', 'thing.json');
    assert.equal(
      redact(`EBUSY: read ${cache}`),
      `EBUSY: read ~${sep}.cache${sep}thing.json`,
      'a home folder with a space',
    );
    assert.equal(
      redact(`EBUSY: read '${cache}'`),
      `EBUSY: read '~${sep}.cache${sep}thing.json'`,
      'and the same quoted',
    );
    assert.equal(
      redact(`${fakeHome}2${sep}x`),
      `${fakeHome}2${sep}x`,
      'a folder that only begins like the home folder is kept',
    );
    if (process.platform === 'win32') {
      assert.equal(
        redact(`EBUSY: read ${slashes(cache)}`),
        'EBUSY: read ~/.cache/thing.json',
        'the home folder spelt with forward slashes',
      );
    }

    const report = defectReport('gdharness test', new Error(`ENOENT: open '${scene(spaced)}'`));
    const body = new URL(/(https:\/\/github\.com\/\S+)/u.exec(report)?.[1] ?? 'about:blank').searchParams.get(
      'body',
    );
    for (const [what, said] of [
      ['the report', report],
      ['the link body', body ?? ''],
    ] as const) {
      assert.ok(
        said.includes(`<project>${sep}scenes${sep}a.tscn`),
        `${what} names the file inside the project`,
      );
      assert.ok(
        !said.includes('Jane Doe') && !said.includes('secret game') && !said.includes(made),
        `${what} names none of the folders`,
      );
    }
  } finally {
    rmSync(made, { recursive: true, force: true });
  }

  assert.equal(
    defectSignature('editor_scene op=open', 'ENOENT: C:\\Users\\Ana Maria\\game\\main.tscn line 42'),
    defectSignature('editor_scene op=open', 'ENOENT: C:\\Users\\Bo Li\\game\\main.tscn line 7'),
    'one defect on two machines signs the same when a folder holds a space',
  );
  assert.notEqual(
    defectSignature('editor_scene op=open', 'ENOENT: C:\\Users\\Ana Maria\\game\\main.tscn line 42'),
    defectSignature('editor_scene op=open', 'EBUSY: C:\\Users\\Ana Maria\\game\\main.tscn line 42'),
    'and two different failures still differ',
  );
}
