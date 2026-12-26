import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { theEditorHasComeBack } from '../../src/bridge-status.js';
import type { Contradicted, FailedReload, MissingMember } from '../../src/class-cache.js';
import {
  cachedClasses,
  cacheWrittenAt,
  classesNamedIn,
  contradictedDiagnostics,
  declaresMember,
  failedReloadNote,
  heldButGone,
  missingMemberIn,
  staleAnalysisNote,
  staleClassNames,
  uncachedClassNote,
  unknownTypeIn,
  unloadedTypes,
  unseenByEditor,
} from '../../src/class-cache.js';
import { createBridge } from '../../src/godot-bridge.js';
import { addonMismatch, SERVER_VERSION, sameCodeNote, staleAddon } from '../../src/server-version.js';
import { installAddons, installedEditorDigest, shippedEditorDigest } from '../../src/setup.js';
import { skillFiles } from '../../src/skill.js';
import { toolSpec } from '../../src/tool-definitions.js';
import { greeting } from '../support/greeting.js';
import { get, text } from '../support/json.js';
import { isRecord, parseTextContent } from '../support/json-rpc.js';
import { connectFake, FakeSocket } from '../support/regression/fake-editor.js';
import { runnerPrefix } from '../support/regression/played-games.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export function testStaleClassesAreReadFromDisk(): void {
  const sandbox = mkdtempSync(join(tmpdir(), 'gdharness-class-cache-'));
  const cache = join(sandbox, '.godot', 'global_script_class_cache.cfg');
  const entry = (name: string, path: string): string =>
    `list=[{\n"base": &"Node",\n"class": &"${name}",\n"icon": "",\n"is_abstract": false,\n"is_tool": false,\n"language": &"GDScript",\n"path": "${path}"\n}]\n`;
  try {
    mkdirSync(join(sandbox, 'scripts'), { recursive: true });
    writeFileSync(join(sandbox, 'scripts', 'hero.gd'), 'class_name Hero\nextends Node\n');
    writeFileSync(join(sandbox, 'scripts', 'plain.gd'), 'extends Node\n');

    assert.deepEqual(
      staleClassNames(sandbox),
      ['Hero'],
      'with no cache at all the engine knows no class_name, so every declaration is stale',
    );

    mkdirSync(join(sandbox, '.godot'), { recursive: true });
    writeFileSync(cache, entry('Hero', 'res://scripts/hero.gd'));
    assert.deepEqual(staleClassNames(sandbox), [], 'a cache listing it where it is is current');

    writeFileSync(cache, entry('Hero', 'res://old/hero.gd'));
    assert.deepEqual(
      staleClassNames(sandbox),
      ['Hero'],
      'a cache recording it at a path it has left is stale, not current',
    );

    writeFileSync(join(sandbox, 'scripts', 'squire.gd'), 'class_name Squire\nextends Hero\n');
    writeFileSync(cache, entry('Hero', 'res://scripts/hero.gd'));
    assert.deepEqual(staleClassNames(sandbox), ['Squire'], 'and a declaration written since is too');
  } finally {
    sweep(sandbox);
  }
}

export function testClassesAnEditorIsNotHolding(): void {
  const sandbox = mkdtempSync(join(tmpdir(), 'gdharness-editor-classes-'));
  try {
    mkdirSync(join(sandbox, 'scripts'), { recursive: true });
    mkdirSync(join(sandbox, '.godot'), { recursive: true });
    writeFileSync(join(sandbox, 'scripts', 'hero.gd'), 'class_name Hero\nextends Node\n');
    writeFileSync(join(sandbox, 'scripts', 'squire.gd'), 'class_name Squire\nextends Node\n');
    writeFileSync(
      join(sandbox, '.godot', 'global_script_class_cache.cfg'),
      'list=[{\n"class": &"Hero",\n"path": "res://scripts/hero.gd"\n}, {\n"class": &"Squire",\n"path": "res://scripts/squire.gd"\n}]\n',
    );

    assert.deepEqual(staleClassNames(sandbox), [], 'the disk agrees with itself, which is the trap');
    assert.deepEqual(
      unseenByEditor(sandbox, ['Hero', 'Squire']),
      [],
      'an editor holding both has nothing to report',
    );
    assert.deepEqual(
      unseenByEditor(sandbox, ['Hero']),
      [{ className: 'Squire', path: 'res://scripts/squire.gd' }],
      'and one holding only the older class names the newer one, with the script that declares it',
    );

    writeFileSync(
      join(sandbox, '.godot', 'global_script_class_cache.cfg'),
      'list=[{\n"class": &"Hero",\n"path": "res://scripts/hero.gd"\n}]\n',
    );
    assert.deepEqual(
      unseenByEditor(sandbox, ['Hero']),
      [{ className: 'Squire', path: 'res://scripts/squire.gd' }],
      'a declaration missing from the cache and from the editor is still named',
    );
    writeFileSync(
      join(sandbox, '.godot', 'global_script_class_cache.cfg'),
      'list=[{\n"class": &"Hero",\n"path": "res://scripts/hero.gd"\n}, {\n"class": &"Squire",\n"path": "res://scripts/squire.gd"\n}]\n',
    );

    assert.deepEqual(
      unseenByEditor(sandbox, ['Hero', 'Squire', 'Departed']),
      [],
      'a name only the editor has is not a class it cannot see',
    );

    mkdirSync(join(sandbox, 'vendor'), { recursive: true });
    writeFileSync(join(sandbox, 'vendor', '.gdignore'), '');
    writeFileSync(join(sandbox, 'vendor', 'stowaway.gd'), 'class_name Stowaway\nextends Node\n');
    assert.deepEqual(
      unseenByEditor(sandbox, ['Hero', 'Squire']),
      [],
      'a declaration the engine itself skips is not one the editor is missing',
    );
    assert.deepEqual(staleClassNames(sandbox), [], 'and it is not missing from the cache either');

    const cache = join(sandbox, '.godot', 'global_script_class_cache.cfg');
    const before = cachedClasses(sandbox);
    assert.deepEqual(
      [...(before?.keys() ?? [])],
      ['Hero', 'Squire'],
      'the cache reader should name what the file holds, in the order it holds it',
    );
    const wasWritten = cacheWrittenAt(sandbox);
    assert.ok(typeof wasWritten === 'number' && wasWritten > 0, 'and say when it was written');

    writeFileSync(cache, 'list=[{\n"class": &"Hero",\n"path": "res://scripts/hero.gd"\n}]\n');
    const after = cachedClasses(sandbox);
    assert.deepEqual(
      [...(before?.keys() ?? [])].filter((name) => !after?.has(name)),
      ['Squire'],
      'and a class that was there before and is not now is the one to name',
    );
    assert.equal(cachedClasses(join(sandbox, 'nowhere')), null, 'a project with no cache has no list');
    assert.equal(cacheWrittenAt(join(sandbox, 'nowhere')), null, 'and no time it was written');
  } finally {
    sweep(sandbox);
  }
}

