import type { GodotProcess } from '../godot-process.js';
import { ancestorsIn, descendantsIn, processTree } from '../process-children.js';
import { runtimesAnnounced } from '../runtime-announcements.js';
import type { GodotServer } from '../server.js';
import { tieThroughTheTree } from './game-adopt.js';
import { beganBy } from './run-facts.js';
import {
  announcedOfTheRunsProject,
  announcedPidOf,
  gameByCommandLineIn,
  theProjectsEngine,
} from './run-identity.js';

export interface GameUnderTheRun {
  readonly pid: number;
  readonly how: 'announced' | 'command line';
  readonly identifiedBy: string;
}

export type StartedByTheRun =
  | { readonly unknown: 'platform' | 'no process' }
  | {
      readonly unknown: false;
      readonly games: readonly GameUnderTheRun[];
      readonly others: readonly number[];
    };

export interface ChildrenEnded {
  readonly ended: readonly GameUnderTheRun[];
  readonly left: readonly number[];
  readonly unknown: false | 'platform' | 'no process';
}

export function endChildrenAmong(started: StartedByTheRun): ChildrenEnded {
  if (started.unknown !== false) {
    return { ended: [], left: [], unknown: started.unknown };
  }
  for (const game of started.games) {
    try {
      process.kill(game.pid);
    } catch {
      // Gone with the run.
    }
  }
  return { ended: started.games, left: [...started.others], unknown: false };
}

export async function whatTheRunStarted(server: GodotServer, run: GodotProcess): Promise<StartedByTheRun> {
  const tree = await processTree();
  if (tree === undefined) {
    return { unknown: 'platform' };
  }
  const announced = announcedOfTheRunsProject(server, run, runtimesAnnounced().running);
  const games = new Set(announced.map((one) => one.pid));
  const own =
    announcedPidOf(server, run, announced) ??
    tieThroughTheTree(server, run, tree, announced) ??
    run.gamePid ??
    gameByCommandLineIn(server, run, tree);
  if (own !== undefined && run.announcedPid === undefined) {
    run.gamePid = own;
  }
  const roots = [run.pid, own].filter((one): one is number => one !== null && one !== undefined);
  if (roots.length === 0) {
    return { unknown: 'no process' };
  }
  const under = new Set(roots.flatMap((root) => descendantsIn(tree, root, beganBy(run))));
  for (const root of roots) {
    under.delete(root);
  }
  const started = [...under].toSorted((a, b) => a - b);
  const found: GameUnderTheRun[] = [];
  const others: number[] = [];
  for (const pid of started) {
    if (games.has(pid)) {
      found.push({ pid, how: 'announced', identifiedBy: 'announced as a game of this project' });
      continue;
    }
    const engines = [...roots, ...roots.flatMap((root) => ancestorsIn(tree, pid, root))];
    const read = theProjectsEngine(run, tree, pid, engines);
    if (read !== null) {
      found.push({
        pid,
        how: 'command line',
        identifiedBy: `${read.executable} run with --path ${read.projectPath ?? ''}, this project's engine on this project`,
      });
      continue;
    }
    others.push(pid);
  }
  return { unknown: false, games: found, others };
}
