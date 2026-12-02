/** Notes a tool answer carries, read from the state of the server. */

import { configDisagrees } from '../config-pin.js';
import type { RuntimeEndpoint } from '../runtime-client.js';
import type { GodotServer } from '../server.js';
import { runtimeMismatch, SERVER_VERSION } from '../server-version.js';
import { installedAddonVersion, installedRuntimeDigest, shippedRuntimeDigest } from '../setup.js';

export function nonEmpty<T extends Record<string, readonly unknown[]>>(lists: T): Partial<T> {
  const kept: Partial<T> = { ...lists };
  for (const key in kept) {
    if (Object.hasOwn(kept, key) && kept[key]?.length === 0) {
      delete kept[key];
    }
  }
  return kept;
}

/** Read from disk, so it is true whether or not an editor is open. */
export function projectHasMovedOn(server: GodotServer): string | null {
  if (server.ownProject === null) {
    return null;
  }
  const installed = installedAddonVersion(server.ownProject);
  return installed === null || installed === SERVER_VERSION ? null : installed;
}

export function runtimeStaleNote(endpoint: RuntimeEndpoint): string | undefined {
  const project = endpoint.project.path;
  return runtimeMismatch(
    endpoint.pid,
    endpoint.addon,
    SERVER_VERSION,
    shippedRuntimeDigest(),
    project === '' ? undefined : installedRuntimeDigest(project),
    project,
  );
}

export function configDisagreement(server: GodotServer): string | null {
  return server.ownProject === null ? null : configDisagrees(server.ownProject, SERVER_VERSION);
}

export function orNothing<T>(list: T[]): T[] | undefined {
  return list.length > 0 ? list : undefined;
}
