import { resolve } from 'node:path';
import { isSameDirectory, realAsFarAsItExists } from './paths.js';
import {
  announcedAndGone,
  RUNTIME_PROTOCOL,
  type RuntimeEndpoint,
  type UnspokenRuntime,
} from './runtime-announcements.js';

type RuntimeChoice = { endpoint: RuntimeEndpoint } | { problem: string };

export function describe(endpoint: RuntimeEndpoint): string {
  return `pid ${endpoint.pid} on ${endpoint.address}:${endpoint.port} (${endpoint.project.name || 'unnamed'} at ${endpoint.project.path})`;
}

function describeWithin(endpoint: RuntimeEndpoint): string {
  return `pid ${endpoint.pid} on ${endpoint.address}:${endpoint.port}`;
}

function theOneProject(endpoints: readonly RuntimeEndpoint[]): string | undefined {
  if (endpoints.some((endpoint) => endpoint.project.path === '')) {
    return undefined;
  }
  const paths = new Set(endpoints.map((endpoint) => realAsFarAsItExists(resolve(endpoint.project.path))));
  const only = [...paths][0];
  return paths.size === 1 ? only : undefined;
}

function severalFrom(project: string, games: readonly RuntimeEndpoint[]): string {
  return (
    `${games.length} games are running from ${project}: ${games.map(describeWithin).join('; ')}. ` +
    'Pass pid to choose one. projectPath cannot, because every one of them has this one. ' +
    'editor_status lists them under runtimes.'
  );
}

export function whichHalfIsBehind(unspoken: readonly UnspokenRuntime[]): string {
  const exports = unspoken.filter(
    (game) => game.protocol < RUNTIME_PROTOCOL && (game.exported === true || game.project.path === ''),
  );
  const exportAgain =
    exports.length === 0
      ? ''
      : `. ${exports.map((game) => `pid ${game.pid}`).join(', ')} ${exports.length === 1 ? 'is an exported build, which holds the addon it was' : 'are exported builds, which hold the addon they were'} exported with: once the project's addon is reinstalled, export again with project_export run and debug: true, and start the new build`;
  const pids = (games: readonly UnspokenRuntime[]): string =>
    games.map((game) => `pid ${game.pid}`).join(', ');
  const ahead = unspoken.filter((game) => game.protocol > RUNTIME_PROTOCOL);
  const behind = unspoken.filter((game) => game.protocol < RUNTIME_PROTOCOL);
  if (ahead.length > 0 && behind.length > 0) {
    return (
      `they are on both sides of it: reconnect this server for ${pids(ahead)}, and reinstall the ` +
      `addon and restart ${pids(behind)}${exportAgain}`
    );
  }
  if (ahead.length > 0) {
    return 'this server is the older half: reconnect it so it spawns the installed version';
  }
  return `the addon is the older half: reinstall it and restart ${behind.length === 1 ? 'the game' : 'those games'}${exportAgain}`;
}

function tooNew(unspoken: readonly UnspokenRuntime[]): string {
  const named = unspoken
    .map(
      (game) =>
        `pid ${game.pid} speaks ${game.protocol} (${game.project.name || 'unnamed'} at ${game.project.path})`,
    )
    .join('; ');
  const count = unspoken.length === 1 ? 'A game is running' : `${unspoken.length} games are running`;
  const spoken = new Set(unspoken.map((game) => game.protocol)).size === 1 ? 'a protocol' : 'protocols';
  return `${count}, in ${spoken} this server does not speak: ${named}. This server speaks ${RUNTIME_PROTOCOL}, so ${whichHalfIsBehind(unspoken)}.`;
}

export function chooseRuntime(
  endpoints: readonly RuntimeEndpoint[],
  projectPath?: string,
  unspoken: readonly UnspokenRuntime[] = [],
  pid?: number,
): RuntimeChoice {
  if (pid !== undefined) {
    return chooseByPid(endpoints, pid, projectPath, unspoken);
  }
  if (endpoints.length === 0) {
    return unspoken.length > 0 ? { problem: tooNew(unspoken) } : nothingRunning(projectPath);
  }
  if (projectPath !== undefined) {
    return chooseByProject(endpoints, resolve(projectPath));
  }
  if (endpoints.length === 1 && endpoints[0]) {
    return { endpoint: endpoints[0] };
  }
  return chooseAmongSeveral(endpoints);
}

function chooseByPid(
  endpoints: readonly RuntimeEndpoint[],
  pid: number,
  projectPath: string | undefined,
  unspoken: readonly UnspokenRuntime[],
): RuntimeChoice {
  const named = endpoints.find((endpoint) => endpoint.pid === pid);
  if (named !== undefined) {
    if (projectPath !== undefined && !isSameDirectory(named.project.path, projectPath)) {
      const running =
        named.project.path === '' ? 'announced no project path' : `is running ${named.project.path}`;
      return {
        problem: `The game with pid ${pid} ${running}, not ${resolve(projectPath)}. Running: ${endpoints.map(describe).join('; ')}.`,
      };
    }
    return { endpoint: named };
  }
  const tooNewToo = unspoken.find((game) => game.pid === pid);
  if (tooNewToo !== undefined) {
    return { problem: tooNew([tooNewToo]) };
  }
  if (endpoints.length > 0) {
    return {
      problem: `No running game has pid ${pid}. Running: ${endpoints.map(describe).join('; ')}. editor_status lists them under runtimes as they come and go.`,
    };
  }
  if (unspoken.length > 0) {
    return { problem: `No game reachable from here has pid ${pid}. ${tooNew(unspoken)}` };
  }
  return {
    problem: `No game with the runtime addon is running, so there is none with pid ${pid}. Start one with editor_run, or play the project from the editor with the addon enabled.`,
  };
}

function nothingRunning(projectPath: string | undefined): RuntimeChoice {
  const went = announcedAndGone(projectPath);
  const first = went[0];
  if (first === undefined) {
    return {
      problem:
        'No game with the runtime addon is running. Start one with editor_run, or play the project from the editor with the addon enabled.',
    };
  }
  const ago = Math.max(1, Math.round((Date.now() - first.noticedAt) / 1000));
  const others = went.length - 1;
  const earlier =
    others === 0 ? '' : ` ${others} earlier ${others === 1 ? 'one' : 'ones'} went the same way.`;
  return {
    problem:
      `A game with the runtime addon announced itself and its process is gone: pid ${first.pid}` +
      `${first.project === '' ? '' : ` for ${first.project}`}, noticed ${ago}s ago.${earlier}` +
      ' It quit or was ended rather than never starting, so editor_output has what it printed' +
      ' on the way, including whatever it broke on. Start another with editor_run once you have read it.',
  };
}

function chooseByProject(endpoints: readonly RuntimeEndpoint[], wanted: string): RuntimeChoice {
  const matching = endpoints.filter((endpoint) => isSameDirectory(endpoint.project.path, wanted));
  if (matching.length === 0) {
    return {
      problem: `No running game is from ${wanted}. Running: ${endpoints.map(describe).join('; ')}.`,
    };
  }
  if (matching.length === 1 && matching[0]) {
    return { endpoint: matching[0] };
  }
  return { problem: severalFrom(wanted, matching) };
}

function chooseAmongSeveral(endpoints: readonly RuntimeEndpoint[]): RuntimeChoice {
  const shared = theOneProject(endpoints);
  if (shared !== undefined) {
    return { problem: severalFrom(shared, endpoints) };
  }
  return {
    problem: `Several games are running: ${endpoints.map(describe).join('; ')}. Pass pid to choose one, or projectPath when the project you mean is running only one.`,
  };
}
