import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { cacheHome } from './cache-home.js';
import { callSignal } from './call-signal.js';
import { errorMessage } from './errors.js';

const MANUAL_ROOT = 'https://docs.godotengine.org/en';
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 4 << 20;
const FRESH_MS = 7 * 24 * 60 * 60 * 1000;
const PART_CHARS = 8000;
const FOUND_PAGES = 10;
const INVENTORY = 'objects.inv';

interface Page {
  readonly page: string;
  readonly title: string;
  readonly sections: string[];
}

interface Manual {
  readonly version: string;
  readonly pages: ReadonlyMap<string, Page>;
}

export interface ManualAsk {
  readonly words: string | undefined;
  readonly page: string | undefined;
  readonly part: number;
}

export type ManualAnswer =
  | { readonly ok: true; readonly payload: Record<string, unknown> }
  | { readonly ok: false; readonly message: string; readonly solutions: string[] };

type Fetched = { readonly body: Buffer } | { readonly missing: boolean; readonly reason: string };

async function download(url: string): Promise<Fetched> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const call = callSignal();
  try {
    const response = await fetch(url, {
      redirect: 'error',
      signal: call === undefined ? timeout : AbortSignal.any([call, timeout]),
    });
    if (!response.ok || response.body === null) {
      return { missing: response.status === 404, reason: `HTTP ${String(response.status)}` };
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > MAX_BODY_BYTES) {
        return { missing: false, reason: 'the answer is too large' };
      }
      chunks.push(chunk);
    }
    return { body: Buffer.concat(chunks) };
  } catch (error) {
    return { missing: false, reason: errorMessage(error) };
  }
}

function keep(path: string, body: Buffer): void {
  try {
    mkdirSync(join(path, '..'), { recursive: true });
    const partial = `${path}.${String(process.pid)}`;
    writeFileSync(partial, body);
    renameSync(partial, path);
  } catch {
    // A page that cannot be kept is asked for again next time.
  }
}

async function cached(version: string, name: string, url: string): Promise<Fetched> {
  const path = join(cacheHome(), 'manual', version, name);
  const there = existsSync(path);
  if (there && Date.now() - statSync(path).mtimeMs < FRESH_MS) {
    return { body: readFileSync(path) };
  }
  const fetched = await download(`${MANUAL_ROOT}/${version}/${url}`);
  if ('body' in fetched) {
    keep(path, fetched.body);
    return fetched;
  }
  return there ? { body: readFileSync(path) } : fetched;
}

function pageFile(page: string): string {
  return `${page.replaceAll('/', '__')}.rst`;
}

function readInventory(inventory: Buffer): Map<string, Page> {
  let start = 0;
  for (let line = 0; line < 4; line += 1) {
    start = inventory.indexOf('\n', start) + 1;
  }
  const entries = inflateSync(inventory.subarray(start)).toString('utf8').split('\n');
  const pages = new Map<string, Page>();
  const sections: [string, string][] = [];
  for (const entry of entries) {
    const [, role, uri, title] = /^.+? std:(doc|label) -?\d+ (\S+) (.+)$/.exec(entry) ?? [];
    if (uri === undefined || title === undefined) {
      continue;
    }
    const page = uri.replace(/\.html.*$/, '');
    if (role === 'doc') {
      pages.set(page, { page, title, sections: [] });
    } else if (title !== '-') {
      sections.push([page, title]);
    }
  }
  for (const [page, title] of sections) {
    const held = pages.get(page);
    if (held !== undefined && held.title !== title && !held.sections.includes(title)) {
      held.sections.push(title);
    }
  }
  return pages;
}

async function manualFor(version: string): Promise<Manual | { reason: string }> {
  const fetched = await cached(version, INVENTORY, INVENTORY);
  if ('body' in fetched) {
    return { version, pages: readInventory(fetched.body) };
  }
  return fetched.missing && version !== 'latest' ? await manualFor('latest') : { reason: fetched.reason };
}

function stem(word: string): string {
  const cut = word.replace(/(?:ing|es|s|e)$/, '');
  return cut.length >= 3 ? cut : word;
}

function findPages(pages: ReadonlyMap<string, Page>, words: string): Page[] {
  const asked = (words.toLowerCase().match(/[\p{L}\p{N}_@]+/gu) ?? []).map(stem);
  const scored: { score: number; found: Page }[] = [];
  for (const { page, title, sections } of pages.values()) {
    if (page.startsWith('classes/')) {
      continue;
    }
    const named = `${title} ${page}`.toLowerCase();
    const matching = sections.filter((section) => asked.some((word) => section.toLowerCase().includes(word)));
    const within = `${named} ${matching.join(' ')}`.toLowerCase();
    if (asked.length === 0 || !asked.every((word) => within.includes(word))) {
      continue;
    }
    const score = asked.filter((word) => named.includes(word)).length * 100 + Math.min(matching.length, 99);
    scored.push({ score, found: { page, title, sections: matching.slice(0, 5) } });
  }
  return scored
    .toSorted((a, b) => b.score - a.score || a.found.page.length - b.found.page.length)
    .map(({ found }) => found);
}

