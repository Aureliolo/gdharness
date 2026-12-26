import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:net';
import { createConnection, createServer } from 'node:net';
import { spawnSyncHidden } from '../../src/spawn.js';
import { delay } from '../support/regression/waiting.js';
import { bandWalk, listenOnAReservedPort, PORT_BAND, reservePort, unheldPort } from '../support/server.js';

export async function testEveryReservedPortIsItsOwn(): Promise<void> {
  const offers = [1100, 1100, 1101];
  let asked = 0;
  const repeating = (): Promise<number> => Promise.resolve(offers[Math.min(asked++, offers.length - 1)] ?? 0);

  assert.equal(await reservePort(repeating), 1100, 'the first reservation takes what it is offered');
  assert.equal(await reservePort(repeating), 1101, 'and the second is offered 1100 again and declines it');

  await assert.rejects(
    async () => await reservePort(() => Promise.resolve(1101)),
    /already offered/,
    'a pool that only repeats should fail rather than hand out a duplicate',
  );

  await theRealReservationsComeFromTheBandAlongTheWalk();
  await aListenerDeclinesAPortAlreadyHandedOut();
  await unheldPortProvesFreeTheNumberItReturns();
  await thePortWalkWrapsAndEachProcessStartsItsOwn();
  await aProcessDrawsOnlyFromBlocksItHolds();
}

async function theRealReservationsComeFromTheBandAlongTheWalk(): Promise<void> {
  followsAlongTheWalk([await reservePort(), await reservePort(), await reservePort()]);
}

function followsAlongTheWalk(walked: number[]): void {
  for (const [index, port] of walked.entries()) {
    assert.ok(
      port >= PORT_BAND.first && port <= PORT_BAND.last,
      `a reservation comes from the band: ${walked.join(', ')}`,
    );
    const before = walked[index - 1];
    if (before !== undefined) {
      const span = PORT_BAND.last - PORT_BAND.first + 1;
      const step = (port - before + span) % span;
      assert.ok(step >= 1, `each follows the one before along the walk: ${walked.join(', ')}`);
    }
  }
}

async function aListenerDeclinesAPortAlreadyHandedOut(): Promise<void> {
  const fresh = await unheldPort();
  const held = await unheldPort();
  const next = await unheldPort();
  const offered = [1100, fresh];
  let asked = 0;
  const pool = (): Promise<number> => Promise.resolve(offered[Math.min(asked++, offered.length - 1)] ?? 0);
  const listeners = [createServer(), createServer(), createServer()];
  try {
    assert.equal(
      await listenOnAReservedPort(listeners[0] ?? createServer(), '127.0.0.1', pool),
      fresh,
      'a listener declines a port already handed out',
    );
    await new Promise<void>((ready) => {
      listeners[1]?.listen(held, '127.0.0.1', ready);
    });
    const taken = [held, next];
    let offeredNext = 0;
    assert.equal(
      await listenOnAReservedPort(listeners[2] ?? createServer(), '127.0.0.1', () =>
        Promise.resolve(taken[Math.min(offeredNext++, taken.length - 1)] ?? 0),
      ),
      next,
      'and takes the next port when one it reserved is in use',
    );
  } finally {
    for (const listener of listeners) {
      listener.close();
    }
  }
}

