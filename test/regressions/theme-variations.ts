import assert from 'node:assert/strict';
import { get } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { type SceneWriteProject, withASceneProject } from '../support/regression/scene-projects.js';

const EMPTY_THEME = '[gd_resource type="Theme" format=3]\n\n[resource]\n';

/** Runs [run] against a headless server over a project holding an empty theme and a style box. */
async function withAThemeProject(
  label: string,
  run: (
    scenes: SceneWriteProject & {
      modify: (properties: Record<string, unknown>, to?: string) => Promise<JsonRpcMessage>;
    },
  ) => Promise<void>,
  files: Record<string, string> = {},
): Promise<void> {
  await withASceneProject(
    label,
    {
      'theme.tres': EMPTY_THEME,
      'box.tres': '[gd_resource type="StyleBoxFlat" format=3]\n\n[resource]\n',
      ...files,
    },
    async (scenes) => {
      await run({
        ...scenes,
        modify: async (properties, to = 'res://theme.tres') =>
          await scenes.call('resource_edit', { op: 'modify', resourcePath: to, properties }),
      });
    },
  );
}

/** The properties a read of a resource answers. */
async function propertiesOf(scenes: SceneWriteProject, resourcePath = 'res://theme.tres'): Promise<unknown> {
  return get(
    parseTextContent(await scenes.call('resource_edit', { op: 'read', resourcePath })),
    'properties',
  );
}