export function testTheCureIsWrittenWhole(): void {
  const rescan = toolSpec('editor_rescan')?.description ?? '';
  assert.match(
    rescan,
    /Call it again when another tool names a class_name under unseenByEditor/,
    'the tool that is the cure says so',
  );
  assert.match(rescan, /editor_launch restart/, 'and names the restart for when it is not enough');

  const installed = [...skillFiles('0.0.0-test').entries()].map(([path, content]) => ({
    where: path,
    text: content,
  }));
  assert.ok(
    installed.some(({ where }) => where === 'SKILL.md') &&
      installed.some(({ where }) => where.endsWith('tools.md')),
    'the skill renders both of its files',
  );
  const skill = installed.find(({ where }) => where === 'SKILL.md')?.text ?? '';
  assert.match(skill, /Could not find type/, 'the skill still explains the fault');
  assert.match(
    skill,
    /needs\s+no\s+change\s+to\s+the\s+declaring\s+script/,
    'and its Editing paragraph names the cure the rescan description names',
  );

  const offered = [
    { where: 'editor_rescan description', text: rescan },
    {
      where: 'staleAnalysisNote',
      text: staleAnalysisNote(
        [{ kind: 'method', member: 'silence', type: 'Bell', declaredIn: 'res://bell.gd' }],
        [],
      ),
    },
    ...installed,
  ];
  assert.equal(offered.length, 4, `the places offering a remedy should all be found, not ${offered.length}`);

  for (const { where, text: offering } of offered) {
    const found =
      /\b(?:[Cc]hang(?:e|ing)|[Ee]dit(?:ing)?|[Tt]ouch(?:ing)?)\s+the\s+declaring\s+script\b/.exec(offering);
    assert.equal(
      found,
      null,
      `${where} should not tell a caller to edit correct source: ${offering.slice(Math.max(0, (found?.index ?? 0) - 60), (found?.index ?? 0) + 80)}`,
    );
  }
}

export function testEveryRemedyLeadsWithTheScan(): void {
  const remedies = ['editor_rescan', 'editor_launch restart', 'project_import refresh_classes'] as const;
  const skill = skillFiles('0.0.0-test').get('SKILL.md') ?? '';
  const editing = skill.slice(skill.indexOf('## Editing'), skill.indexOf('## Refusals'));
  assert.ok(editing.length > 200, 'the Editing section is found and holds its paragraphs');

  const choosing: { where: string; text: string }[] = [
    {
      where: 'script_diagnostics description and answer',
      text: `${toolSpec('script_diagnostics')?.description ?? ''} ${toolSpec('script_diagnostics')?.answer ?? ''}`,
    },
    {
      where: 'staleAnalysisNote',
      text: staleAnalysisNote(
        [{ kind: 'method', member: 'silence', type: 'Bell', declaredIn: 'res://bell.gd' }],
        [],
      ),
    },
    { where: 'uncachedClassNote', text: uncachedClassNote(['Bell']) },
    { where: 'SKILL.md Editing', text: editing.replaceAll('`', '').replaceAll(/\s+/g, ' ') },
  ];
  for (const { where, text: choice } of choosing) {
    const named = remedies
      .map((remedy) => ({ remedy, at: choice.indexOf(remedy) }))
      .filter(({ at }) => at >= 0)
      .toSorted((one, other) => one.at - other.at);
    assert.ok(named.length >= 2, `${where} chooses between remedies, naming ${named.length}`);
    assert.equal(
      named[0]?.remedy,
      'editor_rescan',
      `${where} should lead with the scan, not ${named[0]?.remedy}: ${choice.slice(Math.max(0, (named[0]?.at ?? 0) - 80), (named[0]?.at ?? 0) + 60)}`,
    );
  }

  assert.match(editing, /cacheRestored/, 'the Editing section names the field that says the cache came back');
  const folded = editing.replaceAll(/\s+/g, ' ');
  const aboutInheriting = folded
    .split(/(?<=\.)\s/)
    .filter(
      (sentence) => /(?:engine|CI run|clone)/.test(sentence) && /(?:starts? from|inherits?)/.test(sentence),
    );
  assert.ok(aboutInheriting.length > 0, 'the Editing section still says who inherits the cache');
  for (const sentence of aboutInheriting) {
    const verb = /(?:starts? from|inherits?)/.exec(sentence)?.index ?? 0;
    assert.match(
      sentence.slice(0, verb),
      /\b(?:no|nothing|neither)\b/,
      `a sentence about who inherits the cache should say nobody does, not: ${sentence}`,
    );
  }
}

