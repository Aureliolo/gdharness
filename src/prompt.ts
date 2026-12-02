/**
 * Asking the person running the command, when there is one. Without a terminal the default is taken
 * and nothing is asked, because a prompt nobody can answer hangs the command.
 */

import process from 'node:process';
import { createInterface, type Interface } from 'node:readline/promises';

export function interactive(): boolean {
  // isTTY is undefined, not false, on a pipe.
  return atTerminal(process.stdin) && atTerminal(process.stdout);
}

/** Node's types say isTTY is always a boolean, and on a pipe it is undefined. */
function atTerminal(stream: { readonly isTTY?: boolean }): boolean {
  return stream.isTTY === true;
}

export class Ask {
  private line: Interface | undefined;

  async confirm(question: string, fallback: boolean): Promise<boolean> {
    if (!interactive()) {
      return fallback;
    }
    this.line ??= createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await this.line.question(`${question} ${fallback ? '[Y/n]' : '[y/N]'} `)).trim();
    return answer === '' ? fallback : answer.toLowerCase().startsWith('y');
  }

  close(): void {
    this.line?.close();
    this.line = undefined;
  }
}
