import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hook } from '../support/editor/hook.js';
import { NAMED_CARDS, namedCardSize } from '../support/editor/scene-files.js';
import { fileText } from '../support/editor/scene-reads.js';
import type { Editor } from '../support/editor/session.js';
import { asArray, asNumber, asString, get } from '../support/json.js';

interface SaveFrame {
  front: string;
  changed: boolean;
  away: boolean;
  busy: string;
}

export async function testAShownSceneIsSavedAsTheEditorHoldsIt({ project, printed }: Editor): Promise<void> {
  const mainScene = 'res://main.tscn';
  const other = 'res://shown/other.tscn';
  const shaped = /shape = PackedVector2Array\(0, 0, 400, 300\)/;
  const card = (number: number): string => `res://shown/card_${number}.tscn`;
  const cardFile = (number: number): string => fileText(project, `shown/card_${number}.tscn`);
  const save = async (number: number, from = 'editor'): Promise<unknown> =>
    await hook(project, { op: 'save_from_editor', path: card(number), from });
  const during = async (request: Record<string, unknown>): Promise<void> => {
    await hook(project, { op: 'during', other, ...request });
  };
  const tabs = async (): Promise<{ open: unknown[]; unsaved: unknown[]; current: unknown }> => {
    const held = await hook(project, { op: 'report', path: '' });
    return {
      open: asArray(get(held, 'open')),
      unsaved: asArray(get(held, 'unsaved')),
      current: get(held, 'current'),
    };
  };
  const frames = async (): Promise<SaveFrame[]> =>
    asArray(get(await hook(project, { op: 'trace' }), 'trace')).map((frame) => ({
      front: asString(get(frame, 'front'), 'front'),
      changed: get(frame, 'changed') === true,
      away: get(frame, 'away') === true,
      busy: asString(get(frame, 'busy'), 'busy'),
    }));
  const reset = async (): Promise<void> => {
    await hook(project, { op: 'close_all', path: '' });
    await hook(project, { op: 'open', path: mainScene });
  };
  const answerOf = (saved: unknown): unknown => get(saved, 'answer');
  const refusalOf = (saved: unknown): string => {
    assert.equal(get(answerOf(saved), 'ok'), false, `the save should be refused: ${JSON.stringify(saved)}`);
    return asString(get(answerOf(saved), 'error'), 'error');
  };
  const left = async (number: number): Promise<void> => {
    const held = await tabs();
    assert.ok(!held.open.includes(card(number)), `card ${number} is in no open tab: ${JSON.stringify(held)}`);
    assert.equal(held.current, mainScene, `and the main scene is in front: ${JSON.stringify(held)}`);
  };
  const gateAfter = (saved: unknown): void => {
    assert.equal(get(saved, 'away'), false, 'and the gate is open again');
    assert.equal(get(saved, 'showing'), '', 'with nothing shown');
  };

  await reset();

  const plain = await save(1, '');
  assert.equal(
    get(answerOf(plain), 'from'),
    'file',
    `a save without from is of the file: ${JSON.stringify(plain)}`,
  );
  assert.doesNotMatch(cardFile(1), shaped, 'and stores no laid out shape');

  const closed = await save(1);
  assert.equal(
    get(answerOf(closed), 'from'),
    'editor',
    `a closed card is saved by the editor: ${JSON.stringify(closed)}`,
  );
  assert.equal(get(answerOf(closed), 'openedFirst'), true, 'which opened it first');
  assert.match(cardFile(1), shaped, 'with the shape it has once laid out');
  await left(1);
  const run = await frames();
  const inFront = run.filter((frame) => frame.front === card(1));
  const before = inFront.filter((frame) => !frame.changed).length;
  const after = inFront.filter((frame) => frame.changed).length;
  assert.ok(
    before >= 3 && after >= 3,
    `the card is in front for frames either side of the save: ${before}, ${after}`,
  );
  assert.ok(
    run.every((frame) => frame.away && frame.busy === 'saving a scene'),
    `and every call is turned away throughout: ${JSON.stringify(run)}`,
  );
  gateAfter(closed);

  await hook(project, { op: 'open', path: card(1) });
  await hook(project, { op: 'open', path: mainScene });
  const open = await save(1);
  assert.equal(
    get(answerOf(open), 'openedFirst'),
    undefined,
    `an open card was not opened first: ${JSON.stringify(open)}`,
  );
  assert.equal(get(answerOf(open), 'stillOpen'), undefined, 'nor is it held open');
  assert.ok((await tabs()).open.includes(card(1)), 'and its tab stays');
  await reset();

  await during({ when: 'front', times: 1 });
  const once = await save(2);
  assert.equal(get(once, 'fired'), true, 'the editor was switched away');
  assert.equal(
    get(answerOf(once), 'from'),
    'editor',
    `and the save still came from the editor: ${JSON.stringify(once)}`,
  );
  assert.match(cardFile(2), shaped, 'of the card laid out');
  const stray = await tabs();
  assert.ok(
    stray.unsaved.includes(other),
    `the other scene's edit is still unsaved: ${JSON.stringify(stray)}`,
  );
  assert.doesNotMatch(fileText(project, 'shown/other.tscn'), /Stray/, 'and not saved with the card');
  await reset();

  const untouched = cardFile(3);
  await during({ when: 'front', times: 3 });
  const never = await save(3);
  assert.match(refusalOf(never), /did not keep res:\/\/shown\/card_3.tscn in front/);
  assert.equal(cardFile(3), untouched, 'a refused save leaves the file');
  const refused = await tabs();
  assert.ok(!refused.open.includes(card(3)), `the card's tab is closed: ${JSON.stringify(refused)}`);
  assert.ok(refused.open.includes(other), 'the other scene stays open');
  assert.ok(refused.unsaved.includes(other), 'with its edit unsaved');
  assert.equal(refused.current, mainScene, 'the main scene is in front');
  gateAfter(never);
  await reset();

  await during({ when: 'changed', times: 1 });
  const leaving = await save(4);
  assert.equal(
    get(answerOf(leaving), 'openedFirst'),
    true,
    `the card was closed: ${JSON.stringify(leaving)}`,
  );
  assert.match(cardFile(4), shaped, 'after its shape was saved');
  await left(4);
  const away = await tabs();
  assert.ok(
    away.open.includes(other) && away.unsaved.includes(other),
    'the other scene is open with its edit',
  );
  const leave = await frames();
  const last = leave.map((frame) => frame.front).lastIndexOf(card(4));
  let reopened = last;
  while (reopened > 0 && leave[reopened - 1]?.front === card(4)) {
    reopened -= 1;
  }
  assert.equal(leave[reopened - 1]?.front, other, 'the run is of the card coming back after the switch');
  assert.ok(
    last - reopened + 1 >= 3,
    `the card is in front for frames before it is closed: ${last - reopened + 1}`,
  );
  const settled = leave.length - 1 - last;
  assert.ok(settled >= 3, `and the call goes on for frames after the close: ${settled}`);
  await reset();

  await during({ when: 'front', times: 6 });
  const kept = await save(5);
  assert.match(refusalOf(kept), /still holds res:\/\/shown\/card_5.tscn open/);
  assert.ok((await tabs()).open.includes(card(5)), 'and its tab is open');
  await reset();
  await during({ when: 'changed', times: 4 });
  const stuck = await save(6);
  assert.equal(
    get(answerOf(stuck), 'stillOpen'),
    true,
    `a card that cannot be closed is said to be open: ${JSON.stringify(stuck)}`,
  );
  assert.equal(get(answerOf(stuck), 'openedFirst'), undefined, 'and not to have been closed');
  assert.ok((await tabs()).open.includes(card(6)), 'and its tab is open');
  await reset();

  await during({ when: 'changed', act: 'poll', times: 1 });
  const polled = await save(7);
  assert.equal(get(polled, 'fired'), true, 'the poll ran');
  assert.deepEqual(
    get(polled, 'polled'),
    ['saving a scene'],
    `while the save held the card: ${JSON.stringify(polled)}`,
  );
  assert.doesNotMatch(printed(), /reloading: res:\/\/shown\/card_7\.tscn/, 'and reloaded nothing');
  await reset();

  const screen = await hook(project, { op: 'view_frames' });
  assert.equal(
    get(screen, 'changedAfter'),
    0,
    `the editor changes screen as it is asked: ${JSON.stringify(screen)}`,
  );
  assert.ok(
    asNumber(get(screen, 'returnedAfter'), 'returnedAfter') >= 3,
    'and the call returns frames later',
  );

  writeFileSync(
    join(project, 'shown', 'broken.tscn'),
    ['[gd_scene format=3]', '', '[node name="Broken" type="Node"', 'this line is no scene text', ''].join(
      '\n',
    ),
  );
  writeFileSync(
    join(project, 'shown', 'missing.tscn'),
    [
      '[gd_scene load_steps=2 format=3]',
      '',
      '[ext_resource type="PackedScene" path="res://shown/gone.tscn" id="1_gone"]',
      '',
      '[node name="Missing" type="Node"]',
      '',
      '[node name="Gone" parent="." instance=ExtResource("1_gone")]',
      '',
    ].join('\n'),
  );
  const tabsBefore = await tabs();
  const unloaded = async (name: string): Promise<string> =>
    refusalOf(
      await hook(project, { op: 'save_from_editor', path: `res://shown/${name}.tscn`, from: 'editor' }),
    );
  assert.match(await unloaded('broken'), /Failed to load/);
  assert.match(await unloaded('missing'), /gone\.tscn/);
  assert.match(await unloaded('absent'), /Scene not found/);
  assert.deepEqual(await tabs(), tabsBefore, 'a refusal opens no tab');
  assert.deepEqual(get(await hook(project, { op: 'dialogs' }), 'dialogs'), [], 'and puts up no dialog');
  await hook(project, { op: 'open', path: 'res://shown/broken.tscn' });
  let dialogs: unknown[] = [];
  for (let attempt = 0; attempt < 40 && dialogs.length === 0; attempt += 1) {
    await delay(250);
    dialogs = asArray(get(await hook(project, { op: 'dialogs', hide: true }), 'dialogs'));
  }
  assert.equal(
    dialogs.length,
    1,
    `the editor answers a broken scene with a dialog: ${JSON.stringify(dialogs)}`,
  );
  assert.deepEqual(get(await hook(project, { op: 'dialogs' }), 'dialogs'), [], 'which is hidden again');
  await reset();
}

