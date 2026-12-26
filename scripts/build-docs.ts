#!/usr/bin/env bun

import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { marked, type Token, type Tokens } from 'marked';
import { SERVER_VERSION } from '../src/server-version.js';
import { checkOutput, OUT } from './docs/check-output.js';
import { renderLlmsTxt, renderSitemap, renderStructured, renderTopLinks } from './docs/listings.js';
import { escaped, restartHeadingIds } from './docs/markup.js';
import { AGENT_GUIDE, PAGES, SITE_URL } from './docs/pages.js';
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
    const content = rendered
      .replaceAll('<table>', '<div class="scroll"><table>')
      .replaceAll('</table>', '</table></div>')
      .replace(/(<\/h1>\s*)<p>/, '$1<p class="lede">');
    const html = template
      .replaceAll('{{title}}', escaped(page.home === true ? page.title : `${page.title} · gdharness`))
      .replaceAll('{{bodyclass}}', page.home === true ? ' class="home"' : '')
      .replaceAll('{{description}}', escaped(page.summary))
      .replaceAll('{{canonical}}', page.home === true ? `${SITE_URL}/` : `${SITE_URL}/${page.path}`)
      .replaceAll('{{structured}}', page.home === true ? renderStructured(page.summary) : '')
      .replaceAll('{{toplinks}}', renderTopLinks(page.path))
      .replaceAll('{{version}}', escaped(SERVER_VERSION))
      .replaceAll('{{content}}', content);
    writeFileSync(join(OUT, page.path), html, 'utf8');
    writeFileSync(join(OUT, page.text), textOf(page), 'utf8');
  }

  writeFileSync(join(OUT, AGENT_GUIDE.text), textOf(AGENT_GUIDE), 'utf8');

  cpSync(join(THEME, 'site.css'), join(OUT, 'site.css'));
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
