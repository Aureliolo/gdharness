import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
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
import { createBridge, theEditorHasComeBack } from '../../src/godot-bridge.js';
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

/**
 * Whether the engine's class list has fallen behind the scripts, read from files alone.
 *
 * Godot fixes its global class list when it starts, so a game launched after a `class_name` was
 * written dies at its first screen. editor_run asks this before every run and rebuilds the cache
 * when the answer is not empty, which is why it must cost no engine and must not answer "current"
 * for a cache recording the right name at the wrong path.
 */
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

    // The half a name check misses: the class was moved, the cache still names it, and the
    // engine loads the script that is no longer there.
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

/**
 * The staleness no file on disk records: the editor is the one that has fallen behind.
 *
 * A class declared in a script and listed in the cache passes every check above, and the editor
 * can still be unable to resolve it, because its scan skipped a file another engine had already
 * imported. So the reading that matters is against the list the editor is holding, and a project
 * where the disk is entirely correct has to come back with the class named rather than empty.
 */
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

    // A class the cache has lost is the one an editor is likeliest to have lost with it, and
    // reading the cache first is what kept those out: the file that is wrong decided what could
    // be reported as wrong, so the worst state of the three was the one that answered clean.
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

    // A class the editor is not holding because nothing declares it any more is the editor being
    // ahead rather than behind, and saying so would send somebody after a file that is not there.
    assert.deepEqual(
      unseenByEditor(sandbox, ['Hero', 'Squire', 'Departed']),
      [],
      'a name only the editor has is not a class it cannot see',
    );

    // The engine imports nothing under a .gdignore, so no declaration in there is ever a global
    // class and no editor will ever hold one. Counted, they make a correct project look blind.
    mkdirSync(join(sandbox, 'vendor'), { recursive: true });
    writeFileSync(join(sandbox, 'vendor', '.gdignore'), '');
    writeFileSync(join(sandbox, 'vendor', 'stowaway.gd'), 'class_name Stowaway\nextends Node\n');
    assert.deepEqual(
      unseenByEditor(sandbox, ['Hero', 'Squire']),
      [],
      'a declaration the engine itself skips is not one the editor is missing',
    );
    assert.deepEqual(staleClassNames(sandbox), [], 'and it is not missing from the cache either');

    // What a rescan has to compare to know it has taken something away. The editor writes this
    // file from the list it holds, so a shorter list writes a shorter file, and the only record
    // that the longer one existed is the reading taken before the scan.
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

/**
 * Everywhere that names the cure for an editor gone blind to a class names the cheap one first.
 *
 * The cure is `editor_rescan` on its own. A restart also works and costs somebody their window, so
 * both are named and the order matters.
 *
 * This check used to enforce the opposite, and that is the part worth keeping. It required all three
 * places to say "change the declaring script, then rescan", because that was what one downstream
 * report had measured. The report was retracted: its rescans had answered before the scan started,
 * which is a timing this tool no longer has. Meanwhile a fixture here asserted the rescan alone is
 * the cure and failed when the rescan was removed, on three platforms, and a second project
 * reproduced that against its own case in 203ms.
 *
 * So the suite held one answer while the suite held the other, and this check is why the wrong
 * sentence survived being corrected everywhere else: it defended it in three files. A test that
 * encodes a claim keeps the claim alive after the evidence for it is gone, which is worse than
 * having no test, because it takes a deliberate act to overrule.
 *
 * Then it missed a fourth place for a release, and the way it missed it is the second half of the
 * lesson. It gathered lines of source containing `editor_launch restart` and matched each line for
 * the claim. The skill's *Editing* paragraph said "Change the declaring script, or restart the
 * editor": not that phrase, so never gathered, and split across two source lines at "Change the",
 * so a line could not have held it anyway. A downstream session read it in the installed SKILL.md,
 * which is where every session reads it first. The check was reading ingredients, and the file a
 * caller receives is assembled from them in a shape no line of source has.
 *
 * So the skill and the tool reference are rendered here, whole, the way `setup` writes them, and
 * the claim is matched across whitespace rather than within a line. The source lines are still
 * read for the answers built at run time, which no rendering reaches without an editor.
 */
