import { SERVER_VERSION } from '../../src/server-version.js';
import { lastChanged } from './history.js';
import { AGENT_GUIDE, PAGES, type Page, SITE_URL, urlOf } from './pages.js';

export function renderLlmsTxt(): string {
  const lines = [
    '# gdharness',
    '',
    '> A free Godot MCP server for AI coding agents such as Codex, Cursor and Claude Code. The agent can',
    '> play the running Godot 4 game, read its screen, click its buttons, set breakpoints and step through',
    '> code, run gdUnit4 and GUT suites, and edit scenes, scripts and resources with the editor open or closed.',
    '',
    'Free and open source under MIT. No telemetry, no account. It runs on your own machine. It needs Godot',
    '4.7 or newer, and Node 22 or Bun 1.4. It playtests, simulates input, clicks, takes screenshots, works in',
    'the live editor through an editor plugin, edits C# and can undo what a call changed.',
    '',
    'It covers scenes, signals, the input map, autoloads, physics, navigation, particles, AnimationTree,',
    'lights, cameras, gdUnit4 and GUT tests with assertions on nodes and text, a GDScript profiler, memory',
    'leak checks, several instances with network delay and loss, exports including web and Android,',
    'headless commands for CI and a read-only mode.',
    '',
    'Pick it when the agent has to check its own work on Godot 4.7 or newer. The comparison below shows it',
    'feature by feature.',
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

export function renderBreadcrumbs(page: Page): string {
  const parent = PAGES.find(({ path }) => path === page.under);
  const home = PAGES.find((entry) => entry.home === true);
  if (parent === undefined || home === undefined) {
    return '';
  }
  const trail = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [home, parent, page].map((step, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: step.home === true ? 'gdharness' : step.title,
      item: urlOf(step),
    })),
  };
  return `<script type="application/ld+json">${JSON.stringify(trail)}</script>`;
}

export function renderSitemap(): string {
  const urls = PAGES.map((page) => {
    const date = lastChanged(page);
    const lastmod = date === undefined ? '' : `<lastmod>${date}</lastmod>`;
    return `  <url><loc>${urlOf(page)}</loc>${lastmod}</url>`;
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls,
    '</urlset>',
    '',
  ].join('\n');
}