async function unheldPortProvesFreeTheNumberItReturns(): Promise<void> {
  const draws = (...numbers: number[]): (() => number) => {
    let position = 0;
    return () => numbers[Math.min(position++, numbers.length - 1)] ?? 0;
  };
  const dialAnswers = (...answers: (boolean | null)[]): ((port: number) => Promise<boolean | null>) => {
    let position = 0;
    return () => {
      const answer = answers[Math.min(position++, answers.length - 1)];
      return Promise.resolve(answer === undefined ? false : answer);
    };
  };
  const holders: Server[] = [];
  const hold = async (port: number, host: string): Promise<void> => {
    const holder = createServer();
    holders.push(holder);
    await once(holder.listen(port, host), 'listening');
  };
  try {
    const heldNumber = await reservePort();
    const nextNumber = await reservePort();
    await hold(heldNumber, '127.0.0.1');
    assert.equal(
      await unheldPort(draws(heldNumber, nextNumber), undefined, dialAnswers(false)),
      nextNumber,
      'a number a listener holds is not proved free',
    );

    const refuseFirst = (port: number): Promise<NodeJS.ErrnoException | null> =>
      Promise.resolve(port === 1115 ? Object.assign(new Error('excluded'), { code: 'EACCES' }) : null);
    assert.equal(
      await unheldPort(draws(1115, 1116), refuseFirst, dialAnswers(false)),
      1116,
      'a bind that fails for any reason takes the next draw',
    );
    let drawn = 0;
    await assert.rejects(
      async () =>
        await unheldPort(
          () => {
            drawn += 1;
            return 1115;
          },
          () => Promise.resolve(Object.assign(new Error('excluded'), { code: 'EACCES' })),
          dialAnswers(false),
        ),
      new RegExp(`${PORT_BAND.first}.*${PORT_BAND.last}.*2000 draws.*EACCES`),
      'a band that gives nothing is an error naming the band and the last code',
    );
    assert.equal(drawn, 2000, 'after 2,000 draws');

    const wildHeld = await reservePort();
    const wildNext = await reservePort();
    await hold(wildHeld, '0.0.0.0');
    assert.equal(
      await unheldPort(draws(wildHeld, wildNext)),
      wildNext,
      'a number held on every interface is not proved free',
    );

    const bindTakes = (): Promise<null> => Promise.resolve(null);
    let tried = 0;
    const counting = (...numbers: number[]): (() => number) => {
      const draw = draws(...numbers);
      return () => {
        tried += 1;
        return draw();
      };
    };
    assert.equal(
      await unheldPort(counting(1117, 1118), bindTakes, dialAnswers(null, false)),
      1118,
      'one unanswered dial draws the next number',
    );
    assert.equal(tried, 2, 'and draws exactly twice');
    tried = 0;
    let counted = 1117;
    await assert.rejects(
      async () =>
        await unheldPort(
          () => {
            tried += 1;
            return counted++;
          },
          bindTakes,
          dialAnswers(null),
        ),
      /port 1119 /,
      'the third unanswered dial rejects, naming its port',
    );
    assert.equal(tried, 3, 'after exactly three draws');
  } finally {
    for (const holder of holders) {
      holder.close();
    }
  }
}

