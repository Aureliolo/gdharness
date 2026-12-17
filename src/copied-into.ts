/**
 * On Windows an engine flushes a file after every write, 1.5 to 4 ms a line, against 0.04 ms for a pipe,
 * so the engine gets pipes and this process writes the file.
 */

import { writeSync } from 'node:fs';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

const DRAIN_MS = 5000;

export function copiedInto(
  output: number,
  streams: readonly Readable[],
  exited: Promise<unknown>,
): Promise<void> {
  let writing = true;
  const ended = streams.map(
    (stream) =>
      new Promise<void>((settle) => {
        stream.on('data', (chunk: Buffer) => {
          if (!writing) {
            return;
          }
          try {
            writeSync(output, chunk);
          } catch {
            writing = false;
          }
        });
        stream.once('close', settle);
      }),
  );
  const all = Promise.all(ended).then(() => undefined);
  const drained = exited.then(() => delay(DRAIN_MS, undefined, { ref: false }));
  return Promise.race([all, drained]).then(() => {
    writing = false;
    for (const stream of streams) {
      stream.destroy();
    }
  });
}
