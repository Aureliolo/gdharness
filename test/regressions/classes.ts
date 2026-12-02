import assert from 'node:assert/strict';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { WebSocket } from 'ws';
import type { Contradicted, FailedReload, MissingMember } from '../../src/class-cache.js';
import {
  cachedClasses,
  cacheWrittenAt,
  classDeclarers,
  classesNamedIn,
  contradictedDiagnostics,
  declaredClasses,
  declaredClassLines,
  declaresMember,
  externalMemberIn,
  failedReloadNote,
  heldButGone,
  missingMemberIn,
  staleAgainst,
  staleAnalysisNote,
  staleClassNames,
  uncachedClassNote,
  unknownTypeIn,
  unloadedTypes,
  unseenByEditor,
} from '../../src/class-cache.js';
import { classNotePath, readClassNote } from '../../src/class-note.js';
import { createBridge, theEditorHasComeBack } from '../../src/godot-bridge.js';
import type { HeadlessOutcome } from '../../src/headless.js';
import { runOperation } from '../../src/headless.js';
import { VERSION_MARKER } from '../../src/project-scan.js';
import { unresolvedClassIn } from '../../src/script-origins.js';
import { scriptsToDiagnose } from '../../src/server/script-diagnostics.js';
import { staleCopyNote } from '../../src/server/script-edits.js';
import { addonMismatch, SERVER_VERSION, sameCodeNote, staleAddon } from '../../src/server-version.js';
import { installAddons, installedEditorDigest, shippedEditorDigest } from '../../src/setup.js';
import { skillFiles } from '../../src/skill.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import type { OperationParams } from '../../src/tool-args.js';
import { toolSpec } from '../../src/tool-definitions.js';
import { greeting } from '../support/greeting.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { godotClassList, runnerPrefix } from '../support/regression/class-lists.js';
import { connectFake, FakeSocket, greetAsAStandInEditor } from '../support/regression/fake-editor.js';
import { GODOT_SYMBOLS, withFakeLanguageServer } from '../support/regression/fake-language-server.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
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
 * #926: script_diagnostics answers several scripts in one call. A change across seventeen scripts
 * was one call each, so four were asked about and thirteen waited for the unit tier.
 *
 * The stand-in language server publishes one error for every file except the quiet one, which it
 * takes in and says nothing about, and one listed script is not there: the two are named with why,
 * and the rest are still answered. A server nobody is listening for is the same answer for every
 * script, so it refuses the call once.
 */
