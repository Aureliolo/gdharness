import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cacheHome } from './cache-home.js';
import { isRecord } from './records.js';
import { currentRunner, runLine } from './runner.js';

const REGISTRY_ROOT = 'https://registry.npmjs.org';

function packageUrl(root: string): string {
  const url = new URL(root);
  url.hash = '';
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/gdharness/latest`;
  return url.toString();
}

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

const RELEASES = 'https://github.com/Aureliolo/gdharness/releases/tag';

export const CACHE_MS = 10 * 60 * 1000;

const REQUEST_TIMEOUT_MS = 10_000;

const MAX_BODY_BYTES = 1 << 20;

const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_MS = 60 * 60 * 1000;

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

export function cacheFile(environment: Environment = process.env): string {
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

function parts(version: string): { numbers: number[]; prerelease: string[] | null } {
  const withoutBuild = (version.split('+')[0] ?? version).trim().replace(/^v/i, '');
  const dash = withoutBuild.indexOf('-');
  const numeric = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash);
  return {
    numbers: numeric.split('.').map((piece) => Number.parseInt(piece, 10) || 0),
    prerelease: dash === -1 ? null : withoutBuild.slice(dash + 1).split('.'),
  };
}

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

async function fetchLatest(registry: string): Promise<string | null> {
  const response = await fetch(registry, {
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

  constructor(
    current: string,
    environment: Environment = process.env,
    ask: () => Promise<string | null> = () => fetchLatest(registryFor(environment)),
  ) {
    this.current = current;
    this.enabled = (environment['GDHARNESS_NO_UPDATE_CHECK'] ?? '') === '';
    this.cachePath = this.enabled ? cacheFile(environment) : '';
    this.ask = ask;
    const cached = this.enabled ? readCache(this.cachePath) : null;
    if (cached !== null) {
      this.latest = cached.latest;
      this.checkedAt = cached.checkedAt;
    }
  }

  refresh(now = Date.now()): void {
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

  private stale(now: number): boolean {
    const age = now - this.checkedAt;
    return age < 0 || age >= CACHE_MS;
  }

  private scheduleRetry(now: number): void {
    this.retryAt = now + this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_RETRY_MS);
  }

  notice(now = Date.now()): UpdateNotice | null {
    const latest = this.latest;
    if (!this.enabled || latest === null || !isNewer(latest, this.current)) {
      return null;
    }
    if (this.checking && this.stale(now)) {
      return null;
    }
    return {
      current: this.current,
      latest,
      releaseNotes: `${RELEASES}/v${latest}`,
      upgrade: runLine(currentRunner(), latest, 'upgrade'),
    };
  }
}
