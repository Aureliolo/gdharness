import assert from 'node:assert/strict';
import { chmodSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { NOT_INHERITED, RESOLVED_ELSEWHERE } from '../../src/rename-member.js';
import { hook, writeWatched } from '../support/editor/hook.js';
import type { Editor } from '../support/editor/session.js';
import { asArray, asString, get } from '../support/json.js';
import { heldOpenByAReader } from '../support/regression/held-reader.js';

async function madeUnreadable(file: string): Promise<() => Promise<void>> {
  if (process.platform === 'win32') {
    const reader = await heldOpenByAReader(file, 'Read', undefined, 'None');
    return async () => {
      await reader.letGo();
    };
  }
  chmodSync(file, 0o000);
  return () => {
    chmodSync(file, 0o644);
    return Promise.resolve();
  };
}

export async function testAutoReloadMissesNoWrite({ project, printed }: Editor): Promise<void> {
  const script = join(project, 'watched', 'watched.gd');
  const before = readFileSync(script, 'utf8');
  const reloads = (): number => printed().split('reloading: res://watched/watched.gd').length - 1;
  const reloaded = async (times: number, what: string): Promise<void> => {
    for (let waited = 0; reloads() < times && waited < 5000; waited += 100) {
      await delay(100);
    }
    assert.equal(reloads(), times, `${what}:\n${printed().slice(-2000)}`);
  };
  try {
    const already = reloads();
    await hook(project, { op: 'open', path: 'res://watched/watched.tscn' });
    writeWatched(script, before.replace('LEVEL: int = 1', 'LEVEL: int = 2'));
    await reloaded(already + 1, 'a script written as its scene opened is reloaded');
    const first = statSync(script).mtime;
    writeWatched(script, before.replace('LEVEL: int = 1', 'LEVEL: int = 3'));
    utimesSync(script, first, first);
    await reloaded(already + 2, 'and one written again inside the same second');
    await delay(3000);
    assert.equal(reloads(), already + 2, 'each write reloaded once');
  } finally {
    writeWatched(script, before);
  }
}

export async function testAutoReloadLeavesAGoneScene({ call, project, printed }: Editor): Promise<void> {
  const path = 'res://leaving.tscn';
  const file = join(project, 'leaving.tscn');
  const scene = '[gd_scene format=3]\n\n[node name="Leaving" type="Node2D"]\n';
  writeFileSync(file, scene);
  await call('editor_rescan', { projectPath: project });
  try {
    const opened = await hook(project, { op: 'open', path });
    assert.ok(asArray(get(opened, 'open')).includes(path), `the scene is open: ${JSON.stringify(opened)}`);
    writeWatched(file, `${scene}\n[node name="Changed" type="Node" parent="."]\n`);
    for (let waited = 0; !printed().includes(`reloading: ${path}`) && waited < 5000; waited += 100) {
      await delay(100);
    }
    assert.ok(printed().includes(`reloading: ${path}`), `the scene is watched:\n${printed().slice(-2000)}`);
    const reopened = await hook(project, { op: 'report', path });
    assert.ok(
      asArray(get(reopened, 'open')).includes(path),
      `the reload kept its tab: ${JSON.stringify(reopened)}`,
    );
    const reloads = printed().split(`reloading: ${path}`).length;
    // A time ahead of now has the file read at every look, so the hold is sure to be looked at.
    const ahead = new Date(Date.now() + 60_000);
    utimesSync(file, ahead, ahead);
    const readable = await madeUnreadable(file);
    try {
      await delay(3000);
      assert.equal(
        printed().split(`reloading: ${path}`).length,
        reloads,
        `a scene that cannot be read is not reloaded:\n${printed().slice(-2000)}`,
      );
    } finally {
      await readable();
    }
    // Retried: on Windows the editor can still hold the file open from that reload.
    rmSync(file, { maxRetries: 20, retryDelay: 100 });
    await delay(3000);
    assert.equal(
      printed().split(`reloading: ${path}`).length,
      reloads,
      `the gone scene is not reloaded:\n${printed().slice(-2000)}`,
    );
    const tabs = await hook(project, { op: 'report', path });
    assert.ok(asArray(get(tabs, 'open')).includes(path), `and its tab stays: ${JSON.stringify(tabs)}`);
  } finally {
    writeWatched(file, scene);
  }
}

export async function testAutoReloadKeepsUnsavedEdits({ call, project, printed }: Editor): Promise<void> {
  const path = 'res://watched/watched.tscn';
  const file = join(project, 'watched', 'watched.tscn');
  const before = readFileSync(file, 'utf8');
  const count = (phrase: string): number => printed().split(phrase).length - 1;
  const held = `${path} changed on disk while the editor holds unsaved changes to it`;
  const reloaded = `reloading: ${path}`;
  const heldBefore = count(held);
  const reloadedBefore = count(reloaded);
  try {
    const edited = await hook(project, { op: 'edit', path, node: 'Unsaved' });
    assert.ok(
      asArray(get(edited, 'unsaved')).includes(path),
      `the edit is unsaved: ${JSON.stringify(edited)}`,
    );
    writeWatched(file, `${before}\n[node name="Outside" type="Node" parent="."]\n`);
    for (let waited = 0; count(held) === heldBefore && waited < 5000; waited += 100) {
      await delay(100);
    }
    assert.equal(count(held), heldBefore + 1, `the change is said:\n${printed().slice(-2000)}`);
    assert.equal(count(reloaded), reloadedBefore, 'and the scene is not reloaded');
    const kept = await hook(project, { op: 'report', path });
    assert.deepEqual(get(kept, 'children'), ['Unsaved'], `the edit is kept: ${JSON.stringify(kept)}`);
    assert.ok(asArray(get(kept, 'unsaved')).includes(path), `and still unsaved: ${JSON.stringify(kept)}`);

    await call('scene_create', { projectPath: project, scenePath: path, op: 'save' });
    await hook(project, { op: 'open', path });
    writeWatched(file, before);
    let back: unknown = null;
    for (let waited = 0; waited < 5000; waited += 250) {
      back = await hook(project, { op: 'report', path });
      if (asArray(get(back, 'children')).length === 0) {
        break;
      }
      await delay(250);
    }
    assert.deepEqual(get(back, 'children'), [], `a saved scene takes the file in: ${JSON.stringify(back)}`);
  } finally {
    writeWatched(file, before);
  }
}

export async function testARenameFollowsTheEngine({ call, project, printed }: Editor): Promise<void> {
  const dir = join(project, 'renamed');
  await hook(project, { op: 'open', path: 'res://renamed/stage.tscn' });
  const loggedAbout = (): string[] => {
    const lines = printed().split(/\r?\n/);
    return lines
      .map((line, at) => (/^(?:SCRIPT )?ERROR:/.test(line) ? lines.slice(at, at + 3).join(' ') : ''))
      .filter((said) => said.includes('res://renamed/'));
  };
  const loggedBefore = loggedAbout();
  const autoReloaded = async (times: number): Promise<void> => {
    const said = (): number => printed().split('reloading: res://renamed/speaker.gd').length - 1;
    for (let waited = 0; said() < times && waited < 15_000; waited += 250) {
      await delay(250);
    }
    assert.ok(said() >= times, `auto_reload reloaded the open scene's script:\n${printed().slice(-3000)}`);
  };

  const member = await call('script_edit', {
    op: 'rename',
    projectPath: project,
    scriptPath: 'res://renamed/speaker.gd',
    symbol: 'speak',
    newName: 'utter',
  });
  assert.equal(get(member, 'ok'), true, `the member rename settled: ${JSON.stringify(member)}`);
  await autoReloaded(1);
  assert.deepEqual(loggedAbout(), loggedBefore, 'reloading after the member rename logged no error');
  assert.deepEqual(get(member, 'overridesRenamed'), ['res://renamed/shouter.gd'], JSON.stringify(member));
  const shouter = readFileSync(join(dir, 'shouter.gd'), 'utf8');
  assert.match(
    shouter,
    /func utter\(times: int\)[\s\S]*super\.utter\(times \* 2\)[\s\S]*\tutter\(1\)/,
    shouter,
  );
  const listener = readFileSync(join(dir, 'listener.gd'), 'utf8');
  assert.match(
    listener,
    /heard\.utter\(1\)\n\tloud\.utter\(2\)\n\tprint\(Echo\.new\(\)\.speak\(3\)\)/,
    listener,
  );
  assert.match(
    listener,
    /\tfunc speak\(times: int\) -> int:/,
    'another class with a method of the same name keeps it',
  );
  assert.match(readFileSync(join(dir, 'speaker.gd'), 'utf8'), /\tutter\(2\)\n\tcall\("speak", 1\)/);
  const left = asArray(get(member, 'leftAlone')).map(
    (one) => `${asString(get(one, 'file'))} ${asString(get(one, 'kind'))}`,
  );
  assert.ok(
    left.includes('res://renamed/speaker.gd string'),
    `the string is quoted as left: ${JSON.stringify(left)}`,
  );
  assert.deepEqual(
    get(member, 'leftAloneOtherSymbols'),
    [
      { why: NOT_INHERITED, files: [{ file: 'res://renamed/listener.gd', lines: [7] }] },
      { why: RESOLVED_ELSEWHERE, files: [{ file: 'res://renamed/listener.gd', lines: [14] }] },
    ],
    `another class's method of the same name is answered as another symbol: ${JSON.stringify(member)}`,
  );
  assert.deepEqual(
    asArray(get(member, 'editor', 'reloaded'))
      .map((one) => asString(one))
      .filter((path) => path.startsWith('res://renamed/')),
    ['res://renamed/listener.gd', 'res://renamed/shouter.gd', 'res://renamed/speaker.gd'],
    `every changed script was reloaded, the subclass after its base: ${JSON.stringify(member)}`,
  );

  const kept = await call('script_edit', {
    op: 'rename',
    projectPath: project,
    scriptPath: 'res://renamed/speaker.gd',
    symbol: 'Speaker',
    newName: 'Talker',
  });
  assert.equal(get(kept, 'ok'), true, `the class rename settled: ${JSON.stringify(kept)}`);
  assert.match(readFileSync(join(dir, 'listener.gd'), 'utf8'), /var heard: Talker = Talker\.new\(\)/);
  assert.match(readFileSync(join(dir, 'shouter.gd'), 'utf8'), /^class_name Shouter\nextends Talker\n/);
  await autoReloaded(2);
  assert.deepEqual(loggedAbout(), loggedBefore, 'reloading after the class rename logged no error');
  await hook(project, { op: 'open', path: 'res://main.tscn' });

  await call('project_settings', {
    projectPath: project,
    op: 'add_autoload',
    name: 'Speaking',
    path: 'res://renamed/speaker.gd',
  });
  const moved = await call('script_edit', {
    op: 'rename',
    projectPath: project,
    scriptPath: 'res://renamed/speaker.gd',
    symbol: 'Talker',
    newName: 'Orator',
    newScriptPath: 'res://renamed/orator.gd',
  });
  assert.equal(get(moved, 'ok'), true, `the class rename settled: ${JSON.stringify(moved)}`);
  const autoload = await call('project_settings', {
    projectPath: project,
    op: 'get',
    setting: 'autoload/Speaking',
    from: 'editor',
  });
  assert.equal(get(autoload, 'value'), '*res://renamed/orator.gd', JSON.stringify(autoload));
  assert.ok(
    asArray(get(moved, 'editor', 'settingsAdopted')).includes('autoload/Speaking'),
    JSON.stringify(get(moved, 'editor')),
  );
  await call('project_settings', { projectPath: project, op: 'remove_autoload', name: 'Speaking' });
  assert.equal(get(moved, 'editor', 'stillHolds'), undefined, JSON.stringify(moved));
  const after = await call('editor_rescan', { projectPath: project });
  assert.equal(
    get(after, 'cacheDropped'),
    undefined,
    `the editor let go of the old class, so a later scan writes nothing back: ${JSON.stringify(after)}`,
  );
  const cache = readFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'utf8');
  assert.match(cache, /"class": &"Orator",[\s\S]*?"path": "res:\/\/renamed\/orator\.gd"/);
  assert.doesNotMatch(cache, /&"(?:Speaker|Talker)"/);
  for (const script of ['shouter.gd', 'listener.gd', 'orator.gd']) {
    const diagnostics = await call('script_diagnostics', {
      projectPath: project,
      scriptPath: `res://renamed/${script}`,
    });
    assert.equal(
      get(diagnostics, 'clean'),
      true,
      `${script} reads clean afterwards: ${JSON.stringify(diagnostics)}`,
    );
  }
}