export async function testDiagnosticsAnswerSeveralScripts(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-several-'));
  const outside = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-diagnose-outside-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    const script = (path: string): void => {
      mkdirSync(join(project, dirname(path)), { recursive: true });
      writeFileSync(join(project, path), 'extends Node\n');
    };
    for (const path of [
      'scripts/a.gd',
      'scripts/quiet.gd',
      'scripts/sub/b.gd',
      'scripts/ignored/c.gd',
      'scripts/.hidden/d.gd',
      'ui/shop.gd',
    ]) {
      script(path);
    }
    writeFileSync(join(project, 'scripts', 'ignored', '.gdignore'), '');
    writeFileSync(join(project, 'scripts', 'notes.txt'), 'not a script\n');
    mkdirSync(join(project, 'empty'));
    // An addon gdharness installed is stepped over as every other walk steps over it, and read when
    // it is the folder named.
    script('addons/gdharness_editor/plugin.gd');
    script('addons/gdharness_editor/tools/scene_tools.gd');
    writeFileSync(join(project, 'addons', 'gdharness_editor', VERSION_MARKER), '1.0.0\n');
    script('addons/theirs/thing.gd');
    // A folder holding only what the walk steps over, as a project's addons folder holding only
    // gdharness's addons does.
    script('kit/gdharness_runtime/runtime.gd');
    writeFileSync(join(project, 'kit', 'gdharness_runtime', VERSION_MARKER), '1.0.0\n');
    script('kit/old/legacy.gd');
    writeFileSync(join(project, 'kit', 'old', '.gdignore'), '');
    // A folder holding a project of its own, a link back up the tree and a link out of the project,
    // each with a script the walk must not take in.
    script('nests/inner/x.gd');
    writeFileSync(join(project, 'nests', 'inner', 'project.godot'), 'config_version=5\n');
    writeFileSync(join(outside, 'away.gd'), 'extends Node\n');
    mkdirSync(join(project, 'links'));
    symlinkSync(join(project, 'links'), join(project, 'links', 'up'), 'junction');
    symlinkSync(outside, join(project, 'links', 'away'), 'junction');

    // Which scripts a call names, without a language server.
    assert.deepEqual(
      scriptsToDiagnose(project, 'scripts/a.gd'),
      { ok: true, value: null },
      'one file is one script',
    );
    assert.deepEqual(
      scriptsToDiagnose(project, 'scripts/gone.gd'),
      { ok: true, value: null },
      'as is one not there',
    );
    assert.deepEqual(scriptsToDiagnose(project, 'res://scripts'), {
      ok: true,
      value: ['res://scripts/a.gd', 'res://scripts/quiet.gd', 'res://scripts/sub/b.gd'],
    });
    // The project itself is a folder too, which is how a caller asks for every script in it.
    const everyScript = [
      'res://addons/theirs/thing.gd',
      'res://scripts/a.gd',
      'res://scripts/quiet.gd',
      'res://scripts/sub/b.gd',
      'res://ui/shop.gd',
    ];
    for (const root of ['res://', '.', ['res://']]) {
      assert.deepEqual(
        scriptsToDiagnose(project, root),
        { ok: true, value: everyScript },
        `${JSON.stringify(root)} names every script in the project`,
      );
    }
    assert.deepEqual(
      scriptsToDiagnose(project, 'addons/gdharness_editor'),
      {
        ok: true,
        value: [
          'res://addons/gdharness_editor/plugin.gd',
          'res://addons/gdharness_editor/tools/scene_tools.gd',
        ],
      },
      'an installed addon named is read',
    );
    assert.deepEqual(scriptsToDiagnose(project, ['ui', 'scripts/sub', 'ui/shop.gd', 'scripts/gone.gd']), {
      ok: true,
      value: ['res://ui/shop.gd', 'res://scripts/sub/b.gd', 'res://scripts/gone.gd'],
    });
    for (const [given, reason] of [
      [[], /^scriptPath is an empty list/],
      [['ui', 5], /^scriptPath\[1\] is 5, not a script or a folder/],
      [['../elsewhere'], /outside the project/],
      [['empty'], /^No \.gd script is under empty\.$/],
      [
        ['scripts/ignored'],
        /^No \.gd script is under scripts\/ignored that a folder walk takes in: scripts\/ignored holds a \.gdignore, so the engine never loads what is under it, and a script there is checked when the script is named\.$/,
      ],
      [
        ['kit', 'empty'],
        /^No \.gd script is under kit that a folder walk takes in: kit\/gdharness_runtime is an addon gdharness installed, whose scripts are checked when it is named; kit\/old holds a \.gdignore, so the engine never loads what is under it, and a script there is checked when the script is named\. No \.gd script is under empty\.$/,
      ],
      [
        ['nests'],
        /^No \.gd script is under nests that a folder walk takes in: nests\/inner holds a project\.godot of its own, so the engine never loads what is under it as part of this project, and a script there is checked when the script is named\.$/,
      ],
      [
        ['links'],
        /^No \.gd script is under links that a folder walk takes in: links\/away is a link that leads out of the project, so nothing behind it is read; links\/up is a link back up the tree or to nothing, so nothing behind it is read\.$/,
      ],
    ] as const) {
      const refused = scriptsToDiagnose(project, given);
      assert.ok(
        !refused.ok && reason.test(refused.reason),
        `${JSON.stringify(given)}: ${JSON.stringify(refused)}`,
      );
    }
    mkdirSync(join(project, 'many'));
    for (let at = 0; at < 301; at += 1) {
      writeFileSync(join(project, 'many', `s${String(at).padStart(3, '0')}.gd`), 'extends Node\n');
    }
    // #936: no count is refused, since a flat folder has no narrower folders to name instead.
    const many = scriptsToDiagnose(project, 'many');
    assert.equal(many.ok && many.value?.length, 301, JSON.stringify(many).slice(0, 300));

    // And a folder with nothing to report is answered by its paths, not by an entry each saying so.
    await withFakeLanguageServer(
      (uri) => uri,
      async (lspPort) => {
        const server = new ServerProcess({
          env: {
            GDHARNESS_BRIDGE_PORT: String(await reservePort()),
            GDHARNESS_LSP_PORT: String(lspPort),
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        try {
          await server.initialize('regression-test');
          const folder = parseTextContent(
            await server.request(
              'tools/call',
              {
                name: 'script_diagnostics',
                arguments: { projectPath: project, scriptPath: ['many', 'ui/shop.gd'] },
              },
              120_000,
            ),
          );
          const nothing = asArray(get(folder, 'nothingReported'));
          assert.deepEqual(
            {
              clean: get(folder, 'clean'),
              scriptsChecked: get(folder, 'scriptsChecked'),
              errors: get(folder, 'errors'),
              scripts: get(folder, 'scripts'),
              nothingReported: nothing.length,
              first: nothing[0],
              last: nothing.at(-1),
            },
            {
              clean: true,
              scriptsChecked: 302,
              errors: 0,
              scripts: [],
              nothingReported: 302,
              first: 'res://many/s000.gd',
              last: 'res://ui/shop.gd',
            },
            JSON.stringify(folder).slice(0, 600),
          );
          assert.equal(get(folder, 'underGdignore'), undefined, 'none of these is under a .gdignore');
          // A script under a .gdignore named on purpose is checked, and said to be one the engine
          // never loads, alone and among others.
          for (const scriptPath of ['scripts/ignored/c.gd', ['ui/shop.gd', 'res://scripts/ignored/c.gd']]) {
            const named = parseTextContent(
              await server.request('tools/call', {
                name: 'script_diagnostics',
                arguments: { projectPath: project, scriptPath },
              }),
            );
            assert.deepEqual(
              [get(named, 'clean'), get(named, 'underGdignore')],
              [true, ['res://scripts/ignored/c.gd']],
              JSON.stringify(named),
            );
            assert.match(text(get(named, 'underGdignoreNote')), /^The engine never loads a script under/);
          }
          // One in a nested project is listed under its own name, and one in an installed addon,
          // which the engine loads, under neither.
          for (const scriptPath of ['nests/inner/x.gd', ['ui/shop.gd', 'res://nests/inner/x.gd']]) {
            const named = parseTextContent(
              await server.request('tools/call', {
                name: 'script_diagnostics',
                arguments: { projectPath: project, scriptPath },
              }),
            );
            assert.deepEqual(
              [get(named, 'inNestedProject'), get(named, 'underGdignore')],
              [['res://nests/inner/x.gd'], undefined],
              JSON.stringify(named),
            );
            assert.match(text(get(named, 'inNestedProjectNote')), /^The engine never loads a script in/);
          }
          const loaded = parseTextContent(
            await server.request('tools/call', {
              name: 'script_diagnostics',
              arguments: { projectPath: project, scriptPath: 'addons/gdharness_editor/plugin.gd' },
            }),
          );
          assert.deepEqual(
            [get(loaded, 'inNestedProject'), get(loaded, 'underGdignore')],
            [undefined, undefined],
            JSON.stringify(loaded),
          );
        } finally {
          await server.stop();
        }
      },
      undefined,
      [],
    );
    rmSync(join(project, 'many'), { recursive: true, force: true });

    await withFakeLanguageServer(
      (uri) => (uri.includes('quiet') ? null : uri),
      async (lspPort) => {
        const bridgePort = await reservePort();
        const server = new ServerProcess({
          env: {
            GDHARNESS_BRIDGE_PORT: String(bridgePort),
            GDHARNESS_LSP_PORT: String(lspPort),
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        let editor: WebSocket | null = null;
        try {
          await server.initialize('regression-test');
          // An editor of the project on the bridge, as there is when its language server answers.
          editor = await greetAsAStandInEditor(server, bridgePort, project);
          const several = parseTextContent(
            await server.request(
              'tools/call',
              {
                name: 'script_diagnostics',
                arguments: { projectPath: project, scriptPath: ['scripts', 'scripts/gone.gd'] },
                _meta: { progressToken: 'several' },
              },
              60_000,
            ),
          );
          const said = JSON.stringify(several);
          assert.deepEqual(
            {
              clean: get(several, 'clean'),
              scriptsChecked: get(several, 'scriptsChecked'),
              errors: get(several, 'errors'),
              warnings: get(several, 'warnings'),
              scriptsNotRead: get(several, 'scriptsNotRead'),
              paths: asArray(get(several, 'scripts')).map((entry) => get(entry, 'scriptPath')),
              nothingReported: get(several, 'nothingReported'),
            },
            {
              clean: false,
              scriptsChecked: 4,
              errors: 2,
              warnings: 0,
              scriptsNotRead: 2,
              paths: [
                'res://scripts/a.gd',
                'res://scripts/quiet.gd',
                'res://scripts/sub/b.gd',
                'res://scripts/gone.gd',
              ],
              nothingReported: [],
            },
            said,
          );
          const [first, quiet, , gone] = asArray(get(several, 'scripts'));
          assert.deepEqual(
            {
              clean: get(first, 'clean'),
              errors: get(first, 'errors'),
              diagnostics: asArray(get(first, 'diagnostics')).length,
            },
            { clean: false, errors: 1, diagnostics: 1 },
            `each script in the shape one is answered in: ${said}`,
          );
          assert.match(text(get(quiet, 'error')), /published no diagnostics/, said);
          assert.match(text(get(gone, 'error')), /does not exist/, said);
          assert.deepEqual(
            server.notifications
              .filter((message) => message.method === 'notifications/progress')
              .map((message) => get(message.params, 'message')),
            [
              '1 of 4: res://scripts/a.gd',
              '2 of 4: res://scripts/quiet.gd',
              '3 of 4: res://scripts/sub/b.gd',
              '4 of 4: res://scripts/gone.gd',
            ],
            'told as each script is asked about',
          );

          // One script is answered in the shape it always was.
          const one = parseTextContent(
            await server.request('tools/call', {
              name: 'script_diagnostics',
              arguments: { projectPath: project, scriptPath: 'ui/shop.gd' },
            }),
          );
          assert.deepEqual(
            { scriptPath: get(one, 'scriptPath'), errors: get(one, 'errors'), scripts: get(one, 'scripts') },
            { scriptPath: 'ui/shop.gd', errors: 1, scripts: undefined },
            JSON.stringify(one),
          );
        } finally {
          editor?.close();
          await server.stop();
        }
      },
    );

    // Nobody listening and no engine to compile the scripts instead: refused once, with both reasons,
    // as the call for one script is.
    const closed = new ServerProcess({
      env: {
        GDHARNESS_BRIDGE_PORT: String(await reservePort()),
        GDHARNESS_LSP_PORT: String(await reservePort()),
        GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
      },
    });
    try {
      await closed.initialize('regression-test');
      const refused =
        textOf(
          await closed.request(
            'tools/call',
            {
              name: 'script_diagnostics',
              arguments: { projectPath: project, scriptPath: ['scripts', 'ui'] },
            },
            60_000,
          ),
        ) ?? '';
      assert.match(
        refused,
        /^Diagnostics unavailable: Godot LSP is unavailable on port \d+.* No headless engine could compile the scripts instead: .*gdharness-no-such-godot/s,
        refused,
      );
      assert.doesNotMatch(refused, /"scripts"/, refused);
    } finally {
      await closed.stop();
    }
  } finally {
    sweep(project);
    sweep(outside);
  }
}

/**
 * With no language server of the project to ask, the scripts are compiled by a headless engine and
 * answered in the language server's shape, and the answer says so. Without it, a caller with no
 * editor open had no way to learn that a script did not compile short of running the game.
 */
export async function testDiagnosticsWithoutAnEditorComeFromTheEngine(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('engine diagnostics regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-engine-diagnostics-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-engine-diagnostics-rt-'));
  // One warning raised to an error by the project, so the engine reports it while compiling.
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Checked"\n\n[debug]\n\ngdscript/warnings/integer_division=2\n',
  );
  mkdirSync(join(project, 'warned'));
  writeFileSync(
    join(project, 'warned', 'warned.gd'),
    [
      'extends Node',
      '',
      '',
      'func total(unused_flag: bool) -> int:',
      '\tvar spare: int = 3',
      '\treturn 7 / 2',
      '',
      '',
      '@warning_ignore("unused_parameter")',
      'func quiet(ignored: int) -> void:',
      '\tpass',
      '',
    ].join('\n'),
  );
  // Warnings at warn level only, so it compiles, and so does what loads it, until a warning is raised.
  writeFileSync(
    join(project, 'warned', 'mild.gd'),
    'extends Node\n\n\nfunc spare(unused: int) -> void:\n\tpass\n',
  );
  writeFileSync(
    join(project, 'warned', 'user.gd'),
    'extends Node\n\nconst Mild = preload("res://warned/mild.gd")\n',
  );
  mkdirSync(join(project, 'checked'));
  writeFileSync(
    join(project, 'checked', 'broken.gd'),
    'extends Node\n\n\nfunc hit() -> void:\n\trage()\n\tprint(undefined_thing)\n',
  );
  writeFileSync(
    join(project, 'checked', 'dependent.gd'),
    'extends Node\n\nconst Broken = preload("res://checked/broken.gd")\n',
  );
  // It compiles, and loads by path what is not there: a load() of each, and none of the others.
  writeFileSync(
    join(project, 'checked', 'fine.gd'),
    [
      'extends Node',
      '',
      'var settings: ConfigFile = ConfigFile.new()',
      '',
      '',
      'func _ready() -> void:',
      '\tvar _theme: Resource = load("res://audio/theme.ogg")',
      '\tvar _gone: Resource = ResourceLoader.load("gone.ogg")',
      '\tvar _here: Resource = load("res://checked/fine.gd")',
      '\tif ResourceLoader.exists("res://maybe.ogg"):',
      '\t\tvar _maybe: Resource = load("res://maybe.ogg")',
      '\tvar _read: Error = settings.load("res://settings.cfg")',
      '\tvar _folder: String = "res://levels/"',
      '\t# load("res://in/a/comment.ogg")',
      // A load( inside a string is no call, alone on its line or with a quote further on.
      '\tvar _said: String = \'load("res://said/only.ogg")\'',
      '\tif "load(" in _said:',
      '\t\t_said = _said.to_lower()',
      '\tprint("done")',
      // Written before it is loaded, so the script looks after it.
      '\tvar _made: FileAccess = FileAccess.open("res://made/here.tres", FileAccess.WRITE)',
      '\tvar _back: Resource = load("res://made/here.tres")',
      '',
    ].join('\n'),
  );
  // The project has never been opened, so no class cache lists the class it declares, which is
  // the state a fresh clone is in.
  writeFileSync(join(project, 'checked', 'stash.gd'), 'class_name FixtureStash\nextends Node\n');
  writeFileSync(join(project, 'checked', 'holder.gd'), 'extends Node\n\nvar held: FixtureStash\n');
  writeFileSync(
    join(project, 'stage.tscn'),
    '[gd_scene format=3]\n\n[ext_resource type="Texture2D" path="res://gone.png" id="1_gone"]\n\n[node name="Stage" type="Sprite2D"]\ntexture = ExtResource("1_gone")\n',
  );
  const server = new ServerProcess({
    env: {
      GODOT_PATH: engine,
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
    },
  });
  const diagnose = async (scriptPath: unknown): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'script_diagnostics', arguments: { projectPath: project, scriptPath } },
      ENGINE_CALL_TIMEOUT_MS,
    );
  try {
    await server.initialize('regression-test');
    const one = await diagnose('checked/broken.gd');
    const shown = textOf(one) ?? JSON.stringify(one);
    const answered = parseTextContent(one);
    assert.deepEqual(
      [
        get(answered, 'scriptPath'),
        get(answered, 'clean'),
        get(answered, 'errors'),
        get(answered, 'warnings'),
      ],
      ['checked/broken.gd', false, 2, 0],
      `one script compiled by the engine, its warnings read as well: ${shown}`,
    );
    assert.deepEqual(
      get(answered, 'diagnostics'),
      [
        { severity: 'error', message: 'Parse Error: Function "rage()" not found in base self.', line: 5 },
        {
          severity: 'error',
          message: 'Parse Error: Identifier "undefined_thing" not declared in the current scope.',
          line: 6,
        },
      ],
      `each error at its line: ${shown}`,
    );
    assert.equal(get(answered, 'checkedBy'), 'engine', shown);
    // The class the cache lacks is put in it before the engine compiles anything, so what uses it
    // compiles, and the answer names it.
    assert.deepEqual(get(answered, 'classesRebuiltFirst'), ['FixtureStash'], shown);
    assert.match(text(get(answered, 'languageServer')), /^Godot LSP is unavailable on port \d+/, shown);
    assert.match(
      text(get(answered, 'note')),
      /^No editor of this project is open to ask, so a headless engine compiled the scripts .* A second engine reports the warnings, at the levels the project sets, .* warnings is null when that engine could not answer\. editor_launch with hidden: true .* reports both with their columns\.$/,
      shown,
    );
    // A warning the project sets to warn comes back as a warning at its line, in the editor's words.
    // One the project raises to an error comes back once, as the error the compile reported. One
    // the script ignores does not come back.
    const warned = parseTextContent(await diagnose('warned/warned.gd'));
    // What a script loads is read on the way, and its warnings are its own, not the loader's. Nor
    // does the compile failure raising them give the loader a warning of its own.
    const user = parseTextContent(await diagnose('warned/user.gd'));
    // Taken out again, since the project's own checks below count its scripts.
    rmSync(join(project, 'warned'), { recursive: true });
    assert.deepEqual(
      [get(user, 'clean'), get(user, 'warnings'), get(user, 'diagnostics')],
      [true, 0, []],
      `a script is not given the warnings of what it loads: ${JSON.stringify(user)}`,
    );
    assert.deepEqual(
      [get(warned, 'clean'), get(warned, 'errors'), get(warned, 'warnings'), get(warned, 'diagnostics')],
      [
        false,
        1,
        2,
        [
          {
            severity: 'warning',
            message:
              'The parameter "unused_flag" is never used in the function "total()". If this is intended, prefix it with an underscore: "_unused_flag".',
            line: 4,
          },
          {
            severity: 'warning',
            message:
              'The local variable "spare" is declared but never used in the block. If this is intended, prefix it with an underscore: "_spare".',
            line: 5,
          },
          {
            severity: 'error',
            message:
              'Parse Error: Integer division. Decimal part will be discarded. (Warning treated as error.)',
            line: 6,
          },
        ],
      ],
      `the engine's warnings at the project's levels: ${JSON.stringify(warned)}`,
    );
    // Three syntax errors, of which the engine reads only the first. Taken out again after, since
    // the project's own checks below count its scripts.
    writeFileSync(
      join(project, 'checked', 'unfinished.gd'),
      'extends Node\n\n\nfunc broken(:\n\tvar x = \n\tif x\n\t\tpass\n',
    );
    const unfinished = parseTextContent(await diagnose('checked/unfinished.gd'));
    rmSync(join(project, 'checked', 'unfinished.gd'));
    assert.deepEqual(
      get(unfinished, 'diagnostics'),
      [{ severity: 'error', message: 'Parse Error: Expected parameter name.', line: 4 }],
      JSON.stringify(unfinished),
    );
    assert.match(
      text(get(unfinished, 'note')),
      /but stops reading a script at its first syntax error, so an error after one shows once it is fixed, and so do its warnings, since a script that does not parse is not checked for any\./,
      JSON.stringify(unfinished),
    );

    const folder = await diagnose('checked');
    const all = parseTextContent(folder);
    const said = textOf(folder) ?? JSON.stringify(folder);
    assert.deepEqual(
      [
        get(all, 'clean'),
        get(all, 'scriptsChecked'),
        get(all, 'errors'),
        get(all, 'warnings'),
        get(all, 'nothingReported'),
        get(all, 'checkedBy'),
      ],
      [
        false,
        5,
        3,
        0,
        ['res://checked/fine.gd', 'res://checked/holder.gd', 'res://checked/stash.gd'],
        'engine',
      ],
      `a folder compiled whole, an engine past each failure, the clean scripts named apart: ${said}`,
    );
    const entryFor = (scriptPath: string): unknown =>
      asArray(get(all, 'scripts')).find((entry) => get(entry, 'scriptPath') === scriptPath);

    // A language server that answers the first script and is gone before the second: the rest are
    // compiled by the engine, and the answer says which checked how many rather than naming one.
    await withFakeLanguageServer(
      (uri) => uri,
      async (lspPort) => {
        const parted = new ServerProcess({
          env: {
            GODOT_PATH: engine,
            GDHARNESS_RUNTIME_DIR: runtimeDir,
            GDHARNESS_BRIDGE_PORT: String(await reservePort()),
            GDHARNESS_LSP_PORT: String(lspPort),
          },
        });
        try {
          await parted.initialize('regression-test');
          const mixed = await parted.request(
            'tools/call',
            {
              name: 'script_diagnostics',
              arguments: { projectPath: project, scriptPath: ['checked/fine.gd', 'checked/broken.gd'] },
            },
            ENGINE_CALL_TIMEOUT_MS,
          );
          const both = parseTextContent(mixed);
          assert.deepEqual(
            [
              get(both, 'scriptsChecked'),
              get(both, 'nothingReported'),
              get(both, 'errors'),
              get(both, 'checkedBy'),
              get(both, 'checkedByLanguageServer'),
            ],
            [2, ['res://checked/fine.gd'], 2, 'language server, then engine', 1],
            textOf(mixed) ?? JSON.stringify(mixed),
          );
        } finally {
          await parted.stop();
        }
      },
      undefined,
      [],
      undefined,
      0,
      0,
      GODOT_SYMBOLS,
      1,
    );
    const dependent = entryFor('res://checked/dependent.gd');
    assert.deepEqual(
      [get(dependent, 'diagnostics'), get(dependent, 'dependenciesWithErrors')],
      [
        [{ severity: 'error', message: 'Compile Error: Failed to compile depended scripts.' }],
        ['res://checked/broken.gd'],
      ],
      `a script failing for what it loads says which, without a line of its own: ${said}`,
    );
    assert.equal(
      get(all, 'classesRebuiltFirst'),
      undefined,
      `a cache already current is left alone: ${said}`,
    );
    // A class the rebuild cannot list, a script extending itself, is named as the cache's fault for
    // the script using it, and the cache is not rebuilt for it again on the next call. A script
    // failing for anything else is told nothing of the cache.
    mkdirSync(join(project, 'looped'));
    writeFileSync(
      join(project, 'looped', 'loop.gd'),
      'class_name FixtureLoop\nextends "res://looped/loop.gd"\n',
    );
    writeFileSync(join(project, 'looped', 'holder.gd'), 'extends Node\n\nvar held: FixtureLoop\n');
    const classCache = join(project, '.godot', 'global_script_class_cache.cfg');
    const looped = parseTextContent(await diagnose('looped/holder.gd'));
    const rebuiltAt = statSync(classCache).mtimeMs;
    const again = parseTextContent(await diagnose('looped/holder.gd'));
    const againAt = statSync(classCache).mtimeMs;
    rmSync(join(project, 'looped'), { recursive: true });
    assert.deepEqual(
      [get(looped, 'typesMissingFromTheClassCache'), get(looped, 'classesRebuiltFirst')],
      [[{ type: 'FixtureLoop', declaredIn: 'res://looped/loop.gd' }], undefined],
      JSON.stringify(looped),
    );
    assert.match(
      text(get(looped, 'staleAnalysis')),
      /^FixtureLoop \(res:\/\/looped\/loop\.gd\) is declared in this project and missing from \.godot\/global_script_class_cache\.cfg, .* The cache was rebuilt from the declarations on disk before these scripts were compiled, and the rebuild could not list it\. project_import refresh_classes names why under skipped\.$/,
      JSON.stringify(looped),
    );
    assert.deepEqual(
      [get(again, 'typesMissingFromTheClassCache'), againAt],
      [get(looped, 'typesMissingFromTheClassCache'), rebuiltAt],
      `the same answer, with the cache not written again: ${JSON.stringify(again)}`,
    );
    assert.deepEqual(
      [
        get(dependent, 'typesMissingFromTheClassCache'),
        get(entryFor('res://checked/broken.gd'), 'staleAnalysis'),
      ],
      [undefined, undefined],
      said,
    );

    // A script that is not there is named by its res:// path with the nearest the project holds,
    // and one outside the project is told how to name one inside it.
    assert.equal(
      textOf(await diagnose('checked/brokn.gd')),
      'Script file does not exist: res://checked/brokn.gd. The nearest .gd file is res://checked/broken.gd.',
    );
    // In a list it is named so too, with the rest compiled, rather than answered by the engine as
    // a script it could not load.
    const withMissing = parseTextContent(await diagnose(['checked/broken.gd', 'checked/brokn.gd']));
    assert.deepEqual(
      {
        scriptsNotRead: get(withMissing, 'scriptsNotRead'),
        entries: asArray(get(withMissing, 'scripts')).map((entry) => [
          get(entry, 'scriptPath'),
          get(entry, 'error') ?? get(entry, 'errors'),
        ]),
      },
      {
        scriptsNotRead: 1,
        entries: [
          [
            'res://checked/brokn.gd',
            'Script file does not exist: res://checked/brokn.gd. The nearest .gd file is res://checked/broken.gd.',
          ],
          ['res://checked/broken.gd', 2],
        ],
      },
      JSON.stringify(withMissing),
    );
    // A file that is not a script is refused as that, alone or in a list, rather than read as one
    // with nothing wrong in it.
    writeFileSync(
      join(project, 'checked', 'stage.tscn'),
      '[gd_scene format=3]\n\n[node name="Stage" type="Node"]\n',
    );
    writeFileSync(join(project, 'checked', 'notes.txt'), 'not code\n');
    assert.equal(
      textOf(await diagnose('checked/stage.tscn')),
      "res://checked/stage.tscn is not a GDScript file, and the language server reads .gd files only: scene_tree reads a scene's nodes, and with properties the script each carries.",
    );
    const notScripts = parseTextContent(await diagnose(['checked/stage.tscn', 'checked/notes.txt']));
    assert.deepEqual(
      {
        clean: get(notScripts, 'clean'),
        scriptsNotRead: get(notScripts, 'scriptsNotRead'),
        refused: asArray(get(notScripts, 'scripts')).map((entry) => get(entry, 'error')),
        nothingReported: get(notScripts, 'nothingReported'),
      },
      {
        clean: false,
        scriptsNotRead: 2,
        refused: [
          "res://checked/stage.tscn is not a GDScript file, and the language server reads .gd files only: scene_tree reads a scene's nodes, and with properties the script each carries.",
          'res://checked/notes.txt is not a GDScript file, and the language server reads .gd files only.',
        ],
        nothingReported: [],
      },
      JSON.stringify(notScripts),
    );
    const outside = textOf(await diagnose(join(tmpdir(), 'elsewhere.gd'))) ?? '';
    assert.match(
      outside,
      /is absolute and outside the project\. Give a path inside it, such as 'elsewhere\.gd'\./,
      outside,
    );
    assert.match(outside, /Next:\n- Give the path relative to the project/, outside);
    const info = await server.request(
      'tools/call',
      { name: 'script_info', arguments: { projectPath: project, scriptPath: 'checked/holdr.gd' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    assert.match(
      textOf(info) ?? '',
      /Script file does not exist: res:\/\/checked\/holdr\.gd\. The nearest \.gd file is res:\/\/checked\/holder\.gd\./,
      textOf(info) ?? '',
    );

    // Input actions read by a name the input map lacks: jump on two lines and move_left are named,
    // and none of a project action, an engine ui_ action, one a script adds itself, a name built at
    // run time, one in a comment and one inside a string.
    mkdirSync(join(project, 'controls'));
    writeFileSync(
      join(project, 'controls', 'player.gd'),
      [
        'extends Node',
        '',
        '',
        'func _ready() -> void:',
        '\tInputMap.add_action("made_here")',
        '\tvar moving: Vector2 = Input.get_vector("move_left", "move_right", &"ui_up", \'ui_down\')',
        '\tif Input.is_action_just_pressed("jump") or Input.is_action_pressed(&"made_here"):',
        '\t\tprint(moving)',
        '\tvar built: String = "dash" + str(1)',
        '\tif Input.is_action_pressed(built) or Input.is_action_pressed("jump" + "_twice"):',
        '\t\tprint(built)',
        '\t# Input.is_action_pressed("in_a_comment")',
        '\tvar said: String = \'Input.is_action_pressed("in_a_string")\'',
        '\tprint(said)',
        '',
        '',
        'func _unhandled_input(event: InputEvent) -> void:',
        '\tif event.is_action_pressed("jump"):',
        '\t\tprint(event)',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'project.godot'),
      `${readFileSync(join(project, 'project.godot'), 'utf8')}\n[input]\n\nmove_right={"deadzone": 0.5, "events": []}\n`,
    );

    // The health and validation sections compile what script_diagnostics does and follow every
    // reference, where the health check had read only comments and called the scripts passed.
    const projectInfo = await server.request(
      'tools/call',
      { name: 'project_info', arguments: { projectPath: project, include: ['health', 'validation'] } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const judged = parseTextContent(projectInfo);
    const shownInfo = textOf(projectInfo) ?? '';
    const scriptsCheck = get(judged, 'health', 'checks', 'scripts');
    assert.deepEqual(
      [
        get(scriptsCheck, 'passed'),
        get(scriptsCheck, 'compiled'),
        asArray(get(scriptsCheck, 'details')).length,
      ],
      // Six scripts, two of which fail: compiled counts the four that compiled, the one using the
      // class the cache was rebuilt for among them.
      [false, 4, 2],
      `the scripts that compiled, each failure a detail: ${shownInfo}`,
    );
    assert.ok(
      asArray(get(scriptsCheck, 'details')).includes(
        'res://checked/broken.gd does not compile: line 5, Parse Error: Function "rage()" not found in base self. (and 1 more)',
      ),
      shownInfo,
    );
    assert.deepEqual(
      get(judged, 'health', 'checks', 'references', 'details'),
      [
        'res://audio/theme.ogg does not exist, and res://checked/fine.gd refers to it',
        'res://checked/gone.ogg does not exist, and res://checked/fine.gd refers to it',
        'res://gone.png does not exist, and res://stage.tscn refers to it',
        'jump is not an input action of this project, and res://controls/player.gd:7, res://controls/player.gd:18 read it',
        'move_left is not an input action of this project, and res://controls/player.gd:6 reads it',
      ],
      shownInfo,
    );
    assert.deepEqual(
      asArray(get(judged, 'validation', 'issues')).map((issue) => get(issue, 'check')),
      [
        'main_scene',
        'compiles',
        'compiles',
        'references',
        'references',
        'references',
        'input_actions',
        'input_actions',
      ],
      shownInfo,
    );
    assert.equal(get(judged, 'validation', 'valid'), false, shownInfo);

    // A cache emptied since, as a branch switch can leave it, is rebuilt the same way.
    writeFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'list=[]\n');
    const behind = parseTextContent(await diagnose('checked/holder.gd'));
    assert.deepEqual(
      [get(behind, 'clean'), get(behind, 'classesRebuiltFirst')],
      [true, ['FixtureStash']],
      JSON.stringify(behind),
    );
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/** Calls sent together on a project whose class cache lacks a class share one rebuild of it. */
export async function testCallsSentTogetherShareOneClassRebuild(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('shared class rebuild regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-shared-rebuild-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-shared-rebuild-rt-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n\n[application]\nconfig/name="Shared"\n');
  writeFileSync(join(project, 'stash.gd'), 'class_name FixtureShared\nextends Node\n');
  writeFileSync(join(project, 'holder.gd'), 'extends Node\n\nvar held: FixtureShared\n');
  const server = new ServerProcess({
    env: {
      GODOT_PATH: engine,
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_DEBUG: '1',
    },
  });
  const depends = async (resourcePath: string): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'project_dependencies', arguments: { projectPath: project, resourcePath } },
      ENGINE_CALL_TIMEOUT_MS,
    );
  try {
    await server.initialize('regression-test');
    const answers = await Promise.all([depends('holder.gd'), depends('stash.gd')]);
    const shown = answers.map((answer) => textOf(answer) ?? JSON.stringify(answer)).join('\n');
    assert.deepEqual(
      answers.map((answer) => get(parseTextContent(answer), 'classesRebuiltFirst')),
      [['FixtureShared'], ['FixtureShared']],
      `each call says the class was put in the cache before it ran: ${shown}`,
    );
    const rebuilds = server.stderr
      .split('\n')
      .filter((line) => line.includes('Running refresh_class_cache in'));
    assert.equal(rebuilds.length, 1, `one rebuild engine for both calls:\n${rebuilds.join('\n')}\n${shown}`);
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/**
 * testAStaleEnumMemberIsNamed asked of the server: `script_diagnostics` answers a stale enum member with the member
 * under contradictedByTheFile and the reload in staleAnalysis. The stand-in language server
 * publishes the two messages game-b's reproduction returned, the member and its follow-on, and
 * the class cache and declaring file are the project's own, so what is checked is the answer a
 * caller reads rather than the functions that build it.
 */
export async function testDiagnosticsNameAStaleEnumMember(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-stale-enum-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    mkdirSync(join(project, 'core'), { recursive: true });
    // Token depends on Rope and Bell on nothing, so a lever offered for Bell's stale method must not
    // name Rope, which only the enum member's script depends on.
    writeFileSync(
      join(project, 'core', 'token.gd'),
      'class_name Token\nextends RefCounted\n\nenum Kind { LUCK, ZZ_PROBE }\n\nvar rope: Rope = null\n',
    );
    writeFileSync(join(project, 'core', 'rope.gd'), 'class_name Rope\nextends RefCounted\n');
    writeFileSync(
      join(project, 'core', 'bell.gd'),
      'class_name Bell\nextends Node\n\n\nfunc toll() -> int:\n\treturn 1\n',
    );
    writeFileSync(
      join(project, 'probe.gd'),
      'extends Node\n\n\nfunc kind() -> Token.Kind:\n\treturn Token.Kind.ZZ_PROBE\n',
    );
    writeFileSync(
      join(project, '.godot', 'global_script_class_cache.cfg'),
      [
        'list=[{\n"class": &"Token",\n"path": "res://core/token.gd"\n}, ',
        '{\n"class": &"Rope",\n"path": "res://core/rope.gd"\n}, ',
        '{\n"class": &"Bell",\n"path": "res://core/bell.gd"\n}]\n',
      ].join(''),
    );
    await withFakeLanguageServer(
      (uri) => uri,
      async (lspPort) => {
        const server = new ServerProcess({
          env: {
            GDHARNESS_BRIDGE_PORT: String(await reservePort()),
            GDHARNESS_LSP_PORT: String(lspPort),
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        try {
          await server.initialize('regression-test');
          const answer = parseTextContent(
            await server.request('tools/call', {
              name: 'script_diagnostics',
              arguments: { projectPath: project, scriptPath: 'res://probe.gd' },
            }),
          );
          assert.equal(get(answer, 'errors'), 3, `every diagnostic is passed on: ${JSON.stringify(answer)}`);
          assert.deepEqual(
            get(answer, 'contradictedByTheFile'),
            [
              {
                kind: 'enum member',
                member: 'ZZ_PROBE',
                type: 'Token',
                enum: 'Kind',
                declaredIn: 'res://core/token.gd',
              },
              { kind: 'method', member: 'toll', type: 'Bell', declaredIn: 'res://core/bell.gd' },
            ],
            `the members the files declare are named, and the follow-on is not: ${JSON.stringify(answer)}`,
          );
          const said = String(get(answer, 'staleAnalysis'));
          assert.match(
            said,
            /For Token\.Kind\.ZZ_PROBE, run editor_rescan with reloadScript set to res:\/\/core\/token\.gd first\./,
            'and the remedy is the reload of the script that declares it',
          );
          assert.match(said, /depend on no other global class/, `Bell's lever is its own: ${said}`);
          assert.doesNotMatch(said, /changing Rope/, `and does not borrow Token's dependency: ${said}`);
        } finally {
          await server.stop();
        }
      },
      undefined,
      [
        'Cannot find member "ZZ_PROBE" in base "Token.Kind".',
        'The argument 3 of the function "per()" requires the subtype "Token.Kind" but the supertype "Variant" was provided.',
        'The method "toll()" is not present on the inferred type "Bell".',
      ],
    );
  } finally {
    sweep(project);
  }
}

/**
 * #945: a member the type inherits from a project base class is found in the base, and a diagnostic
 * naming only the member is read against its line. game-b's 270 stale scripts denied a constant
 * declared in a base class the named type extends, with `Could not resolve external class member`
 * and no type. They also denied a static function inherited the same way. Four scripts, whose
 * members sat in the named type's own file, were the only ones given a remedy, and following it
 * cleared all 274.
 *
 * PartKinds reaches its base by a relative path and Store by name, the two ways a script extends
 * another. A member nothing in the chain declares is still passed on, and a chain that loops ends.
 */
export async function testDiagnosticsFindAMemberInAProjectBase(): Promise<void> {
  const classes = new Map([
    ['A', 'res://a.gd'],
    ['B', 'res://b.gd'],
  ]);
  const looping = (path: string): string =>
    path === 'res://a.gd' ? 'class_name A\nextends B\n' : 'class_name B\nextends A\n';
  assert.deepEqual(
    contradictedDiagnostics(['Cannot find member "NOWHERE" in base "A".'], classes, looping),
    [],
    'a chain that loops ends, finding nothing',
  );
  assert.equal(
    externalMemberIn(
      'Could not resolve external class member "MAX".',
      '\treturn Held.MAX',
      new Map([['Kept', 'x']]),
    ),
    null,
    'a member reached through something other than a class is left unread',
  );

  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-stale-base-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    mkdirSync(join(project, 'core'), { recursive: true });
    writeFileSync(
      join(project, 'core', 'price_list.gd'),
      'class_name PriceList\nextends RefCounted\n\n\nstatic func item_sells() -> int:\n\treturn 1\n',
    );
    writeFileSync(join(project, 'core', 'store.gd'), 'class_name Store\nextends PriceList\n');
    writeFileSync(
      join(project, 'core', 'part_reads.gd'),
      'class_name PartReads\nextends RefCounted\n\nconst READ_PER_RUN: int = 3\n',
    );
    writeFileSync(join(project, 'core', 'part_kinds.gd'), 'class_name PartKinds\nextends "part_reads.gd"\n');
    writeFileSync(
      join(project, 'probe.gd'),
      'extends Node\n\n\nfunc sold() -> int:\n\treturn PartKinds.READ_PER_RUN + Store.item_sells() + Store.never_sold()\n',
    );
    writeFileSync(
      join(project, '.godot', 'global_script_class_cache.cfg'),
      [
        'list=[{\n"class": &"PriceList",\n"path": "res://core/price_list.gd"\n}, ',
        '{\n"class": &"Store",\n"path": "res://core/store.gd"\n}, ',
        '{\n"class": &"PartReads",\n"path": "res://core/part_reads.gd"\n}, ',
        '{\n"class": &"PartKinds",\n"path": "res://core/part_kinds.gd"\n}]\n',
      ].join(''),
    );
    await withFakeLanguageServer(
      (uri) => uri,
      async (lspPort) => {
        const server = new ServerProcess({
          env: {
            GDHARNESS_LSP_PORT: String(lspPort),
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        try {
          await server.initialize('regression-test');
          const answer = parseTextContent(
            await server.request('tools/call', {
              name: 'script_diagnostics',
              arguments: { projectPath: project, scriptPath: 'res://probe.gd' },
            }),
          );
          assert.deepEqual(
            get(answer, 'contradictedByTheFile'),
            [
              {
                kind: 'static method',
                member: 'item_sells',
                type: 'Store',
                declaredIn: 'res://core/price_list.gd',
              },
              {
                kind: 'member',
                member: 'READ_PER_RUN',
                type: 'PartKinds',
                declaredIn: 'res://core/part_reads.gd',
              },
            ],
            `each found in the base that declares it, and never_sold in none: ${JSON.stringify(answer)}`,
          );
          const said = String(get(answer, 'staleAnalysis'));
          assert.match(
            said,
            /res:\/\/core\/price_list\.gd/,
            `the remedy reloads the declaring base: ${said}`,
          );
          assert.match(said, /res:\/\/core\/part_reads\.gd/, said);
        } finally {
          await server.stop();
        }
      },
      undefined,
      [
        { message: 'Could not resolve external class member "READ_PER_RUN".', line: 4, character: 18 },
        'Static function "item_sells()" not found in base "Store".',
        'Static function "never_sold()" not found in base "Store".',
      ],
    );
  } finally {
    sweep(project);
  }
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

/**
 * An annotation sharing the line with a declaration does not hide it, on any of the paths.
 *
 * `@abstract class_name X` is one line in Godot 4.5 and later, and `@tool` and `@icon("...")` sit
 * there too. Five readers here matched `class_name` at the start of a line and saw none of them.
 * The reported half cost a project 23 classes named as declared nowhere, with the answer telling
 * the caller to restart the editor to drop them. The half nobody had hit is worse and is why this
 * runs an engine: the insertion points that place a new `var` or `signal` found the header only
 * where some other line carried it, so a script whose whole header is the annotated declaration
 * took the new line above the `class_name`, where it does not parse.
 *
 * Driven through the engine rather than asserted against the parser, because what is being claimed
 * is that the file Godot is handed afterwards is one Godot accepts.
 */
export async function testAnAnnotatedDeclarationIsStillADeclaration(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('annotated declaration regression skipped (Godot not found)');
    return;
  }

  const project = mkdtempSync(join(tmpdir(), 'gdharness-annotated-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Annotated"\n',
    );
    writeFileSync(
      join(project, 'shape.gd'),
      '@abstract class_name Shape\nextends RefCounted\n\n\nfunc area() -> float:\n\treturn 0.0\n',
    );
    // A script whose whole header is the annotated declaration. `shape.gd` cannot show where an
    // insertion lands, because its `extends` line is found with or without the annotations off and
    // fixes the insertion point at 2 either way. Here there is nothing else to find, so a reader
    // that cannot see through `@abstract` puts the new line at 0, above the declaration.
    writeFileSync(
      join(project, 'marker.gd'),
      '@abstract class_name Marker\n\n\nfunc mark() -> void:\n\tpass\n',
    );
    // A use of the class, so the reverse walk has something to classify. The annotation shares the
    // line with the `extends` here rather than with a declaration, which is the same fault one step
    // on: unstripped it is not an `extends` line, so the use is labelled with the catch-all.
    //
    // The two comments name the class as well, and they are not uses. A project that documents
    // itself names its collaborators in `##` links, so the better documented it is the further
    // `total` drifts from the answer to "does anything still use this".
    writeFileSync(
      join(project, 'user.gd'),
      [
        '@tool extends Shape',
        '',
        '## Built on [Shape], which is where every figure comes from.',
        '# A plain comment naming Shape, which is prose rather than a use.',
        '',
        '',
        'func use() -> void:',
        '\tpass',
        '',
      ].join('\n'),
    );
    // For `after_ready`, which has to find one annotated function and stop at the next. Reading
    // the raw line missed both ends: an annotated `_ready` was never found, so the answer went to
    // the end of the file, and an annotated function after it was not the boundary it is.
    writeFileSync(
      join(project, 'place.gd'),
      [
        'extends Node',
        '',
        '',
        '@warning_ignore("unused_parameter") func _ready() -> void:',
        '\tpass',
        '',
        '',
        '@abstract func later() -> void',
        '',
        '',
        'func last() -> void:',
        '\tpass',
        '',
      ].join('\n'),
    );
    // A script that does not parse, its fault on line 5 until an addition above moves it.
    writeFileSync(
      join(project, 'stale.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tvar n: Resource = Node.new()\n\tprint(n)\n',
    );
    // The same use written as a path, which is classified by a different line reading the same way.
    writeFileSync(
      join(project, 'by_path.gd'),
      '@tool extends "res://shape.gd"\n\n\nfunc use() -> void:\n\tpass\n',
    );
    // The base on the declaration line, which GDScript also allows. `Node2D` rather than a
    // `RefCounted` descendant, because `RefCounted` is what the reader falls back to when it finds
    // no `extends` at all, and a fixture using it cannot tell a reading from a default.
    // Every other thing an annotation can sit in front of, in one script. A declaration is only
    // the shape that was reported: `@abstract func` and `@warning_ignore(...) func` are the same
    // fault on the branch nobody named, and gdUnit4 alone declares 248 methods that way.
    writeFileSync(
      join(project, 'blade.gd'),
      [
        '@abstract class_name Blade extends Node2D',
        '',
        '@warning_ignore("unused_signal") signal hit(power: int)',
        '',
        '@export_range(0, 10) var ratio: float = 1.0',
        '@onready var body: Node = self',
        '',
        '',
        '@abstract func swing() -> void',
        '',
        '',
        '@warning_ignore("unused_parameter") func parry(other: Node) -> bool:',
        '\treturn true',
        '',
      ].join('\n'),
    );
    // Each annotation on a line of its own above what it annotates, which GDScript allows as well.
    // A group heading stands for itself and annotates nothing under it.
    writeFileSync(
      join(project, 'lined.gd'),
      [
        '@tool',
        '@abstract',
        'class_name Lined',
        'extends Node2D',
        '',
        '@export_group("Stats")',
        '## How fast it goes.',
        '@export',
        'var speed: float = 1.0',
        '',
        '@export_range(0, 5)',
        'var level: int = 1',
        '',
        'var plain: int = 0',
        '',
        '',
        '@abstract',
        'func area() -> float',
        '',
        '',
        '@rpc("any_peer")',
        'func ping() -> void:',
        '\tpass',
        '',
      ].join('\n'),
    );

    const server = new ServerProcess({ env: { GODOT_PATH: godotPath } });
    try {
      await server.initialize('regression-test');
      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
        parseTextContent(
          await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
        );

      const read = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://shape.gd',
      });
      assert.equal(
        get(read, 'class_name'),
        'Shape',
        `the declared class is found behind its annotation: ${JSON.stringify(read)}`,
      );

      const oneLine = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://blade.gd',
      });
      assert.equal(
        get(oneLine, 'class_name'),
        'Blade',
        `the name stops where the name stops: ${JSON.stringify(oneLine)}`,
      );
      assert.equal(
        get(oneLine, 'extends'),
        'Node2D',
        `and the base on the same line is the base: ${JSON.stringify(oneLine)}`,
      );
      // The whole list rather than a search through it: a reader that drops one declaration drops
      // it silently, and a check that looks for the ones it expects cannot see what went missing.
      assert.deepEqual(
        asArray(get(oneLine, 'functions')).map((each) => get(each, 'name')),
        ['swing', 'parry'],
        `both annotated functions are functions: ${JSON.stringify(oneLine)}`,
      );
      assert.equal(
        get(asArray(get(oneLine, 'functions'))[0], 'is_abstract'),
        true,
        `and the abstract one says so, since it has no body to read: ${JSON.stringify(oneLine)}`,
      );
      assert.equal(
        get(asArray(get(oneLine, 'functions'))[1], 'is_abstract'),
        false,
        `while the one behind another annotation does not: ${JSON.stringify(oneLine)}`,
      );
      assert.deepEqual(
        asArray(get(oneLine, 'signals')).map((each) => get(each, 'name')),
        ['hit'],
        `the annotated signal is a signal: ${JSON.stringify(oneLine)}`,
      );
      assert.deepEqual(
        asArray(get(oneLine, 'variables')).map((each) => [
          get(each, 'name'),
          get(each, 'is_export'),
          get(each, 'export_hint'),
          get(each, 'is_onready'),
        ]),
        [
          // The hint whole: splitting an annotation on whitespace cut this one at the space
          // inside its parentheses and answered `range(0,`.
          ['ratio', true, 'range(0, 10)', false],
          ['body', false, '', true],
        ],
        `and the annotations on a variable are the answer about it: ${JSON.stringify(oneLine)}`,
      );
      const tooled = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://by_path.gd',
      });
      assert.deepEqual(
        [get(oneLine, 'is_abstract'), get(read, 'is_abstract'), get(tooled, 'is_abstract')],
        [true, true, false],
        `the class is abstract by its own annotation, and @tool is none: ${JSON.stringify(tooled)}`,
      );

      // An annotation alone on its line was read as annotating nothing, so the declaration under it
      // answered as a plain one: @export above a variable read is_export false.
      const lined = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://lined.gd',
      });
      assert.deepEqual(
        [
          get(lined, 'class_name'),
          get(lined, 'extends'),
          get(lined, 'is_abstract'),
          asArray(get(lined, 'variables')).map((each) => [
            get(each, 'name'),
            get(each, 'is_export'),
            get(each, 'export_hint'),
            get(each, 'doc'),
          ]),
          asArray(get(lined, 'functions')).map((each) => [get(each, 'name'), get(each, 'is_abstract')]),
        ],
        [
          'Lined',
          'Node2D',
          true,
          [
            ['speed', true, '', 'How fast it goes.'],
            ['level', true, 'range(0, 5)', undefined],
            ['plain', false, '', undefined],
          ],
          [
            ['area', true],
            ['ping', false],
          ],
        ],
        JSON.stringify(lined),
      );

      // The reverse walk reads the declaration itself, to find the uses that name the class rather
      // than the path, so it has its own answer to what a declaration looks like.
      const used = await call('project_dependencies', {
        projectPath: project,
        direction: 'reverse',
        resourcePath: 'res://shape.gd',
      });
      assert.equal(
        get(used, 'class_name'),
        'Shape',
        `the reverse walk knows what the script declares: ${JSON.stringify(used)}`,
      );
      // The whole tally rather than one entry of it: a use that goes to the catch-all is only
      // wrong because it is not counted as the extends it is, and a count of the one kind cannot
      // see where the missing one went.
      assert.deepEqual(
        get(used, 'summary', 'by_kind'),
        { extends: 2, doc: 1, comment: 1 },
        `both uses extend it behind an annotation, and neither mention is one: ${JSON.stringify(used)}`,
      );
      assert.equal(
        get(used, 'summary', 'in_code'),
        2,
        `and the count that answers whether anything uses it leaves the prose out: ${JSON.stringify(used)}`,
      );
      assert.equal(
        get(used, 'summary', 'total'),
        4,
        `while total still counts everything found, so neither number has to be derived: ${JSON.stringify(used)}`,
      );
      // The extensions as project_search reads them: ".GD" searched no file and answered no use.
      const dotted = await call('project_dependencies', {
        projectPath: project,
        direction: 'reverse',
        resourcePath: 'res://shape.gd',
        fileTypes: ['.GD'],
      });
      const plainGd = await call('project_dependencies', {
        projectPath: project,
        direction: 'reverse',
        resourcePath: 'res://shape.gd',
        fileTypes: ['gd'],
      });
      assert.deepEqual(
        [get(dotted, 'summary', 'by_kind'), get(dotted, 'summary')],
        [{ extends: 2, doc: 1, comment: 1 }, get(plainGd, 'summary')],
        `a dotted, capitalised extension reads the scripts gd does: ${JSON.stringify(dotted)}`,
      );

      const written = await call('script_edit', {
        projectPath: project,
        op: 'modify',
        scriptPath: 'res://marker.gd',
        modifications: [
          { type: 'add_variable', name: 'sides', varType: 'int', defaultValue: '3' },
          { type: 'add_signal', name: 'marked' },
        ],
      });
      // Read back rather than trusted. An answer that did not say `ok: false` is not an answer
      // that wrote anything, which is how a first version of this case passed the call and then
      // found the file untouched: the arguments were wrong and nothing said so loudly enough.
      assert.equal(get(written, 'success'), true, `both should be added: ${JSON.stringify(written)}`);

      // Where they landed, which is the whole point: above the class_name is a file that does not
      // parse, and the answer would say it wrote a variable either way. The signal has its own
      // insertion point in the engine, with its own reading of the header.
      const after = readFileSync(join(project, 'marker.gd'), 'utf8').split('\n');
      const declaration = after.findIndex((line) => line.includes('class_name Marker'));
      const variable = after.findIndex((line) => line.includes('sides'));
      const declared = after.findIndex((line) => line.includes('signal marked'));
      assert.ok(declaration >= 0, `the declaration should still be there: ${after.join('\\n')}`);
      assert.ok(variable > declaration, `the variable below it, not above: ${after.join('\\n')}`);
      assert.ok(declared > declaration, `and the signal below it too: ${after.join('\\n')}`);

      const placed = await call('script_edit', {
        projectPath: project,
        op: 'modify',
        scriptPath: 'res://place.gd',
        modifications: [{ type: 'add_function', name: 'placed', body: 'pass', position: 'after_ready' }],
      });
      assert.equal(get(placed, 'success'), true, `the function should be added: ${JSON.stringify(placed)}`);

      // The script is loaded once as it was, to learn whether it parsed, and once as written. Only
      // the second is about the file the answer describes: beside it, the first's errors named
      // line 5 for a fault the added signal had moved to line 7.
      const moved = await call('script_edit', {
        projectPath: project,
        op: 'modify',
        scriptPath: 'res://stale.gd',
        modifications: [{ type: 'add_signal', name: 'hit' }],
      });
      assert.equal(get(moved, 'parses'), false, JSON.stringify(moved));
      assert.equal(
        readFileSync(join(project, 'stale.gd'), 'utf8').split('\n')[6],
        '\tvar n: Resource = Node.new()',
      );
      const cited = asArray(get(moved, 'engine_messages'))
        .filter((message) => String(get(message, 'text')).startsWith('Parse Error'))
        .map((message) =>
          asArray(get(message, 'detail')).find((line) => String(line).includes('res://stale.gd:')),
        );
      assert.deepEqual(cited, ['at: GDScript::reload (res://stale.gd:7)'], JSON.stringify(moved));
      const laidOut = readFileSync(join(project, 'place.gd'), 'utf8').split('\n');
      const ready = laidOut.findIndex((line) => line.includes('func _ready'));
      const abstract = laidOut.findIndex((line) => line.includes('func later'));
      const added = laidOut.findIndex((line) => line.includes('func placed'));
      assert.ok(
        added > ready && added < abstract,
        `after_ready means between the two, not at the end: ${laidOut.join('\\n')}`,
      );
      assert.equal(laidOut[added - 1], '', `with a blank line above it: ${laidOut.join('\\n')}`);
      assert.equal(
        laidOut[abstract - 1],
        '',
        `and one below, rather than two declarations touching: ${laidOut.join('\\n')}`,
      );

      // And Godot agrees it is a script, which is the claim those line numbers stand for.
      const reread = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://marker.gd',
      });
      assert.equal(
        get(reread, 'class_name'),
        'Marker',
        `still readable afterwards: ${JSON.stringify(reread)}`,
      );
      assert.ok(
        asArray(get(reread, 'variables') ?? []).length >= 1,
        `and the variable is in it: ${JSON.stringify(reread)}`,
      );
      assert.ok(
        asArray(get(reread, 'signals') ?? []).length >= 1,
        `and the signal is in it: ${JSON.stringify(reread)}`,
      );

      // A class created is a class to whatever starts next, which reads the list and not the file.
      // The answer said registered on the strength of the argument while nothing wrote the list.
      const created = await call('script_edit', {
        projectPath: project,
        op: 'create',
        scriptPath: 'res://made/listed.gd',
        className: 'Listed',
        extends: 'Node2D',
      });
      assert.deepEqual(
        [get(created, 'registered'), get(created, 'class_name'), get(created, 'extends')],
        [true, 'Listed', 'Node2D'],
        `the class is registered: ${JSON.stringify(created)}`,
      );
      assert.equal(
        cachedClasses(project)?.get('Listed'),
        'res://made/listed.gd',
        'because the class list on disk now holds it',
      );
      // A class declared on disk since the list was written: a script extending it, and an addition
      // naming it, read against the old list as scripts that do not parse. The list is rebuilt
      // first, and the answer names what it lacked.
      writeFileSync(join(project, 'made', 'based.gd'), 'class_name Based\nextends Node2D\n');
      const child = await call('script_edit', {
        projectPath: project,
        op: 'create',
        scriptPath: 'res://made/child.gd',
        className: 'Child',
        extends: 'Based',
      });
      assert.deepEqual(
        [get(child, 'parses'), get(child, 'registered'), get(child, 'classesRebuiltFirst')],
        [true, true, ['Based']],
        JSON.stringify(child),
      );
      writeFileSync(join(project, 'made', 'kept.gd'), 'class_name Kept\nextends RefCounted\n');
      const naming = await call('script_edit', {
        projectPath: project,
        op: 'modify',
        scriptPath: 'res://marker.gd',
        modifications: [{ type: 'add_variable', name: 'held', varType: 'Kept', defaultValue: 'null' }],
      });
      assert.deepEqual(
        [get(naming, 'parses'), get(naming, 'classesRebuiltFirst')],
        [true, ['Kept']],
        JSON.stringify(naming),
      );
      // A script naming its own class compiles only against a list holding it, which the engine
      // writing it started without.
      const selfish = (body: string): Promise<unknown> =>
        call('script_edit', {
          projectPath: project,
          op: 'create',
          scriptPath: `res://made/selfish_${String(body.length)}.gd`,
          content: `class_name Selfish${String(body.length)}\nextends RefCounted\n\n${body.replaceAll('Selfish', `Selfish${String(body.length)}`)}`,
        });
      const own = await selfish('static func made() -> Selfish:\n\treturn Selfish.new()\n');
      assert.deepEqual(
        [get(own, 'parses'), get(own, 'registered')],
        [true, true],
        `a script naming its own class parses: ${JSON.stringify(own)}`,
      );
      assert.match(String(get(own, 'parsesNote')), /did not hold Selfish\d+, so the errors it printed/);
      const broken = await selfish(
        'static func made() -> Selfish:\n\treturn Selfish.new()\n\nfunc gone() -> void:\n\tnowhere()\n',
      );
      assert.deepEqual(
        [get(broken, 'parses'), get(broken, 'parsesNote')],
        [false, undefined],
        `and one that is wrong besides still does not: ${JSON.stringify(broken)}`,
      );
      // The engine hands back a script whose dependency does not compile as instantiable, raising
      // only "Failed to compile depended scripts" at it, and on a second load in the same engine
      // nothing at all, which is how modify loads a script.
      writeFileSync(
        join(project, 'made', 'cracked.gd'),
        'class_name Cracked\nextends Node2D\n\n\nfunc broken() -> void:\n\tnowhere()\n',
      );
      const holding = await call('script_edit', {
        projectPath: project,
        op: 'create',
        scriptPath: 'res://made/holding.gd',
        content: 'extends Node\n\nvar held: Cracked = null\n',
      });
      const widened = await call('script_edit', {
        projectPath: project,
        op: 'modify',
        scriptPath: 'res://made/holding.gd',
        modifications: [{ type: 'add_variable', name: 'pace', varType: 'float', defaultValue: '1.0' }],
      });
      assert.deepEqual(
        [holding, widened].map((answer) => [get(answer, 'parses'), get(answer, 'dependencies_with_errors')]),
        [
          [false, ['res://made/cracked.gd']],
          [false, ['res://made/cracked.gd']],
        ],
        `a script whose dependency fails does not parse: ${JSON.stringify([holding, widened])}`,
      );
      assert.match(readFileSync(join(project, 'made', 'holding.gd'), 'utf8'), /^var pace: float = 1\.0$/m);
      writeFileSync(join(project, 'made', 'cracked.gd'), 'class_name Cracked\nextends Node2D\n');
      const whole = await call('script_edit', {
        projectPath: project,
        op: 'modify',
        scriptPath: 'res://made/holding.gd',
        modifications: [{ type: 'add_variable', name: 'lives', varType: 'int', defaultValue: '3' }],
      });
      assert.deepEqual(
        [get(whole, 'parses'), get(whole, 'dependencies_with_errors')],
        [true, undefined],
        `and parses once the dependency compiles: ${JSON.stringify(whole)}`,
      );
      for (const made of ['cracked', 'holding']) {
        rmSync(join(project, 'made', `${made}.gd`), { force: true });
        rmSync(join(project, 'made', `${made}.gd.uid`), { force: true });
      }

      // An export hint can only mean an export, so given alone it still writes one.
      const hinted = await call('script_edit', {
        projectPath: project,
        op: 'modify',
        scriptPath: 'res://marker.gd',
        modifications: [
          {
            type: 'add_variable',
            name: 'ranged',
            varType: 'int',
            defaultValue: '1',
            exportHint: 'range(0, 10)',
          },
        ],
      });
      assert.equal(get(hinted, 'parses'), true, JSON.stringify(hinted));
      assert.ok(
        readFileSync(join(project, 'marker.gd'), 'utf8')
          .split('\n')
          .includes('@export_range(0, 10) var ranged: int = 1'),
        readFileSync(join(project, 'marker.gd'), 'utf8'),
      );
      const contradicted = await server.request(
        'tools/call',
        {
          name: 'script_edit',
          arguments: {
            projectPath: project,
            op: 'modify',
            scriptPath: 'res://marker.gd',
            modifications: [
              {
                type: 'add_variable',
                name: 'unranged',
                varType: 'int',
                exportHint: 'range(0, 10)',
                isExport: false,
              },
            ],
          },
        },
        ENGINE_CALL_TIMEOUT_MS,
      );
      assert.match(
        textOf(contradicted) ?? '',
        /^Nothing was changed: modification 1 has an exportHint and isExport false, and a hint is written only on an export/,
      );

      // A create onto a script that exists says how its lines are changed, and writes nothing.
      const marker = readFileSync(join(project, 'marker.gd'), 'utf8');
      const overwrite = await server.request(
        'tools/call',
        {
          name: 'script_edit',
          arguments: { projectPath: project, op: 'create', scriptPath: 'res://marker.gd', extends: 'Node' },
        },
        ENGINE_CALL_TIMEOUT_MS,
      );
      assert.match(
        textOf(overwrite) ?? '',
        /Script file already exists: res:\/\/marker\.gd\. script_edit modify adds declarations to it\. To change an existing line, edit the file's text\./,
        textOf(overwrite) ?? '',
      );
      assert.equal(readFileSync(join(project, 'marker.gd'), 'utf8'), marker, 'the script is left as it was');

      // isStatic writes static on a function and a variable, the variable below a static one there.
      writeFileSync(join(project, 'made', 'counts.gd'), 'extends RefCounted\n\nstatic var kept: int = 0\n');
      const statics = await call('script_edit', {
        projectPath: project,
        op: 'modify',
        scriptPath: 'res://made/counts.gd',
        modifications: [
          { type: 'add_variable', name: 'total', varType: 'int', defaultValue: '0', isStatic: true },
          {
            type: 'add_function',
            name: 'doubled',
            params: 'n: int',
            returnType: 'int',
            body: 'return n * 2',
            isStatic: true,
          },
        ],
      });
      assert.equal(get(statics, 'parses'), true, JSON.stringify(statics));
      assert.equal(
        readFileSync(join(project, 'made', 'counts.gd'), 'utf8'),
        'extends RefCounted\n\nstatic var kept: int = 0\nstatic var total: int = 0\n\n\nstatic func doubled(n: int) -> int:\n\treturn n * 2\n',
      );
      const staticSignal = await server.request(
        'tools/call',
        {
          name: 'script_edit',
          arguments: {
            projectPath: project,
            op: 'modify',
            scriptPath: 'res://made/counts.gd',
            modifications: [{ type: 'add_signal', name: 'counted', isStatic: true }],
          },
        },
        ENGINE_CALL_TIMEOUT_MS,
      );
      assert.equal(
        textOf(staticSignal),
        'Nothing was changed: modification 1 is a signal with isStatic, which only a function or a variable takes',
      );
      rmSync(join(project, 'made', 'counts.gd'), { force: true });
      rmSync(join(project, 'made', 'counts.gd.uid'), { force: true });

      // An enum goes after the signals and the enums there, before the constants, on one line, and
      // a variable typed by it can come in the same call. A constant goes after a multi-line enum.
      writeFileSync(
        join(project, 'made', 'foe.gd'),
        'extends Node\n\nsignal died\n\nenum Mood {\n\tCALM,\n\tANGRY,\n}\n\nconst SPEED: float = 1.0\n',
      );
      const enumerated = await call('script_edit', {
        projectPath: project,
        op: 'modify',
        scriptPath: 'res://made/foe.gd',
        modifications: [
          { type: 'add_variable', name: 'state', varType: 'State', isExport: true },
          { type: 'add_enum', name: 'State', values: ['IDLE', 'CHASE', 'FLEE = 5'] },
          { type: 'add_constant', name: 'RANGE', varType: 'int', defaultValue: '3' },
        ],
      });
      assert.equal(get(enumerated, 'parses'), true, JSON.stringify(enumerated));
      assert.equal(
        readFileSync(join(project, 'made', 'foe.gd'), 'utf8'),
        'extends Node\n\nsignal died\n\nenum Mood {\n\tCALM,\n\tANGRY,\n}\nenum State { IDLE, CHASE, FLEE = 5 }\n\nconst SPEED: float = 1.0\nconst RANGE: int = 3\n\n@export var state: State\n',
      );
      for (const [modification, refusal] of [
        [
          { type: 'add_enum', name: 'Empty' },
          'modification 1 is an enum with no values, the members it declares',
        ],
        [
          { type: 'add_enum', name: 'Odd', values: ['A', '2B'] },
          "modification 1 has the enum member '2B', which is not a name or a name with its value",
        ],
        [
          { type: 'add_enum', name: 'Kept', values: ['A'], isStatic: true },
          'modification 1 is an enum with isStatic, which only a function or a variable takes',
        ],
        [
          { type: 'add_enum', name: 'Mood', values: ['A'] },
          'modification 1 adds Mood, and the script already declares enum Mood on line 5. modify only adds members. To change one the script declares already, edit its lines in the file',
        ],
      ] as const) {
        const refused = await server.request(
          'tools/call',
          {
            name: 'script_edit',
            arguments: {
              projectPath: project,
              op: 'modify',
              scriptPath: 'res://made/foe.gd',
              modifications: [modification],
            },
          },
          ENGINE_CALL_TIMEOUT_MS,
        );
        assert.equal(textOf(refused), `Nothing was changed: ${refusal}`, JSON.stringify(modification));
      }
      rmSync(join(project, 'made', 'foe.gd'), { force: true });
      rmSync(join(project, 'made', 'foe.gd.uid'), { force: true });

      // An export added below an open subgroup lands in it, and the answer and script_info name the
      // group. exportGroup moves an export to the group named, "" being none.
      const grouped = join(project, 'made', 'loot.gd');
      writeFileSync(
        grouped,
        'extends Node\n\n@export_group("Stats")\n@export var health: int = 1\n@export_subgroup("Loot")\n@export var drop_chance: float = 0.5\n',
      );
      const placedIn = async (modification: Record<string, unknown>): Promise<unknown> => {
        const answer = await call('script_edit', {
          projectPath: project,
          op: 'modify',
          scriptPath: 'res://made/loot.gd',
          modifications: [modification],
        });
        assert.equal(get(answer, 'parses'), true, JSON.stringify(answer));
        return get(answer, 'modifications_applied');
      };
      assert.deepEqual(
        await placedIn({ type: 'add_variable', name: 'gold', varType: 'int', isExport: true }),
        [{ type: 'add_variable', name: 'gold', line: 7, group: 'Stats/Loot' }],
      );
      assert.deepEqual(
        await placedIn({ type: 'add_variable', name: 'armour', varType: 'int', exportGroup: 'Stats' }),
        [{ type: 'add_variable', name: 'armour', line: 9, group: 'Stats' }],
      );
      assert.deepEqual(
        await placedIn({ type: 'add_variable', name: 'lore', varType: 'String', exportGroup: '' }),
        [{ type: 'add_variable', name: 'lore', line: 11 }],
      );
      assert.deepEqual(
        await placedIn({ type: 'add_variable', name: 'speed', varType: 'float', exportGroup: 'Motion/Air' }),
        [{ type: 'add_variable', name: 'speed', line: 14, group: 'Motion/Air' }],
      );
      assert.equal(
        readFileSync(grouped, 'utf8'),
        'extends Node\n\n@export_group("Stats")\n@export var health: int = 1\n@export_subgroup("Loot")\n@export var drop_chance: float = 0.5\n@export var gold: int\n@export_subgroup("")\n@export var armour: int\n@export_group("")\n@export var lore: String\n@export_group("Motion")\n@export_subgroup("Air")\n@export var speed: float\n',
      );
      const groupedInfo = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://made/loot.gd',
      });
      assert.deepEqual(
        asArray(get(groupedInfo, 'variables')).map((each) => [get(each, 'name'), get(each, 'group')]),
        [
          ['health', 'Stats'],
          ['drop_chance', 'Stats/Loot'],
          ['gold', 'Stats/Loot'],
          ['armour', 'Stats'],
          ['lore', undefined],
          ['speed', 'Motion/Air'],
        ],
      );
      const notExported = await server.request(
        'tools/call',
        {
          name: 'script_edit',
          arguments: {
            projectPath: project,
            op: 'modify',
            scriptPath: 'res://made/loot.gd',
            modifications: [
              { type: 'add_variable', name: 'hidden', varType: 'int', exportGroup: 'Stats', isExport: false },
            ],
          },
        },
        ENGINE_CALL_TIMEOUT_MS,
      );
      assert.equal(
        textOf(notExported),
        'Nothing was changed: modification 1 has an exportGroup and isExport false, and only an export is in a group',
      );
      rmSync(grouped, { force: true });
      rmSync(`${grouped}.uid`, { force: true });

      // A file that is not GDScript is refused with what does write it.
      const shaderText = 'shader_type canvas_item;\n\nuniform vec4 tint : source_color;\n';
      writeFileSync(join(project, 'kept.gdshader'), shaderText);
      writeFileSync(join(project, 'notes.txt'), 'notes\n');
      for (const [args, refusal] of [
        [
          { op: 'create', scriptPath: 'res://tint.gdshader' },
          'res://tint.gdshader is not a .gd file, and script_edit makes GDScript only. resource_edit create_shader makes a shader, with its source as code.',
        ],
        [
          {
            op: 'modify',
            scriptPath: 'res://kept.gdshader',
            modifications: [{ type: 'add_variable', name: 'sides', varType: 'int' }],
          },
          "res://kept.gdshader is not a .gd file, and script_edit changes GDScript only. A shader's text is edited as a file.",
        ],
        [
          { op: 'create', scriptPath: 'res://notes.txt' },
          'res://notes.txt is not a .gd file, and script_edit makes GDScript only.',
        ],
      ] as const) {
        assert.equal(
          textOf(
            await server.request(
              'tools/call',
              { name: 'script_edit', arguments: { projectPath: project, ...args } },
              ENGINE_CALL_TIMEOUT_MS,
            ),
          ),
          refusal,
        );
      }
      assert.ok(!existsSync(join(project, 'tint.gdshader')), 'the refused create writes nothing');
      assert.equal(readFileSync(join(project, 'kept.gdshader'), 'utf8'), shaderText);
      assert.equal(readFileSync(join(project, 'notes.txt'), 'utf8'), 'notes\n');
      const shaderCode = `${shaderText}\nvoid fragment() {\n\tCOLOR *= tint;\n}\n`;
      const shader = await call('resource_edit', {
        projectPath: project,
        op: 'create_shader',
        resourcePath: 'res://tint.gdshader',
        shaderType: 'canvas_item',
        code: shaderCode,
      });
      assert.equal(get(shader, 'shaderPath'), 'res://tint.gdshader', JSON.stringify(shader));
      assert.equal(
        readFileSync(join(project, 'tint.gdshader'), 'utf8'),
        shaderCode,
        'and the tool the refusal names writes the shader',
      );
    } finally {
      await server.stop();
    }
  } finally {
    sweep(project);
  }
}