async function thePortWalkWrapsAndEachProcessStartsItsOwn(): Promise<void> {
  const asked: number[] = [];
  const walk = bandWalk(29_998, (first) => {
    asked.push(first);
    return Promise.resolve(true);
  });
  assert.deepEqual(
    [await walk(), await walk(), await walk()],
    [29_998, 29_999, 10_001],
    'the walk wraps inside the band and gives no first number',
  );
  assert.deepEqual(asked, [29_900, 10_000], 'each block is asked for once, as the walk enters it');

  const kernelStarts: number[] = [];
  if (process.platform === 'win32') {
    for (const family of ['ipv4', 'ipv6']) {
      const shown = spawnSyncHidden('netsh', ['int', family, 'show', 'dynamicport', 'tcp'], {
        encoding: 'utf8',
      });
      kernelStarts.push(Number(/Start Port\s*:\s*(\d+)/.exec(shown.stdout)?.[1]));
    }
  } else if (process.platform === 'linux') {
    kernelStarts.push(Number(readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8').split(/\s+/)[0]));
  } else {
    const shown = spawnSyncHidden('sysctl', ['-n', 'net.inet.ip.portrange.first'], { encoding: 'utf8' });
    kernelStarts.push(Number(shown.stdout.trim()));
  }
  for (const start of kernelStarts) {
    assert.ok(start > PORT_BAND.last, `port zero starts above the band: ${kernelStarts.join(', ')}`);
  }

  const firsts = new Set<string>();
  for (let count = 0; count < 3; count += 1) {
    const printed = childPrints(
      "import { reservePort } from './test/support/server.js'; console.log(await reservePort());",
    );
    const first = Number(printed);
    assert.ok(first >= PORT_BAND.first && first <= PORT_BAND.last, `from the band: ${printed}`);
    firsts.add(printed);
  }
  assert.ok(firsts.size > 1, `three processes do not all start at one number: ${[...firsts].join(', ')}`);

  const other = await bandWalk(await reservePort())();
  const second = Number(
    childPrints(
      `import { bandWalk } from './test/support/server.js'; console.log(await bandWalk(${other})());`,
    ),
  );
  assert.ok(second >= PORT_BAND.first && second <= PORT_BAND.last, `from the band: ${second}`);
  assert.notEqual(blockOf(second), blockOf(other), `another process leaves the block of ${other}: ${second}`);

  const game = createServer();
  const shut = await listenOnAReservedPort(game);
  game.close();
  const drawn = Number(
    childPrints(
      `import { bandWalk, unheldPort } from './test/support/server.js'; console.log(await unheldPort(bandWalk(${shut})));`,
    ),
  );
  assert.notEqual(blockOf(drawn), blockOf(shut), `a shut number's block is not handed on: ${drawn}`);
}

const blockOf = (port: number): number =>
  PORT_BAND.first + Math.floor((port - PORT_BAND.first) / PORT_BAND.block) * PORT_BAND.block;

function childPrints(script: string): string {
  const printed = spawnSyncHidden(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(printed.status, 0, `a process prints its port: ${printed.stderr}`);
  assert.equal(printed.signal, null, 'and leaves without being stopped');
  return printed.stdout.trim();
}

async function aProcessDrawsOnlyFromBlocksItHolds(): Promise<void> {
  const recording = (answer: (first: number) => boolean, after = 0) => {
    const asked: number[] = [];
    const hold = async (first: number): Promise<boolean> => {
      asked.push(first);
      if (after > 0) {
        await delay(after);
      }
      return answer(first);
    };
    return { asked, hold };
  };

  const refusing = recording((first) => first !== 12_000);
  assert.equal(await bandWalk(12_050, refusing.hold)(), 12_101, 'a block that cannot be held is passed over');
  assert.deepEqual(refusing.asked, [12_000, 12_100], 'and is asked for once');

  const refusingAll = recording(() => false);
  const empty = bandWalk(10_000, refusingAll.hold);
  const none = /none of the 200 blocks from 10000 to 29999 could be held/;
  await assert.rejects(empty, none, 'a band no block of which can be held is refused');
  assert.equal(refusingAll.asked.length, 200, 'after every block was asked for');
  await assert.rejects(empty, none, 'and the next call does the same');
  assert.equal(refusingAll.asked.length, 400, 'asking every block again');

  const slow = recording(() => true, 20);
  const together = bandWalk(12_098, slow.hold);
  assert.deepEqual(
    await Promise.all([together(), together(), together()]),
    [12_098, 12_099, 12_101],
    'calls made together take their turns',
  );
  assert.deepEqual(slow.asked, [12_000, 12_100], 'and each block is asked for once');

  const onlyOne = recording((first) => first === 12_000);
  const lone = bandWalk(12_098, onlyOne.hold);
  assert.deepEqual(
    [await lone(), await lone(), await lone()],
    [12_098, 12_099, 12_001],
    'a block held stays held',
  );
  assert.equal(onlyOne.asked.length, 200, 'and is not asked for again');

  const gaps = recording((first) => first !== 12_100 && first !== 12_200);
  const across = bandWalk(12_098, gaps.hold);
  followsAlongTheWalk([await across(), await across(), await across()]);
  assert.deepEqual(
    gaps.asked,
    [12_000, 12_100, 12_200, 12_300],
    'two blocks in a row that cannot be held are passed over',
  );

  const plain = recording(() => true);
  assert.equal(await bandWalk(12_000, plain.hold)(), 12_001, 'a start that is a first number is not given');
  assert.deepEqual(plain.asked, [12_000], 'though its block is asked for');

  const port = await reservePort();
  const away = await bandWalk(port)();
  assert.ok(away >= PORT_BAND.first && away <= PORT_BAND.last, `from the band: ${away}`);
  assert.notEqual(blockOf(away), blockOf(port), 'the real hold keeps the block of a reserved port');
  const first = blockOf(away);
  const probe = createServer();
  try {
    await assert.rejects(
      async () => {
        await once(probe.listen(first, '127.0.0.1'), 'listening');
      },
      { code: 'EADDRINUSE' },
      'the first number of a block the walk entered is held',
    );
  } finally {
    probe.close();
  }
  const dialled = createConnection({ port: first, host: '127.0.0.1' });
  dialled.on('error', () => undefined);
  const closed = await once(dialled, 'close', { signal: AbortSignal.timeout(10_000) }).then(
    () => true,
    () => false,
  );
  dialled.destroy();
  assert.ok(closed, `the hold on ${first} lets a dial go at once rather than keeping it open`);
}
