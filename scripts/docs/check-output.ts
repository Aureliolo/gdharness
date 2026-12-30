import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { codeBlocks } from './markup.js';

export const OUT = 'site';

const CODE_COLUMNS = 84;

function anchorsIn(html: string): Set<string> {
  return new Set([...html.matchAll(/\sid="([^"]*)"/g)].map((match) => match[1] ?? ''));
}

function linksIn(text: string): string[] {
  const patterns = [
    /href="([^"]*)"/g,
    /\[[^\]]*\]\(([^)\s]+)\)/g,
    /<([\w.-]+\.(?:html|md|txt)(?:#[^>\s]*)?)>/g,
  ];
  return patterns.flatMap((pattern) => [...text.matchAll(pattern)].map((match) => match[1] ?? ''));
}

function drawingCharactersIn(text: string): string[] {
  const found = new Set<string>();
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if ((code >= 0x2190 && code <= 0x21ff) || (code >= 0x2500 && code <= 0x259f)) {
      found.add(character);
    }
  }
  return [...found];
}

function controlCharactersIn(text: string): number[] {
  const found: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      found.push(code);
    }
  }
  return found;
}

export function checkOutput(): void {
  const names = readdirSync(OUT);
  const published = new Set(
    readdirSync(OUT, { recursive: true, encoding: 'utf8' }).map((name) => name.replaceAll('\\', '/')),
  );
  const anchors = new Map<string, Set<string>>();
  for (const name of names.filter((file) => file.endsWith('.html'))) {
    anchors.set(name, anchorsIn(readFileSync(join(OUT, name), 'utf8')));
  }

  const wrong: string[] = codeBlocks.flatMap((block) => block.split('\n')).flatMap(codeLineProblems);

  for (const name of names.filter((file) => /\.(?:html|md|txt|css)$/.test(file))) {
    const text = readFileSync(join(OUT, name), 'utf8');
    for (const code of controlCharactersIn(text)) {
      wrong.push(`${name} holds the control character U+${code.toString(16).padStart(4, '0').toUpperCase()}`);
    }

    for (const link of linksIn(text)) {
      const problem = linkProblem(name, link, published, anchors);
      if (problem !== null) {
        wrong.push(problem);
      }
    }
  }

  if (wrong.length > 0) {
    throw new Error(`the site would publish broken:\n  ${wrong.join('\n  ')}`);
  }
}

function codeLineProblems(line: string): string[] {
  const wrong: string[] = [];
  if (line.length > CODE_COLUMNS) {
    wrong.push(`a code line is ${line.length} characters, ${CODE_COLUMNS} fit: ${line.slice(0, 56)}...`);
  }
  const drawn = drawingCharactersIn(line);
  if (drawn.length > 0) {
    wrong.push(
      `a code line draws with ${drawn.join(' ')}, which the mono face has no glyphs for: ${line.slice(0, 40)}...`,
    );
  }
  return wrong;
}

function linkProblem(
  name: string,
  link: string,
  published: ReadonlySet<string>,
  anchors: ReadonlyMap<string, ReadonlySet<string>>,
): string | null {
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(link)) {
    return null;
  }
  const [target = '', fragment = ''] = link.split('#');
  const file = target === '' ? name : target === './' ? 'index.html' : target;
  if (!published.has(file)) {
    return `${name} links to ${link}, and ${file} is not published`;
  }
  const known = anchors.get(file.replace(/\.md$/, '.html'));
  return fragment !== '' && known !== undefined && !known.has(fragment)
    ? `${name} links to ${link}, and ${file} has no id="${fragment}"`
    : null;
}