/**
 * A structure read describes the script it read, in every shape a declaration comes in.
 *
 * One engine and one project for all of it, because the boot is the slow part and each of these is
 * a different reading of the same call. What it holds, in the order the assertions come: what a
 * script inherits when asked for it, which functions the engine actually calls, a rest parameter's
 * name, a parameter list that ends where the signature does rather than at the first comma or the
 * first line break, and a trailing comment that does not become part of a value.
 *
 * `includeInherited` was described in the schema and read by nothing: the op maps to
 * `get_script_info`, which took `script_path` and no other parameter, so the two answers were byte
 * for byte the same and a caller who set it believed they had the base's members. Found by reading
 * the surface against what answers it rather than by a call that went wrong, which is what a
 * parameter that fails silently leaves as the only way to find it.
 *
 * The lists are compared whole, with each member paired to the file it came from. A check that
 * looks for the inherited names it expects passes on an answer that also carries names from
 * somewhere else, and the name a leaf overrides is the case that separates a walk that tags its
 * findings from one that merely concatenates: `shared` is declared twice and must appear twice,
 * once as the leaf's own and once as the base's.
 */
export async function testAStructureReadDescribesTheScriptItRead(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('inherited structure regression skipped (Godot not found)');
    return;
  }

  const project = mkdtempSync(join(tmpdir(), 'gdharness-inherited-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Inherited"\n',
    );
    writeFileSync(
      join(project, 'base.gd'),
      [
        'class_name ProbeBase',
        'extends RefCounted',
        '',
        'signal base_fired',
        '',
        'const BASE_MAX: int = 3',
        '',
        'var base_held: int = 1',
        '',
        '',
        'func base_method() -> void:',
        '\tpass',
        '',
        '',
        'func shared() -> String:',
        '\treturn "base"',
        '',
        '',
        'enum BaseKind { ONE, TWO }',
        '',
        '',
        'class BaseCorner:',
        '\tvar radius: float = 0.0',
        '',
      ].join('\n'),
    );
    // Two levels, so the walk has to keep going after the first base rather than stopping at it.
    writeFileSync(
      join(project, 'middle.gd'),
      [
        'class_name ProbeMiddle',
        'extends ProbeBase',
        '',
        'var middle_held: float = 2.0',
        '',
        '',
        'func middle_method() -> void:',
        '\tpass',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'leaf.gd'),
      [
        'class_name ProbeLeaf',
        'extends ProbeMiddle',
        '',
        '',
        'func shared() -> String:',
        '\treturn "leaf"',
        '',
      ].join('\n'),
    );
    // For `is_virtual`, which said "starts with an underscore" and so reported every private
    // helper as something the engine calls. `_draw` is on `Node2D` rather than on `Node`, so a
    // lookup that stopped at the wrong ancestor would find `_ready` and miss it.
    writeFileSync(
      join(project, 'virtuals.gd'),
      [
        'extends Node2D',
        '',
        '',
        'func _ready() -> void:',
        '\tpass',
        '',
        '',
        'func _draw() -> void:',
        '\tpass',
        '',
        '',
        'func _compute_damage() -> int:',
        '\treturn 1',
        '',
        '',
        'func visible_helper() -> void:',
        '\tpass',
        '',
        '',
        // A rest parameter, where the dots are syntax rather than part of the name.
        'func collect(first: int, ...rest: Array) -> void:',
        '\tprint(first, rest)',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'inferred.gd'),
      [
        'extends RefCounted',
        '',
        'const MAX := 99',
        'const RATE = 0.5',
        'const NAME := "Bag"',
        'const ORIGIN := Vector2(1, 2)',
        'const SIDE := Vector2(1, 2).x',
        // Ends in the constructor's bracket and is not one constructor: the bracket closing the
        // first ( is not the last character, and the value is a float.
        'const ALONG := Vector2(1, 2).dot(Vector2(3, 4))',
        'const MASK := 0xFF',
        'const TYPED: int = 3',
        '',
        'var count := 3  # a note',
        'var loose = 3',
        'var items := []',
        'var label := "":',
        '\tset(value):',
        '\t\tlabel = value',
        'var flag := true',
        '',
      ].join('\n'),
    );
    // Commas that are not separators, and a bracket that is not the end of the signature. Each of
    // these is ordinary Godot and each one used to add parameters the function does not have.
    writeFileSync(
      join(project, 'defaults.gd'),
      [
        'extends RefCounted',
        '',
        'signal changed(d: Dictionary[String, int])',
        '',
        'const LABEL: String = "hash # inside"  # and a real comment',
        '',
        'var held: int = 5  # a trailing note',
        '',
        '',
        'func place(at: Vector2 = Vector2(1, 2), tint: Color = Color(1, 0, 0, 1), name: String = "a,b", by: Node = null) -> void:',
        '\tprint(at, tint, name, by)',
        '',
        '',
        // A body on the declaration's own line, with a bracket and a colon of its own. The
        // trailing-comment version of this cannot separate the two fixes, because taking the
        // comment off first leaves the last bracket on the line where it belongs.
        'func noted(a: int) -> void: print(a, ")")',
        '',
        '',
        // A comma inside a typed collection, which is not a separator either. Reported from a game
        // project where 13 single-line signatures carry one and the pinned gdUnit4 has a single
        // instance, so the addon barely exercises this and an ordinary project has them everywhere.
        'func from_dict(saved: Dictionary, roster: Dictionary[String, int]) -> bool:',
        '\treturn saved.size() + roster.size() > 0',
        '',
        '',
        // Wrapped, which `gdformat` does to anything past the line length. Read one line at a time
        // this answered with no parameters and no return type, both of them on lines it never saw.
        'func spread(',
        '\tfirst: int,',
        '\tsecond: String = "x",',
        ') -> bool:',
        '\treturn first > 0 and second != ""',
        '',
        '',
        // Every one of them at once: an annotation on the first line of a declaration that wraps,
        // a comma inside a typed collection, and a rest parameter, in a signature whose return
        // type is on the closing line. Each has a case of its own above and none of those carries
        // a second, which is the gap a suite of single-feature cases leaves by construction.
        '@abstract func later(',
        '\tonly: Dictionary[String, int],',
        '\t...rest: Array,',
        ') -> void',
        '',
      ].join('\n'),
    );
    // A wrapped enum, the other half of the same fault: 23 of them in the pinned gdUnit4.
    writeFileSync(
      join(project, 'wrapped.gd'),
      [
        'extends RefCounted',
        '',
        'enum Mode {',
        '\tFAST,',
        '\tSLOW,',
        '}',
        '',
        // The brace opens before the comment and closes on a later line, which is the only shape
        // that separates the comment stripper from its neighbours: it counts no brackets, because
        // a `#` starts a comment wherever it is. Give it the depth the others have and the comment
        // lands inside the value.
        'var table := {  # keyed by name',
        '\t"a": 1,',
        '\t"b": 2,',
        '}',
        // No value and an empty string, which a default read as text told apart only by its quotes.
        '@export var tint: Color',
        'var label: String = ""',
        // A setter opens with the colon that ends the line, after the value and with none.
        'var mode: Mode = Mode.FAST:',
        '\tset(value):',
        '\t\tmode = value',
        'var count: int:',
        '\tget:',
        '\t\treturn 2',
        // A value running on: the declarations after it are still read.
        '@export_multiline var note: String = """first',
        'second # not a comment"""',
        'var after: int = 3',
        "const HELP := '''usage:",
        "  run'''",
        '',
        '',
        'func greet(who: String, times: int = 1) -> void:',
        '\tprint(who, times)',
        '',
        // Numbered on from each whole number given, in any of its spellings, and not from one the
        // file gives as an expression.
        'enum Grade { POOR, FAIR = 0x3, FINE, ODD = Mode.SLOW * 2, LATER, LOW = -1, NEXT, BIG = 1_000, BITS = 0b11 }',
        '',
      ].join('\n'),
    );
    // A file mid-edit, which is the state an agent is most likely to ask about. Joining lines until
    // the brackets balance made this worse before it was bounded to declarations: an unclosed
    // `print(` in a body ran to the end of the file and took `after` with it.
    writeFileSync(
      join(project, 'broken.gd'),
      [
        'extends RefCounted',
        '',
        'var kept: int = 1',
        '',
        '',
        'func half_written() -> void:',
        '\tprint(',
        '',
        '',
        'func after() -> void:',
        '\tpass',
        '',
      ].join('\n'),
    );
    // What a member is: a declaration at the left margin, outside every string. A base named by a
    // path relative to the script, which only resolves against the script's own directory, and a
    // Node2D at the top of it, so `_draw` is virtual only when the relative path was followed.
    mkdirSync(join(project, 'sub'));
    writeFileSync(
      join(project, 'sub', 'sub_base.gd'),
      ['extends Node2D', '', '', 'func helper_in_base() -> void:', '\tpass', ''].join('\n'),
    );
    writeFileSync(
      join(project, 'sub', 'scoped.gd'),
      [
        'extends "sub_base.gd"',
        '',
        // Closed on the line it opens on, then a declaration: toggling on any triple quote lost
        // this one, the next, and inverted the rest of the file.
        'const HELP: String = """Usage: one line"""',
        'const AFTER: int = 2',
        '',
        'var member: int = 1',
        '',
        '',
        'func _ready() -> void:',
        '\tvar local_speed: int = 5',
        '\tconst LOCAL_K: int = 2',
        '\tprint(local_speed + LOCAL_K)',
        '\tvar doc: String = """',
        'var not_a_member: int = 3',
        // A hash inside the string before the quotes that close it. A comment reading of the line
        // would cut it off and leave the string open to the end of the file.
        'text with a hash # before the close"""',
        '\tprint(doc)',
        '',
        '',
        'func _draw() -> void:',
        '\tpass',
        '',
        '',
        'class Inner:',
        '\textends Resource',
        '\tsignal inner_fired',
        '\tvar inner_held: int = 1',
        '',
        '\tfunc inner_method() -> void:',
        '\t\tinner_fired.emit()',
        '',
        '\tclass Deeper:',
        '\t\tvar deep_held: int = 2',
        '',
        '',
        // Back at the margin after the inner class, so its body has to end where this begins.
        'static var made: int = 0',
        '',
        '',
        // A Resource's virtual, which on the script's own Node2D base is an ordinary method.
        'class Headed extends Resource:',
        '\tvar speed: float = 1.0',
        '',
        '\tfunc _setup_local_to_scene() -> void:',
        '\t\tpass',
        '',
      ].join('\n'),
    );

    const server = new ServerProcess({ env: { GODOT_PATH: godotPath } });
    try {
      await server.initialize('regression-test');
      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
        parseTextContent(
          await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
        );

      // The chain is resolved through the project's class list, so it has to exist before the read.
      const scanned = await call('project_import', { projectPath: project, op: 'refresh_classes' });
      assert.equal(get(scanned, 'classes'), 3, `all three declare a class: ${JSON.stringify(scanned)}`);

      const named = (answer: unknown, list: string): unknown[] =>
        asArray(get(answer, list) ?? []).map((each) => [
          get(each, 'name'),
          get(each, 'inherited_from') ?? null,
        ]);

      const own = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://leaf.gd',
      });
      assert.deepEqual(
        named(own, 'functions'),
        [['shared', null]],
        `unasked, a script is its own members only: ${JSON.stringify(own)}`,
      );
      assert.equal(
        get(own, 'inherits_from'),
        undefined,
        `and no chain was walked to report: ${JSON.stringify(own)}`,
      );

      const all = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://leaf.gd',
        includeInherited: true,
      });
      assert.deepEqual(
        get(all, 'inherits_from'),
        ['res://middle.gd', 'res://base.gd'],
        `the chain is walked in order and named: ${JSON.stringify(all)}`,
      );
      assert.deepEqual(
        named(all, 'functions'),
        [
          ['shared', null],
          ['middle_method', 'res://middle.gd'],
          ['base_method', 'res://base.gd'],
          // Overridden, so declared at two lines and listed at both.
          ['shared', 'res://base.gd'],
        ],
        `every function, each said to come from where it does: ${JSON.stringify(all)}`,
      );
      assert.deepEqual(
        named(all, 'variables'),
        [
          ['middle_held', 'res://middle.gd'],
          ['base_held', 'res://base.gd'],
        ],
        `and the variables: ${JSON.stringify(all)}`,
      );
      assert.deepEqual(
        named(all, 'signals'),
        [['base_fired', 'res://base.gd']],
        `and the signals: ${JSON.stringify(all)}`,
      );
      assert.deepEqual(
        named(all, 'constants'),
        [['BASE_MAX', 'res://base.gd']],
        `and the constants: ${JSON.stringify(all)}`,
      );
      // A subclass reaches its bases' enums and inner classes by their bare names, as it does
      // their constants.
      assert.deepEqual(
        named(all, 'enums'),
        [['BaseKind', 'res://base.gd']],
        `and the enums: ${JSON.stringify(all)}`,
      );
      assert.deepEqual(
        named(all, 'inner_classes'),
        [['BaseCorner', 'res://base.gd']],
        `and the inner classes: ${JSON.stringify(all)}`,
      );

      // Asked of the engine rather than guessed from the name. The whole table, because the claim
      // is about which functions are virtual and which are not, and reading only the two that are
      // passes on an answer that calls everything virtual.
      const engineCalls = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://virtuals.gd',
      });
      assert.deepEqual(
        asArray(get(engineCalls, 'functions')).map((each) => [get(each, 'name'), get(each, 'is_virtual')]),
        [
          ['_ready', true],
          // On `Node2D`, not on `Node`, so the whole chain to the native class has to be walked.
          ['_draw', true],
          // Private by convention, which is what the old reading mistook for virtual.
          ['_compute_damage', false],
          ['visible_helper', false],
          ['collect', false],
        ],
        `only what the engine calls is virtual: ${JSON.stringify(engineCalls)}`,
      );
      assert.deepEqual(
        get(asArray(get(engineCalls, 'functions'))[4], 'params'),
        [
          { name: 'first', type: 'int', default: null, is_rest: false },
          // The dots are the syntax, so a caller building a call site gets a name it can use.
          { name: 'rest', type: 'Array', default: null, is_rest: true },
        ],
        `a rest parameter is named without its dots and says it is one: ${JSON.stringify(engineCalls)}`,
      );

      // A comma inside a default value is the same character as the one between parameters, and
      // splitting on every comma invented one parameter per comma it should not have seen. The
      // whole table, because the fault adds entries rather than losing them: an assertion naming
      // the three that should be there passes on an answer that also carries five that should not.
      const bracketed = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://defaults.gd',
      });
      assert.deepEqual(
        asArray(get(bracketed, 'functions')).map((each) => [
          get(each, 'name'),
          get(each, 'return_type'),
          asArray(get(each, 'params')).map((p) => [get(p, 'name'), get(p, 'type'), get(p, 'default')]),
        ]),
        [
          [
            'place',
            'void',
            [
              ['at', 'Vector2', 'Vector2(1, 2)'],
              ['tint', 'Color', 'Color(1, 0, 0, 1)'],
              // The comma here is inside the string, so it separates nothing.
              ['name', 'String', '"a,b"'],
              // A default of null written out is the text "null", apart from none written at all.
              ['by', 'Node', 'null'],
            ],
          ],
          // The last bracket on this line belongs to the body, not to the signature, and the last
          // colon does too: read to the end of the line this answered with a parameter typed
          // `int) -> void`, a second one named `")"`, and no return type at all.
          ['noted', 'void', [['a', 'int', null]]],
          [
            'from_dict',
            'bool',
            [
              ['saved', 'Dictionary', null],
              // The comma is inside the type's own brackets, so it separates nothing. Split on it,
              // this answered with a third parameter named `int]` and a truncated second type.
              ['roster', 'Dictionary[String, int]', null],
            ],
          ],
          [
            // Wrapped across four lines, and the `-> bool` is on the last of them.
            'spread',
            'bool',
            [
              ['first', 'int', null],
              ['second', 'String', '"x"'],
            ],
          ],
          [
            'later',
            'void',
            [
              ['only', 'Dictionary[String, int]', null],
              ['rest', 'Array', null],
            ],
          ],
        ],
        `every parameter list ends where the signature does: ${JSON.stringify(bracketed)}`,
      );
      // The annotation is on the first line of a declaration that runs to the fourth, so whether it
      // is seen at all depends on the joining happening before the annotations are read.
      const combined = asArray(get(bracketed, 'functions')).at(-1);
      assert.equal(
        get(combined, 'name'),
        'later',
        `the combined declaration is the last one: ${JSON.stringify(bracketed)}`,
      );
      assert.equal(
        get(combined, 'is_abstract'),
        true,
        `an annotation on a wrapped declaration is still read: ${JSON.stringify(bracketed)}`,
      );
      assert.equal(
        get(asArray(get(combined, 'params'))[1], 'is_rest'),
        true,
        `and so is a rest parameter three lines below it: ${JSON.stringify(bracketed)}`,
      );

      const wrapped = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://wrapped.gd',
      });
      assert.deepEqual(
        asArray(get(wrapped, 'enums')).map((each) => [
          get(each, 'name'),
          get(each, 'values'),
          get(each, 'numbers'),
          get(each, 'line'),
        ]),
        // The line is where the declaration starts, not where its closing brace is.
        [
          ['Mode', ['FAST', 'SLOW'], { FAST: 0, SLOW: 1 }, 3],
          [
            'Grade',
            ['POOR', 'FAIR', 'FINE', 'ODD', 'LATER', 'LOW', 'NEXT', 'BIG', 'BITS'],
            { POOR: 0, FAIR: 3, FINE: 4, LOW: -1, NEXT: 0, BIG: 1000, BITS: 3 },
            30,
          ],
        ],
        `a wrapped enum has the members it declares: ${JSON.stringify(wrapped)}`,
      );
      assert.deepEqual(
        asArray(get(wrapped, 'variables')).map((each) => [get(each, 'name'), get(each, 'default_value')]),
        [
          ['table', '{ "a": 1, "b": 2, }'],
          ['tint', null],
          ['label', '""'],
          ['mode', 'Mode.FAST'],
          ['count', null],
          ['note', '"""first\nsecond # not a comment"""'],
          ['after', '3'],
        ],
        `a comment beside an opening brace is not part of the value, and no value is null: ${JSON.stringify(wrapped)}`,
      );
      assert.deepEqual(
        asArray(get(wrapped, 'constants')).map((each) => [
          get(each, 'name'),
          get(each, 'value'),
          get(each, 'type'),
        ]),
        [['HELP', "'''usage:\n  run'''", 'String']],
        `a constant's value runs on as a variable's does: ${JSON.stringify(wrapped)}`,
      );
      assert.deepEqual(
        asArray(get(asArray(get(wrapped, 'functions'))[0], 'params')).map((each) => [
          get(each, 'name'),
          get(each, 'default'),
        ]),
        [
          ['who', null],
          ['times', '1'],
        ],
        `and so is a parameter's: ${JSON.stringify(wrapped)}`,
      );

      const halfWritten = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://broken.gd',
      });
      assert.deepEqual(
        asArray(get(halfWritten, 'functions')).map((each) => get(each, 'name')),
        // Both of them: the one holding the unclosed bracket and the one below it. The second is
        // the whole point, since joining to the end of the file leaves the first exactly as it is.
        ['half_written', 'after'],
        `an unclosed bracket in a body costs nothing below it: ${JSON.stringify(halfWritten)}`,
      );
      assert.deepEqual(
        asArray(get(halfWritten, 'variables')).map((each) => get(each, 'name')),
        ['kept'],
        `and the variable above it is still read: ${JSON.stringify(halfWritten)}`,
      );
      assert.deepEqual(
        asArray(get(bracketed, 'signals')).map((each) => [
          get(each, 'name'),
          asArray(get(each, 'params')).map((p) => [get(p, 'name'), get(p, 'type')]),
        ]),
        // A signal's parameters are written like a function's, and the comma inside the type is
        // not a separator either.
        [['changed', [['d', 'Dictionary[String, int]']]]],
        `and a signal's list is read the same way: ${JSON.stringify(bracketed)}`,
      );
      assert.deepEqual(
        asArray(get(bracketed, 'variables')).map((each) => [get(each, 'name'), get(each, 'default_value')]),
        [['held', '5']],
        `a trailing comment is not part of a default: ${JSON.stringify(bracketed)}`,
      );
      assert.deepEqual(
        asArray(get(bracketed, 'constants')).map((each) => [get(each, 'name'), get(each, 'value')]),
        // The `#` inside the string is not a comment, and the one after it is.
        [['LABEL', '"hash # inside"']],
        `nor of a constant, and a hash inside a string is not a comment: ${JSON.stringify(bracketed)}`,
      );

      // The type GDScript takes from a value is answered and marked inferred: a constant always has
      // its value's, a variable only with :=. One only the analyser knows is left empty, not guessed.
      const inferred = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://inferred.gd',
      });
      assert.deepEqual(
        [...asArray(get(inferred, 'constants')), ...asArray(get(inferred, 'variables'))].map((each) => [
          get(each, 'name'),
          get(each, 'type'),
          get(each, 'inferred'),
        ]),
        [
          ['MAX', 'int', true],
          ['RATE', 'float', true],
          ['NAME', 'String', true],
          ['ORIGIN', 'Vector2', true],
          ['SIDE', '', undefined],
          ['ALONG', '', undefined],
          ['MASK', 'int', true],
          ['TYPED', 'int', undefined],
          ['count', 'int', true],
          ['loose', '', undefined],
          ['items', 'Array', true],
          ['label', 'String', true],
          ['flag', 'bool', true],
        ],
        JSON.stringify(inferred),
      );

      // A native base declares nothing in a file, so the walk has nothing to do and says so with an
      // empty chain rather than by refusing the call.
      const atTheTop = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://base.gd',
        includeInherited: true,
      });
      assert.deepEqual(
        get(atTheTop, 'inherits_from'),
        [],
        `a RefCounted base is not a script to read: ${JSON.stringify(atTheTop)}`,
      );
      assert.deepEqual(
        named(atTheTop, 'functions'),
        [
          ['base_method', null],
          ['shared', null],
        ],
        `and its own members are still all there: ${JSON.stringify(atTheTop)}`,
      );

      const scoped = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://sub/scoped.gd',
        includeInherited: true,
      });
      const members = (list: string): unknown[] =>
        asArray(get(scoped, list) ?? []).map((each) => [get(each, 'name'), get(each, 'line')]);
      assert.deepEqual(
        {
          extends: get(scoped, 'extends'),
          constants: members('constants'),
          variables: members('variables'),
          static: asArray(get(scoped, 'variables')).map((each) => get(each, 'is_static')),
          signals: members('signals'),
        },
        {
          extends: '"sub_base.gd"',
          constants: [
            ['HELP', 3],
            ['AFTER', 4],
          ],
          variables: [
            ['member', 6],
            ['made', 35],
          ],
          static: [false, true],
          signals: [],
        },
        `a member is a declaration at the margin, outside every string: ${JSON.stringify(scoped)}`,
      );
      // An inner class is answered with its own members, in the fields the script's are in, and its
      // body ends at the first line back at the margin.
      const shaped = (entry: unknown): unknown => ({
        name: get(entry, 'name'),
        line: get(entry, 'line'),
        extends: get(entry, 'extends'),
        signals: asArray(get(entry, 'signals')).map((each) => [get(each, 'name'), get(each, 'line')]),
        variables: asArray(get(entry, 'variables')).map((each) => [get(each, 'name'), get(each, 'line')]),
        // Virtual against the inner class's own base, which the script's is not.
        functions: asArray(get(entry, 'functions')).map((each) => [
          get(each, 'name'),
          get(each, 'line'),
          get(each, 'is_virtual'),
        ]),
        inner: asArray(get(entry, 'inner_classes')).map(shaped),
      });
      assert.deepEqual(
        asArray(get(scoped, 'inner_classes')).map(shaped),
        [
          {
            name: 'Inner',
            line: 23,
            extends: 'Resource',
            signals: [['inner_fired', 25]],
            variables: [['inner_held', 26]],
            functions: [['inner_method', 28, false]],
            inner: [
              {
                name: 'Deeper',
                line: 31,
                extends: 'RefCounted',
                signals: [],
                variables: [['deep_held', 32]],
                functions: [],
                inner: [],
              },
            ],
          },
          {
            name: 'Headed',
            line: 38,
            extends: 'Resource',
            signals: [],
            variables: [['speed', 39]],
            functions: [['_setup_local_to_scene', 41, true]],
            inner: [],
          },
        ],
        JSON.stringify(get(scoped, 'inner_classes')),
      );
      assert.deepEqual(
        asArray(get(scoped, 'functions')).map((each) => [
          get(each, 'name'),
          get(each, 'is_virtual'),
          get(each, 'inherited_from') ?? null,
        ]),
        [
          ['_ready', true, null],
          ['_draw', true, null],
          ['helper_in_base', false, 'res://sub/sub_base.gd'],
        ],
        `and a relative base is followed, to its members and to the Node2D above it: ${JSON.stringify(scoped)}`,
      );
      assert.deepEqual(get(scoped, 'inherits_from'), ['res://sub/sub_base.gd'], JSON.stringify(scoped));
    } finally {
      await server.stop();
    }
  } finally {
    sweep(project);
  }
}