export function testTheStaleNoteNamesTheCallThatRebuildsTheCopy(): void {
  const bell: Contradicted = {
    kind: 'method',
    member: 'silence',
    type: 'Bell',
    declaredIn: 'res://bell.gd',
  };
  const alone = staleAnalysisNote([bell], []);
  assert.match(alone, /Run editor_rescan first/, 'the remedy that has cleared this comes first');
  assert.match(alone, /reloadScript/, 'the note should name the argument that rebuilds the built copy');
  assert.match(alone, /res:\/\/bell\.gd/, 'and the script to point it at, which only the caller can know');
  assert.match(alone, /methodsAdded and constantsAdded/, 'and the reading that says the rebuild happened');
  assert.match(alone, /editor_launch restart/, 'with the restart kept as the one that always worked');
  assert.match(alone, /depend on no other global class/, 'and no lever invented where there is none');
  assert.match(alone, /the analyser resolved a call to a newly added method/, 'the divergence is stated');
  assert.match(alone, /is not what clears these\. The scan is/, 'and the reload is not credited with it');
  assert.match(
    alone,
    /where this turns up/,
    'and the empty lever says why it is empty, since a leaf type is where the fault is easiest to make',
  );
  assert.match(alone, /since the scan timing was fixed/, 'the readings are of the tool as it is now');
  assert.doesNotMatch(alone, /one of five/, 'and the count of the old timing is not quoted as the new');
  assert.doesNotMatch(alone, /measured here/, 'nor is anybody else’s reading claimed as this bench’s');
  assert.match(alone, /the scan returning in 243ms and 275ms/, 'the timing says what it timed');

  const withLever = staleAnalysisNote([bell], ['Rope', 'Clapper']);
  assert.match(
    withLever,
    /changing Clapper or Rope and then rescanning/,
    'named in order, so the note is stable, and as alternatives followed by the scan',
  );
  assert.doesNotMatch(withLever, /depend on no other global class/, 'and the no-lever half is gone');

  const pair = staleAnalysisNote(
    [bell, { ...bell, member: 'toll' }, { ...bell, type: 'Rope', declaredIn: 'res://rope.gd' }],
    [],
  );
  assert.match(pair, /some types/, 'more than one type reads as more than one');
  assert.match(pair, /those copies/, 'and the plural carries through the sentence');
  assert.match(
    pair,
    /editor_rescan with reloadScript set to \["res:\/\/bell\.gd","res:\/\/rope\.gd"\] recompiles those copies/,
    'two declaring scripts are one call, given as a list',
  );
  assert.deepEqual(
    [
      toolSpec('editor_rescan')?.parameters['reloadScript']?.['type'],
      toolSpec('editor_rescan')?.parameters['reloadScript']?.['items'],
    ],
    [['string', 'array'], { type: 'string' }],
    'and that is what the argument takes, so the sentence above is checkable rather than a habit',
  );

  const twoMembers = staleAnalysisNote([bell, { ...bell, member: 'toll' }], []);
  assert.match(twoMembers, /an older copy of a type/, 'one class is one type however many members');
  assert.match(twoMembers, /reloadScript set to res:\/\/bell\.gd recompiles that copy/, 'and one call');

  assert.equal(staleAnalysisNote([], []), '', 'an empty list gets no sentence rather than a hollow one');
  assert.equal(staleAnalysisNote([], ['Rope']), '', 'and a lever with nothing to apply it to is still none');
}

export function testTheUncachedNoteSaysWhichRemedyStartsAnEngine(): void {
  const note = uncachedClassNote(['ProbeStale']);
  assert.match(note, /Try editor_rescan first/, 'the remedy that starts nothing comes first');
  assert.match(note, /starts nothing/, 'and says so, because that is what decides whether it can be used');
  assert.match(note, /not always enough/, 'with the limit that makes the other one necessary');
  assert.match(note, /a short headless engine/, 'and the other one named as the engine it is');
  assert.match(note, /project_import refresh_classes/, 'which is still the remedy that reaches that case');
  assert.match(note, /is declared/, 'one class reads as one');

  const two = uncachedClassNote(['ProbeStale', 'Outcome']);
  assert.match(two, /ProbeStale, Outcome are declared/, 'and two read as two, in the order given');
  assert.match(two, /resolve them/, 'with the pronoun carried through');

  assert.equal(uncachedClassNote([]), '', 'nothing missing from the cache gets no sentence');
}

export function testARestartWaitsForTheEditorToSayWhoItIs(): void {
  const startedAt = Date.now() - 5_000;
  assert.equal(
    theEditorHasComeBack({ connected: true, connectedAt: new Date(startedAt - 5_000) }, startedAt),
    false,
    'the connection that was already there is the one being replaced',
  );

  const bridge = createBridge(0, 1000, '127.0.0.1');
  const socket = new FakeSocket('back');
  connectFake(bridge, socket);
  const silent = bridge.getStatus();
  assert.equal(
    theEditorHasComeBack(silent, startedAt),
    false,
    'a socket that has said nothing is not an answer',
  );
  assert.equal(silent.identifying, true, `it is arriving: ${JSON.stringify(silent)}`);

  socket.emit('message', Buffer.from(JSON.stringify(greeting(process.cwd(), { addon_version: '' }))));
  const greeted = bridge.getStatus();
  assert.equal(theEditorHasComeBack(greeted, startedAt), true, `the greeting is: ${JSON.stringify(greeted)}`);
  assert.equal(greeted.addonVersion, '', 'with its version, or the lack of one, there to read');
  socket.emit('close', 1000, Buffer.from('done'));
}

export function testTheStaleHalfIsNamedCorrectly(): void {
  const ours = 'a'.repeat(64);
  const theirs = 'b'.repeat(64);
  assert.equal(addonMismatch('0.5.0', '0.5.0', ours, ours), undefined, 'the same code says nothing');

  const behind = addonMismatch('0.4.2', '0.5.0', theirs, ours) ?? '';
  assert.match(behind, /editor_launch restart/, 'an old editor is restarted');
  assert.doesNotMatch(behind, /reconnect/i, 'and reconnecting the server would not help it');

  const ahead = addonMismatch('0.6.0', '0.5.0', theirs, ours) ?? '';
  assert.match(ahead, /reconnect/i, 'an old server is reconnected');
  assert.doesNotMatch(ahead, /editor_launch restart/, 'and restarting the editor would widen it');
  assert.match(ahead, /0\.6\.0/, 'naming the version the harness should be spawning');

  const unversioned = addonMismatch('', '0.5.0', '', ours) ?? '';
  assert.match(unversioned, /an addon with no version marker/, 'a hand-copied addon is named as one');
  assert.match(unversioned, /editor_launch restart/, 'and is restarted');

  for (const [what, said] of [
    ['a version', behind],
    ['no version', unversioned],
    ['a newer version', ahead],
  ] as const) {
    assert.equal(
      said.match(/\baddon\b/g)?.length,
      1,
      `the note for ${what} should name the addon once: ${said}`,
    );
    assert.match(said, /^The editor is running (an|the) \S/, `and should read as a sentence: ${said}`);
  }
}

