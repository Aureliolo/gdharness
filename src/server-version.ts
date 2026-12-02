import { currentRunner, runLine } from './runner.js';
import { isNewer } from './update-check.js';
import { getLocalVersion } from './version.js';

export const DEBUG_MODE: boolean = process.env['GDHARNESS_DEBUG'] === '1';

export const SERVER_VERSION = getLocalVersion();

/**
 * Whether an addon runs code other than what this server ships. By digest, since the version moves
 * on every release and the addon code mostly does not.
 */
export function staleAddon(addonDigest: string, shippedDigest: string): boolean {
  return addonDigest !== shippedDigest;
}

/**
 * Why an editor running this server's addon code reports another version, or undefined. Asked only
 * of an editor that is not stale: it still reports the version it loaded, which is right.
 */
export function sameCodeNote(addonVersion: string, serverVersion: string): string | undefined {
  if (addonVersion === '' || addonVersion === serverVersion) {
    return undefined;
  }
  const same = `The editor loaded the ${addonVersion} addons, which are the same code this ${serverVersion} server ships, so nothing needs restarting`;
  // Which version moves next depends on which half is behind: an editor opened after the project's
  // pin moved holds the newer addon and keeps it across a restart, so this server is behind.
  return isNewer(addonVersion, serverVersion)
    ? `${same}. This server is the older of the two, which a reconnect in your harness settles once the project pins ${addonVersion}.`
    : `${same}. addonVersion is the version the editor loaded when it started.`;
}

/**
 * Why the editor is not asked anything, and what to do, when it and this server run different addon
 * code. Undefined when they agree. Which half is behind decides the advice: a restart fixes an old
 * editor, but a newer addon on disk under an old server needs the MCP server reconnected.
 */
export function addonMismatch(
  addonVersion: string,
  serverVersion: string,
  addonDigest: string,
  shippedDigest: string,
  onDisk?: string | null,
  openedElsewhere = false,
): string | undefined {
  if (!staleAddon(addonDigest, shippedDigest)) {
    return undefined;
  }
  const reported = addonVersion;
  // What a restart would load is the project's addons on disk, not this server's, so a server newer
  // than the addons it finds is not told to restart the editor.
  const restartAdvice =
    onDisk !== undefined && onDisk !== shippedDigest
      ? `The project's own addons are not this server's either, so a restart would load the same code again: run  ${runLine(currentRunner(), serverVersion, 'upgrade')}  in a shell in the project directory, which installs the ${serverVersion} addons, and editor_launch restart then picks them up.`
      : 'Restart it with editor_launch restart to pick this one up.';
  const restart = openedElsewhere
    ? `${restartAdvice} No server opened this editor, so that restart is refused while it has no window: pass hidden: false to accept one.`
    : restartAdvice;
  const asked = 'so this server asks it nothing but to quit:';
  if (reported === serverVersion) {
    return `The editor is running a different build of the ${reported} addon from the one this server ships, ${asked} ${restart}`;
  }
  const editor = reported === '' ? 'an addon with no version marker' : `the ${reported} addon`;
  const both = `The editor is running ${editor} while this server ships ${serverVersion}, ${asked}`;
  if (reported !== '' && isNewer(reported, serverVersion)) {
    return `${both} this server is the older half. Reconnect it in your harness so it spawns ${reported}.`;
  }
  return `${both} ${restart}`;
}

export function runtimeAddonUnknown(addon: { readonly version: string; readonly digest: string }): boolean {
  return addon.version === '' && addon.digest === '';
}

/**
 * Why a game is not asked anything, and what to do, when it runs a runtime addon other than this
 * server's. Undefined when it runs this server's or cannot say. [param onDisk] is the digest the
 * game's own project holds, which it loads next start.
 */
export function runtimeMismatch(
  pid: number,
  addon: { readonly version: string; readonly digest: string },
  serverVersion: string,
  shippedDigest: string,
  onDisk: string | null | undefined,
  projectPath: string,
): string | undefined {
  if (runtimeAddonUnknown(addon) || !staleAddon(addon.digest, shippedDigest)) {
    return undefined;
  }
  const game = `The game (pid ${pid})`;
  if (addon.version !== '' && isNewer(addon.version, serverVersion)) {
    return `${game} is running the ${addon.version} runtime addon while this server ships ${serverVersion}, so this server asks it nothing. This server is the older half: reconnect it in your harness so it spawns ${addon.version}.`;
  }
  let loaded: string;
  if (addon.version === serverVersion) {
    loaded = `a different build of the ${serverVersion} runtime addon from the one this server ships`;
  } else if (addon.version === '') {
    loaded = `a runtime addon with no version marker, while this server ships ${serverVersion}`;
  } else {
    loaded = `the ${addon.version} runtime addon, while this server ships ${serverVersion}`;
  }
  let remedy: string;
  if (onDisk === undefined) {
    remedy = `The game reported no project, so what it loads when it next starts is not known. Run  ${runLine(currentRunner(), serverVersion, 'upgrade')}  in a shell in its project directory, which installs the ${serverVersion} addons, then start the game again.`;
  } else if (onDisk !== shippedDigest) {
    remedy = `The project's own runtime addon is not this server's either, so starting the game again loads the same code: run  ${runLine(currentRunner(), serverVersion, `upgrade "${projectPath}"`)}  in a shell, which installs the ${serverVersion} addons, and the game picks them up when it next starts.`;
  } else {
    remedy = `The project holds this server's runtime addon, so the game picks it up when it next starts.`;
  }
  return `${game} is running ${loaded}, so this server asks it nothing: its answers would come from that code. ${remedy}`;
}