/**
 * An export is exported when this run wrote its file. The file an earlier export left read as this
 * one's, so an export that exited cleanly having written nothing was answered as exported.
 */
/**
 * The note for an editor that kept the script it compiled before, whose reasons are written with
 * and without a full stop of their own: one with its own read as "...answered error 43.." in an
 * answer.
 */
export function testAStaleCopyNoteEndsOnce(): void {
  assert.deepEqual(
    [staleCopyNote('it did not compile: Godot answered error 43.'), staleCopyNote('it did not compile')],
    [
      'The editor serving the project still holds the copy of the script it compiled before, since reloading it failed: it did not compile: Godot answered error 43.',
      'The editor serving the project still holds the copy of the script it compiled before, since reloading it failed: it did not compile.',
    ],
  );
}

/** A class the engine could not resolve is named whatever letters its name holds. */
export function testAnUnresolvedClassIsNamedWhateverLettersItHolds(): void {
  const said = (name: string): string => `Could not resolve class "${name}", because of a parser error.`;
  assert.equal(unresolvedClassIn(said('Pattern')), 'Pattern');
  assert.equal(unresolvedClassIn(said('Größe')), 'Größe', 'a name outside ASCII');
  assert.equal(unresolvedClassIn(said('_Ünder9')), '_Ünder9', 'a leading underscore, a digit after a letter');
  assert.equal(unresolvedClassIn(said('9Lives')), null, 'a digit cannot start a name');
  assert.equal(unresolvedClassIn('Could not resolve class "", because of a parser error.'), null);
}