export function testStalenessIsTheEditorCodeNotTheVersion(): void {
  const same = 'a'.repeat(64);
  const other = 'b'.repeat(64);

  assert.equal(staleAddon(same, same), false, 'the same code is not stale');
  assert.equal(addonMismatch('1.0.11', '1.0.12', same, same), undefined, 'under an older number either');

  assert.equal(staleAddon(other, same), true, 'different code is');
  const rebuilt = addonMismatch('1.0.12', '1.0.12', other, same) ?? '';
  assert.match(rebuilt, /different build of the 1\.0\.12 addon/, rebuilt);
  assert.match(rebuilt, /editor_launch restart/, rebuilt);
  assert.equal(rebuilt.match(/\baddon\b/g)?.length, 1, `names the addon once: ${rebuilt}`);
  assert.equal(staleAddon('', same), true, 'nor is a copy with no digest');

  const source = mkdtempSync(join(tmpdir(), 'gdharness-digest-source-'));
  const projects = [0, 1, 2, 3].map(() => mkdtempSync(join(tmpdir(), 'gdharness-digest-')));
  try {
    installAddons(projects[0] ?? '');
    installAddons(projects[1] ?? '');
    const written = installedEditorDigest(projects[0] ?? '') ?? '';
    assert.match(written, /^[0-9a-f]{64}$/, `an install writes a digest: ${written}`);
    assert.equal(written, shippedEditorDigest(), 'which is the one the server holds');
    assert.equal(installedEditorDigest(projects[1] ?? ''), written, 'and every install writes the same one');

    cpSync('src/godot/addons', source, { recursive: true });
    const runtime = join(source, 'gdharness_runtime', 'runtime_autoload.gd');
    writeFileSync(runtime, `${readFileSync(runtime, 'utf8')}\n`);
    installAddons(projects[2] ?? '', source);
    assert.equal(
      installedEditorDigest(projects[2] ?? ''),
      written,
      'a runtime change is not an editor change',
    );
    const plugin = join(source, 'auto_reload', 'plugin.cfg');
    writeFileSync(plugin, `${readFileSync(plugin, 'utf8')}\n`);
    installAddons(projects[3] ?? '', source);
    const changed = installedEditorDigest(projects[3] ?? '') ?? '';
    assert.match(changed, /^[0-9a-f]{64}$/, changed);
    assert.notEqual(changed, written, 'a change to either editor plugin is');
  } finally {
    sweep(source);
    for (const project of projects) {
      sweep(project);
    }
  }
}

export async function testAnEditorOnTheShippedCodeIsNotCalledStale(): Promise<void> {
  const statusFor = async (addonDigest: string, onDisk?: string): Promise<unknown> => {
    const project = mkdtempSync(join(tmpdir(), 'gdharness-digest-editor-'));
    if (onDisk !== undefined) {
      mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
      writeFileSync(join(project, 'addons', 'gdharness_editor', '.gdharness-digest'), `${onDisk}\n`);
    }
    const port = await reservePort();
    let editor: WebSocket | null = null;
    const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port) } });
    try {
      writeFileSync(
        join(project, 'project.godot'),
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Digest"\n',
      );
      await server.initialize('regression-test');
      const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
      editor = socket;
      await new Promise<void>((settle, reject) => {
        socket.once('open', () => {
          settle();
        });
        socket.once('error', reject);
      });
      socket.on('message', (raw: Buffer) => {
        const message: unknown = JSON.parse(String(raw));
        if (isRecord(message) && message['type'] === 'tool_invoke') {
          socket.send(
            JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result: { ok: true } }),
          );
        }
      });
      socket.send(
        JSON.stringify(greeting(project, { addon_version: '0.0.1-behind', addon_digest: addonDigest })),
      );
      for (let waited = 0; waited < 10_000; waited += 100) {
        const status = parseTextContent(
          await server.request('tools/call', { name: 'editor_status', arguments: {} }),
        );
        if (text(get(status, 'editor', 'projectPath')) === project) {
          return status;
        }
        await delay(100);
      }
      throw new Error('the fake editor was never greeted');
    } finally {
      editor?.close();
      await server.stop();
      sweep(project);
    }
  };

  const shipped = shippedEditorDigest();
  const current = await statusFor(shipped);
  assert.equal(get(current, 'editor', 'addonVersion'), '0.0.1-behind', JSON.stringify(current));
  assert.equal(get(current, 'editor', 'addonDigest'), shipped, JSON.stringify(current));
  assert.equal(
    get(current, 'editor', 'addonIsStale'),
    false,
    `the shipped code is current: ${JSON.stringify(current)}`,
  );
  assert.equal(
    get(current, 'editor', 'addonNote'),
    `The editor loaded the 0.0.1-behind addons, which are the same code this ${SERVER_VERSION} server ships, so nothing needs restarting. addonVersion is the version the editor loaded when it started.`,
    JSON.stringify(current),
  );
  assert.equal(
    sameCodeNote('99.0.0', SERVER_VERSION),
    `The editor loaded the 99.0.0 addons, which are the same code this ${SERVER_VERSION} server ships, so nothing needs restarting. This server is the older of the two, which a reconnect in your harness settles once the project pins 99.0.0.`,
  );

  const behind = await statusFor('0'.repeat(64));
  assert.equal(get(behind, 'editor', 'addonIsStale'), true, `other code is stale: ${JSON.stringify(behind)}`);
  assert.match(text(get(behind, 'editor', 'staleNote')), /editor_launch restart/, JSON.stringify(behind));
  const oldOnDisk = await statusFor('0'.repeat(64), '0'.repeat(64));
  assert.match(
    text(get(oldOnDisk, 'editor', 'staleNote')),
    new RegExp(`${runnerPrefix()} gdharness@\\S+ upgrade {2}in a shell in the project directory`),
    `old addons on disk are named as what a restart would load: ${JSON.stringify(oldOnDisk)}`,
  );
  const newOnDisk = await statusFor('0'.repeat(64), shipped);
  assert.match(
    text(get(newOnDisk, 'editor', 'staleNote')),
    /editor_launch restart/,
    JSON.stringify(newOnDisk),
  );
  assert.doesNotMatch(
    text(get(newOnDisk, 'editor', 'staleNote')),
    /\bupgrade\b/,
    `addons on disk that match this server need only the restart: ${JSON.stringify(newOnDisk)}`,
  );
  assert.equal(
    get(behind, 'editor', 'addonNote'),
    undefined,
    `stale code is not called the same code: ${JSON.stringify(behind)}`,
  );
  assert.equal(sameCodeNote(SERVER_VERSION, SERVER_VERSION), undefined);
  assert.equal(sameCodeNote('', SERVER_VERSION), undefined);
}