export function testTheCureIsWrittenWhole(): void {
  const rescan = toolSpec('editor_rescan')?.description ?? '';
  assert.match(
    rescan,
    /Call it again when another tool names a class_name under unseenByEditor/,
    'the tool that is the cure says so',
  );
  assert.match(rescan, /editor_launch restart/, 'and names the restart for when it is not enough');

  // What a caller receives, as it is written: every file of the installed skill, whole.
  const installed = [...skillFiles('0.0.0-test').entries()].map(([path, content]) => ({
    where: path,
    text: content,
  }));
  assert.ok(
    installed.some(({ where }) => where === 'SKILL.md') &&
      installed.some(({ where }) => where.endsWith('tools.md')),
    'the skill renders both of its files',
  );
  // The paragraph that carried the fourth wrong sentence, held as a positive so the sweep below is
  // known to be reading the paragraph rather than a skill that stopped mentioning the fault.
  const skill = installed.find(({ where }) => where === 'SKILL.md')?.text ?? '';
  assert.match(skill, /Could not find type/, 'the skill still explains the fault');
  assert.match(
    skill,
    /needs\s+no\s+change\s+to\s+the\s+declaring\s+script/,
    'and its Editing paragraph names the cure the rescan description names',
  );

  // Every place that offers a remedy, whichever fault it is about. The claim being held is not
  // about any one of them: it is that none of them sends a caller to edit source that is already
  // correct, which is what all three used to do and what a check like this used to require.
  const offered = [
    { where: 'editor_rescan description', text: rescan },
    // Rendered rather than read out of the file it is built in, because it is built in parts and a
    // line of source holds no whole sentence. Reading lines would pass it over in silence.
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

  // Across whitespace, because a rendered file wraps where the source did not and a sentence that
  // breaks at "the" is the same sentence. Change, edit and touch, because the claim is about what
  // the caller is told to do to the file and not about one verb for it.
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

/**
 * Every place that chooses a remedy for a class the editor cannot see leads with the scan, and every
 * place that describes what the scan does to the cache says it is rebuilt.
 *
 * `testTheCureIsWrittenWhole` holds one claim, that nothing sends a caller to edit correct source,
 * and the game-b session found two neighbours it cannot see by construction because each is a
 * different claim. The skill said the scan drops an unresolved class out of the cache and *the next
 * fresh engine, CI run or clone starts from the narrower one*, while the rescan description beside
 * it says the loss is named under `cacheLost`, the cache is rebuilt, and nothing inherits the short
 * file: the skill described the fault the tool fixes as the tool's behaviour, and a session reading
 * it would refuse a scan the reference says to make. And `script_diagnostics` ended by saying a
 * stale type *needs* `editor_launch restart` and a missing class *needs* `project_import
 * refresh_classes`, while the notes a caller receives lead with `editor_rescan` for both. The
 * description is what a session reads before any call, so it booted a headless engine beside a
 * running bench for the state the note was rewritten to keep it from.
 *
 * Held as claims rather than sentences. Which remedy is first is read off where each remedy's name
 * first appears, so a rewording that keeps the order passes and one that moves the restart or the
 * headless pass ahead of the scan fails, whatever words it uses. The rescan's own description is
 * left out of the ordering, since it names itself as "this call" rather than by its tool name, and
 * is held by its own sentence in the case above. The cache claim is held on the skill's *Editing*
 * section, as the field the answer carries and as an absence beside it.
 */
export function testEveryRemedyLeadsWithTheScan(): void {
  const remedies = ['editor_rescan', 'editor_launch restart', 'project_import refresh_classes'] as const;
  const skill = skillFiles('0.0.0-test').get('SKILL.md') ?? '';
  const editing = skill.slice(skill.indexOf('## Editing'), skill.indexOf('## Refusals'));
  assert.ok(editing.length > 200, 'the Editing section is found and holds its paragraphs');

  const choosing: { where: string; text: string }[] = [
    // The description names the scan alone, and the answer chooses between the remedies after it.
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
    // Backticks off and whitespace folded, because the rendered skill wraps `editor_launch restart`
    // across a line and a name split at a line break is the same name.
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

  // What the scan does to the cache, as the skill tells it. The field is the positive. The absence
  // beside it is the retracted claim, matched as a claim about who inherits what rather than as the
  // sentence that carried it.
  assert.match(editing, /cacheRestored/, 'the Editing section names the field that says the cache came back');
  // Every sentence about a fresh engine, CI run or clone and the short cache has to be the negated
  // claim. The affirmative and the negation share every word but one, so the check reads the
  // sentence for the negation rather than looking for the words the two have in common.
  const folded = editing.replaceAll(/\s+/g, ' ');
  const aboutInheriting = folded
    .split(/(?<=\.)\s/)
    .filter(
      (sentence) => /(?:engine|CI run|clone)/.test(sentence) && /(?:starts? from|inherits?)/.test(sentence),
    );
  assert.ok(aboutInheriting.length >= 1, 'the Editing section still says who inherits the cache');
  for (const sentence of aboutInheriting) {
    const verb = /(?:starts? from|inherits?)/.exec(sentence)?.index ?? 0;
    assert.match(
      sentence.slice(0, verb),
      /\b(?:no|nothing|neither)\b/,
      `a sentence about who inherits the cache should say nobody does, not: ${sentence}`,
    );
  }
}

/**
 * The note a caller reads when the editor is reporting against an older copy names the call that
 * rebuilds it, and names the script to point it at.
 *
 * This is the answer that arrives at the moment the fault fires, and for three releases it offered a
 * scan that works one time in five, a dependency to go and touch, and a restart, while the call
 * built for exactly this went unmentioned. A remedy nothing reaches is not shipped.
 *
 * Held over the rendered note rather than over the source that builds it: the sentence is assembled
 * from parts, so no line of the file contains it and a check reading lines would report nothing
 * wrong about a note that said nothing at all.
 */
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
  // The reload is offered without being credited with the clearing, and the note now says why
  // rather than hedging: testAMethodAddedToAnAnalysedTypeIsPickedUp in the editor tier takes both
  // readings in one window and finds the analyser resolving a call to a newly added method while
  // the built copy of that script has not got it. One stale and one current at the same moment is
  // two objects. This assertion held "is not known to be what clears these" until that reading
  // existed, and changing it took measuring the thing rather than rewording the sentence.
  assert.match(alone, /the analyser resolved a call to a newly added method/, 'the divergence is stated');
  assert.match(alone, /is not what clears these\. The scan is/, 'and the reload is not credited with it');
  assert.match(
    alone,
    /where this turns up/,
    'and the empty lever says why it is empty, since a leaf type is where the fault is easiest to make',
  );
  // Every figure quoted is of the tool as it is now. One clearing in five attempts was taken
  // against a version where the rescan answered before the scan had started, so it measures that
  // timing rather than a scan, and beside the current readings it argued the opposite of what the
  // current readings say. The project that took those five is the one that noticed.
  assert.match(alone, /since the scan timing was fixed/, 'the readings are of the tool as it is now');
  assert.doesNotMatch(alone, /one of five/, 'and the count of the old timing is not quoted as the new');
  assert.doesNotMatch(alone, /measured here/, 'nor is anybody else’s reading claimed as this bench’s');
  // The milliseconds are the scan's own waitedMs. A duration written beside a cure is read as the
  // duration of the cure, and nobody timed the gap between the scan returning and the re-read, so
  // the figures are held to the phrasing that says what they timed rather than to their absence.
  assert.match(alone, /the scan returning in 243ms and 275ms/, 'the timing says what it timed');

  // The lever is a dependency of the stale type, never the stale type itself: sending a caller to
  // edit the file the diagnostics are already wrong about is the retracted cure, and the one thing
  // every one of these sentences has to keep out. See testTheCureIsWrittenWhole.
  const withLever = staleAnalysisNote([bell], ['Rope', 'Clapper']);
  // "or" between the levers and "then" before the scan, because "changing Clapper, Rope and
  // rescanning" read as three things to do, the last of them a file called rescanning.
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
  // Given as the list reloadScript takes: named in a sentence, a refresh note's five scripts were
  // sent as one string and looked up as one path.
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

  // Two members missing from one class: two entries, one stale type, one script. This is the shape
  // the second project reproduced first, and every plural in the note has to count what it is about
  // rather than how many diagnostics arrived.
  const twoMembers = staleAnalysisNote([bell, { ...bell, member: 'toll' }], []);
  assert.match(twoMembers, /an older copy of a type/, 'one class is one type however many members');
  assert.match(twoMembers, /reloadScript set to res:\/\/bell\.gd recompiles that copy/, 'and one call');

  // Nothing contradicted has nothing to say. The server only builds this when something is, so the
  // empty answer is unreachable from there and reachable from anywhere else that calls the function.
  assert.equal(staleAnalysisNote([], []), '', 'an empty list gets no sentence rather than a hollow one');
  assert.equal(staleAnalysisNote([], ['Rope']), '', 'and a lever with nothing to apply it to is still none');
}

/**
 * The note for a class the cache has not got says which remedy starts an engine.
 *
 * It named `project_import refresh_classes` alone, which is correct and is a headless engine pass.
 * A project running a bench or a fan-out may forbid a second engine against the same project, so in
 * the one situation where this fault is most likely the note pointed at the remedy that cannot be
 * used and said nothing about the one that can. Measured in a second project: `editor_rescan`
 * cleared it in 314ms with 31 workers still importing, and the fan-out finished unharmed.
 *
 * The scan is offered with its own limit rather than as the better answer, because a file another
 * engine has already imported reads as settled and the walk skips it. Availability and correctness
 * are different questions and the note now answers both.
 */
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

/**
 * A restart waits for the editor to say who it is, not merely to connect.
 *
 * The socket connects first and the addon's version, the editor's pid and its ports arrive a moment
 * later with `godot_ready`. Waiting only for the connection read that gap as the restart being
 * done: the answer came back with no version and no pid, `addonIsStale` compared undefined against
 * the shipped version and said true, and the note told the caller to restart a healthy editor
 * again. Reported downstream on a restart onto the current addon, and it cost them nothing only
 * because they call `editor_status` after a restart out of a habit an earlier issue gave them.
 *
 * Held here rather than in the editor tier because that tier cannot reach it: its editor is
 * headless, a headless editor refuses to restart, and the refusal is what that case asserts.
 */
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

  // The empty string is an addon with no version marker. Waiting for a non-empty version would hang
  // on a hand-copied addon.
  socket.emit('message', Buffer.from(JSON.stringify(greeting(process.cwd(), { addon_version: '' }))));
  const greeted = bridge.getStatus();
  assert.equal(theEditorHasComeBack(greeted, startedAt), true, `the greeting is: ${JSON.stringify(greeted)}`);
  assert.equal(greeted.addonVersion, '', 'with its version, or the lack of one, there to read');
  socket.emit('close', 1000, Buffer.from('done'));
}

/**
 * A version mismatch sends the reader at whichever half is actually behind.
 *
 * Both directions happen, and the second is the one that got told to do the wrong thing: upgrading
 * a project mid-session writes the new addon while the harness carries on spawning the server it
 * already started, so the editor holds the newer half and restarting it widens the gap.
 */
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

  // Each of these names the addon once. A name ending in "addon" once went into a template that
  // supplied "addon" itself, and the two met nineteen words apart, so a doubled-word check read it
  // as clean and a disarm passed. Counting the noun is the thing that bites.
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

/**
 * Whether an editor is stale is a question about the code it loaded, not the number on it.
 *
 * The version moves on every release and the editor addon mostly does not. Compared by version,
 * 1.0.12, which changed no addon file, called every editor stale on every answer and told it to
 * restart into the same code. The upgrade command said the same, and a downstream project was
 * told by gdharness to take a restart that its own release notes said it did not need.
 *
 * The digest is taken over both editor plugins and nothing else, because the runtime addon is
 * loaded by a game from disk each time it starts and is never the editor's to be behind on.
 */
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
  // A copy with no digest marker greets with an empty one, which is not this server's code.
  assert.equal(staleAddon('', same), true, 'nor is a copy with no digest');

  // What an install writes: the digest of the shipped editor code, the same one the server compares
  // against, and the same from one install to the next.
  const source = mkdtempSync(join(tmpdir(), 'gdharness-digest-source-'));
  const projects = [0, 1, 2, 3].map(() => mkdtempSync(join(tmpdir(), 'gdharness-digest-')));
  try {
    installAddons(projects[0] ?? '');
    installAddons(projects[1] ?? '');
    const written = installedEditorDigest(projects[0] ?? '') ?? '';
    assert.match(written, /^[0-9a-f]{64}$/, `an install writes a digest: ${written}`);
    assert.equal(written, shippedEditorDigest(), 'which is the one the server holds');
    assert.equal(installedEditorDigest(projects[1] ?? ''), written, 'and every install writes the same one');

    // A copy of the shipped addons with one byte changed in a runtime file, then one in the second
    // editor plugin: the first is not the editor's code, the second is.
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

/**
 * A server greeted by an editor on an older version and the shipped editor code calls it current.
 *
 * The other half of the case above, through the bridge: the digest has to arrive in the greeting,
 * be kept, and be compared against what this server's own bundle ships, which is a different copy
 * of the addons from the source tree the case above hashes. A second editor greeting with a
 * digest that is not the shipped one is the positive: the same server calls that one stale.
 */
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
  // And says why the older label is fine, since an older addonVersion beside this server's version
  // was read as something to fix and an editor was restarted for nothing.
  assert.equal(
    get(current, 'editor', 'addonNote'),
    `The editor loaded the 0.0.1-behind addons, which are the same code this ${SERVER_VERSION} server ships, so nothing needs restarting. addonVersion is the version the editor loaded when it started.`,
    JSON.stringify(current),
  );
  // #934: the other direction, an editor opened after the project's pin moved and before the
  // harness reconnected. Its addonVersion is already the newer one and stays so across a restart,
  // so the note names this server as the half that moves.
  assert.equal(
    sameCodeNote('99.0.0', SERVER_VERSION),
    `The editor loaded the 99.0.0 addons, which are the same code this ${SERVER_VERSION} server ships, so nothing needs restarting. This server is the older of the two, which a reconnect in your harness settles once the project pins 99.0.0.`,
  );

  const behind = await statusFor('0'.repeat(64));
  assert.equal(get(behind, 'editor', 'addonIsStale'), true, `other code is stale: ${JSON.stringify(behind)}`);
  assert.match(text(get(behind, 'editor', 'staleNote')), /editor_launch restart/, JSON.stringify(behind));
  // What a restart would load decides the remedy. With the project's addons as old as the editor's,
  // a restart loads them again, and the note sent callers round that loop.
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
  // The branches no greeting above reaches: a matching version has nothing to explain, and neither
  // does a copy with no version marker, which says no version to explain.
  assert.equal(sameCodeNote(SERVER_VERSION, SERVER_VERSION), undefined);
  assert.equal(sameCodeNote('', SERVER_VERSION), undefined);
}

/**
 * A diagnostic the file contradicts is read out of the message and checked, rather than passed on.
 *
 * Adding a method to an existing `class_name` leaves the language server handing dependents the
 * type it analysed at startup, so every caller is told the method is not present on the inferred
 * type while `script_info symbols` lists it from that same server at the same moment. Three files
 * reported it, against a method that compiles, and the answer said nothing to separate it from a
 * real finding. What makes that expensive is not the wrong answer: it is that getting past it means
 * deciding the tool is wrong, and that decision is cheaper the second time.
 *
 * Both halves are asserted because the reporting is only worth having if it is right in both
 * directions. Naming a genuine finding as contradicted is worse than silence, so the method that is
 * absent has to come back absent from the same reading that finds the one that is present.
 */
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
  // Every other diagnostic goes through untouched, including the one that names a method and is
  // about something else entirely.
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

  // Everything an instance answers by name, which Godot denies as a missing property on an inferred
  // type (measured on 4.7.2 for a signal read through a typed variable): a variable under any
  // annotation, one on the line above, a signal, an enum, and a function read as a Callable.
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

  // The direction that must not be got wrong: a member the file does not declare stays unclaimed,
  // because calling a real finding stale is worse than saying nothing about it.
  assert.equal(
    declaresMember(game, { kind: 'method', member: 'is_started', type: 'Game' }),
    false,
    'a method that is genuinely absent is not reported as contradicted by the file',
  );
  // And a name that merely occurs in the file is not a declaration of it. `is_finished` appears in
  // the call inside the body above; `ROUNDS` appears there too.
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

  // The whole decision, which is otherwise only reachable through a running editor: the cache
  // lookup, the one read per script however many diagnostics name it, and the three ways a message
  // is passed over rather than claimed.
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

/**
 * An enum member or a constant the diagnostics deny and the file declares is named too, with the
 * reload as the remedy.
 *
 * Godot says `Cannot find member "X" in base "Class.Enum"` for these, which nothing read, so game-b
 * got a red diagnostic about an enum member against a declaring file that had it, with
 * no contradictedByTheFile and no staleAnalysis, and the one remedy that cleared it went unnamed.
 * The messages below are the engine's own wording, taken from a headless 4.7.2 editor asked about a
 * member and a constant that exist nowhere.
 *
 * Both directions again. A value that is only in a comment, only in another enum, or only named in
 * a body is not a declaration, and a base that is an inner class rather than an enum claims nothing.
 */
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
  // Godot names an inner class's enum `Peal::Inner.Kind`, measured on 4.7.2, and what an inner
  // class declares is not looked for, so neither that nor a longer dotted base is read.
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
    // CALM and SMALL are values of named enums, which the class does not answer by their own names,
    // and spent is a signal, which the class is not asked for: Godot denies `Token.spent`, rightly.
    assert.equal(declaresMember(token, classMember(member)), false, `${member} is not declared on the class`);
  }

  // The class is asked only for what it holds itself, and only at its own top level. Each of these is
  // Godot 4.7.2's correct answer about a current file, so none may be called stale: a plain var and a
  // signal read off the class, and a constant, a static function and enums declared only in an inner
  // class, one sharing the name of a top-level enum whose values are different and one with no name.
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
  // The positives beside them: the same file's own top-level members still count.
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

  // The remedy the one reproduction measured, led with, and the scan not sent ahead of it.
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

  // Beside a stale method, each gets its own remedy and says which members it is for.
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