export async function testACaptureOfASceneThatDoesNotLoadIsRefusedFirst({
  project,
  refusal,
}: Editor): Promise<void> {
  const mainScene = 'res://main.tscn';
  const card = 'res://shown/card_1.tscn';
  const cardPath = join(project, 'shown', 'card_1.tscn');
  const capture = async (name: string): Promise<string> =>
    await refusal('editor_capture', { projectPath: project, scenePath: name });
  const tabs = async (): Promise<{ open: unknown[]; current: unknown }> => {
    const held = await hook(project, { op: 'report', path: '' });
    return { open: asArray(get(held, 'open')), current: get(held, 'current') };
  };
  const reset = async (): Promise<void> => {
    await hook(project, { op: 'close_all', path: '' });
    await hook(project, { op: 'open', path: mainScene });
  };
  const noDialog = async (): Promise<void> => {
    assert.deepEqual(
      get(await hook(project, { op: 'dialogs' }), 'dialogs'),
      [],
      'the editor shows no dialog',
    );
  };
  writeFileSync(
    join(project, 'shown', 'broken.tscn'),
    ['[gd_scene format=3]', '', '[node name="Broken" type="Node"', 'this line is no scene text', ''].join(
      '\n',
    ),
  );
  writeFileSync(
    join(project, 'shown', 'missing.tscn'),
    [
      '[gd_scene load_steps=2 format=3]',
      '',
      '[ext_resource type="PackedScene" path="res://shown/gone.tscn" id="1_gone"]',
      '',
      '[node name="Missing" type="Node"]',
      '',
      '[node name="Gone" parent="." instance=ExtResource("1_gone")]',
      '',
    ].join('\n'),
  );
  await reset();
  const before = await tabs();
  assert.equal(before.current, mainScene, 'the main scene is in front');

  const refusedWith = /answered editor_capture with an error: /;
  const broken = await capture('res://shown/broken.tscn');
  assert.match(broken, refusedWith);
  assert.match(broken, /Failed to load/);
  const gone = await capture('res://shown/missing.tscn');
  assert.match(gone, refusedWith);
  assert.match(gone, /gone\.tscn/);
  const absent = await capture('res://shown/absent.tscn');
  assert.match(absent, refusedWith);
  assert.match(absent, /Scene not found/);
  assert.deepEqual(await tabs(), before, 'a refusal opens no tab');
  await noDialog();

  assert.match(gone, /Not read: \S+ names/);
  assert.match(gone, /the editor does not open the scene/);
  assert.doesNotMatch(gone, /Nothing was written/);
  assert.doesNotMatch(gone, /a save would drop/);

  assert.match(
    await capture('res://shown/card_2.tscn'),
    /needs an editor that draws, and this one runs headless/,
    'a scene that loads reaches the headless refusal',
  );
  assert.deepEqual(await tabs(), before, 'which opens no tab');

  const original = readFileSync(cardPath, 'utf8');
  try {
    await hook(project, { op: 'open', path: card });
    await hook(project, { op: 'open', path: mainScene });
    writeFileSync(cardPath, '[gd_scene format=3]\n\n[node name="Card" type="Node"\nno scene text\n');
    assert.match(
      await capture(card),
      /needs an editor that draws, and this one runs headless/,
      'a scene the editor holds is not loaded from its file',
    );
  } finally {
    writeFileSync(cardPath, original);
    await reset();
  }
  await noDialog();
}