/**
 * The engine's errors about a script as it was before a change are left out of the answer. The
 * script is loaded between two marks to learn whether it parsed, and what it prints between them is
 * about lines that have since moved.
 */
export async function testTheErrorsOfAScriptBeforeAChangeAreLeftOutOfTheAnswer(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('script errors before a change regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-aside-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\n\nconfig/name="Aside"\n',
    );
    writeFileSync(
      join(project, 'unmended.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tmend_before_the_change()\n',
    );
    const outcome = await runOperation(
      { godotPath, script: resolve('src', 'godot', 'operations', 'godot_operations.gd'), debug: false },
      'modify_script',
      {
        script_path: 'unmended.gd',
        modifications: [{ type: 'add_variable', name: 'pace', varType: 'float', defaultValue: '1.0' }],
      },
      project,
    );
    assert.ok(outcome.ok, JSON.stringify(outcome));
    const parseErrors = outcome.messages.filter((entry) =>
      entry.text.includes('Function "mend_before_the_change()" not found'),
    );
    assert.equal(
      parseErrors.length,
      1,
      `only the script after the change is reported, not the script as it was: ${JSON.stringify(outcome.messages)}`,
    );
  } finally {
    sweep(project);
  }
}

/**
 * A rebuild of the class list answers as removed a class whose script is gone, though the start of
 * its own engine dropped that entry before the rebuild read the list.
 */
export async function testARebuiltClassListAnswersAGoneScriptsClassAsRemoved(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('class list rebuild regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-rebuilt-list-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Rebuilt"\n',
      'kept.gd': 'class_name KeptClass\nextends Node\n',
      '.godot/global_script_class_cache.cfg': godotClassList([
        ['GoneClass', 'Node', 'res://gone.gd'],
        ['KeptClass', 'Node', 'res://kept.gd'],
      ]),
    });
    const outcome = await runOperation(
      { godotPath, script: resolve('src', 'godot', 'operations', 'godot_operations.gd'), debug: false },
      'refresh_class_cache',
      {},
      project,
    );
    assert.ok(outcome.ok, JSON.stringify(outcome));
    assert.deepEqual(outcome.payload['removed'], ['GoneClass'], JSON.stringify(outcome.payload));
    assert.deepEqual(outcome.payload['added'], [], JSON.stringify(outcome.payload));
    assert.doesNotMatch(
      readFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'utf8'),
      /GoneClass/,
    );
  } finally {
    sweep(project);
  }
}

/**
 * Class names two scripts declare, each with its declarers in the editor's scan order: a folder's
 * subfolders before its own files, each by FileNoCaseComparator, so a leading `_` first, digits as
 * numbers and letter case ignored. A code point sort orders Cas, Fol, FolNat, Nat, TwIcon and Und
 * the other way. A Godot 4.7.2 editor's first scan of the project kept the second of each.
 */
const TWICE_DECLARED_PAIRS: readonly (readonly [name: string, first: string, last: string])[] = [
  ['Cas', 'a.gd', 'B.gd'],
  ['Deep', 'deep/x/y.gd', 'deep/z.gd'],
  ['Delta', 'a/s2.gd', 's1.gd'],
  ['Fol', 'b/k.gd', 'C/k.gd'],
  ['FolNat', 'd9/k.gd', 'd10/k.gd'],
  ['Nat', 's9.gd', 's10.gd'],
  ['TwIcon', 'tw/a1.gd', 'tw/A2.gd'],
  ['Und', '_v.gd', 'V.gd'],
];

const TWICE_DECLARED: Readonly<Record<string, string>> = {
  'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Twice"\n',
  'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"/>\n',
  ...Object.fromEntries(
    TWICE_DECLARED_PAIRS.flatMap(([name, first, last]) => [
      [first, `class_name ${name}\nvar x := 1\n`],
      [last, `class_name ${name}\nvar x := 1\n`],
    ]),
  ),
  'tw/a1.gd': '@icon("res://icon.svg")\nclass_name TwIcon\nextends Node\nvar x := 1\n',
  'tw/A2.gd': '@tool\nclass_name TwIcon\nextends Node2D\nvar x := 1\n',
};

/** Each twice-declared name at its [param at] declarer. */
function twiceDeclaredAt(at: 'first' | 'last'): Map<string, string> {
  return new Map(
    TWICE_DECLARED_PAIRS.map(([name, first, last]) => [name, `res://${at === 'first' ? first : last}`]),
  );
}

/** A class list holding each twice-declared name at its first declarer, written as the editor writes one. */
function aListAtEachFirstDeclarer(): string {
  const entry = (name: string, path: string): string => {
    const icon = name === 'TwIcon' ? 'res://icon.svg' : '';
    const base = name === 'TwIcon' ? 'Node' : 'RefCounted';
    return `{\n"base": &"${base}",\n"class": &"${name}",\n"icon": "${icon}",\n"is_abstract": false,\n"is_tool": false,\n"language": &"GDScript",\n"path": "${path}"\n}`;
  };
  return `list=[${[...twiceDeclaredAt('first')].map(([name, path]) => entry(name, path)).join(', ')}]\n`;
}

function rebuildClassList(godotPath: string, project: string): Promise<HeadlessOutcome> {
  return runOperation(
    { godotPath, script: resolve('src', 'godot', 'operations', 'godot_operations.gd'), debug: false },
    'refresh_class_cache',
    {},
    project,
  );
}

/** Each class of the class list at [param project] to its path, refusing a name listed twice. */
function listedPaths(project: string): Map<string, string> {
  const written = readFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'utf8');
  const names = [...written.matchAll(/"class": &"([^"]*)"/g)].map((found) => found[1]);
  assert.equal(new Set(names).size, names.length, `each class listed once: ${names.join(', ')}`);
  return cachedClasses(project) ?? new Map<string, string>();
}

/** What the rebuild answers of a class [param scripts] declare, where the list keeps [param kept]. */
function twiceDeclaredAnswer(
  name: string,
  scripts: readonly string[],
  kept: string,
): Record<string, unknown> {
  const listed = `${scripts.slice(0, -1).join(', ')} and ${scripts.at(-1) ?? ''}`;
  return {
    class: name,
    scripts,
    kept,
    note:
      `${name} is declared by ${listed}. Godot fails all but one of them with "Class "${name}" hides a ` +
      `global script class". The list keeps ${kept}, and the editor may keep another at its next start. ` +
      'Rename the class in all but one script.',
  };
}

/**
 * A twice-declared name goes to the declarer the editor's first scan keeps, and a cache holding
 * any of its declarers is current, since the rebuild keeps the list's pick while it still
 * declares the name.
 */
export function testATwiceDeclaredClassGoesWhereTheFirstScanPutsIt(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-twice-declared-'));
  try {
    writeTree(project, TWICE_DECLARED);
    assert.deepEqual(
      classDeclarers(project),
      new Map(TWICE_DECLARED_PAIRS.map(([name, first, last]) => [name, [`res://${first}`, `res://${last}`]])),
    );
    assert.deepEqual(declaredClasses(project), twiceDeclaredAt('last'));
    assert.deepEqual(
      new Map([...declaredClassLines(project)].map(([name, line]) => [name, line.path])),
      twiceDeclaredAt('last'),
    );
    assert.deepEqual(staleAgainst(twiceDeclaredAt('first'), project), []);
    assert.deepEqual(staleAgainst(twiceDeclaredAt('last'), project), []);
    assert.deepEqual(
      staleAgainst(new Map([...twiceDeclaredAt('last'), ['Delta', 'res://gone.gd']]), project),
      ['Delta'],
    );
  } finally {
    sweep(project);
  }
}

/**
 * With no list to keep a pick from, the rebuild lists each twice-declared name once at the script
 * the editor's first scan keeps, and names the declarers, since the engine refuses the others.
 */
export async function testARebuiltClassListHoldsATwiceDeclaredClassOnce(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('twice-declared class rebuild regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-twice-rebuilt-'));
  try {
    writeTree(project, TWICE_DECLARED);
    const outcome = await rebuildClassList(godotPath, project);
    assert.ok(outcome.ok, JSON.stringify(outcome));
    assert.deepEqual(listedPaths(project), twiceDeclaredAt('last'));
    const twice = outcome.payload['twiceDeclared'];
    assert.ok(Array.isArray(twice), JSON.stringify(outcome.payload));
    assert.deepEqual(
      twice.toSorted((a: { class: string }, b: { class: string }) => (a.class < b.class ? -1 : 1)),
      TWICE_DECLARED_PAIRS.map(([name, first, last]) =>
        twiceDeclaredAnswer(name, [`res://${first}`, `res://${last}`], `res://${last}`),
      ),
    );
    assert.deepEqual(staleClassNames(project), []);
  } finally {
    sweep(project);
  }
}

/**
 * A rebuild over a list holding a declarer of each twice-declared name leaves every pick, and
 * answers nothing changed.
 */
export async function testARebuildKeepsTheListsPickOfATwiceDeclaredClass(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log("list's twice-declared pick regression skipped (Godot not found)");
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-twice-kept-'));
  try {
    writeTree(project, {
      ...TWICE_DECLARED,
      '.godot/global_script_class_cache.cfg': aListAtEachFirstDeclarer(),
    });
    const outcome = await rebuildClassList(godotPath, project);
    assert.ok(outcome.ok, JSON.stringify(outcome));
    const { added, removed, changed } = outcome.payload;
    assert.deepEqual({ added, removed, changed }, { added: [], removed: [], changed: [] });
    assert.deepEqual(listedPaths(project), twiceDeclaredAt('first'));
    assert.deepEqual(staleClassNames(project), []);
  } finally {
    sweep(project);
  }
}

/** A C# class the list holds beside a GDScript one of the same name stays the one entry of it. */
export async function testACSharpClassBesideAGDScriptOneIsListedOnce(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('C# beside GDScript class regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-twice-sharp-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Sharp"\n',
      'sharp.gd': 'class_name Sharp\nextends Node\nvar x := 1\n',
      'Sharp.cs': 'using Godot;\n[GlobalClass]\npublic partial class Sharp : Node {}\n',
      '.godot/global_script_class_cache.cfg':
        'list=[{\n"base": &"Node",\n"class": &"Sharp",\n"icon": "",\n"is_abstract": false,\n"is_tool": false,\n"language": &"C#",\n"path": "res://Sharp.cs"\n}]\n',
    });
    const outcome = await rebuildClassList(godotPath, project);
    assert.ok(outcome.ok, JSON.stringify(outcome));
    assert.deepEqual(outcome.payload['carried'], ['Sharp'], JSON.stringify(outcome.payload));
    assert.deepEqual(outcome.payload['changed'], [], JSON.stringify(outcome.payload));
    assert.deepEqual(outcome.payload['twiceDeclared'], [
      twiceDeclaredAnswer('Sharp', ['res://Sharp.cs', 'res://sharp.gd'], 'res://Sharp.cs'),
    ]);
    assert.deepEqual(listedPaths(project), new Map([['Sharp', 'res://Sharp.cs']]));
    assert.deepEqual(staleClassNames(project), []);
  } finally {
    sweep(project);
  }
}

/**
 * A class the list names at a file of no language that owns it is stale: a GDScript entry at an
 * .svg resolves nothing, and a script extending the class fails to parse. A C# entry counts only
 * at a .cs file.
 */
export function testAClassListedAtAFileItsLanguageDoesNotOwnIsStale(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-foreign-path-'));
  const csharp = (path: string): string =>
    `list=[{\n"base": &"Node",\n"class": &"Ex",\n"icon": "",\n"is_abstract": false,\n"is_tool": false,\n"language": &"C#",\n"path": "${path}"\n}]\n`;
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Foreign"\n',
      'ex.gd': 'class_name Ex\nextends Node\n',
      'uses.gd': 'extends Ex\n',
      'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"/>\n',
      'Ex.cs': 'using Godot;\n[GlobalClass]\npublic partial class Ex : Node {}\n',
      'Ex.txt': 'not a script\n',
    });
    const cache = join(project, '.godot', 'global_script_class_cache.cfg');
    mkdirSync(dirname(cache), { recursive: true });
    writeFileSync(cache, godotClassList([['Ex', 'Node', 'res://icon.svg']]));
    assert.deepEqual(staleClassNames(project), ['Ex'], 'a GDScript entry at an .svg');
    writeFileSync(cache, csharp('res://Ex.txt'));
    assert.deepEqual(staleClassNames(project), ['Ex'], 'a C# entry at a .txt');
    writeFileSync(cache, csharp('res://Ex.cs'));
    assert.deepEqual(staleClassNames(project), [], 'a C# entry at its .cs');
  } finally {
    sweep(project);
  }
}

/**
 * A class whose listed declarer is gone, and which another script still declares, is answered
 * changed: the engine's start drops the gone entry before the rebuild reads the list.
 */
export async function testAClassMovedFromAGoneDeclarerIsAnsweredChanged(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('moved class regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-moved-class-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Moved"\n',
      'm1.gd': 'class_name Mv\nvar x := 1\n',
      'm3.gd': 'class_name Mv\nvar x := 1\n',
      'kept.gd': 'class_name Kept\nvar x := 1\n',
      '.godot/global_script_class_cache.cfg': godotClassList([
        ['Kept', 'RefCounted', 'res://kept.gd'],
        ['Mv', 'RefCounted', 'res://m2.gd'],
      ]),
    });
    const outcome = await rebuildClassList(godotPath, project);
    assert.ok(outcome.ok, JSON.stringify(outcome));
    const { added, removed, changed } = outcome.payload;
    assert.deepEqual({ added, removed, changed }, { added: [], removed: [], changed: ['Mv'] });
    assert.deepEqual(listedPaths(project).get('Mv'), 'res://m3.gd');
  } finally {
    sweep(project);
  }
}

/** A class list of Alpha and Beta, with Beta at [param betaAt]. */
function alphaBetaList(betaAt: string): string {
  return godotClassList([
    ['Alpha', 'RefCounted', 'res://a.gd'],
    ['Beta', 'RefCounted', betaAt],
  ]);
}

/** A class list cut short after its last entry, which the engine reads as no list at all. */
function cutClassList(betaAt: string): string {
  const whole = alphaBetaList(betaAt);
  return `${whole.slice(0, whole.lastIndexOf(']'))}\n`;
}

/** What gdharness says of a call whose engine could not read the class list. */
const UNREADABLE_LIST_SAID =
  "The engine could not read the class list, so this call ran knowing no class_name, and an error naming one of the project's classes comes from that.";

const UNREADABLE_LIST_REBUILT = `${UNREADABLE_LIST_SAID} The list has been rebuilt from the scripts, so the next call knows them.`;

const UNREADABLE_LIST_NOT_REBUILT = `${UNREADABLE_LIST_SAID} Rebuilding the list failed, and is tried again once the list file changes: `;

/** A project of Alpha, Beta and a script using Alpha, with [param list] as its class list. */
function projectOverAClassList(prefix: string, list: string): string {
  const project = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  writeTree(project, {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="OverAList"\n',
    'a.gd': 'class_name Alpha\nvar x := 1\n',
    'b.gd': 'class_name Beta\nvar x := 1\n',
    'c.gd': 'extends RefCounted\n\n\nfunc make() -> RefCounted:\n\treturn Alpha.new()\n',
    '.godot/global_script_class_cache.cfg': list,
  });
  return project;
}

/**
 * [param run] given a server on [param project] and a call of it that answers with its text. The
 * project is swept afterwards. Skipped without Godot.
 */
async function withAServerOn(
  project: string,
  run: (
    server: ServerProcess,
    call: (name: string, args: OperationParams) => Promise<string>,
  ) => Promise<void>,
  env: Record<string, string> = {},
): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    sweep(project);
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('class list server regression skipped (Godot not found)');
    return;
  }
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-over-list-rt-'));
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      ...env,
    },
  });
  const call = async (name: string, args: OperationParams): Promise<string> => {
    const response = await server.request(
      'tools/call',
      { name, arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    return textOf(response) ?? JSON.stringify(response);
  };
  try {
    await server.initialize('over-a-list');
    await run(server, call);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}

const NODE2D_INHERITANCE = { op: 'inheritance', className: 'Node2D' } as const;

/**
 * A call whose engine could not read the class list ran knowing no class_name, though the text of
 * the list names every class. The list is rebuilt after it, once, and the answer says so. The
 * engine's parse error of the list is reported once, from the engine's own start.
 */
export async function testAnOperationOnAnUnreadableClassListRebuildsIt(): Promise<void> {
  const project = projectOverAClassList('gdharness-cut-mend-', cutClassList('res://b.gd'));
  await withAServerOn(project, async (_server, call) => {
    assert.deepEqual(staleClassNames(project), [], 'no reading of the files tells the list is unreadable');
    const first = await call('editor_classes', NODE2D_INHERITANCE);
    assert.ok(first.includes(UNREADABLE_LIST_REBUILT), first);
    assert.equal(first.split('ConfigFile parse error').length - 1, 1, first);
    assert.deepEqual(
      listedPaths(project),
      new Map([
        ['Alpha', 'res://a.gd'],
        ['Beta', 'res://b.gd'],
      ]),
    );
    const second = await call('editor_classes', NODE2D_INHERITANCE);
    assert.ok(!second.includes('could not read the class list'), second);
  });
}

/**
 * script_diagnostics builds its answer from the fields of its engines' answers, and still says that
 * the errors of its first call come from a class list the engine could not read, which it rebuilt.
 */
export async function testScriptDiagnosticsSaysItsErrorsCameFromAnUnreadableClassList(): Promise<void> {
  const project = projectOverAClassList('gdharness-cut-diag-', cutClassList('res://b.gd'));
  await withAServerOn(project, async (_server, call) => {
    const first = await call('script_diagnostics', { scriptPath: 'res://c.gd' });
    assert.ok(first.includes(UNREADABLE_LIST_REBUILT), first);
    const second = await call('script_diagnostics', { scriptPath: 'res://c.gd' });
    assert.ok(!second.includes('could not read the class list'), second);
    assert.match(second, /"clean":\s*true/);
  });
}

/**
 * The engine skips every entry of a list written before 4.4, which lacks is_abstract and is_tool,
 * so it knows none of the classes such a list names. A call on it rebuilds the list and says so.
 */
export async function testAClassListWrittenBefore44IsRebuilt(): Promise<void> {
  const before44 = alphaBetaList('res://b.gd').replaceAll('"is_abstract": false,\n"is_tool": false,\n', '');
  const project = projectOverAClassList('gdharness-list-43-', before44);
  await withAServerOn(project, async (_server, call) => {
    assert.deepEqual(staleClassNames(project), []);
    const first = await call('editor_classes', NODE2D_INHERITANCE);
    assert.ok(first.includes(UNREADABLE_LIST_REBUILT), first);
    assert.match(
      readFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'utf8'),
      /"is_tool": false/,
    );
    const second = await call('editor_classes', NODE2D_INHERITANCE);
    assert.ok(!second.includes('could not read the class list'), second);
  });
}

/**
 * A class list the engine cannot read and no rebuild can write is rebuilt once, not after every
 * operation, and each answer meanwhile says the rebuild failed.
 */
export async function testAClassListNoRebuildCanWriteIsTriedOnce(): Promise<void> {
  const project = projectOverAClassList('gdharness-cut-locked-', cutClassList('res://b.gd'));
  const listFile = join(project, '.godot', 'global_script_class_cache.cfg');
  chmodSync(listFile, 0o444);
  try {
    await withAServerOn(
      project,
      async (server, call) => {
        for (const round of [1, 2, 3]) {
          const answer = await call('editor_classes', NODE2D_INHERITANCE);
          assert.ok(answer.includes(UNREADABLE_LIST_NOT_REBUILT), `call ${round}: ${answer}`);
        }
        assert.equal(server.stderr.split('Running refresh_class_cache in').length - 1, 1, server.stderr);
        chmodSync(listFile, 0o644);
      },
      { GDHARNESS_DEBUG: '1' },
    );
  } finally {
    if (existsSync(listFile)) {
      chmodSync(listFile, 0o644);
    }
  }
}

/**
 * A class list the engine loads without a top-level `list` gives it no class either: a byte order
 * mark or a stray word joins the key's name, and a section header above it moves it out of the top
 * level. The engine skips every entry of a list written before 4.4, which lacks is_abstract and
 * is_tool. The rebuild answers every class it writes as added, and says the list could not be read.
 */
export async function testARebuildOverAListLoadedWithoutItsKeyAnswersEveryClassAdded(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('keyless class list regression skipped (Godot not found)');
    return;
  }
  const whole = alphaBetaList('res://b.gd');
  for (const [what, list] of [
    ['a byte order mark', `﻿${whole}`],
    ['a stray word', `junk\n${whole}`],
    ['a section header', `[classes]\n${whole}`],
    ['a list written before 4.4', whole.replaceAll('"is_abstract": false,\n"is_tool": false,\n', '')],
  ] as const) {
    const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-keyless-list-'));
    try {
      writeTree(project, {
        'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Keyless"\n',
        'a.gd': 'class_name Alpha\nvar x := 1\n',
        'b.gd': 'class_name Beta\nvar x := 1\n',
        '.godot/global_script_class_cache.cfg': list,
      });
      const outcome = await rebuildClassList(godotPath, project);
      assert.ok(outcome.ok, JSON.stringify(outcome));
      const { added, removed, changed, unreadableList } = outcome.payload;
      assert.deepEqual(
        { added, removed, changed, unreadableList },
        { added: ['Alpha', 'Beta'], removed: [], changed: [], unreadableList: true },
        what,
      );
    } finally {
      sweep(project);
    }
  }
}

