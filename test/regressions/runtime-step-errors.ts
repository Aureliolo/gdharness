import assert from 'node:assert/strict';
import { asArray, asNumber, get, text } from '../support/json.js';
import { type ReadingGame, withAReadingGame } from '../support/regression/reading-game.js';
import { delay } from '../support/regression/waiting.js';

export async function testARefusalAfterAWalkCarriesTheWalksErrors(): Promise<void> {
  await withAReadingGame('refusal after walk regression', async ({ ask, counted }) => {
    const game = '/root/Main';
    const answers: Record<string, string> = {
      'value it cannot fit': await ask('runtime_invoke', {
        op: 'set',
        nodePath: game,
        property: 'noisy():count',
        value: 1.5,
      }),
      'setter that kept the old value': await ask('runtime_invoke', {
        op: 'set',
        nodePath: game,
        property: 'noisy():locked',
        value: 5,
      }),
      'wrong argument count': await ask('runtime_invoke', {
        op: 'call',
        nodePath: game,
        method: 'noisy():one',
        args: [],
      }),
      'refused argument': await ask('runtime_invoke', {
        op: 'call',
        nodePath: game,
        method: 'noisy():take',
        args: ['/root/Main/Nope'],
      }),
      'wait met on the first look': await ask('runtime_wait', {
        op: 'until',
        nodePath: game,
        property: 'noisy():count',
        compare: '>=',
        value: 0,
        timeoutMs: 1000,
      }),
    };
    for (const [what, answer] of Object.entries(answers)) {
      assert.match(answer, /noisy step/, `${what}: ${answer}`);
    }
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true]);
  });
}

export async function testTwoPathsInOneRequestKeepBothSetsOfErrors(): Promise<void> {
  await withAReadingGame('two paths regression', async ({ ask, counted }) => {
    const first = '/root/Main:noisy()';
    const second = '/root/Main/Rows:get_parent()';
    const called = await ask('runtime_invoke', {
      op: 'call',
      nodePath: '/root/Main',
      method: 'take2',
      args: [first, second],
    });
    assert.match(called, /noisy step/, `a call with two path arguments: ${called}`);
    const written = await ask('runtime_invoke', {
      op: 'set',
      nodePath: '/root/Main',
      property: 'nodes',
      value: [first, second],
    });
    assert.match(written, /noisy step/, `a typed array of two paths: ${written}`);
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true]);
  });
}

async function saidOfAPendingCall(
  { ask, stderr, errorOutput }: ReadingGame,
  sentAt: number,
  requestId: number,
): Promise<string> {
  const steps = JSON.stringify(await errorOutput()).match(/noisy step/g)?.length ?? 0;
  let cameAfter = 'never came';
  for (let waited = 0; waited < 60_000; waited += 500) {
    const late = await ask('runtime_invoke', { op: 'result', requestId });
    let pending = false;
    try {
      pending = get(JSON.parse(late), 'pending') === true;
    } catch {
      // already gone
    }
    if (!pending) {
      cameAfter = `came after ${Date.now() - sentAt} ms: ${late.slice(0, 300)}`;
      break;
    }
    await delay(500);
  }
  return `the late answer ${cameAfter}. The run held ${steps} 'noisy step' lines at the timeout. Server stderr tail:\n${stderr().slice(-2000)}`;
}

const NOISY_STEP_MS = 5000;

async function noisyAnswer(game: ReadingGame, said: string, sentAt: number, what: string): Promise<unknown> {
  let answer: unknown;
  try {
    answer = JSON.parse(said);
  } catch {
    throw new Error(`the ${what} was refused: ${said}`);
  }
  if (get(answer, 'pending') === true) {
    const requestId = asNumber(get(answer, 'requestId'), `requestId of ${said}`);
    throw new Error(`the ${what}: ${said}\n${await saidOfAPendingCall(game, sentAt, requestId)}`);
  }
  return answer;
}