export async function testASaveFromTheEditorIsAskedByName({ call, refusal, project }: Editor): Promise<void> {
  const mainScene = 'res://main.tscn';
  const other = 'res://shown/other.tscn';
  const card = (number: number): string => `res://named/card_${number}.tscn`;
  const cardFile = (number: number): string => fileText(project, `named/card_${number}.tscn`);
  const shaped = (number: number): RegExp => {
    const { width, height } = namedCardSize(number);
    return new RegExp(`shape = PackedVector2Array\\(0, 0, ${width}, ${height}\\)`);
  };
  const save = async (number: number, scenePath = `named/card_${number}.tscn`): Promise<unknown> =>
    await call('scene_create', { projectPath: project, op: 'save', scenePath, from: 'editor' });
  const tabs = async (): Promise<{ open: unknown[]; unsaved: unknown[]; current: unknown }> => {
    const held = await hook(project, { op: 'report', path: '' });
    return {
      open: asArray(get(held, 'open')),
      unsaved: asArray(get(held, 'unsaved')),
      current: get(held, 'current'),
    };
  };
  const reset = async (): Promise<void> => {
    await hook(project, { op: 'close_all', path: '' });
    await hook(project, { op: 'open', path: mainScene });
  };
  const closed = async (number: number): Promise<void> => {
    const held = asArray(get(await call('editor_status', {}), 'editor', 'openScenes'));
    assert.ok(!held.includes(card(number)), `card ${number} is in no open tab: ${JSON.stringify(held)}`);
  };

  await reset();

  const untouched = cardFile(1);
  assert.doesNotMatch(untouched, shaped(1), 'the card is stored with no laid out shape');
  const first = await save(1);
  assert.equal(
    get(first, 'from'),
    'editor',
    `a closed card is saved by the editor: ${JSON.stringify(first)}`,
  );
  assert.equal(get(first, 'openedFirst'), true, 'which opened it first');
  assert.equal(get(first, 'writtenBy'), 'the editor', 'and says who wrote it');
  assert.match(cardFile(1), shaped(1), 'the file holds the shape the card has once laid out');
  await closed(1);
  assert.equal((await tabs()).current, mainScene, 'and the main scene is in front again');

  writeFileSync(join(project, 'named', 'card_1.tscn'), untouched);
  await call('editor_rescan', { projectPath: project });
  const absolute = await save(1, join(project, 'named', 'card_1.tscn'));
  assert.equal(
    get(absolute, 'from'),
    'editor',
    `an absolute path is saved by the editor: ${JSON.stringify(absolute)}`,
  );
  assert.equal(get(absolute, 'scenePath'), card(1), 'as the scene the editor names');
  assert.match(cardFile(1), shaped(1), 'with its laid out shape');
  await closed(1);

  await hook(project, { op: 'edit', path: card(2), node: 'Late' });
  const front = await save(2);
  assert.equal(get(front, 'from'), 'editor', `an open card is saved by the editor: ${JSON.stringify(front)}`);
  assert.equal(get(front, 'openedFirst'), undefined, 'and was not opened for it');
  assert.equal(get(front, 'unsavedInEditor'), false, 'with nothing left unsaved');
  assert.match(cardFile(2), /\[node name="Late"/, 'the edit is in the file');
  const infront = await tabs();
  assert.ok(infront.open.includes(card(2)), 'the tab is still open');
  assert.equal(infront.current, card(2), 'and still in front');
  await reset();

  await hook(project, { op: 'edit', path: card(3), node: 'ByHand' });
  await hook(project, { op: 'open', path: mainScene });
  const behind = await save(3);
  assert.equal(
    get(behind, 'from'),
    'editor',
    `a card behind another is saved by the editor: ${JSON.stringify(behind)}`,
  );
  assert.equal(get(behind, 'openedFirst'), undefined, 'and was not opened for it');
  assert.match(cardFile(3), /\[node name="ByHand"/, 'the edit is in the file');
  const behindTabs = await tabs();
  assert.ok(behindTabs.open.includes(card(3)), 'the tab is still open');
  assert.equal(behindTabs.current, mainScene, 'and the main scene is still in front');
  await reset();

  await hook(project, { op: 'open', path: card(4) });
  await hook(project, { op: 'open', path: mainScene });
  for (const pass of [1, 2]) {
    const again = await save(4);
    assert.equal(get(again, 'from'), 'editor', `pass ${pass} is the editor's: ${JSON.stringify(again)}`);
    assert.ok((await tabs()).open.includes(card(4)), `and leaves the tab open after pass ${pass}`);
  }
  await reset();

  const shapes: Record<number, RegExp> = {};
  for (let number = 2; number <= NAMED_CARDS; number += 1) {
    shapes[number] = shaped(number);
    if (number === 4) {
      await hook(project, { op: 'during', other, when: 'front', times: 3 });
      await hook(project, { op: 'watch', path: card(4) });
      const said = await refusal('scene_create', {
        projectPath: project,
        op: 'save',
        scenePath: 'named/card_4.tscn',
        from: 'editor',
      });
      const watched = await hook(project, { op: 'watched' });
      assert.match(said, /did not keep res:\/\/named\/card_4\.tscn in front/);
      assert.equal(get(watched, 'fired'), true, 'the editor was switched away');
      assert.equal(get(watched, 'away'), false, 'and the refusal leaves the gate open');
      assert.equal(get(watched, 'showing'), '', 'with nothing shown');
      await closed(4);
      continue;
    }
    const saved = await save(number);
    assert.equal(
      get(saved, 'from'),
      'editor',
      `card ${number} is saved by the editor: ${JSON.stringify(saved)}`,
    );
    assert.match(cardFile(number), shapes[number] ?? /unset/, `with its own shape: ${cardFile(number)}`);
  }
  await reset();

  const copy = await refusal('scene_create', {
    projectPath: project,
    op: 'save_as',
    scenePath: 'named/card_5.tscn',
    newPath: 'named/copy.tscn',
    from: 'editor',
  });
  assert.match(copy, /scene_create save_as does not take from/);
  const before = cardFile(5);
  const file = await refusal('scene_create', {
    projectPath: project,
    op: 'save',
    scenePath: 'named/card_5.tscn',
    from: 'file',
  });
  assert.match(file, /only as editor, not "file"/, `a value other than editor is refused naming it: ${file}`);
  assert.equal(cardFile(5), before, 'and the file is as it was');

  const outside = join(project, '..', 'outside_save.tscn');
  const outsideText = '[gd_scene format=3]\n\n[node name="Outside" type="Node2D"]\n';
  writeFileSync(outside, outsideText);
  try {
    const refused = await refusal('scene_create', {
      projectPath: project,
      op: 'save',
      scenePath: '../outside_save.tscn',
      from: 'editor',
    });
    assert.match(refused, /resolves outside the project directory/);
    assert.equal(readFileSync(outside, 'utf8'), outsideText, 'and the scene beside the project is as it was');
  } finally {
    rmSync(outside, { force: true });
  }
  await reset();
}
