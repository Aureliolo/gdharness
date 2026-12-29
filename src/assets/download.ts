import { callSignal } from '../call-signal.js';
import { errorMessage } from '../errors.js';

export class AssetError extends Error {
  readonly solutions: string[];
  constructor(message: string, solutions: string[]) {
    super(message);
    this.solutions = solutions;
  }
}

const MOST_REDIRECTS = 5;

async function answered(address: string, signal: AbortSignal): Promise<Response> {
  let url = address;
  for (let hop = 0; hop <= MOST_REDIRECTS; hop += 1) {
    if (!URL.canParse(url) || new URL(url).protocol !== 'https:') {
      throw new Error(`${url} is not an https address`);
    }
    // Poly Haven's API terms ask for a user agent that names the software.
    const response = await fetch(url, { redirect: 'manual', headers: { 'user-agent': 'gdharness' }, signal });
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || location === null) {
      return response;
    }
    url = new URL(location, url).href;
  }
  throw new Error('too many redirects');
}

export async function download(url: string, mostBytes: number, timeoutMs: number): Promise<Buffer> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const call = callSignal();
  try {
    const response = await answered(url, call === undefined ? timeout : AbortSignal.any([call, timeout]));
    if (!response.ok || response.body === null) {
      throw new Error(`HTTP ${String(response.status)}`);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > mostBytes) {
        throw new Error(`it is larger than the ${String(mostBytes >> 20)} MiB left for it`);
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } catch (error) {
    throw new AssetError(`${new URL(url).host} did not give ${url}: ${errorMessage(error)}.`, [
      'Ask again with a network, or take a smaller resolution',
    ]);
  }
}
