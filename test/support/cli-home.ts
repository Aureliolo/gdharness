import { join } from 'node:path';

/** [param env] with every place the command line looks for a home pointed at [param home], so an `upgrade` never rewrites the developer's own configs. */
export function withHome(env: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: join(home, '.config'),
  };
}