export async function testWalkErrorsDoNotPushOutTheCallsOwn(): Promise<void> {
  await withAReadingGame('walk error cut regression', async (game) => {
    const { ask } = game;
    const sentAt = Date.now();
    const said = await ask('runtime_invoke', {
      op: 'call',
      nodePath: '/root/Main',
      method: 'noisy25():fail',
      timeoutMs: NOISY_STEP_MS,
    });
    const answer = await noisyAnswer(game, said, sentAt, 'call');
    const errors = asArray(get(answer, 'errors'), `errors of ${JSON.stringify(answer)}`).map(text);
    assert.equal(errors[0], 'the game failed on its own', JSON.stringify(errors));
    assert.equal(errors.length, 20);
    assert.equal(get(answer, 'errors_not_shown'), 6, 'the game raised 26 and 20 are shown');
    const readAt = Date.now();
    const readSaid = await ask('runtime_inspect', {
      op: 'property',
      nodePath: '/root/Main',
      property: 'noisy25():name',
      timeoutMs: NOISY_STEP_MS,
    });
    const read = await noisyAnswer(game, readSaid, readAt, 'read');
    assert.equal(asArray(get(read, 'errors'), `errors of ${JSON.stringify(read)}`).length, 20);
    assert.equal(get(read, 'errors_not_shown'), 5, 'a read that raised 25 shows 20');
  });
}

export async function testAResultReadWithPropertiesReportsItsStepErrors(): Promise<void> {
  await withAReadingGame('result properties regression', async ({ ask, counted }) => {
    const answer: unknown = JSON.parse(
      await ask('runtime_invoke', {
        op: 'call',
        nodePath: '/root/Main/Rows',
        method: 'get_parent',
        properties: ['noisy():name'],
      }),
    );
    assert.match(asArray(get(answer, 'errors')).map(text).join('\n'), /noisy step/);
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true]);
  });
}

export async function testATreeReadPutsAPropertyStepsErrorsOnItsNode(): Promise<void> {
  await withAReadingGame('tree property errors regression', async ({ ask, counted }) => {
    const answer: unknown = JSON.parse(
      await ask('runtime_inspect', {
        op: 'tree',
        nodePath: '/root/Main',
        depth: 1,
        properties: ['noisy():name'],
      }),
    );
    assert.match(
      asArray(get(answer, 'root', 'errors'))
        .map(text)
        .join('\n'),
      /noisy step/,
      'the node that made the errors carries them',
    );
    for (const child of asArray(get(answer, 'root', 'children'))) {
      assert.equal(get(child, 'errors'), undefined, `${text(get(child, 'name'))} made none`);
    }
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true]);
  });
}

export async function testAListCallRefusalCarriesTheStepErrors(): Promise<void> {
  await withAReadingGame('list call refusal regression', async ({ ask, counted }) => {
    for (const [method, args] of [
      ['noisy():list:size', [1]],
      ['noisy():list:bogus', []],
    ] as const) {
      const said = await ask('runtime_invoke', { op: 'call', nodePath: '/root/Main', method, args });
      assert.match(said, /The engine reported: .*noisy step/, `${method}: ${said}`);
    }
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true]);
  });
}

export async function testAWaitKeepsTheErrorsOfEveryLook(): Promise<void> {
  await withAReadingGame('wait looks regression', async ({ ask, counted }) => {
    for (const args of [{ compare: '>=', value: 5 }, { value: 5 }]) {
      await ask('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'reset_flaky' });
      const said = await ask('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        property: 'flaky',
        timeoutMs: 5000,
        ...args,
      });
      assert.match(said, /flaky read/, `${JSON.stringify(args)}: ${said}`);
    }
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true]);
  });
}

export async function testAnEvictedWatchStopsReading(): Promise<void> {
  await withAReadingGame('evicted watch regression', async ({ ask }) => {
    const readCount = async (): Promise<unknown> =>
      get(
        JSON.parse(
          await ask('runtime_inspect', { op: 'property', nodePath: '/root/Main', property: 'late_reads' }),
        ),
        'value',
      );
    await ask('runtime_wait', { op: 'watch', nodePath: '/root/Main', property: 'late' });
    for (let armed = 0; armed < 16; armed += 1) {
      await ask('runtime_wait', { op: 'watch', nodePath: '/root/Main', property: 'count' });
    }
    await ask('runtime_wait', { op: 'frames', frames: 3 });
    const before = await readCount();
    await ask('runtime_wait', { op: 'frames', frames: 30 });
    assert.equal(await readCount(), before, 'the evicted watch reads no more');
  });
}