/**
 * A rebuild over a cut list naming a class whose script is gone answers that class removed, as the
 * text of the list held it, though the engine never did.
 */
export async function testARebuildOverACutListAnswersAGoneScriptsClassRemoved(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('cut list gone class regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-cut-gone-'));
  try {
    const whole = godotClassList([
      ['Alpha', 'RefCounted', 'res://a.gd'],
      ['Beta', 'RefCounted', 'res://b.gd'],
      ['Gamma', 'RefCounted', 'res://gone.gd'],
    ]);
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="CutGone"\n',
      'a.gd': 'class_name Alpha\nvar x := 1\n',
      'b.gd': 'class_name Beta\nvar x := 1\n',
      '.godot/global_script_class_cache.cfg': `${whole.slice(0, whole.lastIndexOf(']'))}\n`,
    });
    const outcome = await rebuildClassList(godotPath, project);
    assert.ok(outcome.ok, JSON.stringify(outcome));
    const { added, removed, changed, unreadableList } = outcome.payload;
    assert.deepEqual(
      { added, removed, changed, unreadableList },
      { added: ['Alpha', 'Beta'], removed: ['Gamma'], changed: [], unreadableList: true },
    );
  } finally {
    sweep(project);
  }
}

/**
 * A rebuild over a class list the engine cannot read answers every class it writes as added, the
 * one whose listed script is gone too, and says the list could not be read.
 */
export async function testARebuildOverAListTheEngineCannotReadAnswersEveryClassAdded(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('unreadable class list regression skipped (Godot not found)');
    return;
  }
  for (const [betaFile, betaAt] of [
    ['b.gd', 'res://b.gd'],
    ['b2.gd', 'res://b.gd'],
  ] as const) {
    const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-cut-rebuilt-'));
    try {
      writeTree(project, {
        'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="CutRebuilt"\n',
        'a.gd': 'class_name Alpha\nvar x := 1\n',
        [betaFile]: 'class_name Beta\nvar x := 1\n',
        '.godot/global_script_class_cache.cfg': cutClassList(betaAt),
      });
      const outcome = await rebuildClassList(godotPath, project);
      assert.ok(outcome.ok, JSON.stringify(outcome));
      const { added, removed, changed, unreadableList } = outcome.payload;
      assert.deepEqual(
        { added, removed, changed, unreadableList },
        { added: ['Alpha', 'Beta'], removed: [], changed: [], unreadableList: true },
        `Beta declared in ${betaFile}`,
      );
      assert.deepEqual(staleClassNames(project), []);
    } finally {
      sweep(project);
    }
  }
}

/** The answer project_import refresh_classes renders names a twice-declared class and how to mend it. */
export async function testTheRebuildsAnswerSaysHowToMendATwiceDeclaredClass(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('twice-declared answer regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-twice-answer-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-twice-answer-rt-'));
  writeTree(project, {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="TwiceAnswer"\n',
    's1.gd': 'class_name Delta\nvar x := 1\n',
    'a/s2.gd': 'class_name Delta\nvar x := 1\n',
  });
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtimeDir },
  });
  try {
    await server.initialize('twice-answer');
    const response = await server.request(
      'tools/call',
      { name: 'project_import', arguments: { projectPath: project, op: 'refresh_classes' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const answered = parseTextContent(response);
    assert.ok(answered !== null, textOf(response) ?? JSON.stringify(response));
    assert.deepEqual(get(answered, 'twiceDeclared'), [
      twiceDeclaredAnswer('Delta', ['res://a/s2.gd', 'res://s1.gd'], 'res://s1.gd'),
    ]);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}

/**
 * A rescan that brings a class in reloads the scripts naming it.
 *
 * The scan updates what the editor knows about files, not what it has compiled from them, so a
 * script extending a new base class, compiled while the editor could not see the class, went on
 * reporting "Could not find base class" after the rescan answered clean. Measured downstream, where
 * reloading the one script by hand cleared it.
 *
 * The fixture editor cannot see the class until it scans. One script extends it and reloads, one
 * uses it as a type and refuses to reload, one declares it, one only carries a word like it, one
 * names it in a comment and in strings only, and a @tool script uses it. The reloads asked for are
 * exactly the two plain scripts using it in code, and the @tool one is named as left alone. A
 * comment naming a class once had the editor addon's own tool executor reloaded mid-call, and the
 * Linux editor died of it. A second scan brings nothing in and reloads nothing, so a server
 * reloading on every scan fails there.
 */
export async function testARescanReloadsWhatNamesAClassItBroughtIn(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot') },
  });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-brought-in-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    writeFileSync(join(project, 'base.gd'), 'class_name PlannedRun\nextends Node\n');
    writeFileSync(join(project, 'planned_test.gd'), 'extends PlannedRun\n');
    writeFileSync(join(project, 'uses.gd'), 'extends Node\n\nvar run: PlannedRun\n');
    // Refused the way the editor addon refuses one that does not compile: a call that ran, with
    // Godot's error and the readings of the copy it kept.
    writeFileSync(join(project, 'refuses.gd'), 'extends Node\n\nvar run: PlannedRun\n');
    writeFileSync(join(project, 'other.gd'), 'extends Node\n\nvar planned := 1\n');
    // The name in prose and in text only, which is not a use: reloading on a comment is how the
    // editor addon's own tool executor was reloaded mid-call and took a Linux editor down.
    writeFileSync(
      join(project, 'note.gd'),
      'extends Node\n# PlannedRun is described here\nvar label := "PlannedRun"\nvar doc := """\nPlannedRun\n"""\n',
    );
    // A use in a @tool script, which runs inside the editor and is left for a restart, and one whose
    // @tool shares its line with another annotation, which is a tool script all the same.
    writeFileSync(join(project, 'tooling.gd'), '@tool\nextends Node\n\nvar run: PlannedRun\n');
    writeFileSync(
      join(project, 'marked.gd'),
      '@icon("res://icon.svg") @tool\nextends Node\n\nvar run: PlannedRun\n',
    );
    const cache = join(project, '.godot', 'global_script_class_cache.cfg');
    const cached = 'list=[{\n"class": &"PlannedRun",\n"path": "res://base.gd"\n}]\n';
    writeFileSync(cache, cached);

    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });

    // Blind to the new class until a scan, which is the state a class written while another engine
    // imported it leaves the editor in. The scan brings it in and writes the cache from the list.
    let holds: string[] = [];
    const reloadsAskedFor: string[] = [];
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      if (tool === 'rescan_filesystem' && args['statusOnly'] !== true) {
        holds = ['PlannedRun'];
        writeFileSync(cache, cached);
      }
      if (tool === 'reload_script') {
        reloadsAskedFor.push(...reloadsNamed(args));
        socket.send(JSON.stringify(reloadRequestReply(args, message['id'])));
        return;
      }
      // Nothing held behind its file, as the editor addon answers for scripts it compiled from disk.
      const result =
        tool === 'rescan_filesystem'
          ? { ok: true, scanning: false, importing: false, pending: false }
          : tool === 'scripts_behind'
            ? { ok: true, behind: [], unsavedInEditor: [] }
            : { ok: true, classes: holds };
      socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
    });
    socket.send(JSON.stringify(greeting(project)));
    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    const scanned = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project },
    });
    const said = textOf(scanned) ?? JSON.stringify(scanned);
    const answer = parseTextContent(scanned);
    assert.deepEqual(asArray(get(answer, 'broughtIn') ?? []).map(String), ['PlannedRun'], said);
    assert.deepEqual(
      reloadsAskedFor,
      ['res://base.gd', 'res://planned_test.gd', 'res://refuses.gd', 'res://uses.gd'],
      `the script declaring the class, then the scripts naming it, and not one that does not name it: ${said}`,
    );
    assert.deepEqual(
      asArray(get(answer, 'dependentsReloaded') ?? []).map(String),
      ['res://planned_test.gd'],
      said,
    );
    const notReloaded = asArray(get(answer, 'dependentsNotReloaded') ?? []);
    const problemOf = (script: string): string =>
      text(get(notReloaded.find((one) => get(one, 'scriptPath') === script) ?? {}, 'problem'));
    assert.deepEqual(
      notReloaded.map((one) => [text(get(one, 'scriptPath')), get(one, 'tool') ?? false]),
      [
        ['res://marked.gd', true],
        ['res://refuses.gd', false],
        ['res://tooling.gd', true],
        ['res://uses.gd', false],
      ],
      said,
    );
    // Answered as a call that ran, and still not a reload: the methods it carries are what the copy
    // kept, and counting them as reloaded is the mistake this guards.
    assert.equal(
      problemOf('res://refuses.gd'),
      'it did not compile: Godot answered error 43, Parse error. The editor holds none of what it is compiled against, PlannedRun (res://base.gd), behind its file, so no stale copy is what it fails on.',
      said,
    );
    for (const tool of ['res://marked.gd', 'res://tooling.gd']) {
      assert.match(problemOf(tool), /a @tool script, which runs inside the editor/, said);
    }
    assert.match(problemOf('res://uses.gd'), /the fixture editor refused it/, said);
    assert.equal(get(answer, 'ok'), false, `an editor still holding a stale compile is not ok: ${said}`);
    // Each with the remedy that fits it: reloadScript for the two it tried, which refuses a @tool
    // script and so is never offered for one.
    const note = text(get(answer, 'note'));
    assert.match(
      note,
      /res:\/\/refuses\.gd, res:\/\/uses\.gd, res:\/\/marked\.gd, res:\/\/tooling\.gd name them and could not be reloaded/,
      said,
    );
    assert.match(
      note,
      /For res:\/\/refuses\.gd, res:\/\/uses\.gd: editor_rescan with reloadScript on each, or editor_launch restart\./,
      said,
    );
    assert.match(
      note,
      /For res:\/\/marked\.gd, res:\/\/tooling\.gd, @tool scripts, which run inside the editor and are not reloaded from inside a call: editor_launch restart\./,
      said,
    );

    // The same refusal asked for by name: the readings of the copy it kept, and the class the file
    // names as the one to reload first.
    const asked = parseTextContent(
      await server.request('tools/call', {
        name: 'editor_rescan',
        arguments: { projectPath: project, reloadScript: 'res://refuses.gd', listMembers: true },
      }),
    );
    assert.equal(
      get(asked, 'reloadProblem'),
      'res://refuses.gd did not compile: Godot answered error 43, Parse error. The copy the editor holds was compiled again from the text it was built from, which puts it back as it was, with the members it held before, which listMembers lists. script_diagnostics on it gives the errors. The editor holds none of what it is compiled against, PlannedRun (res://base.gd), behind its file, so no stale copy is what it fails on.',
      JSON.stringify(asked),
    );
    assert.deepEqual(
      [
        get(asked, 'heldBeforeReload'),
        get(asked, 'heldConstantsBeforeReload'),
        get(asked, 'reloadedMethods'),
      ],
      [['run_once'], ['MAX'], undefined],
      `the readings of the copy it kept, and nothing claimed as reloaded: ${JSON.stringify(asked)}`,
    );
    // #775: a reload asked for by name that did not happen is not ok, whichever way it failed, and
    // one that did happen still is. uses.gd is refused the way a script that is not there is: as a
    // failed call with its reason.
    assert.equal(
      get(asked, 'ok'),
      false,
      `a named reload that did not compile is not ok: ${JSON.stringify(asked)}`,
    );
    const refusedByName = parseTextContent(
      await server.request('tools/call', {
        name: 'editor_rescan',
        arguments: { projectPath: project, reloadScript: 'res://uses.gd' },
      }),
    );
    assert.match(
      String(get(refusedByName, 'reloadProblem')),
      /the fixture editor refused it/,
      JSON.stringify(refusedByName),
    );
    assert.equal(
      get(refusedByName, 'ok'),
      false,
      `nor is one the editor refused: ${JSON.stringify(refusedByName)}`,
    );
    const reloadedByName = parseTextContent(
      await server.request('tools/call', {
        name: 'editor_rescan',
        arguments: { projectPath: project, reloadScript: 'res://planned_test.gd' },
      }),
    );
    assert.deepEqual(
      [get(reloadedByName, 'ok'), get(reloadedByName, 'reloadProblem')],
      [true, undefined],
      `and one that reloaded is ok: ${JSON.stringify(reloadedByName)}`,
    );
    assert.equal(get(reloadedByName, 'reloadedAs'), undefined, JSON.stringify(reloadedByName));
    const recased = parseTextContent(
      await server.request('tools/call', {
        name: 'editor_rescan',
        arguments: { projectPath: project, reloadScript: 'res://Planned_Test.gd' },
      }),
    );
    assert.deepEqual(
      [get(recased, 'reloadedAs'), get(recased, 'methodsHeld')],
      ['res://planned_test.gd', 1],
      `a path in another case says which spelling was reloaded: ${JSON.stringify(recased)}`,
    );
    // #947: a reload answers with what it changed, not with every member twice. A script's reload
    // answered two lists of about six hundred constants around the one enum member it added.
    const grown = parseTextContent(
      await server.request('tools/call', {
        name: 'editor_rescan',
        arguments: { projectPath: project, reloadScript: 'res://grown.gd' },
      }),
    );
    assert.deepEqual(
      Object.fromEntries(
        [
          'methodsHeld',
          'methodsAdded',
          'methodsRemoved',
          'constantsHeld',
          'constantsAdded',
          'constantsRemoved',
          'reloadedMethods',
          'reloadedConstants',
          'heldBeforeReload',
          'heldConstantsBeforeReload',
        ].map((field) => [field, get(grown, field)]),
      ),
      {
        methodsHeld: 2,
        methodsAdded: ['sell'],
        methodsRemoved: [],
        constantsHeld: 3,
        constantsAdded: ['Effect.RESALE_GROWS'],
        constantsRemoved: [],
        reloadedMethods: undefined,
        reloadedConstants: undefined,
        heldBeforeReload: undefined,
        heldConstantsBeforeReload: undefined,
      },
      JSON.stringify(grown),
    );
    const listed = parseTextContent(
      await server.request('tools/call', {
        name: 'editor_rescan',
        arguments: { projectPath: project, reloadScript: 'res://grown.gd', listMembers: true },
      }),
    );
    assert.deepEqual(
      [get(listed, 'heldBeforeReload'), get(listed, 'reloadedConstants'), get(listed, 'constantsAdded')],
      [['run_once'], ['Effect.SPENDS', 'Effect.RESALE_GROWS', 'MAX'], ['Effect.RESALE_GROWS']],
      `and the whole lists when asked for, beside what changed: ${JSON.stringify(listed)}`,
    );
    // #1343: several at once, as a refresh note names them, each answered as one script is.
    const several = parseTextContent(
      await server.request('tools/call', {
        name: 'editor_rescan',
        arguments: { projectPath: project, reloadScript: ['res://grown.gd', 'base.gd'] },
      }),
    );
    const reloads = asArray(get(several, 'reloads'));
    assert.deepEqual(
      reloads.map((one) => [
        get(one, 'scriptPath'),
        get(one, 'ok'),
        get(one, 'methodsAdded'),
        get(one, 'constantsAdded'),
      ]),
      [
        ['res://grown.gd', true, ['sell'], ['Effect.RESALE_GROWS']],
        ['base.gd', false, undefined, undefined],
      ],
      JSON.stringify(several),
    );
    assert.match(
      String(get(reloads[1], 'reloadProblem')),
      /^res:\/\/base\.gd did not compile/,
      JSON.stringify(several),
    );
    assert.deepEqual(
      [get(several, 'ok'), get(several, 'methodsAdded'), get(several, 'reloadProblem')],
      [false, undefined, undefined],
      `one that failed fails the call, and nothing is answered beside the scan for a list: ${JSON.stringify(several)}`,
    );
    // The declaring script asked for without res://. Its file names only its own class, which is not
    // one to reload first: spelled this way it passed for one, and the script was told to reload itself.
    const ownClass = parseTextContent(
      await server.request('tools/call', {
        name: 'editor_rescan',
        arguments: { projectPath: project, reloadScript: 'base.gd' },
      }),
    );
    assert.match(
      String(get(ownClass, 'reloadProblem')),
      /^res:\/\/base\.gd did not compile/,
      JSON.stringify(ownClass),
    );
    assert.equal(
      get(ownClass, 'reloadedAs'),
      undefined,
      `a path given without res:// is not a different spelling: ${JSON.stringify(ownClass)}`,
    );

    // A @tool script asked for by name is refused before the editor is asked, as the dependents are,
    // the one-line annotation included.
    for (const tool of ['res://tooling.gd', 'res://marked.gd']) {
      const before = reloadsAskedFor.length;
      const refusedTool = parseTextContent(
        await server.request('tools/call', {
          name: 'editor_rescan',
          arguments: { projectPath: project, reloadScript: tool },
        }),
      );
      assert.equal(
        get(refusedTool, 'reloadProblem'),
        `${tool} is a @tool script, which runs inside the editor, so it is not reloaded from inside a call: editor_launch restart recompiles it.`,
        JSON.stringify(refusedTool),
      );
      assert.equal(reloadsAskedFor.length, before, `and the editor is not asked to reload ${tool}`);
      assert.equal(get(refusedTool, 'ok'), false, JSON.stringify(refusedTool));
    }
    assert.doesNotMatch(
      String(get(ownClass, 'reloadProblem')),
      /If they deny a member of PlannedRun/,
      `a script is not told to reload its own class first: ${JSON.stringify(ownClass)}`,
    );

    // Nothing brought in the second time, so nothing is reloaded and the scan is clean.
    const reloadsSoFar = reloadsAskedFor.length;
    const again = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project },
    });
    const second = parseTextContent(again);
    assert.equal(
      reloadsAskedFor.length,
      reloadsSoFar,
      `a scan bringing nothing in reloads nothing: ${textOf(again)}`,
    );
    assert.equal(get(second, 'ok'), true, textOf(again) ?? '');
    assert.equal(get(second, 'broughtIn'), undefined, textOf(again) ?? '');
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

/** A rescan that brought 130 classes in: what it answered and the reloads each request named. */
interface BatchedRescan {
  readonly answer: unknown;
  readonly said: string;
  readonly requests: string[][];
  readonly declaring: string[];
  readonly naming: string[];
}

/**
 * A rescan bringing 130 classes in, more than one reload request carries, with four scripts naming
 * the first. The fixture editor serves one request at a time, as the editor's main thread does,
 * and spends [param costMs] on each script a reload names. [param answerWaitMs] sets the server's
 * answer wait.
 */
async function aRescanBringingIn130Classes(costMs: number, answerWaitMs?: number): Promise<BatchedRescan> {
  const port = await reservePort();
  const server = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(port),
      GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
      ...(answerWaitMs === undefined ? {} : { GDHARNESS_ANSWER_WAIT_MS: String(answerWaitMs) }),
    },
  });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-batched-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    mkdirSync(join(project, 'kit'), { recursive: true });
    const names = Array.from({ length: 130 }, (_, index) => `Batched${String(index).padStart(3, '0')}`);
    for (const name of names) {
      writeFileSync(
        join(project, 'kit', `${name.toLowerCase()}.gd`),
        `class_name ${name}\nextends RefCounted\n`,
      );
    }
    const naming = ['res://u0.gd', 'res://u1.gd', 'res://u2.gd', 'res://u3.gd'];
    for (const script of naming) {
      writeFileSync(join(project, script.slice('res://'.length)), 'extends Node\n\nvar run: Batched000\n');
    }
    const cache = join(project, '.godot', 'global_script_class_cache.cfg');
    const cached = `list=[${names.map((name) => `{\n"class": &"${name}",\n"path": "res://kit/${name.toLowerCase()}.gd"\n}`).join(', ')}]\n`;
    writeFileSync(cache, cached);

    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });

    let holds: string[] = [];
    const requests: string[][] = [];
    let serving = Promise.resolve();
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      const answer = async (): Promise<void> => {
        let result: Record<string, unknown> = { ok: true, classes: holds };
        if (tool === 'rescan_filesystem') {
          if (args['statusOnly'] !== true) {
            holds = names;
            writeFileSync(cache, cached);
          }
          result = { ok: true, scanning: false, importing: false, pending: false };
        } else if (tool === 'reload_script') {
          const asked = reloadsNamed(args);
          requests.push(asked);
          await delay(costMs * asked.length);
          result = reloadsAnswered(
            args,
            asked.map((script) => ({ ok: true, script, methods: [] })),
          );
        }
        socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
      };
      serving = serving.then(answer);
    });
    socket.send(JSON.stringify(greeting(project)));
    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    const scanned = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project },
    });
    const declaring = names.map((name) => `res://kit/${name.toLowerCase()}.gd`);
    const said = textOf(scanned) ?? JSON.stringify(scanned);
    return { answer: parseTextContent(scanned), said, requests, declaring, naming };
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

/**
 * A rescan bringing in more classes than one reload request carries sends every declaring script
 * once, in order, before the scripts naming them. A build leaving out the last script of every
 * request passed every other rescan regression, since each has a single declaring script.
 */
export async function testARescanReloadsEveryDeclaringScriptOnceInOrder(): Promise<void> {
  const { answer, said, requests, declaring, naming } = await aRescanBringingIn130Classes(0);
  assert.deepEqual(requests.flat(), [...declaring, ...naming], said);
  assert.ok(
    requests.length > 2 && requests.every((asked) => asked.length <= 64),
    `130 scripts in requests of at most 64: ${JSON.stringify(requests.map((asked) => asked.length))}`,
  );
  assert.equal(get(answer, 'ok'), true, said);
}

/**
 * A list of reloads gets the answer wait of each script in it. Waited for as one, a list of 64
 * scripts at 40 ms each ran past a one-second wait: the server sent the next list while the editor
 * was still on the first, and the scripts naming the classes timed out behind them, answered as
 * not reloaded though every one compiled.
 */
export async function testAListOfSlowReloadsIsWaitedOut(): Promise<void> {
  const { answer, said, naming } = await aRescanBringingIn130Classes(40, 1000);
  assert.equal(get(answer, 'ok'), true, said);
  assert.deepEqual(asArray(get(answer, 'dependentsReloaded') ?? []).map(String), naming, said);
  assert.equal(get(answer, 'dependentsNotReloaded'), undefined, said);
}

/** The scripts a reload_script request names, one under scriptPath or a list under scriptPaths. */
function reloadsNamed(args: Record<string, unknown>): string[] {
  const listed = args['scriptPaths'];
  return Array.isArray(listed) ? listed.map(String) : [String(args['scriptPath'])];
}

/** The result of a reload_script request from each script's own [param answers], in the form asked. */
function reloadsAnswered(
  args: Record<string, unknown>,
  answers: Record<string, unknown>[],
): Record<string, unknown> {
  return Array.isArray(args['scriptPaths']) ? { ok: true, reloads: answers } : (answers[0] ?? {});
}

/** The fixture editor's whole reply to a reload_script request, one script or a list. */
function reloadRequestReply(args: Record<string, unknown>, id: unknown): Record<string, unknown> {
  const replies = reloadsNamed(args).map((scriptPath) => reloadScriptReply(scriptPath, id));
  if (!Array.isArray(args['scriptPaths'])) {
    return replies[0] ?? {};
  }
  // A script the editor refuses alone is one refused entry in a list.
  const entries = replies.map((reply) =>
    reply['success'] === true && isRecord(reply['result'])
      ? reply['result']
      : { ok: false, error: reply['error'] },
  );
  return { type: 'tool_result', id, success: true, result: reloadsAnswered(args, entries) };
}

/** The fixture editor's answer to reload_script: refused, uncompiled, under the spelling on disk, grown or empty. */
function reloadScriptReply(scriptPath: string, id: unknown): Record<string, unknown> {
  const uncompiled = {
    ok: true,
    failed: 43,
    failedAs: 'Parse error',
    restored: true,
    heldBefore: ['run_once'],
    methods: ['run_once'],
    heldConstantsBefore: ['MAX'],
    constants: ['MAX'],
  };
  if (scriptPath === 'res://uses.gd') {
    return { type: 'tool_result', id, success: false, error: 'the fixture editor refused it' };
  }
  // base.gd refused as asked for without res://, the spelling reloadScript also takes.
  // And one in another case than the file, answered under the spelling on disk as
  // the editor addon answers it.
  let result: Record<string, unknown> = { ok: true, methods: [] };
  if (scriptPath === 'res://refuses.gd' || scriptPath === 'base.gd') {
    result = uncompiled;
  } else if (scriptPath === 'res://Planned_Test.gd') {
    result = { ok: true, script: 'res://planned_test.gd', methods: ['run_once'] };
  } else if (scriptPath === 'res://grown.gd') {
    result = {
      ok: true,
      heldBefore: ['run_once'],
      methods: ['run_once', 'sell'],
      heldConstantsBefore: ['Effect.SPENDS', 'MAX'],
      constants: ['Effect.SPENDS', 'Effect.RESALE_GROWS', 'MAX'],
    };
  }
  return { type: 'tool_result', id, success: true, result };
}

