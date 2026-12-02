/**
 * Whether a newer gdharness has been published, asked in the background and never in the way.
 * Only the registry is contacted and only a version string is read. A check that fails or hangs costs a tool call nothing.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cacheHome } from './cache-home.js';
import { isRecord } from './records.js';
import { currentRunner, runLine } from './runner.js';

/** Only https, and nothing built from anything a caller supplies. */
const REGISTRY_ROOT = 'https://registry.npmjs.org';

/**
 * The one document this reads, wherever the registry is. The path is added to the address's own
 * path, so a mirror's query stays a query and a fragment is dropped rather than swallowing the path.
 */
function packageUrl(root: string): string {
  const url = new URL(root);
  url.hash = '';
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/gdharness/latest`;
  return url.toString();
}

/**
 * Where to ask: npm, unless the launching environment names another https URL, which a tool call cannot reach.
 * A value that is not an https URL is ignored, since a server that will not start over a mistyped mirror is worse than one that asks npm.
 */
export function registryFor(environment: Environment): string {
  const named = environment['GDHARNESS_REGISTRY'] ?? '';
  if (named === '') {
    return packageUrl(REGISTRY_ROOT);
  }
  try {
    return new URL(named).protocol === 'https:' ? packageUrl(named) : packageUrl(REGISTRY_ROOT);
  } catch {
    return packageUrl(REGISTRY_ROOT);
  }
}

/** Where a release's notes are, which is what an agent should read before recommending one. */
const RELEASES = 'https://github.com/Aureliolo/gdharness/releases/tag';

/**
 * How long an answer stands. Releases come several times a day and the cache is one file per user, so a long window left sessions on a stale answer.
 * Ten minutes bounds requests at six an hour for a user who is working, and none for one who is not: only a tool call starts a check.
 */
export const CACHE_MS = 10 * 60 * 1000;

/** A registry that answers slowly is one this waits out rather than lets build up. */
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * A cap on the body, because the size of what a host sends is the host's choice, not ours.
 * The document this reads is a few kilobytes.
 */
const MAX_BODY_BYTES = 1 << 20;

const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_MS = 60 * 60 * 1000;

/** Semantic versions only: anything else is a registry answering something this cannot judge. */
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

interface UpdateNotice {
  readonly current: string;
  readonly latest: string;
  readonly releaseNotes: string;
  readonly upgrade: string;
}

interface Cached {
  readonly checkedAt: number;
  readonly latest: string;
}

type Environment = Readonly<Record<string, string | undefined>>;

/** Where the answer is kept between runs, so a restart does not mean another request. */
export function cacheFile(environment: Environment = process.env): string {
  // A home directory is not guaranteed to exist under a service account, and a cache is the one
  // thing that may live in a temporary directory: losing it costs one extra request.
  try {
    const directory = cacheHome(environment);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    return join(directory, 'update-check.json');
  } catch {
    return join(tmpdir(), 'gdharness-update-check.json');
  }
}

function readCache(path: string): Cached | null {
  try {
    if (!existsSync(path)) {
      return null;
    }
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(parsed)) {
      return null;
    }
    const { checkedAt, latest } = parsed;
    if (typeof checkedAt !== 'number' || typeof latest !== 'string' || !VERSION.test(latest)) {
      return null;
    }
    return { checkedAt, latest };
  } catch {
    return null;
  }
}

function writeCache(path: string, entry: Cached): void {
  try {
    writeFileSync(path, JSON.stringify(entry), { encoding: 'utf8', mode: 0o600 });
  } catch {
    // A cache that cannot be written costs a request per check, which is not worth an error.
  }
}

/**
 * A leading `v` is not part of the number, build metadata is not part of the ordering, and the
 * dot-separated prerelease identifiers are kept for ordering two prereleases of one version.
 */
function parts(version: string): { numbers: number[]; prerelease: string[] | null } {
  const withoutBuild = (version.split('+')[0] ?? version).trim().replace(/^v/i, '');
  const dash = withoutBuild.indexOf('-');
  const numeric = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash);
  return {
    numbers: numeric.split('.').map((piece) => Number.parseInt(piece, 10) || 0),
    prerelease: dash === -1 ? null : withoutBuild.slice(dash + 1).split('.'),
  };
}

/** Semantic-version precedence of two prerelease lists: numbers below words, a shorter list below. */
function prereleaseNewer(left: string[], right: string[]): boolean {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === undefined || b === undefined) {
      return a !== undefined;
    }
    if (a === b) {
      continue;
    }
    const aNumber = /^\d+$/.test(a);
    const bNumber = /^\d+$/.test(b);
    if (aNumber && bNumber) {
      return Number(a) > Number(b);
    }
    if (aNumber !== bNumber) {
      return bNumber;
    }
    return a > b;
  }
  return false;
}

/** Whether the registry is offering something this server is behind. */
export function isNewer(candidate: string, current: string): boolean {
  const left = parts(candidate);
  const right = parts(current);
  for (let index = 0; index < 3; index += 1) {
    const a = left.numbers[index] ?? 0;
    const b = right.numbers[index] ?? 0;
    if (a !== b) {
      return a > b;
    }
  }
  if (left.prerelease === null || right.prerelease === null) {
    return left.prerelease === null && right.prerelease !== null;
  }
  return prereleaseNewer(left.prerelease, right.prerelease);
}

/** The published version, or null when the registry did not answer with one this can trust. */
async function fetchLatest(registry: string): Promise<string | null> {
  const response = await fetch(registry, {
    // The abbreviated document, which is what a client that only wants a version should ask for.
    headers: { accept: 'application/vnd.npm.install-v1+json, application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok || response.body === null) {
    return null;
  }
  const declared = Number.parseInt(response.headers.get('content-length') ?? '', 10);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return null;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) {
      return null;
    }
    chunks.push(chunk);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const version = isRecord(parsed) ? parsed['version'] : undefined;
  return typeof version === 'string' && VERSION.test(version) ? version : null;
}

/**
 * The check, as something a tool call can start and walk away from. One at a time, and a failure is retried on a window that doubles to an hour.
 * There is no timer: an idle session makes no requests until somebody uses it again.
 */
export class UpdateCheck {
  private latest: string | null = null;
  private checking = false;
  private asked = false;
  private checkedAt = 0;
  private retryAt = 0;
  private backoffMs = FIRST_RETRY_MS;
  private readonly enabled: boolean;
  private readonly current: string;
  private readonly cachePath: string;
  private readonly ask: () => Promise<string | null>;

  /**
   * [param ask] is the registry, a parameter so a caller can count requests and tell a server that asked from one that read another's answer.
   */
  constructor(
    current: string,
    environment: Environment = process.env,
    ask: () => Promise<string | null> = () => fetchLatest(registryFor(environment)),
  ) {
    this.current = current;
    this.enabled = (environment['GDHARNESS_NO_UPDATE_CHECK'] ?? '') === '';
    // Only a check that runs has a cache folder to make.
    this.cachePath = this.enabled ? cacheFile(environment) : '';
    this.ask = ask;
    // Off means off, not "ask nothing but go on repeating the last answer": a cache left behind
    // by a session before the switch was set would otherwise still be reported.
    const cached = this.enabled ? readCache(this.cachePath) : null;
    if (cached !== null) {
      this.latest = cached.latest;
      this.checkedAt = cached.checkedAt;
    }
  }

  /**
   * Starts a check if the answer in hand has gone stale, and returns immediately.
   * Always once per process whatever the cache says, since a server starting is a reconnect, and inheriting another process's reading would report the version before the release.
   */
  refresh(now = Date.now()): void {
    // A retry window further ahead than the longest one is a clock that was set back.
    const waiting = now < this.retryAt && this.retryAt - now <= MAX_RETRY_MS;
    if (!this.enabled || this.checking || waiting || (this.asked && !this.stale(now))) {
      return;
    }
    this.asked = true;
    this.checking = true;
    void this.ask()
      .then((version) => {
        if (version === null) {
          this.scheduleRetry(now);
          return;
        }
        this.latest = version;
        this.checkedAt = Date.now();
        this.backoffMs = FIRST_RETRY_MS;
        this.retryAt = 0;
        writeCache(this.cachePath, { checkedAt: this.checkedAt, latest: version });
      })
      .catch(() => {
        this.scheduleRetry(now);
      })
      .finally(() => {
        this.checking = false;
      });
  }

  /**
   * Whether the answer in hand is old enough to ask again. One definition, so starting a fetch and refusing to quote the answer cannot disagree.
   */
  private stale(now: number): boolean {
    // An answer dated ahead of now, from a clock that was set back or a file written under another
    // one, is as untrustworthy as an old one: it would otherwise stand until its date.
    const age = now - this.checkedAt;
    return age < 0 || age >= CACHE_MS;
  }

  private scheduleRetry(now: number): void {
    this.retryAt = now + this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_RETRY_MS);
  }

  /** What to tell the agent, or null when this is the newest there is. */
  notice(now = Date.now()): UpdateNotice | null {
    const latest = this.latest;
    if (!this.enabled || latest === null || !isNewer(latest, this.current)) {
      return null;
    }
    // Not an answer already judged too old: `refresh()` runs first and starts a fetch for exactly that case, so naming it would pair a stale version with an upgrade command.
    // Only while a fetch is in flight. A failed one leaves `checking` false and this reports what it has again, since offline and behind is worth saying.
    if (this.checking && this.stale(now)) {
      return null;
    }
    return {
      current: this.current,
      latest,
      releaseNotes: `${RELEASES}/v${latest}`,
      // Under whichever runner is running us, and with no path on it: somebody who installed with
      // bunx may have no Node at all, and upgrade takes the directory it is run in.
      upgrade: runLine(currentRunner(), latest, 'upgrade'),
    };
  }
}