export async function testOverlappingRequestsKeepTheirOwnErrors(): Promise<void> {
  await withAReadingGame('overlap regression', async ({ ask, counted }) => {
    const waiting = ask('runtime_wait', {
      op: 'until',
      nodePath: '/root/Main',
      property: 'loud:name',
      value: 'never',
      timeoutMs: 2500,
    });
    await delay(100);
    const calling = ask('runtime_invoke', {
      op: 'call',
      nodePath: '/root/Main',
      method: 'slow',
      properties: ['noisy():name'],
    });
    await delay(100);
    const ordering = ask('runtime_wait', {
      op: 'until',
      nodePath: '/root/Main',
      property: 'grumble:count',
      compare: '>=',
      value: 5,
      timeoutMs: 2500,
    });
    await delay(200);
    const [found, read] = await Promise.all([
      ask('runtime_inspect', {
        op: 'find',
        className: 'Label',
        nodePath: '/root/Main/Rows',
        property: 'get_node("/root/Main"):odd():name',
      }),
      ask('runtime_inspect', {
        op: 'property',
        nodePath: '/root/Main/Rows/When',
        property: 'get_node("missing"):name',
      }),
    ]);
    const [called, waited, ordered] = await Promise.all([calling, waiting, ordering]);
    assert.match(called, /noisy step/, called);
    assert.doesNotMatch(called, /loud getter|grumble getter|odd step|Node not found/, called);
    assert.match(found, /odd step/, found);
    assert.doesNotMatch(found, /loud getter|grumble getter|noisy step|Node not found/, found);
    assert.match(read, /Node not found/, read);
    assert.doesNotMatch(read, /loud getter|grumble getter|noisy step|odd step/, read);
    assert.match(waited, /loud getter/, waited);
    assert.doesNotMatch(waited, /grumble getter|noisy step|odd step|Node not found/, waited);
    assert.match(ordered, /grumble getter/, ordered);
    assert.doesNotMatch(ordered, /loud getter|noisy step|odd step|Node not found/, ordered);
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true]);
  });
}

export async function testCallsEndedInsideAReadKeepTheirOwnErrors(): Promise<void> {
  await withAReadingGame('ended inside a read regression', async ({ ask, counted }) => {
    const first = ask('runtime_invoke', {
      op: 'call',
      nodePath: '/root/Main',
      method: 'await_go',
      properties: ['noisy():name'],
    });
    await delay(300);
    const second = ask('runtime_invoke', {
      op: 'call',
      nodePath: '/root/Main',
      method: 'await_go',
      properties: ['odd():name'],
    });
    await delay(300);
    const read: unknown = JSON.parse(
      await ask('runtime_inspect', { op: 'property', nodePath: '/root/Main', property: 'release():name' }),
    );
    const said = JSON.stringify(read);
    assert.deepEqual(get(read, 'errors'), ['release step'], said);
    const [firstSaid, secondSaid] = await Promise.all([first, second]);
    const firstAnswer: unknown = JSON.parse(firstSaid);
    const secondAnswer: unknown = JSON.parse(secondSaid);
    assert.deepEqual(get(firstAnswer, 'errors'), ['noisy step'], firstSaid);
    assert.deepEqual(get(secondAnswer, 'errors'), ['odd step'], secondSaid);
    const quiet: unknown = JSON.parse(
      await ask('runtime_inspect', { op: 'property', nodePath: '/root/Main', property: 'name' }),
    );
    assert.equal(get(quiet, 'errors'), undefined, JSON.stringify(quiet));
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true]);
  });
}

export async function testAPropertyWatchReportsItsReadingsErrors(): Promise<void> {
  await withAReadingGame('watch errors regression', async ({ ask, counted }) => {
    await ask('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'reset_flaky' });
    const armed: unknown = JSON.parse(
      await ask('runtime_wait', { op: 'watch', nodePath: '/root/Main', property: 'flaky' }),
    );
    await ask('runtime_wait', { op: 'frames', frames: 6 });
    const recorded = await ask('runtime_wait', { op: 'recorded', watch: get(armed, 'watch') });
    assert.match(recorded, /flaky read/, recorded);
    const verdict = await counted();
    assert.deepEqual([verdict.errors, verdict.clean], [0, true]);
  });
}

export async function testAGamesOwnErrorStillCountsBesideReads(): Promise<void> {
  await withAReadingGame('own error regression', async ({ ask, counted }) => {
    await ask('runtime_inspect', {
      op: 'find',
      className: 'Label',
      property: 'get_node("missing"):get_class()',
    });
    await ask('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'fail' });
    const verdict = await counted(1);
    assert.equal(verdict.errors, 1, "only the game's own error counts");
    assert.equal(verdict.clean, false);
  });
}