/**
 * A static function the diagnostics deny and the file declares is named once, as called on the
 * class.
 *
 * On the default warnings Godot says only `Static function "nope()" not found in base "Peal"`, which
 * nothing read. A project met exactly that about `Parts.first()`. Where the unsafe method
 * access warning is raised to an error, the same call is also denied as a method of the inferred
 * type, and the two are one member rather than two entries with two remedies. Both wordings are the
 * engine's, taken from a headless 4.7.2 editor, and both orders are asserted since nothing fixes it.
 */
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
  // A call on the class whose file declares the function without `static`: Godot's fresh answer is
  // "Cannot call non-static function", so the code is wrong. The static reading, refuted by the
  // file, still decides for that call, and the method reading a plain func satisfies does not claim it.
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
    contradictedDiagnostics([...closingOnTheClass].reverse(), classes, sourceOf),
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

/**
 * A reload that did not compile says whether the copy the editor holds survived it, and what it
 * lost when it did not.
 *
 * game-b's reload of a script answered "error 43" and nothing else, and the next reload found
 * the held copy with one method of the eleven it had held for days, so nobody could tell whether the
 * failed reload had done it. The branches the editor tier cannot reach are rendered here: a copy
 * that changed, the file naming no class, an editor that gave no name for its error, a copy the
 * editor could not compile again from its old text, and an addon that does not say whether it did.
 * Only the copy compiled again is said to be as it was: a failed compile leaves it unusable while
 * its member lists read as before, so the lists alone cannot say so.
 */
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
  // A copy that changed is not also said to have had nothing reloaded, which the note once opened
  // with before saying the copy had changed.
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
  // A member the copy gained is still a change, however unlikely: the claim is sameness.
  assert.match(
    failedReloadNote({
      ...reloaded,
      heldAfter: [...reloaded.heldBefore, 'extra'],
      constantsAfter: reloaded.constantsBefore,
    }),
    /and changed even so:/,
    'a copy that changed without losing anything is not called unchanged',
  );

  // The same members either side and still not as it was: the old text would not compile either.
  const same = { ...reloaded, heldAfter: reloaded.heldBefore, constantsAfter: reloaded.constantsBefore };
  const stuck = failedReloadNote({ ...same, restored: false, restoredAs: 'Parse error' });
  assert.match(
    stuck,
    /A failed compile leaves the copy the editor holds unusable, measured on 4\.7\.2: the editor can make no instance of it, and one it already made has lost its methods, while its member lists read as before\. The editor compiled it again from the text it was built from, and that failed too \(Parse error\), so it stays that way until the script compiles: reload it then, or restart the editor with editor_launch restart\./,
    stuck,
  );
  assert.doesNotMatch(stuck, /as it was/, `a copy not compiled again is not said to be as it was: ${stuck}`);
}