/** A refusal's own text, without the engine's messages that follow it. */
const ownRefusal = (answer: string): string => answer.split(/\s*\{\s*"engine_messages/)[0] ?? answer;

/** The refusal of an empty base for [property] on [holder], which then holds [held], naming [steps]. */
const emptyBaseRefusal = (holder: string, property: string, held: string, steps: string): string =>
  `${holder}.${property} was given "" and holds ${held} after it was set: the engine takes no empty base. ${steps}Nothing was written.`;

/** The steps an empty base's refusal names for a Theme file that holds a base. */
const BASE_OUT_OF_A_THEME_FILE =
  'unset takes a base out, and remove_theme_item without item takes it out with its type. ';

/** The step an empty base's refusal names for a Theme built into what the call writes. */
const BASE_OUT_THROUGH_A_HOLDER = 'unset takes a base out. ';

/** What an empty base's refusal says where no base is held. */
const NO_BASE_TO_TAKE_OUT = 'No base is held, so there is none to take out. ';

export async function testAThemeTakesATypeVariationsBaseWithNoEditor(): Promise<void> {
  await withAThemeProject('theme variation base', async (scenes) => {
    const answer = await scenes.modify({ 'NewType/base_type': 'PanelContainer' });
    assert.equal(
      get(parseTextContent(answer), 'writtenBy'),
      'a headless engine, since no editor serves this project',
    );
    assert.match(
      scenes.fileOf('theme.tres'),
      /^NewType\/base_type = &"PanelContainer"$/m,
      scenes.fileOf('theme.tres'),
    );
    assert.deepEqual(await propertiesOf(scenes), { 'NewType/base_type': 'PanelContainer' });
  });
}

export async function testATypeVariationsBaseSitsBesideAStyleBoxOfTheType(): Promise<void> {
  await withAThemeProject('theme variation base and style', async (scenes) => {
    const styled = await scenes.modify({ 'NewType/styles/panel': 'res://box.tres' });
    assert.equal(
      get(parseTextContent(styled), 'writtenBy'),
      'a headless engine, since no editor serves this project',
    );
    await scenes.modify({ 'NewType/base_type': 'PanelContainer' });
    const file = scenes.fileOf('theme.tres');
    assert.match(file, /^NewType\/base_type = &"PanelContainer"$/m, file);
    assert.match(file, /^NewType\/styles\/panel = ExtResource\(/m, file);
    const held = await propertiesOf(scenes);
    assert.equal(get(held, 'NewType/base_type'), 'PanelContainer', JSON.stringify(held));
  });
}

export async function testATypeVariationsBaseReadFromOneThemeIsWrittenWholeIntoAnother(): Promise<void> {
  const source =
    EMPTY_THEME +
    'NewType/base_type = &"PanelContainer"\nNewType/colors/font_color = Color(1, 0, 0, 1)\nNewType/constants/margin = 4\n';
  await withAThemeProject(
    'theme variation round trip',
    async (scenes) => {
      const held = await propertiesOf(scenes, 'res://source.tres');
      assert.equal(get(held, 'NewType/base_type'), 'PanelContainer', JSON.stringify(held));
      await scenes.call('resource_edit', {
        op: 'create',
        resourcePath: 'res://copy.tres',
        resourceType: 'Theme',
      });
      assert.ok(isRecord(held), JSON.stringify(held));
      const copied = await scenes.modify(held, 'res://copy.tres');
      assert.equal(
        get(parseTextContent(copied), 'writtenBy'),
        'a headless engine, since no editor serves this project',
      );
      assert.deepEqual(await propertiesOf(scenes, 'res://copy.tres'), held);
    },
    { 'source.tres': source },
  );
}

export async function testAChangedBaseLeavesOneBaseLineInTheFile(): Promise<void> {
  await withAThemeProject('theme variation base changed', async (scenes) => {
    await scenes.modify({ 'NewType/base_type': 'PanelContainer' });
    await scenes.modify({ 'NewType/base_type': 'Button' });
    const lines = scenes
      .fileOf('theme.tres')
      .split('\n')
      .filter((line) => line.startsWith('NewType/base_type'));
    assert.deepEqual(lines, ['NewType/base_type = &"Button"']);
  });
}

export async function testAVariationBaseTheEngineRefusesNamesOnlyTheEnginesReason(): Promise<void> {
  await withAThemeProject('theme variation base the engine refuses', async (scenes) => {
    const before = scenes.fileOf('theme.tres');
    const refusedByTheEngine: [string, string, string][] = [
      ['NewType/base_type', 'Panel Container', "Invalid type name: 'Panel Container'"],
      ['My Type/base_type', 'PanelContainer', "Invalid type name: 'My Type'"],
      ['NewType/base_type', '&"PanelContainer"', `Invalid type name: '&"PanelContainer"'`],
      ['Button/base_type', 'PanelContainer', 'A type associated with a built-in class cannot be marked'],
    ];
    for (const [property, given, reason] of refusedByTheEngine) {
      const refused = textOf(await scenes.modify({ [property]: given })) ?? '';
      assert.equal(
        ownRefusal(refused),
        `Theme.${property} was given ${JSON.stringify(given)} and holds "" after it was set: the engine changed or refused the value, so nothing was written.`,
        refused,
      );
      assert.ok(refused.includes(JSON.stringify(reason).slice(1, -1)), refused);
      assert.equal(scenes.fileOf('theme.tres'), before, property);
    }
  });
}

export async function testAnEmptyVariationBaseIsRefusedWhetherOrNotOneIsHeld(): Promise<void> {
  await withAThemeProject('theme variation empty base', async (scenes) => {
    const before = scenes.fileOf('theme.tres');
    const bare = textOf(await scenes.modify({ 'NewType/base_type': '' })) ?? '';
    assert.equal(
      ownRefusal(bare),
      emptyBaseRefusal('Theme', 'NewType/base_type', '""', NO_BASE_TO_TAKE_OUT),
      bare,
    );
    assert.equal(scenes.fileOf('theme.tres'), before);
    // An unset of a base never held is refused as one of any other theme item not held.
    const neverHeld =
      textOf(
        await scenes.call('resource_edit', {
          op: 'modify',
          resourcePath: 'res://theme.tres',
          unset: ['NewType/base_type'],
        }),
      ) ?? '';
    assert.ok(neverHeld.startsWith('Theme has no property NewType/base_type. '), neverHeld);
    await scenes.modify({ 'NewType/base_type': 'PanelContainer' });
    const held = scenes.fileOf('theme.tres');
    const emptied = textOf(await scenes.modify({ 'NewType/base_type': '' })) ?? '';
    assert.equal(
      ownRefusal(emptied),
      emptyBaseRefusal('Theme', 'NewType/base_type', '"PanelContainer"', BASE_OUT_OF_A_THEME_FILE),
      emptied,
    );
    assert.equal(scenes.fileOf('theme.tres'), held);
    // Each step the refusal names, as written, takes the base out of the file.
    await scenes.written('resource_edit', {
      op: 'modify',
      resourcePath: 'res://theme.tres',
      unset: ['NewType/base_type'],
    });
    assert.doesNotMatch(scenes.fileOf('theme.tres'), /base_type/, scenes.fileOf('theme.tres'));
    await scenes.modify({ 'NewType/base_type': 'PanelContainer' });
    assert.match(scenes.fileOf('theme.tres'), /^NewType\/base_type = &"PanelContainer"$/m);
    await scenes.written('resource_edit', {
      op: 'remove_theme_item',
      resourcePath: 'res://theme.tres',
      controlType: 'NewType',
    });
    assert.doesNotMatch(scenes.fileOf('theme.tres'), /base_type/, scenes.fileOf('theme.tres'));
  });
}

export async function testAVariationBaseOfTheWrongKindIsRefused(): Promise<void> {
  await withAThemeProject('theme variation wrong kind', async (scenes) => {
    const before = scenes.fileOf('theme.tres');
    const wrongKinds: [unknown, string][] = [
      [5, 'a number'],
      [['PanelContainer'], 'Array'],
      [{ _type: 'Color', r: 1, g: 0, b: 0, a: 1 }, 'Color'],
    ];
    for (const [wrong, kind] of wrongKinds) {
      const refused = textOf(await scenes.modify({ 'NewType/base_type': wrong })) ?? '';
      assert.equal(
        refused,
        `Theme.NewType/base_type is StringName and the value given is ${kind}, which cannot become one. Setting it would save a different value than the one asked for.`,
        JSON.stringify(wrong),
      );
      assert.equal(scenes.fileOf('theme.tres'), before, JSON.stringify(wrong));
    }
  });
}

export async function testANameThatIsNoThemeItemIsStillRefused(): Promise<void> {
  await withAThemeProject('theme misnamed base', async (scenes) => {
    const before = scenes.fileOf('theme.tres');
    for (const name of ['NewType/base_typ', 'NewType/base_type/extra', '/base_type']) {
      const refused = textOf(await scenes.modify({ [name]: 'PanelContainer' })) ?? '';
      assert.ok(refused.startsWith(`Theme has no property ${name}. `), refused);
      assert.equal(scenes.fileOf('theme.tres'), before, name);
    }
  });
}

export async function testAVariationBaseThatIsNoClassAndNoHeldTypeIsWrittenAsGiven(): Promise<void> {
  await withAThemeProject('theme variation of a made-up base', async (scenes) => {
    const answer = parseTextContent(await scenes.modify({ 'NewType/base_type': 'Nonesuch' }));
    assert.equal(get(answer, 'note'), undefined, JSON.stringify(answer));
    assert.match(
      scenes.fileOf('theme.tres'),
      /^NewType\/base_type = &"Nonesuch"$/m,
      scenes.fileOf('theme.tres'),
    );
  });
}

/** A scene whose root Control holds a built-in Theme with [lines] under its section. */
const sceneWithABuiltInTheme = (lines = ''): string =>
  `[gd_scene load_steps=2 format=3]\n\n[sub_resource type="Theme" id="Theme_1"]\n${lines}\n[node name="Root" type="Control"]\ntheme = SubResource("Theme_1")\n`;

export async function testAVariationBaseTheEngineRefusesThroughAControlsThemeIsRefused(): Promise<void> {
  await withAThemeProject(
    'theme variation base through a control',
    async (scenes) => {
      const before = scenes.fileOf('main.tscn');
      const set = async (properties: Record<string, unknown>, scenePath = 'main.tscn'): Promise<string> =>
        textOf(await scenes.call('scene_node', { op: 'set', scenePath, nodePath: '.', properties })) ?? '';
      const emptied = await set({ 'theme/NewType/base_type': '' });
      assert.equal(
        ownRefusal(emptied),
        emptyBaseRefusal('Control', 'theme/NewType/base_type', '""', NO_BASE_TO_TAKE_OUT),
        emptied,
      );
      assert.equal(scenes.fileOf('main.tscn'), before);
      const heldBefore = scenes.fileOf('held.tscn');
      const emptiedHeld = await set({ 'theme/NewType/base_type': '' }, 'held.tscn');
      assert.equal(
        ownRefusal(emptiedHeld),
        emptyBaseRefusal('Control', 'theme/NewType/base_type', '"PanelContainer"', BASE_OUT_THROUGH_A_HOLDER),
        emptiedHeld,
      );
      assert.equal(scenes.fileOf('held.tscn'), heldBefore);
      // The step it names, as written, takes the base out of the Theme the scene holds.
      await scenes.written('scene_node', {
        op: 'set',
        scenePath: 'held.tscn',
        nodePath: '.',
        unset: ['theme/NewType/base_type'],
      });
      assert.doesNotMatch(scenes.fileOf('held.tscn'), /base_type/, scenes.fileOf('held.tscn'));
      assert.match(scenes.fileOf('held.tscn'), /^NewType\/constants\/margin = 4$/m);
      const engineClass = await set({ 'theme/Button/base_type': 'PanelContainer' });
      assert.equal(
        ownRefusal(engineClass),
        'Control.theme/Button/base_type was given "PanelContainer" and holds "" after it was set: the engine changed or refused the value, so nothing was written.',
        engineClass,
      );
      assert.equal(scenes.fileOf('main.tscn'), before);
    },
    {
      'main.tscn': sceneWithABuiltInTheme(),
      'held.tscn': sceneWithABuiltInTheme(
        'NewType/base_type = &"PanelContainer"\nNewType/constants/margin = 4\n',
      ),
    },
  );
}

export async function testAnUnsetTakesAVariationBaseOutOfTheFile(): Promise<void> {
  const held = 'NewType/base_type = &"PanelContainer"\nNewType/constants/margin = 4\n';
  await withAThemeProject(
    'theme variation base unset',
    async (scenes) => {
      const answer = parseTextContent(
        await scenes.call('resource_edit', {
          op: 'modify',
          resourcePath: 'res://theme.tres',
          unset: ['NewType/base_type'],
        }),
      );
      assert.deepEqual(get(answer, 'unset'), { 'NewType/base_type': '' }, JSON.stringify(answer));
      const file = scenes.fileOf('theme.tres');
      assert.doesNotMatch(file, /base_type/, file);
      assert.match(file, /^NewType\/constants\/margin = 4$/m, file);
      assert.deepEqual(await propertiesOf(scenes), { 'NewType/constants/margin': 4 });
      await scenes.call('scene_node', {
        op: 'set',
        scenePath: 'main.tscn',
        nodePath: '.',
        unset: ['theme/NewType/base_type'],
      });
      const scene = scenes.fileOf('main.tscn');
      assert.doesNotMatch(scene, /base_type/, scene);
      assert.match(scene, /^NewType\/constants\/margin = 4$/m, scene);
    },
    { 'theme.tres': EMPTY_THEME + held, 'main.tscn': sceneWithABuiltInTheme(held) },
  );
}
