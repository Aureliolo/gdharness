import assert from 'node:assert/strict';
import { asArray, get, text } from '../support/json.js';
import { withAReadingGame } from '../support/regression/reading-game.js';

function foundByName(answer: string): Map<string, unknown> {
  const parsed: unknown = JSON.parse(answer);
  return new Map(asArray(get(parsed, 'nodes')).map((node) => [text(get(node, 'name')), node]));
}

export async function testAFindIndexStepPastTheChildrenIsNotThere(): Promise<void> {
  await withAReadingGame('find index step regression', async ({ ask, counted }) => {
    const found = foundByName(
      await ask('runtime_inspect', {
        op: 'find',
        className: 'Label',
        property: 'get_child(0):get_class()',
      }),
    );
    assert.deepEqual(
      ['When', 'Who', 'Kid', 'Pad'].map((name) => [
        name,
        get(found.get(name), 'has_property'),
        get(found.get(name), 'value'),
        get(found.get(name), 'errors'),
      ]),
      [
        ['When', false, undefined, undefined],
        ['Who', true, 'Label', undefined],
        ['Kid', false, undefined, undefined],
        ['Pad', false, undefined, undefined],
      ],
    );
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true], 'the run is still clean');
  });
}

export async function testAFindStepThatErrorsReturnsTheErrorAndStaysClean(): Promise<void> {
  await withAReadingGame('find erroring step regression', async ({ ask, counted }) => {
    const found = foundByName(
      await ask('runtime_inspect', {
        op: 'find',
        className: 'Label',
        property: 'get_node("missing"):get_class()',
      }),
    );
    for (const name of ['When', 'Who', 'Kid', 'Pad']) {
      const node = found.get(name);
      assert.equal(get(node, 'has_property'), false, name);
      assert.match(
        asArray(get(node, 'errors')).map(text).join('\n'),
        /Node not found/,
        `${name} carries the engine's error`,
      );
    }
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true], 'the run is still clean');
  });
}

export async function testEveryPathOpSaysWhatAReadStepReported(): Promise<void> {
  await withAReadingGame('path op regression', async ({ ask, counted }) => {
    const label = '/root/Main/Rows/When';
    const erroring = 'get_node("missing"):name';
    const reported = /The engine reported: .*Node not found/;
    assert.match(
      await ask('runtime_inspect', { op: 'property', nodePath: label, property: erroring }),
      reported,
      'property',
    );
    assert.match(
      await ask('runtime_wait', {
        op: 'until',
        nodePath: label,
        property: erroring,
        value: 'x',
        timeoutMs: 1000,
      }),
      reported,
      'until',
    );
    assert.match(
      await ask('runtime_invoke', { op: 'set', nodePath: label, property: erroring, value: 'x' }),
      reported,
      'set',
    );
    assert.match(
      await ask('runtime_invoke', { op: 'call', nodePath: label, method: 'get_node("missing"):get_class' }),
      reported,
      'call',
    );
    const past = await ask('runtime_inspect', {
      op: 'property',
      nodePath: label,
      property: 'get_child(0):name',
    });
    assert.match(past, /has 0 children/, 'an index past the children is not there');
    assert.doesNotMatch(past, /engine reported/, 'and the engine was not asked');
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true], 'the run is still clean');
  });
}

export async function testACallArgumentPathSaysWhatItsStepsReported(): Promise<void> {
  await withAReadingGame('call argument path regression', async ({ ask, counted }) => {
    const take = (path: string): Promise<string> =>
      ask('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'take', args: [path] });
    const past = await take('/root/Main/Rows/When:get_child(0)');
    assert.match(past, /has 0 children/, 'an index past the children is not there');
    assert.doesNotMatch(past, /engine reported/, 'and the engine was not asked');
    assert.match(
      await take('/root/Main/Rows/When:get_node("missing"):get_parent()'),
      /The engine reported: .*Node not found/,
      'a step that errors says so',
    );
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true], 'the run is still clean');
  });
}

export async function testAnObjectTargetPathSaysWhatItsStepsReported(): Promise<void> {
  await withAReadingGame('object target path regression', async ({ ask, counted }) => {
    const hold = (path: string): Promise<string> =>
      ask('runtime_invoke', { op: 'set', nodePath: '/root/Main', property: 'held', value: path });
    const past = await hold('/root/Main/Rows/When:get_child(0)');
    assert.match(past, /has 0 children/, 'an index past the children is not there');
    assert.doesNotMatch(past, /engine reported/, 'and the engine was not asked');
    assert.match(
      await hold('/root/Main/Rows/When:get_node("missing"):get_parent()'),
      /The engine reported: .*Node not found/,
      'a step that errors says so',
    );
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true], 'the run is still clean');
  });
}

export async function testAChildStepWithAnOddSecondArgumentRaisesNoScriptError(): Promise<void> {
  await withAReadingGame('child step argument regression', async ({ ask, counted }) => {
    const who = '/root/Main/Rows/Who';
    const read = async (step: string): Promise<string> =>
      await ask('runtime_inspect', { op: 'property', nodePath: who, property: `${step}:name` });
    assert.equal(get(JSON.parse(await read('get_child(0, 1)')), 'value'), 'Kid');
    await read('get_child(0, "x")');
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true], 'the addon raised nothing itself');
  });
}

export async function testAWaitOnAChildStepWaitsForTheChild(): Promise<void> {
  await withAReadingGame('child wait regression', async ({ ask, counted }) => {
    await ask('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'drop_later' });
    const gone: unknown = JSON.parse(
      await ask('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main/Rows/Who',
        property: 'get_child(0)',
        value: null,
        timeoutMs: 5000,
      }),
    );
    assert.equal(get(gone, 'met'), true, JSON.stringify(gone));
    await ask('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'add_later' });
    const came: unknown = JSON.parse(
      await ask('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main/Rows/Pad',
        property: 'get_child(0)',
        compare: '!=',
        value: null,
        timeoutMs: 5000,
      }),
    );
    assert.equal(get(came, 'met'), true, JSON.stringify(came));
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true]);
  });
}

export async function testAPropertyStepWhoseGetterErrorsIsReported(): Promise<void> {
  await withAReadingGame('getter step regression', async ({ ask, counted }) => {
    const answer: unknown = JSON.parse(
      await ask('runtime_inspect', { op: 'property', nodePath: '/root/Main', property: 'loud:name' }),
    );
    assert.equal(get(answer, 'value'), 'Main');
    assert.match(asArray(get(answer, 'errors')).map(text).join('\n'), /loud getter/);
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true], 'the run is still clean');
  });
}

export async function testIndexStepsInsideTheChildrenStillRead(): Promise<void> {
  await withAReadingGame('index step regression', async ({ ask, counted }) => {
    const who = '/root/Main/Rows/Who';
    for (const index of ['0', '-1']) {
      const answer: unknown = JSON.parse(
        await ask('runtime_inspect', { op: 'property', nodePath: who, property: `get_child(${index}):name` }),
      );
      assert.equal(get(answer, 'value'), 'Kid', `get_child(${index})`);
    }
    for (const index of ['1', '-2']) {
      assert.match(
        await ask('runtime_inspect', { op: 'property', nodePath: who, property: `get_child(${index}):name` }),
        /has 1 child,/,
        `get_child(${index}) is past the one child`,
      );
    }
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true]);
  });
}