/**
 * What a stale type depends on, which is the lever rather than a detail.
 *
 * Measured against a real editor by the project that reproduces the fault: a held copy of a type is
 * refreshed when one of its own dependencies changes, and not when it changes itself. With a
 * dependent stuck on a new method through four rescans, adding a method to a third class the stale
 * type holds cleared it on the next rescan. So the useful thing to hand a caller is the list of
 * files worth touching, and nothing in the engine will say what they are.
 *
 * Read by name against the class list rather than by parsing GDScript. A name in a comment or a
 * string can match, which costs one wasted touch on a file that was already fine. Missing one costs
 * a restart, so the loose direction is the cheap one and is chosen deliberately.
 */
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
  // Node, RefCounted and the rest are engine types and not in the project's list, so they are not
  // offered as something to touch. Only a file somebody could edit is worth naming.
  assert.deepEqual(
    classesNamedIn('extends Node\n\nvar timer: Timer = Timer.new()\n', known),
    [],
    'an engine type is not a file in this project and is not a lever',
  );
}

/**
 * A class the editor still holds after its script is gone, which is the dangerous direction.
 *
 * Deleting a script with a `class_name` and rebuilding rewrites the cache without it and reports it
 * `removed`, which is true of the file for exactly as long as the editor leaves it alone. The editor
 * has not noticed, writes its own list back over the cache, and the entry returns pointing at a
 * script that is gone: the next engine to walk `get_global_class_list()` dies on "File not found" in
 * a project nobody has touched since. That is a red suite on a change that could not have caused it.
 *
 * A rescan does not clear this one. It picks up a class that has appeared and does not drop one that
 * has gone, so the two directions of the same fault need different answers and only one was given.
 *
 * Both directions are asserted here because each is the other's control: a project where both are
 * empty would satisfy a one-sided test of whichever happened to be empty.
 */