function plain(rst: string): string {
  return rst
    .replaceAll('\r', '')
    .replace(/^\.\.(?![ \t]+[\w-]+::)(?:[ \t][^\n]*)?\n(?:[ \t]+[^\n]*\n)*/gm, '')
    .replace(/^[ \t]*\.\. (?:image|video|figure|rst-class|meta)::[^\n]*\n(?:[ \t]+:[^\n]*\n)*/gm, '')
    .replace(/`([^`<]+?)\s*<(https?:[^`>]+)>`_+/g, '$1 ($2)')
    .replace(/:[a-z-]+:`([^`<]+?)\s*<[^`>]+>`/g, '$1')
    .replace(
      /:ref:`class_([A-Za-z0-9@]+?)(?:_(?:method|property|signal|constant)_([A-Za-z0-9_]+))?`/g,
      (_all, name: string, member?: string) => (member === undefined ? name : `${name}.${member}`),
    )
    .replace(/:[a-z-]+:`([^`]+)`/g, '$1')
    .replace(/``([^\n]+?)``/g, '`$1`')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

interface Section {
  readonly heading: string | null;
  readonly text: string;
}

function sectionsOf(text: string): Section[] {
  const lines = text.split('\n');
  const starts = lines.flatMap((line, at) => {
    const under = lines[at + 1]?.trimEnd() ?? '';
    const titled = /^\S/.test(line) && under.length >= line.trimEnd().length;
    return titled && /^([=\-~^"'#*+])\1+$/.test(under) ? [at] : [];
  });
  const cuts = starts[0] === 0 ? starts : [0, ...starts];
  return cuts.map((from, at) => ({
    heading: starts.includes(from) ? (lines[from] ?? '').trim() : null,
    text: lines
      .slice(from, cuts[at + 1])
      .join('\n')
      .trim(),
  }));
}

function pieces(text: string): string[] {
  if (text.length <= PART_CHARS) {
    return [text];
  }
  return text
    .split(/\n\n/)
    .flatMap((paragraph) => (paragraph.length <= PART_CHARS ? [paragraph] : paragraph.split('\n')));
}

function add(parts: string[], piece: string): void {
  const held = parts.at(-1) ?? '';
  if (held !== '' && held.length + piece.length + 2 > PART_CHARS) {
    parts.push(piece);
    return;
  }
  parts[parts.length - 1] = held === '' ? piece : `${held}\n\n${piece}`;
}

function inParts(text: string): { parts: string[]; headings: { heading: string; part: number }[] } {
  const parts: string[] = [''];
  const headings: { heading: string; part: number }[] = [];
  for (const { heading, text: body } of sectionsOf(text)) {
    for (const [at, piece] of pieces(body).entries()) {
      add(parts, piece);
      if (at === 0 && heading !== null) {
        headings.push({ heading, part: parts.length });
      }
    }
  }
  return { parts, headings };
}

export function manualVersion(projectSettings: string, engine: string | null): string {
  const named = /^config\/features=[^\n]*?"(\d+\.\d+)"/m.exec(projectSettings)?.[1];
  return named ?? /^\d+\.\d+/.exec(engine ?? '')?.[0] ?? 'stable';
}

const OFFLINE_CLASSES = 'editor_classes info reads an engine class from the engine itself, with no network';

function keptPages(manual: Manual): string[] {
  const directory = join(cacheHome(), 'manual', manual.version);
  const held = new Set(existsSync(directory) ? readdirSync(directory) : []);
  return [...manual.pages.keys()].filter((page) => held.has(pageFile(page)));
}

async function readPage(manual: Manual, asked: string, part: number): Promise<ManualAnswer> {
  const page = asked
    .replace(/^https:\/\/docs\.godotengine\.org\/en\/[^/]+\//, '')
    .replace(/^\/+/, '')
    .replace(/(?:\.html)?(?:#.*)?$/, '');
  const known = manual.pages.get(page);
  if (known === undefined) {
    const near = findPages(manual.pages, page.split('/').at(-1)?.replaceAll('_', ' ') ?? '').slice(0, 5);
    return {
      ok: false,
      message: `The ${manual.version} manual has no page ${asked}.${near.length > 0 ? ` The nearest are ${near.map((one) => one.page).join(', ')}.` : ''}`,
      solutions: ['Find a page with words instead of page', OFFLINE_CLASSES],
    };
  }
  const source = `_sources/${page}.rst.txt`;
  const fetched = await cached(manual.version, pageFile(page), source);
  if (!('body' in fetched)) {
    const kept = keptPages(manual);
    return {
      ok: false,
      message: `${page} could not be fetched from docs.godotengine.org (${fetched.reason}), and it is not cached.`,
      solutions: [
        ...(kept.length > 0 ? [`Read a cached page: ${kept.slice(0, 20).join(', ')}`] : []),
        OFFLINE_CLASSES,
      ],
    };
  }
  const { parts, headings } = inParts(plain(fetched.body.toString('utf8')));
  const text = parts[part - 1];
  if (text === undefined) {
    return {
      ok: false,
      message: `${page} has ${String(parts.length)} parts.`,
      solutions: ['Pass part from 1 to that'],
    };
  }
  return {
    ok: true,
    payload: {
      page,
      title: known.title,
      version: manual.version,
      url: `${MANUAL_ROOT}/${manual.version}/${page}.html`,
      headings,
      part,
      parts: parts.length,
      text,
    },
  };
}

export async function askManual(version: string, { words, page, part }: ManualAsk): Promise<ManualAnswer> {
  if (words === undefined && page === undefined) {
    return {
      ok: false,
      message: 'editor_classes page needs words or page.',
      solutions: ['Pass words to find a page, or page to read one'],
    };
  }
  const manual = await manualFor(version);
  if ('reason' in manual) {
    return {
      ok: false,
      message: `docs.godotengine.org could not be reached (${manual.reason}), and the ${version} manual is not cached.`,
      solutions: [OFFLINE_CLASSES, 'Ask again with a network, and what was read stays cached'],
    };
  }
  if (page !== undefined) {
    return await readPage(manual, page, part);
  }
  const found = findPages(manual.pages, words ?? '');
  return {
    ok: true,
    payload: {
      version: manual.version,
      pages: found.slice(0, FOUND_PAGES),
      found: found.length,
      ...(found.length === 0
        ? { note: 'No page has all these words in its title, path or headings. Try fewer.' }
        : {}),
    },
  };
}