export function testADiagnosticTheFileContradictsIsNamed(): void {
  const present = missingMemberIn(
    'The method "is_finished()" is not present on the inferred type "Game" (but may be present on a subtype).',
  );
  assert.deepEqual(
    present,
    { kind: 'method', member: 'is_finished', type: 'Game' },
    'the member and the type are what the check needs, and they are only in the text',
  );
  assert.deepEqual(missingMemberIn('The property "score" is not present on the inferred type "Game".'), {
    kind: 'property',
    member: 'score',
    type: 'Game',
  });
  assert.equal(missingMemberIn('The identifier "foo" is not declared in the current scope.'), null);
  assert.equal(missingMemberIn('Function "is_finished()" has no return value.'), null);

  const game = [
    'class_name Game',
    'extends Node',
    '',
    'const ROUNDS := 3',
    'var score := 0',
    '',
    '',
    'static func make() -> Game:',
    '\treturn Game.new()',
    '',
    '',
    'func is_finished() -> bool:',
    '\treturn score >= ROUNDS',
    '',
    '',
    'func _unfinished_helper() -> void:',
    '\tpass',
  ].join('\n');

  assert.equal(declaresMember(game, present), true, 'the method is there, so the diagnostic is wrong');
  assert.equal(declaresMember(game, { kind: 'method', member: 'make', type: 'Game' }), true, 'static too');
  assert.equal(declaresMember(game, { kind: 'property', member: 'score', type: 'Game' }), true, 'var too');
  assert.equal(declaresMember(game, { kind: 'property', member: 'ROUNDS', type: 'Game' }), true, 'const too');

  const annotated = [
    'class_name Hall',
    'extends Node',
    '',
    '@onready var door: Node = $Door',
    '@export_range(0, 10) var width: int = 3',
    '@export_group("Stats")',
    '@export',
    'var height: int = 2',
    'signal opened',
    'enum Wing { EAST, WEST }',
    '',
    '',
    'func ring() -> void:',
    '\tprint(unlisted)',
    '',
  ].join('\n');
  for (const member of ['door', 'width', 'height', 'opened', 'Wing', 'ring']) {
    assert.equal(
      declaresMember(annotated, { kind: 'property', member, type: 'Hall' }),
      true,
      `${member} is answered by an instance of Hall`,
    );
  }
  assert.equal(
    declaresMember(annotated, { kind: 'property', member: 'unlisted', type: 'Hall' }),
    false,
    'a name used in a body is not declared by it',
  );
  assert.equal(
    declaresMember(annotated, { kind: 'member', member: 'ring', type: 'Hall' }),
    false,
    'and the class itself is not taken to answer an instance function',
  );

  assert.equal(
    declaresMember(game, { kind: 'method', member: 'is_started', type: 'Game' }),
    false,
    'a method that is genuinely absent is not reported as contradicted by the file',
  );
  assert.equal(
    declaresMember('func other() -> void:\n\tis_finished()\n', present),
    false,
    'a call to the method in a body is not a declaration of it',
  );
  assert.equal(
    declaresMember(game, { kind: 'method', member: 'new', type: 'Game' }),
    false,
    'Game.new() in a body is a call, not a declaration',
  );

  const classes = new Map([
    ['Game', 'res://scripts/game.gd'],
    ['Unreadable', 'res://scripts/gone.gd'],
  ]);
  const asked: string[] = [];
  const sourceOf = (path: string): string | null => {
    asked.push(path);
    return path === 'res://scripts/game.gd' ? game : null;
  };
  const contradicted = contradictedDiagnostics(
    [
      'The method "is_finished()" is not present on the inferred type "Game" (but may be present on a subtype).',
      'The property "score" is not present on the inferred type "Game".',
      'The method "is_started()" is not present on the inferred type "Game".',
      'The method "anything()" is not present on the inferred type "Unreadable".',
      'The method "whatever()" is not present on the inferred type "NotInTheCache".',
      'The identifier "foo" is not declared in the current scope.',
    ],
    classes,
    sourceOf,
  );

  assert.deepEqual(
    contradicted,
    [
      { kind: 'method', member: 'is_finished', type: 'Game', declaredIn: 'res://scripts/game.gd' },
      { kind: 'property', member: 'score', type: 'Game', declaredIn: 'res://scripts/game.gd' },
    ],
    'only the two the file disproves, each naming the script that disproves it',
  );
  assert.deepEqual(
    asked,
    ['res://scripts/game.gd', 'res://scripts/gone.gd'],
    'each script is read once however many diagnostics name it, and one outside the cache is not looked for',
  );
}

