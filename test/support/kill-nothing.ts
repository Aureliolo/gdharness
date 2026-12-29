import processes, { type SpawnSyncOptions } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const real = processes.spawnSync;
Object.assign(processes, {
  spawnSync: (command: string, args: readonly string[], options: SpawnSyncOptions) =>
    command === 'taskkill' ? { status: 1 } : real(command, args, options),
});
syncBuiltinESMExports();
process.kill = () => true;
