#!/usr/bin/env bun

import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { marked, type Token, type Tokens } from 'marked';
import { SERVER_VERSION } from '../src/server-version.js';
import { checkOutput, OUT } from './docs/check-output.js';
import { layout, renderFooterNav, renderTopLinks } from './docs/chrome.js';
import { renderBreadcrumbs, renderLlmsTxt, renderSitemap, renderStructured } from './docs/listings.js';
import { escaped, restartHeadingIds } from './docs/markup.js';
import {
  AGENT_GUIDE,
  BING_SITE_USER,
  INDEXNOW_KEY,
  PAGES,
  SEARCH_CONSOLE_PROOF,
  SITE_URL,
  urlOf,
} from './docs/pages.js';
import { filled } from './docs/placeholders.js';

const DOCS = 'docs';
const THEME = join(DOCS, 'theme');

marked.use({
  walkTokens(token) {
    if (isLink(token)) {
      const [target = '', ...fragment] = token.href.split('#');
      const page = PAGES.find(({ text }) => text === target);
      if (page !== undefined) {
        token.href = [page.path, ...fragment].join('#');
      }
    }
  },
});

function isLink(token: Token): token is Tokens.Link {
  return token.type === 'link';
}

function build(): void {
  const template = readFileSync(join(THEME, 'page.html'), 'utf8');

  const listed = new Set(
    [...PAGES.map((page) => page.source), AGENT_GUIDE.source].filter((source) => source !== undefined),
  );
  const orphans = readdirSync(DOCS)
    .filter((name) => name.endsWith('.md') && name !== 'README.md')
    .filter((name) => !listed.has(name));
  if (orphans.length > 0) {
    throw new Error(`docs/${orphans.join(', docs/')} would publish with nothing linking to them.`);
  }

  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });

  const textOf = (page: { source?: string; renderText?: () => string }): string =>
    filled(
      page.renderText !== undefined ? page.renderText() : readFileSync(join(DOCS, page.source ?? ''), 'utf8'),
      false,
    );

  for (const page of PAGES) {
    restartHeadingIds();
    const rendered =
      page.render !== undefined
        ? page.render()
        : marked.parse(filled(readFileSync(join(DOCS, page.source ?? ''), 'utf8')), { async: false });
    const content = layout(
      page,
      rendered
        .replace(/<table>[\s\S]*?<\/table>/g, '<div class="scroll" tabindex="0">$&</div>')
        .replace(/(<\/h1>\s*)<p>/, '$1<p class="lede">'),
    );
    const html = template
      .replaceAll('{{title}}', escaped(page.headline))
      .replaceAll('{{card}}', `${SITE_URL}/card.png`)
      .replaceAll('{{bodyclass}}', page.home === true ? ' class="home"' : '')
      .replaceAll('{{description}}', escaped(page.summary))
      .replaceAll('{{canonical}}', urlOf(page))
      .replaceAll(
        '{{structured}}',
        page.home === true ? renderStructured(page.summary) : renderBreadcrumbs(page),
      )
      .replaceAll('{{toplinks}}', renderTopLinks(page))
      .replaceAll('{{footernav}}', renderFooterNav())
      .replaceAll('{{version}}', escaped(SERVER_VERSION))
      .replaceAll('{{content}}', content)
      .replaceAll('href="index.html', 'href="./');
    writeFileSync(join(OUT, page.path), html, 'utf8');
    writeFileSync(join(OUT, page.text), textOf(page), 'utf8');
  }

  writeFileSync(join(OUT, AGENT_GUIDE.text), textOf(AGENT_GUIDE), 'utf8');

  cpSync(join(THEME, 'site.css'), join(OUT, 'site.css'));
  cpSync(join(THEME, 'card.png'), join(OUT, 'card.png'));
  cpSync(join(THEME, 'fonts'), join(OUT, 'fonts'), { recursive: true });
  cpSync(join(THEME, 'demo'), join(OUT, 'demo'), { recursive: true });
  writeFileSync(join(OUT, `${INDEXNOW_KEY}.txt`), INDEXNOW_KEY, 'utf8');
  writeFileSync(join(OUT, SEARCH_CONSOLE_PROOF), `google-site-verification: ${SEARCH_CONSOLE_PROOF}`, 'utf8');
  writeFileSync(
    join(OUT, 'BingSiteAuth.xml'),
    `<?xml version="1.0"?>\n<users>\n  <user>${BING_SITE_USER}</user>\n</users>`,
    'utf8',
  );
  writeFileSync(join(OUT, 'llms.txt'), renderLlmsTxt(), 'utf8');
  writeFileSync(
    join(OUT, 'llms-full.txt'),
    [textOf(AGENT_GUIDE), ...PAGES.map(textOf)].join('\n\n---\n\n'),
    'utf8',
  );
  writeFileSync(join(OUT, 'sitemap.xml'), renderSitemap(), 'utf8');
  // GitHub Pages runs Jekyll over what it is given unless told not to, and Jekyll drops every
  // file whose name begins with an underscore.
  writeFileSync(join(OUT, '.nojekyll'), '', 'utf8');

  checkOutput();
  console.log(`built ${PAGES.length} pages, ${PAGES.length + 1} text files, into ${OUT}/`);
}

try {
  build();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
