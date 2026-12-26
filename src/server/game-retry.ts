import { rmSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import type { GodotProcess } from '../godot-process.js';
import { readRunRecord } from '../run-record.js';
import type { GodotServer } from '../server.js';
import { ENGINE_STARTS, START_RETRY_MS } from '../start-race.js';
import { endedAsItStarted } from '../start-watch.js';
import { runtimeUp } from './game-announce.js';
import type { RunPlayed } from './game-run.js';
import { holdRun } from './run-identity.js';

export function holdTheStart(server: GodotServer, started: GodotProcess, run: RunPlayed): void {
  started.announcedBefore = run.alreadyPlaying;
  started.bootScene = run.runtimeWaitMs.scene;
  if (run.headless || (run.args['visible'] !== true && process.platform === 'win32')) {
    started.outOfSight = true;
  }
  holdRun(server, started);
}

async function startedAfterADeath(
  server: GodotServer,
  dead: GodotProcess,
  run: RunPlayed,
  launch: () => Promise<GodotProcess | { error: string }>,
  starts: number,
): Promise<GodotProcess | null> {
  if (
    starts >= ENGINE_STARTS ||
    process.platform !== 'win32' ||
    dead.transcript === null ||
    dead.pid === null ||
    !(await endedAsItStarted({
      pid: dead.pid,
      output: dead.transcript,
      until: dead.startedAt + run.runtimeWaitMs.ms,
      exitCode: () => {
        const note = readRunRecord(run.project.value.path, undefined, dead.savesIn);
        return note?.pid === dead.pid && note.startedAt === dead.startedAt ? (note.exitCode ?? null) : null;
      },
    }))
  ) {
    return null;
  }
  rmSync(dead.transcript, { force: true });
  if (dead.profile !== undefined) {
    rmSync(dead.profile, { force: true });
  }
  await delay(START_RETRY_MS * 2 ** (starts - 1));
  const next = await launch();
  if ('error' in next) {
    return null;
  }
  holdTheStart(server, next, run);
  return next;
}

export async function runtimeOfTheStart(
  server: GodotServer,
  run: RunPlayed,
  first: GodotProcess,
  launch: () => Promise<GodotProcess | { error: string }>,
): Promise<{ started: GodotProcess; runtime: Record<string, unknown> }> {
  let started = first;
  for (let starts = 1; ; starts += 1) {
    const runtime = await runtimeUp(
      server,
      started,
      run.project.value.path,
      run.alreadyPlaying,
      run.runtimeWaitMs,
      run.given.length > 0,
    );
    const next = await startedAfterADeath(server, started, run, launch, starts);
    if (next === null) {
      return { started, runtime };
    }
    started = next;
  }
}