/**
 * A script that fails to compile against a class the editor holds behind its file has that class
 * reloaded first, and is tried again.
 *
 * Reported downstream: an addon update added a class, and gave another a constant and a static
 * method, both used by the loader. The rescan brought the new class in, and the loader would not
 * reload. The answer said the loader named the new classes and could not be reloaded, which sent
 * the caller after classes that were fine. The editor still held the changed class as it was before
 * the update. Reloading it and then the loader cleared it, four calls later.
 *
 * The fixture editor holds manifest.gd behind its file until it is reloaded, and fails the loader
 * while it does. A loader broken in itself is still refused, and its problem says no script it is
 * compiled against was held behind, so a pass that reloads nothing first and blames nothing fails.
 */
export async function testAScriptFailingOnAClassHeldBehindIsReloadedAfterIt(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot') },
  });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-behind-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    mkdirSync(join(project, 'kit'), { recursive: true });
    writeFileSync(
      join(project, 'kit', 'manifest.gd'),
      'class_name ToolManifest\nextends RefCounted\n\nconst REFUSED := 1\n\n\nstatic func who_of() -> int:\n\treturn 0\n',
    );
    writeFileSync(join(project, 'kit', 'menu.gd'), 'class_name ToolMenu\nextends RefCounted\n');
    writeFileSync(
      join(project, 'kit', 'loader.gd'),
      'extends Node\n\nvar menu: ToolMenu\n\n\nfunc _ready() -> void:\n\tprint(ToolManifest.REFUSED, ToolManifest.who_of())\n',
    );
    const cache = join(project, '.godot', 'global_script_class_cache.cfg');
    const entry = (name: string, path: string): string => `{\n"class": &"${name}",\n"path": "${path}"\n}`;
    writeFileSync(cache, `list=[${entry('ToolManifest', 'res://kit/manifest.gd')}]\n`);

    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });

    let holds = ['ToolManifest'];
    let manifestBehind = true;
    let loaderBroken = false;
    let behindRefused = false;
    const reloadsAskedFor: string[] = [];
    const behindAskedOf: string[][] = [];
    /** The answer to a reload of one script, which the manifest's own reload ends the wait on. */
    const answerAReload = (scriptPath: string): Record<string, unknown> => {
      reloadsAskedFor.push(scriptPath);
      if (scriptPath === 'res://kit/manifest.gd') {
        manifestBehind = false;
        return {
          ok: true,
          script: scriptPath,
          heldBefore: [],
          methods: ['who_of'],
          heldConstantsBefore: [],
          constants: ['REFUSED'],
        };
      }
      if (manifestBehind || loaderBroken) {
        return {
          ok: true,
          script: scriptPath,
          failed: 43,
          failedAs: 'Parse error',
          restored: true,
          heldBefore: ['_ready'],
          methods: ['_ready'],
          heldConstantsBefore: [],
          constants: [],
        };
      }
      return { ok: true, script: scriptPath, heldBefore: ['_ready'], methods: ['_ready'] };
    };
    /** The answer to one call. A scan brings the menu class in and writes the cache from the list. */
    const answerACall = (tool: string, args: Record<string, unknown>): Record<string, unknown> => {
      if (tool === 'rescan_filesystem' && args['statusOnly'] !== true) {
        holds = ['ToolManifest', 'ToolMenu'];
        writeFileSync(
          cache,
          `list=[${entry('ToolManifest', 'res://kit/manifest.gd')}, ${entry('ToolMenu', 'res://kit/menu.gd')}]\n`,
        );
        return { ok: true, scanning: false, importing: false, pending: false };
      }
      if (tool === 'rescan_filesystem' || tool === 'scan_status') {
        return { ok: true, scanning: false, importing: false, pending: false };
      }
      if (tool === 'scripts_behind') {
        const asked = asArray(args['scriptPaths']).map(String);
        behindAskedOf.push(asked);
        return {
          ok: true,
          behind: manifestBehind ? asked.filter((path) => path === 'res://kit/manifest.gd') : [],
          unsavedInEditor: [],
        };
      }
      if (tool === 'reload_script') {
        return reloadsAnswered(args, reloadsNamed(args).map(answerAReload));
      }
      return { ok: true, classes: holds };
    };
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      const result = answerACall(tool, args);
      if (tool === 'scripts_behind' && behindRefused) {
        socket.send(
          JSON.stringify({
            type: 'tool_result',
            id: message['id'],
            success: false,
            error: 'a stand-in refusal',
          }),
        );
        return;
      }
      socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
    });
    socket.send(JSON.stringify(greeting(project)));
    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');
    const rescan = async (more: Record<string, unknown> = {}): Promise<{ said: string; answer: unknown }> => {
      const response = await server.request('tools/call', {
        name: 'editor_rescan',
        arguments: { projectPath: project, ...more },
      });
      return { said: textOf(response) ?? JSON.stringify(response), answer: parseTextContent(response) };
    };
    const manifestFirst = {
      scriptPath: 'res://kit/manifest.gd',
      reloadedFor: 'res://kit/loader.gd',
      methodsAdded: ['who_of'],
      constantsAdded: ['REFUSED'],
    };

    const scanned = await rescan();
    assert.deepEqual(
      reloadsAskedFor,
      ['res://kit/menu.gd', 'res://kit/loader.gd', 'res://kit/manifest.gd', 'res://kit/loader.gd'],
      `the new class, the loader, then the class it is compiled against, then the loader again: ${scanned.said}`,
    );
    assert.deepEqual(
      behindAskedOf,
      [['res://kit/manifest.gd', 'res://kit/menu.gd']],
      `the editor is asked about every script the loader is compiled against: ${scanned.said}`,
    );
    assert.deepEqual(get(scanned.answer, 'reloadedFirst'), [manifestFirst], scanned.said);
    assert.deepEqual(get(scanned.answer, 'dependentsReloaded'), ['res://kit/loader.gd'], scanned.said);
    assert.equal(get(scanned.answer, 'dependentsNotReloaded'), undefined, scanned.said);
    assert.equal(get(scanned.answer, 'ok'), true, scanned.said);

    // A loader broken in itself, with nothing held behind: still refused, and nothing blamed.
    loaderBroken = true;
    reloadsAskedFor.length = 0;
    const broken = await rescan({ reloadScript: 'res://kit/loader.gd' });
    assert.deepEqual(reloadsAskedFor, ['res://kit/loader.gd'], broken.said);
    assert.match(
      text(get(broken.answer, 'reloadProblem')),
      / The editor holds none of what it is compiled against, ToolManifest \(res:\/\/kit\/manifest\.gd\), ToolMenu \(res:\/\/kit\/menu\.gd\), behind their files, so no stale copy is what it fails on\.$/,
      broken.said,
    );
    assert.equal(get(broken.answer, 'reloadedFirst'), undefined, broken.said);
    assert.equal(get(broken.answer, 'ok'), false, broken.said);

    // And by name, with the class behind again: reloaded first, then the loader.
    loaderBroken = false;
    manifestBehind = true;
    reloadsAskedFor.length = 0;
    const byName = await rescan({ reloadScript: 'res://kit/loader.gd' });
    assert.deepEqual(
      reloadsAskedFor,
      ['res://kit/loader.gd', 'res://kit/manifest.gd', 'res://kit/loader.gd'],
      byName.said,
    );
    assert.deepEqual(get(byName.answer, 'reloadedFirst'), [manifestFirst], byName.said);
    assert.deepEqual(
      [get(byName.answer, 'ok'), get(byName.answer, 'reloadProblem')],
      [true, undefined],
      byName.said,
    );

    // An editor that will not say what it holds behind is said to, rather than read as holding
    // nothing: the refusal left the problem with no word on the scripts the loader is built on. The
    // advice on order stays beside it, since reading the errors is then the one way to find such a
    // class.
    loaderBroken = true;
    behindRefused = true;
    reloadsAskedFor.length = 0;
    const unasked = await rescan({ reloadScript: 'res://kit/loader.gd' });
    assert.deepEqual(reloadsAskedFor, ['res://kit/loader.gd'], unasked.said);
    assert.match(
      text(get(unasked.answer, 'reloadProblem')),
      / Whether the editor holds the scripts it is compiled against behind their files could not be checked: the editor would not say: a stand-in refusal\. If they deny a member of \w+ .*that its file declares, the editor's copy of that class is behind: reload that class first with reloadScript and then this script, the order that cleared it in the one project that has met this\.$/,
      unasked.said,
    );
    assert.equal(get(unasked.answer, 'ok'), false, unasked.said);
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

/**
 * project_import refresh_classes says what its own engine could not know, and what the editor holds
 * behind its files.
 *
 * Reported downstream: the rebuild's engine loaded the old class list when it started and compiled
 * the autoloads against it after answering, so an autoload depending on a class the rebuild had just
 * added failed there, and the answer said that correct autoload did not compile and every run would
 * start without it until it was fixed. A fresh engine compiled it cleanly. The same answer said
 * nothing of a changed class the editor still held in its old shape.
 *
 * guard.gd uses the class the rebuild adds and broken.gd names nothing that exists, so the second
 * engine has to clear the one and keep the other: a note that drops every "did not compile" passes
 * the first and fails the second.
 */
export async function testARebuildSaysWhatItsOwnEngineCouldNotKnow(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('rebuild engine staleness regression skipped (Godot not found)');
    return;
  }
  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: godotPath } });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-rebuild-stale-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[autoload]\n\nGuard="*res://boot/guard.gd"\nBroken="*res://boot/broken.gd"\n',
    );
    mkdirSync(join(project, '.godot'), { recursive: true });
    mkdirSync(join(project, 'kit'), { recursive: true });
    mkdirSync(join(project, 'boot'), { recursive: true });
    writeFileSync(join(project, 'kit', 'manifest.gd'), 'class_name ToolManifest\nextends RefCounted\n');
    writeFileSync(join(project, 'kit', 'menu.gd'), 'class_name ToolMenu\nextends RefCounted\n');
    writeFileSync(
      join(project, 'boot', 'guard.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tprint(ToolMenu.new())\n',
    );
    writeFileSync(
      join(project, 'boot', 'broken.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tprint(NoSuchThing)\n',
    );
    writeFileSync(
      join(project, '.godot', 'global_script_class_cache.cfg'),
      'list=[{\n"base": &"RefCounted",\n"class": &"ToolManifest",\n"icon": "",\n"is_abstract": false,\n"is_tool": false,\n"language": &"GDScript",\n"path": "res://kit/manifest.gd"\n}]\n',
    );
    await server.initialize('regression-test');
    const refresh = async (): Promise<{ said: string; answer: unknown }> => {
      const response = await server.request(
        'tools/call',
        { name: 'project_import', arguments: { projectPath: project, op: 'refresh_classes' } },
        180_000,
      );
      return { said: textOf(response) ?? JSON.stringify(response), answer: parseTextContent(response) };
    };

    const rebuilt = await refresh();
    assert.deepEqual(get(rebuilt.answer, 'staleInThisEngine'), ['ToolMenu'], rebuilt.said);
    const note = text(get(rebuilt.answer, 'engine_messages_after_answer_note'));
    assert.match(
      note,
      /^The engine that rebuilt the class list loaded the old one when it started, which did not hold ToolMenu, and compiled the autoloads against it after answering, so its errors naming that class are its own and not the scripts'\. A second engine started on the rebuilt list ran the autoloads and reported what is under autoloadsOnTheRebuiltList\./,
      rebuilt.said,
    );
    assert.match(note, /res:\/\/boot\/broken\.gd did not compile/, rebuilt.said);
    assert.doesNotMatch(note, /res:\/\/boot\/guard\.gd did not compile/, rebuilt.said);
    const recompiled = asArray(get(rebuilt.answer, 'autoloadsOnTheRebuiltList')).map((one) =>
      text(get(one, 'text')),
    );
    assert.ok(
      recompiled.some((line) => line.includes('NoSuchThing')),
      `the second engine still reports what is broken: ${rebuilt.said}`,
    );
    assert.ok(
      !recompiled.some((line) => line.includes('ToolMenu')),
      `and not the class it now knows: ${rebuilt.said}`,
    );

    // With an editor holding ToolManifest compiled from an older text: no change to the list, and
    // named all the same.
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    let behindRefused = false;
    let menuBehind = false;
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      if (tool === 'scripts_behind' && behindRefused) {
        socket.send(
          JSON.stringify({
            type: 'tool_result',
            id: message['id'],
            success: false,
            error: 'a stand-in refusal',
          }),
        );
        return;
      }
      const result =
        tool === 'scripts_behind'
          ? {
              ok: true,
              behind: asArray(args['scriptPaths'])
                .map(String)
                .filter(
                  (path) => path === 'res://kit/manifest.gd' || (menuBehind && path === 'res://kit/menu.gd'),
                ),
              unsavedInEditor: [],
            }
          : tool === 'global_classes'
            ? { ok: true, classes: ['ToolManifest', 'ToolMenu'] }
            : { ok: true, scanning: false, importing: false, pending: false };
      socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
    });
    socket.send(JSON.stringify(greeting(project)));
    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');
    const withEditor = await refresh();
    assert.deepEqual(
      get(withEditor.answer, 'heldBehindInEditor'),
      [{ className: 'ToolManifest', scriptPath: 'res://kit/manifest.gd' }],
      withEditor.said,
    );
    assert.match(
      text(get(withEditor.answer, 'note')),
      /The editor holds ToolManifest compiled from a text its file no longer has.*editor_rescan with reloadScript set to res:\/\/kit\/manifest\.gd reloads it/,
      withEditor.said,
    );
    // The list the second rebuild started with held ToolMenu, so nothing is its engine's own.
    assert.equal(get(withEditor.answer, 'staleInThisEngine'), undefined, withEditor.said);

    // An editor that will not say what it holds behind is said not to have, rather than answered
    // as holding nothing: a check that timed out read the same as a clean project.
    behindRefused = true;
    const unasked = await refresh();
    assert.deepEqual(
      [get(unasked.answer, 'heldBehindInEditor'), get(unasked.answer, 'heldBehindUnchecked')],
      [undefined, 'the editor would not say: a stand-in refusal'],
      unasked.said,
    );

    // #1343: two behind are one call, given as the list reloadScript takes.
    behindRefused = false;
    menuBehind = true;
    const twoBehind = await refresh();
    assert.match(
      text(get(twoBehind.answer, 'note')),
      /The editor holds ToolManifest, ToolMenu compiled from texts their files no longer have.*editor_rescan with reloadScript set to \["res:\/\/kit\/manifest\.gd","res:\/\/kit\/menu\.gd"\] reloads each,/,
      twoBehind.said,
    );
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

/**
 * A rescan the editor does not answer in time is a busy editor, and what its scan brings in is
 * reloaded by the next rescan.
 *
 * Reported downstream: a kit install put a new class into an addon folder of a project whose hidden
 * editor had been up for eight hours, and editor_rescan came back as an error, "timed out after
 * 30000ms", with a scan ending a moment after the call was sent. A hidden editor imports what a
 * scan finds on the thread that answers, so nothing answers until the import is over. The scripts
 * naming the class were never reloaded, since the rescan had given up, and by the next rescan the
 * editor held the class and nothing marked it as new: diagnostics read it undeclared until a
 * restart.
 *
 * The fixture editor imports what a scan finds by holding every request until the import is over,
 * and holds a list without the class until then. The first import outlasts the rescan, and the
 * second rescan has to reload the script naming the class although its own scan brought nothing
 * in. A third reloads nothing, so a server reloading on every scan fails there. A fourth is given
 * room for an import longer than the wait for any one answer, so its start and its first look at
 * the scan both go unanswered, and it has to finish the job itself.
 */
export async function testARescanTheEditorDidNotAnswerIsFinishedByTheNext(): Promise<void> {
  const port = await reservePort();
  // Every wait below is set against the wait for one answer, shortened from its thirty seconds.
  const server = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(port),
      GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
      GDHARNESS_ANSWER_WAIT_MS: '3000',
    },
  });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-unanswered-scan-'));
  let editor: WebSocket | null = null;
  const editorPid = 424_242;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    mkdirSync(join(project, 'addons', 'kit', 'licences'), { recursive: true });
    writeFileSync(
      join(project, 'addons', 'kit', 'licences', 'licences.gd'),
      'class_name SharedLicences\nextends RefCounted\n',
    );
    writeFileSync(
      join(project, 'gate.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tprint(SharedLicences)\n',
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
    // The classes the editor holds, and what its next scan imports: a scan that finds something sets
    // off an import that holds every request until it is over, and the requests are then answered
    // in order, as an editor importing on the thread that answers answers them.
    let holds: string[] = [];
    let imports: { classes: string[]; ms: number } | null = null;
    let importing = false;
    const held: Array<() => void> = [];
    let completed = 1;
    let startsAskedFor = 0;
    const reloadsAskedFor: string[] = [];
    const finishImport = (brought: readonly string[]): void => {
      importing = false;
      holds = [...holds, ...brought];
      for (const answerHeld of held.splice(0)) {
        answerHeld();
      }
    };
    /** How to answer a call that is no scan asked for. */
    const respondToAnotherCall = (
      tool: string,
      args: Record<string, unknown>,
      answer: (result: Record<string, unknown>) => void,
    ): (() => void) => {
      if (tool === 'rescan_filesystem' || tool === 'scan_status') {
        return () => {
          answer({ ok: true, scanning: false, importing: false, scansCompleted: completed });
        };
      }
      if (tool === 'global_classes') {
        return () => {
          answer({ ok: true, classes: holds });
        };
      }
      return () => {
        if (tool === 'reload_script') {
          reloadsAskedFor.push(...reloadsNamed(args));
        }
        answer({ ok: true, methods: [] });
      };
    };
    /** Counts a scan asked for and returns how to answer it, or null after holding the answer for the import it begins. */
    const respondToAScanAsked = (answer: (result: Record<string, unknown>) => void): (() => void) | null => {
      startsAskedFor += 1;
      const before = completed;
      completed += 1;
      const respond = (): void => {
        answer({
          ok: true,
          started: true,
          scanning: false,
          importing: false,
          scansCompletedBefore: before,
          scansCompleted: before + 1,
        });
      };
      const found = imports;
      imports = null;
      if (found === null) {
        return respond;
      }
      importing = true;
      held.push(respond);
      if (Number.isFinite(found.ms)) {
        setTimeout(() => {
          finishImport(found.classes);
        }, found.ms);
      }
      return null;
    };
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      const answer = (result: Record<string, unknown>): void => {
        socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
      };
      let respond: () => void;
      if (tool === 'rescan_filesystem' && args['statusOnly'] !== true) {
        const scanRespond = respondToAScanAsked(answer);
        if (scanRespond === null) {
          return;
        }
        respond = scanRespond;
      } else {
        respond = respondToAnotherCall(tool, args, answer);
      }
      if (importing) {
        held.push(respond);
      } else {
        respond();
      }
    });
    socket.send(JSON.stringify(greeting(project, { editor_pid: editorPid })));
    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    const rescan = async (budget?: number): Promise<{ said: string; answer: unknown }> => {
      const response = await server.request(
        'tools/call',
        {
          name: 'editor_rescan',
          arguments: { projectPath: project, ...(budget === undefined ? {} : { timeoutMs: budget }) },
        },
        (budget ?? 30_000) + 60_000,
      );
      return { said: textOf(response) ?? JSON.stringify(response), answer: parseTextContent(response) };
    };

    // An import longer than the whole wait.
    imports = { classes: ['SharedLicences'], ms: Number.POSITIVE_INFINITY };
    const unanswered = await rescan(5_000);
    assert.equal(startsAskedFor, 1, `the scan was asked for: ${unanswered.said}`);
    assert.equal(
      get(unanswered.answer, 'stillWorking'),
      true,
      `an unanswered start is a busy editor: ${unanswered.said}`,
    );
    assert.equal(get(unanswered.answer, 'ok'), false, unanswered.said);
    assert.match(
      text(get(unanswered.answer, 'note')),
      /took the rescan in and did not answer it.*Scripts naming SharedLicences, which the editor could not see before this scan/,
      unanswered.said,
    );
    assert.deepEqual(
      readClassNote(project)?.unseenBeforeAnUnfinishedScan,
      { editorPid, classes: ['SharedLicences'] },
      'and what the editor could not see is noted for the next server, against this editor',
    );
    assert.deepEqual(reloadsAskedFor, [], 'nothing is reloaded while the scan is not known to be over');

    // Asked again while that import is still going, so the question whether the editor is busy goes
    // unanswered as well: an editor importing, to be waited out rather than scanned over.
    setTimeout(() => {
      finishImport(['SharedLicences']);
    }, 8_000);
    const finished = await rescan(20_000);
    assert.ok(
      asNumber(get(finished.answer, 'waitedForEditorScanMs') ?? 0) >= 6_000,
      `the import is waited out before the scan is asked for: ${finished.said}`,
    );
    assert.deepEqual(
      asArray(get(finished.answer, 'broughtIn') ?? []).map(String),
      ['SharedLicences'],
      `the class the unanswered scan brought in is counted by the next: ${finished.said}`,
    );
    assert.deepEqual(
      reloadsAskedFor,
      ['res://addons/kit/licences/licences.gd', 'res://gate.gd'],
      `and the script declaring it is reloaded, then the script naming it: ${finished.said}`,
    );
    assert.equal(get(finished.answer, 'ok'), true, finished.said);
    assert.equal(
      readClassNote(project)?.unseenBeforeAnUnfinishedScan,
      undefined,
      'and the note is taken down once the scan is seen to be over',
    );

    const again = await rescan();
    assert.deepEqual(
      reloadsAskedFor,
      ['res://addons/kit/licences/licences.gd', 'res://gate.gd'],
      `a scan bringing nothing in reloads nothing: ${again.said}`,
    );
    assert.equal(get(again.answer, 'broughtIn'), undefined, again.said);

    // An import shorter than a wait given room for it, and longer than the wait for one answer:
    // the start and the first look at the scan both go unanswered, and the rescan finishes the job
    // itself once the editor is free.
    mkdirSync(join(project, 'addons', 'kit', 'spots'), { recursive: true });
    writeFileSync(
      join(project, 'addons', 'kit', 'spots', 'spots.gd'),
      'class_name SharedSpots\nextends RefCounted\n',
    );
    writeFileSync(
      join(project, 'board.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tprint(SharedSpots)\n',
    );
    imports = { classes: ['SharedSpots'], ms: 7_000 };
    const outlasted = await rescan(15_000);
    assert.equal(
      get(outlasted.answer, 'stillWorking'),
      false,
      `the wait outlasts the import: ${outlasted.said}`,
    );
    assert.deepEqual(
      asArray(get(outlasted.answer, 'broughtIn') ?? []).map(String),
      ['SharedSpots'],
      `and counts what the import brought in: ${outlasted.said}`,
    );
    assert.deepEqual(
      reloadsAskedFor,
      [
        'res://addons/kit/licences/licences.gd',
        'res://gate.gd',
        'res://addons/kit/spots/spots.gd',
        'res://board.gd',
      ],
      `and reloads the script declaring it, then the script naming it: ${outlasted.said}`,
    );
    assert.equal(get(outlasted.answer, 'ok'), true, outlasted.said);
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

/**
 * A repair that could not run is not reported as one.
 *
 * The editor writes the class cache at the end of a scan from the list it is holding, not from the
 * files, so an editor blind to a class the cache holds writes a cache without it over the correct
 * one. Downstream, an editor that had been short of the file since it started lost six classes to
 * one rescan. The answer now rebuilds the cache from the files rather than telling the caller to,
 * and names what came back under `cacheRestored`.
 *
 * The rebuild is a headless engine, so it is a thing that can fail: no engine on the machine, a
 * project it will not open, a script that no longer declares the class. Claiming the repair anyway
 * would be the same fault this whole area keeps producing, an answer accurate enough to be believed
 * and not accurate enough to be right, and worse than the loss because a caller who reads
 * `cacheRestored` stops looking. This server has no engine, so the rebuild cannot run, and what is
 * asserted is that the loss is named, the repair is not claimed, and `ok` is false.
 *
 * A scan that loses nothing sits beside it, because a server that had stopped scanning at all would
 * satisfy the first half on its own.
 */
export async function testARepairThatCouldNotRunIsNotReported(): Promise<void> {
  const port = await reservePort();
  const server = new ServerProcess({
    // Named rather than left to the machine: with an engine on PATH the rebuild would run and the
    // case would be asserting the opposite of what it says, on some machines only.
    env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot') },
  });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-shortening-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    writeFileSync(join(project, 'hero.gd'), 'class_name Hero\nextends Node\n');
    writeFileSync(join(project, 'squire.gd'), 'class_name Squire\nextends Node\n');
    writeFileSync(
      join(project, '.godot', 'global_script_class_cache.cfg'),
      'list=[{\n"class": &"Hero",\n"path": "res://hero.gd"\n}, {\n"class": &"Squire",\n"path": "res://squire.gd"\n}]\n',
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

    const cache = join(project, '.godot', 'global_script_class_cache.cfg');
    let scans = 0;
    // The editor is holding one of the two classes the cache holds, which is the state that costs
    // the other one. Told to hold both, the same editor is one a scan takes nothing from.
    let holds = ['Hero'];
    // What the editor holds once it has scanned, when the scan changes it: the engine registers a
    // script's class by removing whatever it held for that path first, so a renamed class_name is
    // replaced rather than kept.
    let holdsAfterScan: string[] | null = null;
    const declaredAt: Record<string, string> = { Page: 'res://squire.gd' };
    let stillScanning = false;
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      // The polls that follow a scan carry statusOnly and start nothing, so counting them would
      // say a scan happened when what happened was a look at one. The scan itself writes the cache
      // from the list this editor is holding, which is the whole of what the real one does to it.
      if (tool === 'rescan_filesystem' && args['statusOnly'] !== true) {
        scans += 1;
        holds = holdsAfterScan ?? holds;
        // At the path the script is at, as the editor writes it: an entry at a path that is not on
        // disk is a ghost the scan takes out, and a stand-in that spelt the path with a capital was
        // one on the Linux leg alone.
        const entries = holds.map(
          (name) =>
            `{\n"class": &"${name}",\n"path": "${declaredAt[name] ?? `res://${name.toLowerCase()}.gd`}"\n}`,
        );
        writeFileSync(cache, `list=[${entries.join(', ')}]\n`);
      }
      const result =
        tool === 'rescan_filesystem'
          ? {
              ok: true,
              scanning: stillScanning && args['statusOnly'] === true,
              importing: false,
              pending: false,
            }
          : { ok: true, classes: holds };
      socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
    });
    socket.send(JSON.stringify(greeting(project)));

    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    const shortened = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project },
    });
    const said = textOf(shortened) ?? JSON.stringify(shortened);
    const lost = parseTextContent(shortened);
    assert.deepEqual(asArray(get(lost, 'cacheLost') ?? []).map(String), ['Squire'], said);
    assert.equal(get(lost, 'cacheRestored'), undefined, `with no repair claimed: ${said}`);
    assert.equal(get(lost, 'ok'), false, `and the call is not a success: ${said}`);
    assert.match(text(get(lost, 'note')), /editor_launch restart/, `saying what to do: ${said}`);
    assert.equal(scans, 1, `the scan itself did happen: ${said}`);

    // An editor holding everything the cache holds writes the same list back, so there is nothing
    // to lose and nothing to repair. Without this, a server that had stopped scanning would satisfy
    // every assertion above.
    holds = ['Hero', 'Squire'];
    writeFileSync(
      cache,
      'list=[{\n"class": &"Hero",\n"path": "res://hero.gd"\n}, {\n"class": &"Squire",\n"path": "res://squire.gd"\n}]\n',
    );
    const kept = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project },
    });
    const answer = parseTextContent(kept);
    assert.equal(get(answer, 'ok'), true, `a scan that takes nothing is clean: ${textOf(kept)}`);
    assert.equal(get(answer, 'cacheLost'), undefined, `with nothing lost: ${textOf(kept)}`);
    assert.equal(scans, 2, `and it was asked for again: ${textOf(kept)}`);

    // A class the caller renamed on disk leaves the cache on the scan, which is the scan being
    // right. It was read as a loss: the call failed, the note said every engine would report the
    // class unknown, and the editor was marked as one whose scans lose classes, which turned the
    // later remedies into restarts for the rest of its life.
    writeFileSync(join(project, 'squire.gd'), 'class_name Page\nextends Node\n');
    holdsAfterScan = ['Hero', 'Page'];
    const renamed = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project },
    });
    const afterRename = parseTextContent(renamed);
    assert.equal(scans, 3, `the scan ran: ${textOf(renamed)}`);
    assert.match(readFileSync(cache, 'utf8'), /&"Page"/, 'and wrote the renamed class');
    assert.equal(get(afterRename, 'cacheLost'), undefined, `a renamed class is not lost: ${textOf(renamed)}`);
    assert.equal(get(afterRename, 'ok'), true, `and the scan is clean: ${textOf(renamed)}`);
    assert.equal(get(afterRename, 'note'), undefined, `with nothing to tell: ${textOf(renamed)}`);

    // A scan still running when the budget ends has checked nothing afterwards, so it has brought
    // nothing in. Every class the editor could not see before was named as brought in, which a
    // caller reading that field alone takes for classes that now resolve.
    holdsAfterScan = null;
    holds = ['Hero'];
    stillScanning = true;
    const unfinished = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project, timeoutMs: 1500 },
    });
    const cut = parseTextContent(unfinished);
    assert.equal(get(cut, 'stillWorking'), true, `the scan was still going: ${textOf(unfinished)}`);
    assert.equal(get(cut, 'broughtIn'), undefined, `and brought nothing in yet: ${textOf(unfinished)}`);
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

