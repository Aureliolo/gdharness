/**
 * The first line of a script a test hands to Node that starts processes, giving `spawnHidden` and
 * `spawnSyncHidden` as `src/spawn.ts` defines them, so no child opens a console window.
 */
export const HIDDEN_SPAWN_PRELUDE =
  "const { spawnHidden, spawnSyncHidden } = ((started) => ({ spawnHidden: (command, args, options = {}) => started.spawn(command, args, { ...options, windowsHide: true }), spawnSyncHidden: (command, args, options = {}) => started.spawnSync(command, args, { ...options, windowsHide: true }) }))(require('node:child_process'));";
