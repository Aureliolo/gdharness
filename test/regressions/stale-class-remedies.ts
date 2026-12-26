import assert from 'node:assert/strict';
import type { Contradicted } from '../../src/missing-members.js';
import { skillFiles } from '../../src/skill.js';
import type { FailedReload } from '../../src/stale-class-notes.js';
import { failedReloadNote, staleAnalysisNote, uncachedClassNote } from '../../src/stale-class-notes.js';
import { toolSpec } from '../../src/tool-definitions.js';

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