/**
 * The remedy the diagnostics offer for a class the editor has not loaded knows which editor it is.
 *
 * On a healthy editor `editor_rescan` loads the class, measured in the editor tier. An editor whose
 * scan writes a class cache shorter than the file holds a list behind the files and writes it
 * again on every scan, so the same rescan loads nothing there. Its own answer says not to rescan
 * again until a restart. Downstream, a new `class_name` went through both in order: the rescan
 * answered `cacheLost` and `cacheRestored` with that note, the diagnostics on a script using the
 * class still could not resolve it and their `staleAnalysis` sent the caller back to the rescan,
 * and only the restart cleared it. The two tools disagreed about one state and the caller read
 * both.
 *
 * The server that saw the scan lose classes is the one that knows, so it writes the editor's pid
 * into the project's class note: the same diagnostics say restart on that editor, from the server
 * that saw it and from the one that replaces that server at the next reconnect, and say rescan
 * again once a restarted editor, with a new pid, has dialled in. The cache is put back by hand
 * here where the rebuild would have put it, since this server has no engine. What is under test
 * is the sentence, which turns on the loss having been seen and not on how the cache came back.
 */
export async function testTheDiagnosticsRemedyKnowsAnEditorThatWritesAShortList(): Promise<void> {
  await withFakeLanguageServer(
    (uri) => uri,
    async (lspPort) => {
      const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-short-list-'));
      const sockets: WebSocket[] = [];
      const servers: ServerProcess[] = [];
      // Live processes standing in for the editor and for the editor once restarted. The server
      // reads the command line of the pid an editor greets with, to tell a one-shot run from an
      // editor, so a made-up pid is whatever process holds that number on the machine: one started
      // with -s or --quit turns the editor away, and it never reaches the server.
      const standIns: ChildProcess[] = [];
      const anEditorProcess = (): number => {
        const standIn = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          stdio: 'ignore',
        });
        standIns.push(standIn);
        assert.ok(typeof standIn.pid === 'number', 'the fixture needs a live process for each editor');
        return standIn.pid;
      };
      const firstEditor = anEditorProcess();
      const restartedEditor = anEditorProcess();
      const startServer = async (): Promise<{ server: ServerProcess; port: number }> => {
        const port = await reservePort();
        const server = new ServerProcess({
          env: {
            GDHARNESS_BRIDGE_PORT: String(port),
            GDHARNESS_LSP_PORT: String(lspPort),
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        servers.push(server);
        await server.initialize('regression-test');
        return { server, port };
      };
      try {
        writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
        mkdirSync(join(project, '.godot'), { recursive: true });
        writeFileSync(join(project, 'hero.gd'), 'class_name Hero\nextends Node\n');
        // Named for the diagnostic the stand-in language server publishes about every file.
        writeFileSync(join(project, 'missing.gd'), 'class_name Missing\nextends Node\n');
        writeFileSync(join(project, 'user.gd'), 'extends Node\n\nvar missing: Missing = Missing.new()\n');
        const cache = join(project, '.godot', 'global_script_class_cache.cfg');
        const whole =
          'list=[{\n"class": &"Hero",\n"path": "res://hero.gd"\n}, {\n"class": &"Missing",\n"path": "res://missing.gd"\n}]\n';
        writeFileSync(cache, whole);

        // The editor holds Hero alone, so a scan writes a cache without Missing.
        const holds = ['Hero'];
        /** The answer to one call: a scan writes the cache from what the editor holds. */
        const answerAsAnEditorHoldingHeroAlone = (
          tool: string,
          args: Record<string, unknown>,
        ): Record<string, unknown> => {
          if (tool === 'rescan_filesystem' && args['statusOnly'] !== true) {
            const entries = holds.map(
              (name) => `{\n"class": &"${name}",\n"path": "res://${name.toLowerCase()}.gd"\n}`,
            );
            writeFileSync(cache, `list=[${entries.join(', ')}]\n`);
          }
          return tool === 'rescan_filesystem'
            ? { ok: true, scanning: false, importing: false, pending: false }
            : { ok: true, classes: holds };
        };
        const dialIn = async (server: ServerProcess, port: number, editorPid: number): Promise<void> => {
          const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
          sockets.push(socket);
          await new Promise<void>((settle, reject) => {
            socket.once('open', () => {
              settle();
            });
            socket.once('error', reject);
          });
          socket.on('message', (raw: Buffer) => {
            const message: unknown = JSON.parse(String(raw));
            if (!isRecord(message) || message['type'] !== 'tool_invoke') {
              return;
            }
            const tool = String(message['tool']);
            const args = isRecord(message['args']) ? message['args'] : {};
            const result = answerAsAnEditorHoldingHeroAlone(tool, args);
            socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
          });
          socket.send(JSON.stringify(greeting(project, { editor_pid: editorPid })));
          let known = false;
          for (let waited = 0; waited < 10_000 && !known; waited += 100) {
            await delay(100);
            const status = parseTextContent(
              await server.request('tools/call', { name: 'editor_status', arguments: {} }),
            );
            known = get(status, 'editor', 'editorPid') === editorPid;
          }
          assert.ok(
            known,
            `the editor with pid ${editorPid} should have reached the server, or this proves nothing: ${server.stderr.slice(-2000)}`,
          );
        };
        const diagnose = async (server: ServerProcess): Promise<unknown> =>
          parseTextContent(
            await server.request('tools/call', {
              name: 'script_diagnostics',
              arguments: { projectPath: project, scriptPath: 'res://user.gd' },
            }),
          );
        const unresolved = [{ type: 'Missing', declaredIn: 'res://missing.gd', inTheClassCache: true }];
        const offersTheRescan = /editor_rescan clears it, measured against a real editor/;
        const offersTheRestart =
          /editor_rescan will not clear it here: this editor wrote the class cache from a list shorter than the file on its last scan and writes the same list on every scan, so editor_launch restart is what loads it\./;

        const first = await startServer();
        await dialIn(first.server, first.port, firstEditor);
        const before = await diagnose(first.server);
        assert.deepEqual(
          get(before, 'typesTheEditorHasNotLoaded'),
          unresolved,
          `the class is declared, cached and unresolved: ${JSON.stringify(before)}`,
        );
        assert.match(
          text(get(before, 'staleAnalysis')),
          offersTheRescan,
          `before any scan has lost anything, the rescan is the remedy: ${JSON.stringify(before)}`,
        );

        const scanned = parseTextContent(
          await first.server.request('tools/call', {
            name: 'editor_rescan',
            arguments: { projectPath: project },
          }),
        );
        assert.deepEqual(
          asArray(get(scanned, 'cacheLost') ?? []).map(String),
          ['Missing'],
          `the scan wrote the short list: ${JSON.stringify(scanned)}`,
        );
        writeFileSync(cache, whole);

        const afterLoss = await diagnose(first.server);
        assert.deepEqual(
          get(afterLoss, 'typesTheEditorHasNotLoaded'),
          unresolved,
          `still declared, cached and unresolved: ${JSON.stringify(afterLoss)}`,
        );
        assert.match(
          text(get(afterLoss, 'staleAnalysis')),
          offersTheRestart,
          `on the editor that lost it, the remedy is the restart: ${JSON.stringify(afterLoss)}`,
        );
        assert.equal(
          readClassNote(project)?.shortListEditorPid,
          firstEditor,
          `and the editor is written into the project's note: ${readFileSync(classNotePath(project), 'utf8')}`,
        );

        // The server is replaced, as at every reconnect, while the same editor stays up: the
        // replacement has seen no scan and answers from the note.
        sockets[0]?.close();
        await first.server.stop();
        const second = await startServer();
        await dialIn(second.server, second.port, firstEditor);
        const replaced = await diagnose(second.server);
        assert.match(
          text(get(replaced, 'staleAnalysis')),
          offersTheRestart,
          `a replacement server on the same editor still says restart: ${JSON.stringify(replaced)}`,
        );

        // A restarted editor is a new process with a new pid, and starts clean.
        sockets[1]?.close();
        await delay(1100);
        await dialIn(second.server, second.port, restartedEditor);
        const restarted = await diagnose(second.server);
        assert.match(
          text(get(restarted, 'staleAnalysis')),
          offersTheRescan,
          `a restarted editor is offered the rescan again: ${JSON.stringify(restarted)}`,
        );
      } finally {
        for (const socket of sockets) {
          socket.terminate();
        }
        for (const server of servers) {
          await server.stop();
        }
        for (const standIn of standIns) {
          standIn.kill();
        }
        sweep(project);
      }
    },
  );
}

/**
 * A class whose script was gone when the editor wrote the cache is not the editor's loss.
 *
 * Issue #607, from a project that took a script away with `git stash` and put it back with `stash
 * pop` while the editor was open. The editor wrote the cache while the file was gone, which was
 * the right list at the time, and `refresh_classes` read the class going missing between two
 * rebuilds as an editor writing a short list: it said to restart, marked the editor as one whose
 * rescan loses classes, and so said the rescan would not reach it. A plain rescan did.
 *
 * The two are told apart by the script being newer than the cache the editor last wrote. The times
 * are set here rather than left to the clock, so the case does not depend on how finely a file
 * system records them. The case above keeps the other side: a script older than the short write.
 */
export async function testAClassWhoseScriptCameBackIsNotTheEditorsLoss(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('restored class regression skipped (Godot not found)');
    return;
  }

  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: godotPath } });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-restored-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    writeFileSync(join(project, 'shop.gd'), 'class_name Shop\nextends Node\n');
    const balance = join(project, 'balance.gd');
    writeFileSync(balance, 'class_name Balance\nextends Node\n');
    const cache = join(project, '.godot', 'global_script_class_cache.cfg');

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
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const result =
        String(message['tool']) === 'rescan_filesystem'
          ? { ok: true, scanning: false, importing: false, pending: false }
          : { ok: true, classes: ['Shop'] };
      socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
    });
    socket.send(JSON.stringify(greeting(project)));
    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    const refresh = async (): Promise<unknown> =>
      parseTextContent(
        await server.request(
          'tools/call',
          { name: 'project_import', arguments: { projectPath: project, op: 'refresh_classes' } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
    // A first rebuild, so there is a last rebuild holding Balance to lose it from.
    const first = await refresh();
    assert.deepEqual(
      [...(cachedClasses(project)?.keys() ?? [])].toSorted(),
      ['Balance', 'Shop'],
      JSON.stringify(first),
    );

    // The stash: the script goes, and the editor writes the list it sees, which is right.
    rmSync(balance);
    writeFileSync(cache, 'list=[{\n"class": &"Shop",\n"path": "res://shop.gd"\n}]\n');
    const hourAgo = Date.now() / 1000 - 3600;
    utimesSync(cache, hourAgo, hourAgo);
    // The pop: the script is written again, after the cache.
    writeFileSync(balance, 'class_name Balance\nextends Node\n');

    const second = await refresh();
    const said = JSON.stringify(second);
    assert.deepEqual(asArray(get(second, 'lostSinceLastRebuild') ?? []).map(String), ['Balance'], said);
    assert.match(
      text(get(second, 'note')),
      /Balance left the cache while its script was gone: the script is newer than the cache the editor last wrote, so it listed what was on disk then\. editor_rescan picks it up\./,
      said,
    );
    assert.doesNotMatch(text(get(second, 'note')), /editor_launch restart is what/, said);
    // And the editor is not remembered as one that loses classes, which is what turned the remedy
    // for what it cannot see into the restart.
    const kept = readClassNote(project);
    assert.ok(kept !== null, `a note is there to say so: ${said}`);
    assert.equal(kept.shortListEditorPid, undefined, said);
    assert.match(text(get(second, 'note')), /editor_rescan does, on its own/, said);
  } finally {
    editor?.close();
    await server.stop();
    sweep(project);
  }
}

/**
 * A scan that shortened the class cache has it rebuilt from the files.
 *
 * The other half of the case above, and the one that needs a real engine, because the rebuild is a
 * headless engine reading the scripts. Here rather than in the editor tier because the editor tier
 * cannot ask for the loss: whether a running editor has taken a newly written file in before
 * anybody tells it to scan is not the same on every platform, so on one of them the scan keeps
 * everything and the repair never runs. A fixture editor holding a short list produces the loss on
 * every platform, every time, which is what a repair has to be asserted against.
 */
export async function testAShortenedCacheIsRebuilt(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('cache rebuild regression skipped (Godot not found)');
    return;
  }

  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: godotPath } });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-rebuilt-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    writeFileSync(join(project, 'hero.gd'), 'class_name Hero\nextends Node\n');
    writeFileSync(join(project, 'squire.gd'), 'class_name Squire\nextends Node\n');
    const cache = join(project, '.godot', 'global_script_class_cache.cfg');
    // In the form an editor writes, since the engine skips an entry that lacks any of its keys.
    const heroOnly = godotClassList([['Hero', 'Node', 'res://hero.gd']]);
    writeFileSync(
      cache,
      godotClassList([
        ['Hero', 'Node', 'res://hero.gd'],
        ['Squire', 'Node', 'res://squire.gd'],
      ]),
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
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      if (tool === 'rescan_filesystem' && args['statusOnly'] !== true) {
        writeFileSync(cache, heroOnly);
      }
      const result =
        tool === 'rescan_filesystem'
          ? { ok: true, scanning: false, importing: false, pending: false }
          : { ok: true, classes: ['Hero'] };
      socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
    });
    socket.send(JSON.stringify(greeting(project)));

    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    // Before any scan: a rebuild that finds the file already right names the class the editor is
    // not holding, and with no loss seen yet the remedy is the rescan.
    const refresh = async (): Promise<unknown> =>
      parseTextContent(
        await server.request(
          'tools/call',
          { name: 'project_import', arguments: { projectPath: project, op: 'refresh_classes' } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
    const first = await refresh();
    assert.deepEqual(
      asArray(get(first, 'unseenByEditor') ?? []).map((one) => get(one, 'className')),
      ['Squire'],
      `the editor is not holding Squire: ${JSON.stringify(first)}`,
    );
    assert.equal(
      get(first, 'lostSinceLastRebuild'),
      undefined,
      `and nothing has been lost yet: ${JSON.stringify(first)}`,
    );
    assert.match(text(get(first, 'note')), /editor_rescan does, on its own/, JSON.stringify(first));

    // The editor saves, which writes the cache from the list it holds: no scan, no call here,
    // just the file getting shorter between two rebuilds. Downstream this put the same six classes
    // into classes.added on every test run of an afternoon, with nothing saying whose doing it was.
    writeFileSync(cache, heroOnly);
    const second = await refresh();
    assert.deepEqual(
      asArray(get(second, 'added') ?? []).map(String),
      ['Squire'],
      `the rebuild puts the class back: ${JSON.stringify(second)}`,
    );
    assert.deepEqual(
      asArray(get(second, 'lostSinceLastRebuild') ?? []).map(String),
      ['Squire'],
      `and says it had been there after the last rebuild: ${JSON.stringify(second)}`,
    );
    assert.match(
      text(get(second, 'note')),
      /^The cache held Squire after the last rebuild and not when this one began, so the editor holding this project wrote it without it in between: it holds a list shorter than the files and writes that list on every save and scan, and each rebuild puts it back\. editor_launch restart is what ends it\. The cache on disk is right now/,
      `naming the editor as the writer, ahead of what it cannot see: ${JSON.stringify(second)}`,
    );
    assert.match(
      text(get(second, 'note')),
      /editor_rescan will not reach it either on this editor/,
      `and the remedy for what it cannot see is the restart from here on: ${JSON.stringify(second)}`,
    );

    const scanned = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project },
    });
    const answer = parseTextContent(scanned);
    const said = textOf(scanned) ?? JSON.stringify(scanned);
    assert.deepEqual(asArray(get(answer, 'cacheLost') ?? []).map(String), ['Squire'], said);
    assert.deepEqual(asArray(get(answer, 'cacheRestored') ?? []).map(String), ['Squire'], said);
    // The file itself, because the answer saying it was put back is the claim under test.
    assert.ok(readFileSync(cache, 'utf8').includes('Squire'), `and the file holds it again: ${said}`);
    // Still not ok, because the editor is holding the short list and the next scan drops it again.
    assert.match(text(get(answer, 'note')), /editor_launch restart/, said);

    // The rebuild's own answer on the same editor: the class it cannot see is named, and the
    // remedy is the restart rather than the rescan that has just been measured losing it.
    const rebuilt = parseTextContent(
      await server.request(
        'tools/call',
        { name: 'project_import', arguments: { projectPath: project, op: 'refresh_classes' } },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    );
    assert.deepEqual(
      asArray(get(rebuilt, 'unseenByEditor') ?? []).map((one) => get(one, 'className')),
      ['Squire'],
      `the editor still cannot see the class the file has: ${JSON.stringify(rebuilt)}`,
    );
    assert.match(
      text(get(rebuilt, 'note')),
      /editor_rescan will not reach it either on this editor, whose last scan wrote the cache from a list shorter than the file and would again\. editor_launch restart is what loads them\./,
      `and the note does not send the caller back to the scan: ${JSON.stringify(rebuilt)}`,
    );
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

/**
 * project_info's classes, with an addon's counted unless asked for. A model-driven probe on a game
 * carrying two large addons asked for them, got 686 classes in 88 thousand characters, which the
 * harness moved out of the conversation, and went back to searching the files. 19 were the game's.
 */
export async function testTheProjectsOwnClassesAreListedAndAnAddonsCounted(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('project classes regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-classes-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-classes-rt-'));
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Classes"\n',
    'hero.gd': 'class_name Hero\nextends Node\n',
    'addons/kit/part.gd': 'class_name SharedPart\nextends RefCounted\n',
    'addons/kit/deep/whole.gd': 'class_name SharedWhole\nextends RefCounted\n',
    'addons/tool/tool.gd': 'class_name ToolMain\nextends RefCounted\n',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), content);
  }
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const info = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'project_info', arguments: { projectPath: project, include: ['classes'], ...args } },
      240_000,
    );
  const section = async (args: Record<string, unknown>): Promise<unknown[]> => {
    const answered = parseTextContent(await info(args));
    const classes = get(answered, 'classes');
    return [
      asArray(get(classes, 'classes')).map(
        (entry) => `${text(get(entry, 'name'))} ${text(get(entry, 'path'))}`,
      ),
      get(classes, 'inAddons'),
      get(classes, 'count'),
    ];
  };
  try {
    await server.initialize('classes-engine');
    assert.deepEqual(await section({}), [['Hero res://hero.gd'], { kit: 2, tool: 1 }, 4]);
    assert.deepEqual(await section({ addonClasses: ['kit'] }), [
      [
        'Hero res://hero.gd',
        'SharedPart res://addons/kit/part.gd',
        'SharedWhole res://addons/kit/deep/whole.gd',
      ],
      { tool: 1 },
      4,
    ]);
    assert.deepEqual(await section({ addonClasses: ['tool', 'kit'] }), [
      [
        'Hero res://hero.gd',
        'SharedPart res://addons/kit/part.gd',
        'SharedWhole res://addons/kit/deep/whole.gd',
        'ToolMain res://addons/tool/tool.gd',
      ],
      undefined,
      4,
    ]);
    assert.equal(
      textOf(await info({ addonClasses: ['kits'] })),
      'addonClasses names kits, and no folder of that name under res://addons declares a class. The addons declaring classes are kit, tool.',
    );
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}
