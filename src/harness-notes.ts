import process from 'node:process';
import type { AnnouncedServer } from './bridge-announce.js';
import { candidates } from './harness-detection.js';
import { currentRunner, type Runner } from './runner.js';
import { ownLine } from './server-version.js';

export function unconnectedNote(
  projectPath: string,
  version: string,
  runner: Runner = currentRunner(),
): string {
  const gdharness = `${runner === 'bunx' ? 'bunx --bun' : 'npx -y'} gdharness@${version}`;
  const where = projectPath === process.cwd() ? '' : ` "${projectPath}"`;
  const found = candidates(projectPath);
  if (found.length === 0) {
    return (
      'No agent is connected yet, and no harness was found on this machine.\n' +
      `  List the flags:  ${gdharness} harnesses\n` +
      `  Connect one:     ${gdharness} setup${where} --<harness>`
    );
  }
  return [
    'No agent is connected yet. To connect one, run:',
    ...found.map(({ harness }) => `  ${harness.name}: ${gdharness} setup${where} --${harness.id}`),
  ].join('\n');
}

interface Repinned {
  readonly moved: readonly string[];
  readonly written: number;
  readonly byHand: number;
}

export function harnessNote(
  repinned: Repinned,
  now: string,
  running: { readonly server: AnnouncedServer; readonly isThisVersion: boolean } | null = null,
): string {
  const alsoByHand =
    repinned.byHand === 0
      ? ''
      : `\n     ${repinned.byHand === 1 ? 'One harness above was' : `${repinned.byHand} harnesses above were`} handed a command to run instead. Run it too.`;
  const serving =
    running === null
      ? '     No gdharness server is announcing itself for this project, so which one your harness\n' +
        '     is running cannot be read from here.\n'
      : `     The server serving this project is gdharness ${running.server.version} (pid ${running.server.pid})${running.isThisVersion ? ', which is already this version.' : '.'}\n`;
  if (
    running?.isThisVersion === true &&
    repinned.byHand === 0 &&
    (repinned.moved.length > 0 || repinned.written > 0)
  ) {
    return `  2. Nothing for the harness: the server serving this project is gdharness ${running.server.version}\n     (pid ${running.server.pid}), which is already this version.`;
  }
  if (repinned.moved.length > 0) {
    return (
      `  2. Your harness config held ${repinned.moved.join(', ')} before this upgrade.\n` +
      `     It names ${now} now.\n` +
      serving +
      `     Reconnect the MCP server, or restart the harness.${alsoByHand}`
    );
  }
  if (repinned.written > 0) {
    return (
      '  2. Your harness config already named this version.\n' +
      serving +
      `     Reconnect the MCP server, or restart the harness.${alsoByHand}`
    );
  }
  if (repinned.byHand > 0) {
    return (
      '  2. None of the harness configs found here can be written for you, so nothing was\n' +
      `     re-pinned and a reconnect on its own would come back on the same server.\n` +
      '     Run what is printed above, then reconnect the MCP server or restart the harness.'
    );
  }
  return (
    '  2. No harness config here names gdharness, so nothing was re-pinned and there is no\n' +
    '     config for a reconnect to read. Run the command below to write one, or point your\n' +
    `     harness at  ${now}  yourself, then restart it.\n     ${ownLine('setup')}`
  );
}
