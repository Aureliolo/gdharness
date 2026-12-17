export const HIDDEN_SPAWN_PRELUDE =
  "const { spawnHidden, spawnSyncHidden } = ((started) => ({ spawnHidden: (command, args, options = {}) => started.spawn(command, args, { ...options, windowsHide: true }), spawnSyncHidden: (command, args, options = {}) => started.spawnSync(command, args, { ...options, windowsHide: true }) }))(require('node:child_process'));";
