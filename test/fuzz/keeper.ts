import assert from 'node:assert/strict';
import { connect as connectTo } from 'node:net';
// biome-ignore lint/performance/noNamespaceImport: fast-check 5 has no default export and the properties read as fc.x
import * as fc from 'fast-check';
import { listenForTheServer } from '../../src/keeper-channel.js';

function answeredTo(address: string, pieces: readonly string[], cutOffAfterMs: number): Promise<string> {
  return new Promise((settle) => {
    let read = '';
    const socket = connectTo({ path: address, allowHalfOpen: true });
    const timer = setTimeout(() => {
      settle(`no answer in ${String(cutOffAfterMs)}ms`);
      socket.destroy();
    }, cutOffAfterMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      void (async (): Promise<void> => {
        for (const piece of pieces) {
          socket.write(piece);
          await new Promise((gap) => {
            setTimeout(gap, 3);
          });
        }
      })();
    });
    socket.on('data', (chunk: string) => {
      read += chunk;
    });
    const over = (): void => {
      clearTimeout(timer);
      settle(read);
    };
    socket.on('end', () => {
      over();
      socket.destroy();
    });
    socket.on('close', over);
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE' && error.code !== 'ECONNRESET') {
        read += `error ${error.message}`;
      }
      over();
    });
  });
}

export async function theKeeperAnswersEachConnectionOnce(): Promise<void> {
  const connection = fc.record({
    line: fc.constantFrom('stop', 'stop', 'nope', 'debug {"op":"nothing"}', 'debug nonsense', ''),
    cuts: fc.array(fc.nat({ max: 20 }), { maxLength: 3 }),
    after: fc.constantFrom('', 'stop\n', 'debug {}\n', 'junk'),
  });
  await fc.assert(
    fc.property(
      fc.array(connection, { maxLength: 4 }),
      fc.constantFrom('signalled', 'gone', 'throws'),
      fc.boolean(),
      async (connections, endsWith, halfLine) => {
        let ended = 0;
        const listening = await listenForTheServer(() => {
          ended += 1;
          if (endsWith === 'throws') {
            throw new Error('could not kill');
          }
          return endsWith;
        }, null);
        assert.ok(listening !== null, 'the keeper listens');
        try {
          const half = halfLine ? answeredTo(listening.address, ['sto'], 150) : Promise.resolve('');
          const answers = await Promise.all(
            connections.map((one) => answeredTo(listening.address, piecesOf(one), 30_000)),
          );
          for (const [at, one] of connections.entries()) {
            assert.equal(
              answers[at],
              `${keeperSays(one.line, endsWith)}\n`,
              `connection ${String(at)}: ${JSON.stringify(one)}`,
            );
          }
          assert.equal(
            ended,
            connections.filter((one) => one.line === 'stop').length,
            'a stop is acted on once',
          );
          assert.equal(await half, halfLine ? 'no answer in 150ms' : '', 'half a line gets no answer');
        } finally {
          listening.close();
        }
      },
    ),
    { numRuns: 12 },
  );
}

function piecesOf(one: { line: string; cuts: readonly number[]; after: string }): string[] {
  const text = `${one.line}\n${one.after}`;
  const points = [...new Set([one.line.length + 1, ...one.cuts.map((cut) => cut % (text.length + 1))])]
    .filter((cut) => one.after !== '' || cut !== one.line.length + 1)
    .toSorted((a, b) => a - b);
  return chunkedText(text, points);
}

function keeperSays(line: string, endsWith: 'signalled' | 'gone' | 'throws'): string {
  if (line.startsWith('debug ')) {
    return '{"refused":"This run has no debugger."}';
  }
  if (line !== 'stop') {
    return 'unknown';
  }
  return endsWith === 'throws' ? 'could not end it: could not kill' : endsWith;
}

function chunkedText(text: string, points: readonly number[]): string[] {
  const pieces: string[] = [];
  let from = 0;
  for (const cut of [...points, text.length]) {
    pieces.push(text.slice(from, cut));
    from = cut;
  }
  return pieces.filter((piece) => piece !== '');
}
