export interface TurnedAway {
  readonly pid: number;
  readonly option: string;
  readonly at: Date;
}

export interface GodotConnectionInfo {
  projectPath?: string;
  connectedAt: Date;
  lastPongAt?: Date;
  addonVersion?: string;
  addonDigest?: string | undefined;
  editorPid?: number | undefined;
  lspPort?: number | undefined;
  dapPort?: number | undefined;
  debugPort?: number | undefined;
  openedByAServer?: boolean | undefined;
  startedByAnEditor?: boolean | undefined;
  syncsBreakpoints?: boolean | undefined;
  hidden?: boolean | undefined;
  identifying?: boolean;
  greeted?: boolean;
}

export interface BridgeStatus {
  host: string;
  port: number | null;
  connected: boolean;
  projectPath?: string | undefined;
  connectedAt?: Date | undefined;
  lastPongAt?: Date | undefined;
  addonVersion?: string | undefined;
  addonDigest?: string | undefined;
  editorPid?: number | undefined;
  lspPort?: number | undefined;
  dapPort?: number | undefined;
  debugPort?: number | undefined;
  openedByAServer?: boolean | undefined;
  startedByAnEditor?: boolean | undefined;
  syncsBreakpoints?: boolean | undefined;
  hidden?: boolean | undefined;
  turnedAway?: TurnedAway | undefined;
  identifying?: boolean | undefined;
  pendingRequests: number;
  queuedResources: number;
  listeningSince?: Date | undefined;
  portWanted?: number | undefined;
}

export const CONNECT_WINDOW_MS = 35_000;

export function mayYetConnect(listeningSince: Date | undefined, now: number = Date.now()): boolean {
  return listeningSince === undefined || now - listeningSince.getTime() < CONNECT_WINDOW_MS;
}

export function theEditorHasComeBack(
  status: { connected: boolean; connectedAt?: Date | undefined },
  startedAt: number,
): boolean {
  return status.connected && (status.connectedAt?.getTime() ?? 0) > startedAt;
}

export function anEditorIsStillComing(
  listeningSince: Date | undefined,
  launchedEditorIsAlive: boolean,
  now: number = Date.now(),
): boolean {
  return mayYetConnect(listeningSince, now) || launchedEditorIsAlive;
}