export function testAStaleEnumMemberIsNamed(): void {
  assert.deepEqual(
    missingMemberIn('Cannot find member "NEVER" in base "Peal.Kind".'),
    { kind: 'enum member', member: 'NEVER', type: 'Peal', enum: 'Kind' },
    'an enum member is read as the class, the enum and the member',
  );
  assert.deepEqual(
    missingMemberIn('Cannot find member "NOWHERE" in base "Peal".'),
    { kind: 'member', member: 'NOWHERE', type: 'Peal' },
    'and a name on the class itself as a member of the class',
  );
  assert.equal(missingMemberIn('Cannot find member "LOW" in base "Peal::Tower.Pitch".'), null);
  assert.equal(missingMemberIn('Cannot find member "LOW" in base "Peal.Tower.Pitch".'), null);

  const token = [
    'class_name Token',
    'extends RefCounted',
    '',
    'enum Kind {',
    '\tLUCK,  # the old default, SQUALL came later',
    '\tGLOW = 4,',
    '\tZZ_PROBE,',
    '}',
    'enum Mood { CALM, SQUALL }',
    'enum { LOOSE_ONE, LOOSE_TWO = 7 }',
    '',
    'const MAX_TOKENS: int = 3',
    'static var made: int = 0',
    'signal spent',
    '',
    '',
    'class Bag:',
    '\tenum Size { SMALL }',
    '',
    '',
    'func strongest() -> Kind:',
    '\treturn Kind.GLOW if MISSING_IN_A_BODY else Kind.LUCK',
    '',
  ].join('\n');
  const enumMember = (enumName: string, member: string): MissingMember => ({
    kind: 'enum member',
    member,
    type: 'Token',
    enum: enumName,
  });
  const classMember = (member: string): MissingMember => ({ kind: 'member', member, type: 'Token' });

  assert.equal(
    declaresMember(token, enumMember('Kind', 'SQUALL')),
    false,
    'a word in a comment is not a value',
  );
  assert.equal(declaresMember(token, enumMember('Kind', 'ZZ_PROBE')), true, 'a value on its own line');
  assert.equal(declaresMember(token, enumMember('Kind', 'LUCK')), true, 'one with a comment after it');
  assert.equal(declaresMember(token, enumMember('Kind', 'GLOW')), true, 'one given a number');
  assert.equal(declaresMember(token, enumMember('Mood', 'SQUALL')), true, 'an enum written on one line');
  assert.equal(
    declaresMember(token, enumMember('Size', 'SMALL')),
    false,
    'an enum inside an inner class is the inner class’s, not Token’s',
  );
  assert.equal(declaresMember(token, enumMember('Mood', 'LUCK')), false, 'a value of another enum is not');
  assert.equal(declaresMember(token, enumMember('Kind', 'ROUNDS_PLAYED')), false, 'nor one never written');
  assert.equal(declaresMember(token, enumMember('Tower', 'LUCK')), false, 'an enum the file lacks has none');

  for (const member of ['MAX_TOKENS', 'made', 'Kind', 'Bag', 'LOOSE_ONE', 'LOOSE_TWO']) {
    assert.equal(declaresMember(token, classMember(member)), true, `${member} is answered by the class`);
  }
  for (const member of ['MISSING_IN_A_BODY', 'strongest_ever', 'CALM', 'SMALL', 'spent']) {
    assert.equal(declaresMember(token, classMember(member)), false, `${member} is not declared on the class`);
  }

  const peal = [
    'class_name Peal',
    'extends RefCounted',
    '',
    'signal rang',
    'var speed: int = 1',
    'enum Kind { Z }',
    'enum { OPEN }',
    '',
    '',
    'class Inner:',
    '\tconst LIMIT = 3',
    '\tenum Kind { A, B }',
    '\tenum Mode { ON }',
    '\tenum { STRAY }',
    '\tstatic func build() -> int:',
    '\t\treturn 2',
    '',
  ].join('\n');
  const onPeal = (kind: MissingMember['kind'], member: string, inEnum?: string): MissingMember => ({
    kind,
    member,
    type: 'Peal',
    ...(inEnum === undefined ? {} : { enum: inEnum }),
  });
  for (const [what, missing] of [
    ['a plain var read off the class', onPeal('member', 'speed')],
    ['a signal read off the class', onPeal('member', 'rang')],
    ['a constant of an inner class', onPeal('member', 'LIMIT')],
    ['an enum of an inner class by its name', onPeal('member', 'Mode')],
    ['a static function of an inner class', onPeal('static method', 'build')],
    ['a value of the inner class’s enum of the same name', onPeal('enum member', 'A', 'Kind')],
    ['a value of an unnamed enum in an inner class', onPeal('member', 'STRAY')],
  ] as const) {
    assert.equal(declaresMember(peal, missing), false, `${what} is not declared by Peal`);
  }
  assert.equal(
    declaresMember(peal, onPeal('enum member', 'Z', 'Kind')),
    true,
    'Peal’s own enum value counts',
  );
  assert.equal(
    declaresMember(peal, onPeal('member', 'OPEN')),
    true,
    'and a value of its unnamed enum, which lands on the class',
  );
  assert.equal(declaresMember(peal, onPeal('property', 'speed')), true, 'and its var, read off an instance');
  assert.equal(
    declaresMember(peal, onPeal('property', 'rang')),
    true,
    'and its signal, read off an instance',
  );

  const contradicted = contradictedDiagnostics(
    [
      'Cannot find member "ZZ_PROBE" in base "Token.Kind".',
      'Cannot find member "MAX_TOKENS" in base "Token".',
      'Cannot find member "NEVER" in base "Token.Kind".',
      'Cannot find member "ZZ_PROBE" in base "Stranger.Kind".',
      'The argument 3 of the function "per()" requires the subtype "Token.Kind" but the supertype "Variant" was provided.',
    ],
    new Map([['Token', 'res://core/token.gd']]),
    (path) => (path === 'res://core/token.gd' ? token : null),
  );
  assert.deepEqual(
    contradicted,
    [
      {
        kind: 'enum member',
        member: 'ZZ_PROBE',
        type: 'Token',
        enum: 'Kind',
        declaredIn: 'res://core/token.gd',
      },
      { kind: 'member', member: 'MAX_TOKENS', type: 'Token', declaredIn: 'res://core/token.gd' },
    ],
    'the two the file disproves, and not the member it lacks, the class the cache lacks or the follow-on',
  );

  const alone = staleAnalysisNote(contradicted, []);
  assert.match(
    alone,
    /^The editor is reporting against an older copy of a type named under contradictedByTheFile\./,
    `one class is one type: ${alone}`,
  );
  assert.match(
    alone,
    /For Token\.Kind\.ZZ_PROBE, Token\.MAX_TOKENS, run editor_rescan with reloadScript set to res:\/\/core\/token\.gd first\./,
    `each is named as the source writes it, and the reload of the declaring script comes first: ${alone}`,
  );
  assert.match(
    alone,
    /the one plain editor_rescan tried left the diagnostic standing/,
    'and the scan is not',
  );
  assert.doesNotMatch(
    alone,
    /Run editor_rescan first/,
    'the scan-first advice is for methods and properties',
  );

  const bell: Contradicted = { kind: 'method', member: 'silence', type: 'Bell', declaredIn: 'res://bell.gd' };
  const [probe] = contradicted;
  assert.ok(probe !== undefined);
  const mixed = staleAnalysisNote([bell, probe], ['Rope']);
  assert.match(mixed, /some types/, `two classes are two types: ${mixed}`);
  assert.match(mixed, /For Bell\.silence, run editor_rescan first:/, 'the method is sent to the scan');
  assert.match(mixed, /reloadScript set to res:\/\/bell\.gd recompiles that copy/, 'with its own script');
  assert.match(
    mixed,
    /For Token\.Kind\.ZZ_PROBE, run editor_rescan with reloadScript set to res:\/\/core\/token\.gd first\./,
    'and the enum member to the reload of its own script',
  );

  const twoScripts = staleAnalysisNote(
    [
      probe,
      {
        ...probe,
        type: 'Wallet',
        enum: 'Count',
        member: 'ROUNDS_PLAYED',
        declaredIn: 'res://core/wallet.gd',
      },
    ],
    [],
  );
  assert.match(
    twoScripts,
    /run editor_rescan with reloadScript set to \["res:\/\/core\/token\.gd","res:\/\/core\/wallet\.gd"\] first\./,
    `two declaring scripts are one call, given as a list: ${twoScripts}`,
  );
  assert.doesNotMatch(
    staleAnalysisNote([probe], []),
    /one at a time/,
    'which is said only when there is more than one script to reload',
  );
}

