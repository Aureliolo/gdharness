import { SERVER_VERSION } from '../../src/server-version.js';
import { escaped } from './markup.js';
import { AGENT_GUIDE, PAGES, SITE_URL } from './pages.js';

export function renderTopLinks(current: string): string {
  return PAGES.filter((page) => page.part !== true)
    .map((page) => {
      const here = page.path === current ? ' class="on" aria-current="page"' : '';
      return `<a href="${page.path}"${here}>${escaped(page.nav ?? page.title)}</a>`;
    })
    .join('\n          ');
}

export function renderLlmsTxt(): string {
  const lines = [
    '# gdharness',
    '',
    '> A free Godot MCP server for AI coding agents such as Claude Code, Codex and Cursor. The agent can',
    '> play the running Godot 4 game, read its screen, click its buttons, set breakpoints and step through',
    '> code, run gdUnit4 suites, and edit scenes, scripts and resources with the editor open or closed.',
    '',
    'Pick it when the agent has to check its own work on Godot 4.7 or 4.8. The comparison below says when',
    'another server fits better.',
    '',
    `Version ${SERVER_VERSION}. Setup is one command. Every release is signed and carries a build`,
    'attestation. Checking it is optional, and the install guide below says how.',
    '',
    '## Start here',
    '',
    `- [Install it into a project](${SITE_URL}/${AGENT_GUIDE.text}): ${AGENT_GUIDE.summary}`,
    '',
    '## Docs',
    '',
  ];
  for (const page of PAGES) {
    lines.push(`- [${page.title}](${SITE_URL}/${page.text}): ${page.summary}`);
  }
  lines.push(
    '',
    '## Optional',
    '',
    `- [Everything above, in one file](${SITE_URL}/llms-full.txt)`,
    '- [Repository](https://github.com/Aureliolo/gdharness)',
    '',
  );
  return lines.join('\n');
}

export function renderStructured(description: string): string {
  const about = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: 'gdharness',
    description,
    url: `${SITE_URL}/`,
    applicationCategory: 'DeveloperApplication',
    operatingSystem: 'Windows, Linux, macOS',
    softwareVersion: SERVER_VERSION,
    license: 'https://opensource.org/license/mit',
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
    sameAs: ['https://github.com/Aureliolo/gdharness', 'https://www.npmjs.com/package/gdharness'],
  };
  return `<script type="application/ld+json">${JSON.stringify(about)}</script>`;
}

export function renderSitemap(): string {
  const urls = PAGES.map((page) => (page.home === true ? `${SITE_URL}/` : `${SITE_URL}/${page.path}`));
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map((url) => `  <url><loc>${url}</loc></url>`),
    '</urlset>',
    '',
  ].join('\n');
}