export function testAClassTheEditorHoldsAfterItsScriptIsGoneIsNamed(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-held-'));
  try {
    writeFileSync(join(project, 'kept.gd'), 'class_name Kept\nextends Node\n');
    writeFileSync(join(project, 'plain.gd'), 'extends Node\n');
    // Annotations share the line with what they annotate. `@abstract class_name X` is one line in
    // Godot 4.5 and later, and a scanner anchored on `class_name` alone reads it as no declaration
    // at all: a project with gdUnit4 in it had 23 abstract classes reported as declared nowhere,
    // with the answer telling the caller to restart the editor to drop them, and every one was on
    // disk. The engine-side scanner strips annotations first, which is why the cache itself was
    // never short of them and only the report was wrong.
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

/**
 * A class the editor cannot resolve is separated from one the cache has not got, because the
 * remedies differ.
 *
 * The same staleness reaches a caller in a second shape that mentions no inferred type at all: two
 * brand new `class_name`s came back as "Could not find base class" and "not declared in the current
 * scope", so the check that reads an inferred type out of a message finds nothing in them. Whether
 * the project declares the class is what makes those diagnostics wrong, and whether the class cache
 * lists it is what decides the answer: a launched game reads that cache, which is why the game ran
 * and resolved both classes while the editor's diagnostics denied they existed.
 *
 * Asserted as the two groups rather than one list, since telling a caller only "it is declared"
 * leaves them to work out which of `refresh_classes` and a restart they need, which is the ten
 * minutes this is meant to remove.
 */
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

  // The direction that must not be got wrong. An identifier the project does not declare is an
  // ordinary undeclared name, and claiming it is a loading problem would send a caller to restart
  // the editor over their own typo.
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