export function testAStaleStaticFunctionIsNamed(): void {
  const staticDenial = 'Static function "first()" not found in base "Parts".';
  const methodDenial =
    'The method "first()" is not present on the inferred type "Parts" (but may be present on a subtype). (Warning treated as error.)';
  assert.deepEqual(missingMemberIn(staticDenial), {
    kind: 'static method',
    member: 'first',
    type: 'Parts',
  });
  assert.equal(
    missingMemberIn('Static function "first()" not found in base "Parts.Inner".'),
    null,
    'one on an inner class is not read, since the outer class could declare the same name',
  );

  const parts = [
    'class_name Parts',
    'extends RefCounted',
    '',
    '',
    'static func first() -> int:',
    '\treturn 1',
    '',
    '',
    'func closing() -> int:',
    '\treturn Parts.first()',
    '',
  ].join('\n');
  const staticMethod = (member: string): MissingMember => ({
    kind: 'static method',
    member,
    type: 'Parts',
  });
  assert.equal(declaresMember(parts, staticMethod('first')), true, 'a static func is declared');
  assert.equal(
    declaresMember(parts, staticMethod('closing')),
    false,
    'an instance func is not what a call on the class looks for',
  );
  assert.equal(declaresMember(parts, staticMethod('middle')), false, 'nor is one never written');

  const classes = new Map([['Parts', 'res://parts.gd']]);
  const sourceOf = (path: string): string | null => (path === 'res://parts.gd' ? parts : null);
  const expected = [{ kind: 'static method', member: 'first', type: 'Parts', declaredIn: 'res://parts.gd' }];
  assert.deepEqual(
    contradictedDiagnostics([staticDenial, methodDenial], classes, sourceOf),
    expected,
    'the two denials of one call are one entry, read as called on the class',
  );
  assert.deepEqual(
    contradictedDiagnostics([methodDenial, staticDenial], classes, sourceOf),
    expected,
    'whichever arrives first',
  );
  assert.deepEqual(
    contradictedDiagnostics([methodDenial], classes, sourceOf),
    [{ kind: 'method', member: 'first', type: 'Parts', declaredIn: 'res://parts.gd' }],
    'and the method denial alone is still named as it was',
  );
  const closingOnTheClass = [
    'Static function "closing()" not found in base "Parts".',
    'The method "closing()" is not present on the inferred type "Parts" (but may be present on a subtype). (Warning treated as error.)',
  ];
  assert.deepEqual(
    contradictedDiagnostics(closingOnTheClass, classes, sourceOf),
    [],
    'a call on the class to an instance function is not called stale by either reading',
  );
  assert.deepEqual(
    contradictedDiagnostics(closingOnTheClass.toReversed(), classes, sourceOf),
    [],
    'whichever reading arrives first',
  );

  const [called] = contradictedDiagnostics([staticDenial], classes, sourceOf);
  assert.ok(called !== undefined);
  assert.match(
    staleAnalysisNote([called], []),
    /For Parts\.first, run editor_rescan with reloadScript set to res:\/\/parts\.gd first\./,
    'and it is answered with the members of the class, the reload first',
  );
}

export function testAFailedReloadSaysWhatItKept(): void {
  const reloaded: FailedReload = {
    script: 'res://lib/shape.gd',
    code: 43,
    codeName: 'Parse error',
    heldBefore: ['_trimmed', 'settle'],
    heldAfter: ['settle'],
    constantsBefore: ['CAP'],
    constantsAfter: [],
    names: ['Born', 'Rules'],
    restored: true,
    restoredAs: '',
  };
  const gutted = failedReloadNote(reloaded);
  assert.match(
    gutted,
    /^res:\/\/lib\/shape\.gd did not compile: Godot answered error 43, Parse error\./,
    gutted,
  );
  assert.doesNotMatch(gutted, /[Nn]othing was reloaded/, 'a changed copy is not said to be untouched');
  assert.match(
    gutted,
    /The copy the editor holds was compiled again from the text it was built from and changed even so, and has lost _trimmed, CAP: anything diagnosed against it now is answered from what is left, and reloading it once it compiles rebuilds it\./,
    'a copy the failure damaged is said to be damaged, with what went',
  );
  assert.doesNotMatch(gutted, /is as it was/, 'and is not also said to be intact');
  assert.match(gutted, /a member of Born or Rules that its file declares/, 'every class the file names');

  const alone = failedReloadNote({
    ...reloaded,
    heldAfter: reloaded.heldBefore,
    constantsAfter: reloaded.constantsBefore,
    names: [],
    codeName: '',
  });
  assert.equal(
    alone,
    'res://lib/shape.gd did not compile: Godot answered error 43. The copy the editor holds was compiled again from the text it was built from, which puts it back as it was, with the members it held before, which listMembers lists. script_diagnostics on it gives the errors.',
    'an intact copy, no class to name and no name for the error, each said as nothing more than it is',
  );
  assert.match(
    failedReloadNote({
      ...reloaded,
      heldAfter: [...reloaded.heldBefore, 'extra'],
      constantsAfter: reloaded.constantsBefore,
    }),
    /and changed even so:/,
    'a copy that changed without losing anything is not called unchanged',
  );

  const same = { ...reloaded, heldAfter: reloaded.heldBefore, constantsAfter: reloaded.constantsBefore };
  const stuck = failedReloadNote({ ...same, restored: false, restoredAs: 'Parse error' });
  assert.match(
    stuck,
    /A failed compile leaves the copy the editor holds unusable, measured on 4\.7\.2: the editor can make no instance of it, and one it already made has lost its methods, while its member lists read as before\. The editor compiled it again from the text it was built from, and that failed too \(Parse error\), so it stays that way until the script compiles: reload it then, or restart the editor with editor_launch restart\./,
    stuck,
  );
  assert.doesNotMatch(stuck, /as it was/, `a copy not compiled again is not said to be as it was: ${stuck}`);
}

