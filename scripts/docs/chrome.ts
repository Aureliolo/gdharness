import { escaped } from './markup.js';
import { GROUPS, PAGES, type Page } from './pages.js';

const REPOSITORY = 'https://github.com/Aureliolo/gdharness';

const TOP = [
  { label: 'Install', path: 'install.html', group: 'start' },
  { label: 'How it works', path: 'architecture.html', group: 'works' },
  { label: 'Testing', path: 'test-runs.html', group: 'testing' },
  { label: 'Tools', path: 'tools.html' },
  { label: 'Compare', path: 'compare.html' },
] as const;

function link(path: string, label: string, here: boolean): string {
  const current = here ? ' aria-current="page"' : '';
  return `<a href="${path}"${current}>${escaped(label)}</a>`;
}

export function renderTopLinks(page: Page): string {
  const exact = TOP.some((item) => item.path === page.path);
  const items = TOP.map((item) => {
    const inGroup = !exact && page.home !== true && 'group' in item && item.group === page.group;
    return link(item.path, item.label, item.path === page.path || inGroup);
  });
  return [...items, `<a class="gh" href="${REPOSITORY}">GitHub</a>`].join('\n          ');
}

function groupLists(current: string): string {
  return GROUPS.map((group) => {
    const items = PAGES.filter((page) => page.group === group.id).map(
      (page) => `<li>${link(page.path, page.nav ?? page.title, page.path === current)}</li>`,
    );
    if (group.id === 'reference') {
      items.push(
        `<li><a href="${REPOSITORY}/releases">Releases</a></li>`,
        `<li><a href="${REPOSITORY}">Source</a></li>`,
      );
    }
    return `<div class="grp"><p>${escaped(group.title)}</p><ul>${items.join('')}</ul></div>`;
  }).join('');
}

export function renderFooterNav(): string {
  return groupLists('');
}

function renderContents(html: string): string {
  const found = [
    ...html.matchAll(/<h([23]) id="([^"]*)">([\s\S]*?)<\/h\1>|<section class="tool" id="([^"]*)">/g),
  ];
  if (found.length === 0) {
    return '';
  }
  const items = found.map(([, depth = '3', heading, text = '', tool]) => {
    const id = tool ?? heading ?? '';
    const plain =
      tool ??
      text
        .split('<')
        .map((part, at) => (at === 0 ? part : part.slice(part.indexOf('>') + 1)))
        .join('');
    const kind = tool === undefined ? `d${depth}` : 'd3 tool-name';
    return `<li class="${kind}"><a href="#${id}">${plain}</a></li>`;
  });
  return `<nav class="toc" aria-label="On this page"><details class="fold"><summary>On this page</summary><ul>${items.join('')}</ul></details></nav>`;
}

function ledger(html: string): string {
  return html.replace(
    /(<h2 id="pick-another-one-when">[\s\S]*?)<ul>([\s\S]*?)<\/ul>/,
    (_, before, items: string) => {
      const rows = items.replace(
        /<li><strong>([\s\S]*?)<\/strong>\s*([\s\S]*?)<\/li>/g,
        '<li><strong>$1</strong><span>$2</span></li>',
      );
      return `${before}<ul class="ledger">${rows}</ul>`;
    },
  );
}

export function layout(page: Page, content: string): string {
  if (page.home === true) {
    return content;
  }
  if (page.path === 'compare.html') {
    return `<article class="wrap prose compare">${ledger(content)}</article>`;
  }
  return [
    `<div class="wrap manual${page.path === 'tools.html' ? ' reference' : ''}">`,
    '<nav class="side" aria-label="Manual"><details class="fold"><summary>All pages</summary>',
    `<div class="lists">${groupLists(page.path)}</div></details></nav>`,
    renderContents(content),
    `<article class="prose">${content}</article>`,
    '</div>',
  ].join('\n');
}