export function testWhatAStaleTypeDependsOnIsNamed(): void {
  const known = new Map([
    ['Clapper', 'res://clapper.gd'],
    ['Rope', 'res://rope.gd'],
    ['Bell', 'res://bell.gd'],
  ]);
  const bell = [
    'class_name Bell',
    'extends Node',
    '',
    'var clapper: Clapper = Clapper.new()',
    'var rope := Rope.new()',
    '',
    '',
    'func toll() -> int:',
    '\treturn clapper.weight()',
    '',
  ].join('\n');

  assert.deepEqual(
    classesNamedIn(bell, known),
    ['Bell', 'Clapper', 'Rope'],
    'every global class the file names, including its own, which the caller filters',
  );
  assert.deepEqual(
    classesNamedIn('extends Node\n\nvar n: int = 0\n', known),
    [],
    'a script naming no global class has no lever, which is the case that must not invent one',
  );
  assert.deepEqual(
    classesNamedIn('extends Node\n\nvar timer: Timer = Timer.new()\n', known),
    [],
    'an engine type is not a file in this project and is not a lever',
  );
}

export function testAClassTheEditorHoldsAfterItsScriptIsGoneIsNamed(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-held-'));
  try {
    writeFileSync(join(project, 'kept.gd'), 'class_name Kept\nextends Node\n');
    writeFileSync(join(project, 'plain.gd'), 'extends Node\n');
    writeFileSync(join(project, 'assert.gd'), '@abstract class_name GdUnitAssert\nextends RefCounted\n');
    writeFileSync(join(project, 'stage.gd'), '@tool @abstract class_name IGdUnitExecutionStage\n');
    writeFileSync(join(project, 'iconed.gd'), '@icon("res://icon.svg") class_name Iconed\nextends Node\n');
    writeFileSync(join(project, 'own_line.gd'), '@abstract\nclass_name OnItsOwnLine\nextends Node\n');

    const annotated = ['GdUnitAssert', 'IGdUnitExecutionStage', 'Iconed', 'OnItsOwnLine'];
    assert.deepEqual(
      heldButGone(project, ['Kept', ...annotated]),
      [],
      'an annotated declaration is a declaration, and none of these is gone',
    );
    assert.deepEqual(
      heldButGone(project, ['Kept', 'Gone']),
      ['Gone'],
      'the one with no declaration left is the one the editor will write back over the cache',
    );
    assert.deepEqual(
      heldButGone(project, ['Kept']),
      [],
      'and an editor holding exactly what is declared has nothing to report',
    );
    assert.deepEqual(
      heldButGone(project, ['Gone', 'AlsoGone', 'Kept']),
      ['AlsoGone', 'Gone'],
      'several are named, sorted, so the note reads the same whatever order the editor listed them',
    );

    assert.deepEqual(
      unseenByEditor(project, ['Gone']).map((one) => one.className),
      ['GdUnitAssert', 'IGdUnitExecutionStage', 'Iconed', 'Kept', 'OnItsOwnLine'],
      'the editor missing a declared class is still the other answer, and still separate from this one',
    );
  } finally {
    sweep(project);
  }
}

export function testAClassTheEditorHasNotLoadedIsToldApartFromOneTheCacheLacks(): void {
  for (const message of [
    'Could not find base class "ClosingLine".',
    'Identifier "ClosingLines" not declared in the current scope.',
    'Could not find type "Game" in the current scope.',
    'Cannot find class "Game"',
  ]) {
    assert.ok(unknownTypeIn(message) !== null, `${message} names a type this can check`);
  }
  assert.equal(unknownTypeIn('Could not find base class "ClosingLine".'), 'ClosingLine');
  assert.equal(unknownTypeIn('Identifier "ClosingLines" not declared in the current scope.'), 'ClosingLines');
  assert.equal(
    unknownTypeIn('The method "is_finished()" is not present on the inferred type "Game".'),
    null,
    'the member shape is the other check, and reading it here would answer it twice',
  );

  const declared = new Map([
    ['ClosingLine', 'res://scripts/closing_line.gd'],
    ['ClosingLines', 'res://scripts/closing_lines.gd'],
    ['Settled', 'res://scripts/settled.gd'],
  ]);
  const cached = new Map([['Settled', 'res://scripts/settled.gd']]);

  const found = unloadedTypes(
    [
      'Could not find base class "ClosingLine".',
      'Identifier "ClosingLines" not declared in the current scope.',
      'Identifier "ClosingLines" not declared in the current scope.',
      'Could not find base class "Settled".',
      'Identifier "some_local" not declared in the current scope.',
    ],
    declared,
    cached,
  );

  assert.deepEqual(
    found,
    [
      { type: 'ClosingLine', declaredIn: 'res://scripts/closing_line.gd', inTheClassCache: false },
      { type: 'ClosingLines', declaredIn: 'res://scripts/closing_lines.gd', inTheClassCache: false },
      { type: 'Settled', declaredIn: 'res://scripts/settled.gd', inTheClassCache: true },
    ],
    'each declared class once, with the cache answer that picks the remedy',
  );

  assert.equal(
    found.some((type) => type.type === 'some_local'),
    false,
    'a name the project declares nowhere is left alone',
  );
  assert.deepEqual(
    unloadedTypes(['Could not find base class "ClosingLine".'], new Map(), null),
    [],
    'and a project that declares nothing yields nothing rather than everything',
  );
}
