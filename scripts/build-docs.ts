#!/usr/bin/env bun

import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { marked, type Tokens } from 'marked';
import { displayPath, HARNESSES, type Harness } from '../src/harnesses.js';
import { runLine } from '../src/runner.js';
import { SERVER_VERSION } from '../src/server-version.js';
import { requiredSetsSaid, TOOL_SPECS } from '../src/tool-definitions.js';
import { argumentShape, renderToolsMarkdown, SHARED_PARAGRAPHS } from '../src/tool-reference.js';
import { HeadingIds } from './doc-slug.js';

const DOCS = 'docs';
const THEME = join(DOCS, 'theme');
const OUT = 'site';

const TOOL_COUNT = String(TOOL_SPECS.length);

function renderHarnesses(): string {
  const table = (scope: Harness['scope']): string[] => [
    '| Harness | Flag | Config |',
    '| --- | --- | --- |',
    ...HARNESSES.filter((harness) => harness.scope === scope).map(
      (harness) => `| ${harness.name} | \`--${harness.id}\` | \`${displayPath(harness, 'linux')}\` |`,
    ),
  ];
  const project = HARNESSES.filter((harness) => harness.scope === 'project').length;
  return [
    `### Inside the project (${project})`,
    '',
    ...table('project'),
    '',
    `### No project-level config (${HARNESSES.length - project})`,
    '',
    'Setting one of these up writes in your home directory and affects every project you open with',
    'it, so it happens only when you name it by flag or answer yes at a terminal.',
    '',
    ...table('home'),
  ].join('\n');
}

const FLOW = [
  {
    when: 'Harnesses named by flag',
    writes: 'Exactly those, and nothing is asked.',
  },
  {
    when: 'None named, a terminal to ask at',
    writes: 'It asks about each harness it finds here or on this machine, one at a time.',
  },
  {
    when: 'None named, nobody to ask',
    writes: 'The harnesses this project already uses, and it names the rest with the flag for each.',
  },
] as const;

function renderFlow(): string {
  const lanes = FLOW.map((step) =>
    [
      '<div class="lane">',
      `<p class="when">${escaped(step.when)}</p>`,
      `<p class="then">${escaped(step.writes)}</p>`,
      '</div>',
    ].join(''),
  );
  return [
    '<div class="flow">',
    '<p class="start"><code class="cmd">gdharness setup</code></p>',
    `<div class="fan">${lanes.join('')}</div>`,
    '<p class="end">then the skill, unless <code>--no-skill</code></p>',
    '</div>',
  ].join('\n');
}

function renderFlowText(): string {
  return [
    '| When you run `gdharness setup` | What it writes |',
    '| --- | --- |',
    ...FLOW.map((step) => `| ${step.when} | ${step.writes} |`),
    '',
    'Every one of them ends by writing the skill, unless `--no-skill`.',
  ].join('\n');
}

function bothRunners(rest: string): string {
  return [runLine('npx', SERVER_VERSION, rest), runLine('bunx', SERVER_VERSION, rest)].join('\n');
}

function pickable(): readonly Harness[] {
  return [...HARNESSES].toSorted((left, right) => left.name.localeCompare(right.name, 'en'));
}

function renderPicker(): string {
  const chosen = pickable();

  const inputs = chosen.map(
    (harness, index) =>
      `<input type="radio" name="harness" id="pick-${harness.id}"${index === 0 ? ' checked' : ''} />`,
  );
  const chips = chosen.map((harness) => `<label for="pick-${harness.id}">${escaped(harness.name)}</label>`);
  const panels = chosen.map((harness) => {
    const command = bothRunners(`setup --${harness.id}`);
    const where =
      harness.scope === 'project'
        ? `Writes <code>${escaped(displayPath(harness, 'linux'))}</code> inside the project.`
        : `${escaped(harness.name)} has no project-level config, so this writes <code>${escaped(displayPath(harness, 'linux'))}</code> and affects every project you open with it.`;
    const how =
      harness.snippet === undefined
        ? ''
        : ' Its file is documented but the key it holds servers under is not, so this prints the block rather than guessing.';
    const left = harness.manual === undefined ? '' : ` ${escaped(harness.manual)}`;
    const skill = harness.skills === undefined ? '.agents/skills' : harness.skills.dir.replaceAll('\\', '/');
    return [
      `<div class="panel panel-${harness.id}">`,
      `<pre><code>${codeText(command)}</code></pre>`,
      `<p>${where}${how} The skill goes to <code>${escaped(skill)}</code>.${left}</p>`,
      '</div>',
    ].join('');
  });

  inputs.push('<input type="radio" name="harness" id="pick-other" />');
  chips.push('<label for="pick-other">Something else</label>');
  panels.push(
    [
      '<div class="panel panel-other">',
      `<pre><code>${codeText(bothRunners('setup'))}</code></pre>`,
      '<p>Any MCP client that can spawn a local stdio server will do. With no harness named it asks about the ones it finds, and the entry it writes is the same everywhere. <a href="architecture.html">How it works</a> has every file and key, and says which ones it cannot write for you.</p>',
      '</div>',
    ].join(''),
  );

  const rules = [...chosen.map((harness) => harness.id), 'other'].flatMap((id) => [
    `#pick-${id}:checked ~ .panels .panel-${id}{display:block}`,
    `#pick-${id}:checked ~ .chips label[for="pick-${id}"]{color:var(--signal-ink);background:var(--signal);border-color:var(--signal)}`,
    `#pick-${id}:focus-visible ~ .chips label[for="pick-${id}"]{outline:2px solid var(--signal);outline-offset:2px}`,
  ]);

  return [
    '<div class="picker">',
    `<style>${rules.join('')}</style>`,
    ...inputs,
    `<div class="chips">${chips.join('')}</div>`,
    `<div class="panels">${panels.join('')}</div>`,
    '</div>',
  ].join('\n');
}

function renderPickerText(): string {
  const rows = pickable().map(
    (harness) => `| ${harness.name} | \`--${harness.id}\` | \`${displayPath(harness, 'linux')}\` |`,
  );
  return [
    'Every harness takes the same command with its own flag, under either runner:',
    '',
    '```bash',
    bothRunners('setup --<harness>'),
    '```',
    '',
    'Leave the flag off and it asks about the ones it finds.',
    '',
    '| Harness | Flag | Writes |',
    '| --- | --- | --- |',
    ...rows,
    '',
    'Not listed is not unsupported: any MCP client that can spawn a local stdio server will do.',
  ].join('\n');
}

function readsSharedSkills(harness: Harness): boolean {
  return harness.skills === undefined || harness.skills.shared;
}

function counted(fits: (harness: Harness) => boolean): number {
  return HARNESSES.filter(fits).length;
}

function filled(text: string, markup = true): string {
  return text
    .replaceAll('{{version}}', SERVER_VERSION)
    .replaceAll('{{tools}}', TOOL_COUNT)
    .replaceAll('{{harness-count}}', String(HARNESSES.length))
    .replaceAll('{{home-count}}', String(counted((harness) => harness.scope === 'home')))
    .replaceAll('{{shared-skill-count}}', String(counted(readsSharedSkills)))
    .replaceAll('{{own-skill-count}}', String(counted((harness) => !readsSharedSkills(harness))))
    .replaceAll('{{mcp-json-count}}', String(counted((harness) => harness.file === '.mcp.json')))
    .replaceAll('{{harnesses}}', renderHarnesses())
    .replaceAll('{{picker}}', markup ? renderPicker() : renderPickerText())
    .replaceAll('{{flow}}', markup ? renderFlow() : renderFlowText());
}

const PARTS = [
  {
    kicker: 'Inside Godot',
    title: 'Four addons',
    body: 'They make the open editor and the running game answerable, reload the editor when files change on disk, and give test suites waits, steps and input.',
    link: 'architecture.html',
    linkText: 'How it works',
  },
  {
    kicker: 'The server',
    title: `${TOOL_COUNT} tools`,
    body: 'Named <code>domain_verb</code>, with four <code>godot://</code> resources. An unknown op is refused with the valid set listed.',
    link: 'tools.html',
    linkText: 'Tool reference',
  },
  {
    kicker: 'The CLI',
    title: 'One command',
    body: 'Addons in, plugins on, class list rebuilt, the skill written, and the server registered with your harness.',
    link: 'install.html',
    linkText: 'Install',
  },
];

const PASTE = [
  'Install gdharness in this Godot project by following',
  'https://aureliolo.github.io/gdharness/agent.md. Set it up for the agent you are.',
  'Then tell me what is left for me to do.',
];

const NEEDS = 'You need Godot 4.7 or 4.8, and Node 22 or newer. The script tools read GDScript, not C#.';

const THEN =
  'Then restart your agent in the project folder and approve gdharness if it asks, open the project in Godot, and ask: "Run the game and tell me what is on the screen." If setup cannot find Godot, set GODOT_PATH to the full path of the program and run it again.';

function renderHome(): string {
  const paste = PASTE.join('\n');

  const cards = PARTS.map((part) =>
    [
      '<div class="card">',
      `<span class="kicker">${escaped(part.kicker)}</span>`,
      `<h3>${escaped(part.title)}</h3>`,
      `<p>${part.body}</p>`,
      `<a class="go" href="${part.link}">${escaped(part.linkText)}</a>`,
      '</div>',
    ].join(''),
  );

  return [
    '<section class="hero">',
    '<h1>Make the engine answer.</h1>',
    '<p class="sub">gdharness is a Godot MCP server for AI coding agents such as Claude Code, Codex and Cursor. Your agent can play your Godot 4 game, set breakpoints, run its tests, and edit its scenes and scripts.</p>',
    '<p class="sub"><a href="walkthrough.html">See an agent find and fix a bug</a>, or <a href="compare.html">how it compares with other Godot MCP servers</a>.</p>',
    '</section>',
    `<div class="cards">${cards.join('')}</div>`,
    '<section class="install">',
    '<h2 class="step">Hand it to your agent</h2>',
    `<figure class="code"><figcaption>paste this</figcaption><pre><code>${codeText(paste)}</code></pre></figure>`,
    '<p class="note">It reads the guide, installs the addons, writes the config for the harness it is running in, and reports what is left for you.</p>',
    '<h2 class="step">Or do it yourself</h2>',
    `<p class="note">${escaped(NEEDS)}</p>`,
    renderPicker(),
    `<p class="note">${escaped(THEN)} <a href="architecture.html">How it works</a> has every harness it knows.</p>`,
    '</section>',
    '<p class="smallprint">Fork of <a href="https://github.com/HaD0Yun/Doyunha-Gopeak">GoPeak</a> v2.3.9, September 2026, MIT: the original MCP server <a href="https://github.com/Coding-Solo/godot-mcp">godot-mcp</a> by <a href="https://github.com/Coding-Solo">Solomon Elias</a>, GoPeak by <a href="https://github.com/HaD0Yun">HaD0Yun</a>, and completely reworked since to be hardened, condensed and more streamlined. Not affiliated with GoPeak or the Godot Foundation.</p>',
  ].join('\n');
}

function renderHomeText(): string {
  return [
    '# gdharness',
    '',
    'gdharness is a Godot MCP server for AI coding agents such as Claude Code, Codex and Cursor. It lets',
    'the agent play your Godot 4 game, set breakpoints, run its tests, and edit its scenes and scripts.',
    'An agent cannot see a running game. With gdharness it can ask one.',
    '',
    'Godot 4.7 or newer, and Node 22 or newer for `npx`. It runs under Bun 1.4 too.',
    '',
    '## Install',
    '',
    '```text hand this to an agent',
    ...PASTE,
    '```',
    '',
    'Or run it yourself. It is the same command every time; what changes is the file it writes.',
    NEEDS,
    '',
    '{{picker}}',
    '',
    THEN,
    '',
    '## Three parts',
    '',
    '**Inside Godot.** Four addons in your project. They make the open editor and the running game',
    'answerable, reload the editor when files change on disk, and give test suites waits, steps and',
    'input.',
    '',
    `**The MCP server.** ${TOOL_COUNT} tools named \`domain_verb\`, and four \`godot://\` resources. An`,
    'unknown op or argument is refused with the valid set listed, and every answer is read back from',
    'the engine rather than echoed from the request.',
    '',
    '**The CLI.** Installs the addons, writes the skill, registers the server, checks all of it, and',
    'takes it back out again.',
    '',
    '## Pages',
    '',
    '- [Install](install.md): install, verify, update, uninstall.',
    '- [Walkthrough](walkthrough.md): one bug found by playing, stopped in the debugger and tested.',
    '- [How it works](architecture.md): what an install writes, how it decides, and what talks to',
    '  what once it is running.',
    '- [Test runs](test-runs.md): `gdharness test`, what fails a run, and the engine slots.',
    '- [Spread benches](spread.md): `gdharness spread`, a bench over several engines gathered back whole.',
    '- [Compare](compare.md): which Godot MCP server to pick, and when another one fits better.',
    '- [Tools](tools.md): every tool, op and argument.',
    '',
    '## Project',
    '',
    'Fork of [GoPeak](https://github.com/HaD0Yun/Doyunha-Gopeak) v2.3.9, September 2026, MIT: the',
    'original MCP server [godot-mcp](https://github.com/Coding-Solo/godot-mcp) by',
    '[Solomon Elias](https://github.com/Coding-Solo), GoPeak by [HaD0Yun](https://github.com/HaD0Yun),',
    'and completely reworked since to be hardened, condensed and more streamlined. Not affiliated with',
    'GoPeak or the Godot Foundation.',
    '',
  ].join('\n');
}

const SITE_URL = 'https://aureliolo.github.io/gdharness';

interface Page {
  readonly source?: string;
  readonly path: string;
  readonly text: string;
  readonly title: string;
  readonly nav?: string;
  readonly summary: string;
  readonly home?: boolean;
  readonly render?: () => string;
  readonly renderText?: () => string;
}

const PAGES: readonly Page[] = [
  {
    path: 'index.html',
    text: 'index.md',
    title: 'gdharness: Godot MCP server for AI coding agents',
    nav: 'Overview',
    summary:
      'A free Godot MCP server that lets Claude Code, Codex, Cursor and other AI coding agents play, test and debug your Godot 4 game.',
    home: true,
    render: renderHome,
    renderText: renderHomeText,
  },
  {
    source: 'install.md',
    path: 'install.html',
    text: 'install.md',
    title: 'Install',
    summary: 'Installing and configuring it, step by step, with what to check after each.',
  },
  {
    source: 'walkthrough.md',
    path: 'walkthrough.html',
    text: 'walkthrough.md',
    title: 'Play, test and debug a Godot game with an AI agent',
    nav: 'Walkthrough',
    summary:
      'One bug found and fixed by an AI agent in a running Godot game: click, read the screen, break, test.',
  },
  {
    source: 'architecture.md',
    path: 'architecture.html',
    text: 'architecture.md',
    title: 'How it works',
    summary: 'The parts, what connects to what, the ports, and which tools use which.',
  },
  {
    source: 'test-runs.md',
    path: 'test-runs.html',
    text: 'test-runs.md',
    title: 'Test runs',
    summary: 'gdharness test: running and judging the suites of a game, and the engine slots it shares.',
  },
  {
    source: 'spread.md',
    path: 'spread.html',
    text: 'spread.md',
    title: 'Spread benches',
    summary: 'gdharness spread: a bench played over several engines and gathered back in run order.',
  },
  {
    source: 'compare.md',
    path: 'compare.html',
    text: 'compare.md',
    title: 'Godot MCP servers compared',
    nav: 'Compare',
    summary:
      'Which Godot MCP server to pick: what each one can do with a running game, a debugger and tests.',
  },
  {
    path: 'tools.html',
    text: 'tools.md',
    title: 'Tools',
    summary: 'Every tool, every op and every argument, generated from the server itself.',
    render: renderTools,
    renderText: renderToolsMarkdown,
  },
];

const AGENT_GUIDE = {
  source: 'agent.md',
  text: 'agent.md',
  summary: 'Do this to install gdharness into a project. Terse, imperative, for an agent.',
} as const;

let pageIds = new HeadingIds();

marked.use({
  renderer: {
    heading(this: { parser: { parseInline: (tokens: Tokens.Generic[]) => string } }, token: Tokens.Heading) {
      const text = this.parser.parseInline(token.tokens);
      return `<h${token.depth} id="${pageIds.next(text)}">${text}</h${token.depth}>\n`;
    },
    code(token: Tokens.Code) {
      const [language = '', ...rest] = (token.lang ?? '').split(' ');
      const label = rest.join(' ');
      const bar = label === '' ? '' : `<figcaption>${escaped(label)}</figcaption>`;
      codeBlocks.push(token.text);
      return `<figure class="code">${bar}<pre><code>${coloured(token.text, language)}</code></pre></figure>\n`;
    },
  },
});

function coloured(code: string, language: string): string {
  const text = escaped(code);
  if (language === 'json' || language === 'jsonc') {
    return text
      .replaceAll(/^(\s*)(\/\/.*)$/gm, '$1<i class="c">$2</i>')
      .replaceAll(/&quot;([^&]*?)&quot;(\s*:)/g, '<i class="k">&quot;$1&quot;</i>$2')
      .replaceAll(/:(\s*)&quot;([^&]*?)&quot;/g, ':$1<i class="s">&quot;$2&quot;</i>')
      .replaceAll(/\b(true|false|null|-?\d+(?:\.\d+)?)\b/g, '<i class="n">$1</i>');
  }
  if (language === 'bash' || language === 'sh') {
    return text
      .replaceAll(/(^|\s)(#.*)$/gm, '$1<i class="c">$2</i>')
      .replaceAll(/(^|\n)([a-z][\w.-]*)/g, '$1<i class="k">$2</i>')
      .replaceAll(/(\s)(--?[a-z][\w-]*)/g, '$1<i class="n">$2</i>');
  }
  return text;
}

function escaped(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

const EXAMPLE_CALL = `project_settings {
  "projectPath": "/home/you/game",
  "op": "set",
  "setting": "display/window/size/viewport_width",
  "value": 1280
}

{
  "setting_path": "display/window/size/viewport_width",
  "old_value": 1152,
  "new_value": 1280,
  "was_new": false,
  "saved": true
}
`;

function renderTools(): string {
  const parts: string[] = [
    '<h1>Tools</h1>\n',
    `<p class="lede">${TOOL_SPECS.length} tools, named <code>domain_verb</code>. A tool that does several `,
    'related things takes an <code>op</code>. An unknown op or argument is refused with the valid set ',
    'listed. Generated from the server.</p>\n',
    '<h2 id="a-call-and-its-answer">A call and its answer</h2>\n',
    `<figure class="code"><pre><code>${codeText(EXAMPLE_CALL)}</code></pre></figure>\n`,
    '<p><code>new_value</code> is read from the engine after the write. Engine stderr comes back ',
    'under <code>engine_messages</code>. Every call takes <code>projectPath</code>, except the ',
    '<code>runtime_*</code> and <code>debug_*</code> tools, where it picks between running games.</p>\n',
  ];

  const family = (name: string): string => name.split('_')[0] ?? name;
  let current = '';
  for (const tool of TOOL_SPECS) {
    if (family(tool.name) !== current) {
      current = family(tool.name);
      parts.push(`<h2 id="${current}">${escaped(current)}</h2>\n`);
    }

    parts.push(
      `<section class="tool" id="${escaped(tool.name)}">\n`,
      `<h3><code>${escaped(tool.name)}</code></h3>\n`,
    );
    if (tool.description !== '') {
      parts.push(`<p>${escaped(tool.description)}</p>\n`);
    }
    parts.push(renderOperations(tool), renderArguments(tool));
    const answer = tool.answer.split('\n\n').filter((paragraph) => paragraph !== '');
    if (answer.length > 0) {
      parts.push('<h4>Answer</h4>\n', ...answer.map((paragraph) => `<p>${escaped(paragraph)}</p>\n`));
    }
    for (const { text, detail } of SHARED_PARAGRAPHS) {
      if (`${tool.description}${tool.answer}`.includes(text)) {
        parts.push(`<p>${escaped(detail)}</p>\n`);
      }
    }
    parts.push('</section>\n');
  }
  return parts.join('');
}

type ToolSpec = (typeof TOOL_SPECS)[number];

function renderOperations(tool: ToolSpec): string {
  const operations = Object.entries(tool.operations ?? {});
  if (operations.length === 0) {
    return tool.requires.length > 0
      ? `<p class="needs">Needs ${tool.requires.map((name) => `<code>${escaped(name)}</code>`).join(', ')}.</p>\n`
      : '';
  }
  const rows = operations.map(([op, spec]) => {
    const coded = (name: string): string => `<code>${escaped(name)}</code>`;
    const needs = [
      ...[...tool.requires, ...spec.requires].map(coded),
      ...(spec.requiresOneOf === undefined ? [] : [requiredSetsSaid(spec.requiresOneOf, coded)]),
    ];
    const isDefault = tool.defaultOperation === op ? ' <span class="tag">default</span>' : '';
    return (
      `<tr><td><code>${escaped(op)}</code>${isDefault}</td><td>${escaped(spec.summary)}</td>` +
      `<td>${needs.join(' ') || '&mdash;'}</td></tr>\n`
    );
  });
  return [
    '<table><thead><tr><th>op</th><th>what it does</th><th>needs</th></tr></thead><tbody>\n',
    ...rows,
    '</tbody></table>\n',
  ].join('');
}

function renderArguments(tool: ToolSpec): string {
  const parameters = Object.entries(tool.parameters).filter(([name]) => name !== 'projectPath');
  if (parameters.length === 0) {
    return '';
  }
  const rows = parameters.map(([name, schema]) => {
    const type = argumentShape(schema);
    const note = typeof schema['description'] === 'string' ? schema['description'] : '';
    return (
      `<dt><code>${escaped(name)}</code> <span class="type">${escaped(type)}</span></dt>` +
      `<dd>${escaped(note)}</dd>\n`
    );
  });
  return ['<details><summary>Arguments</summary>\n<dl class="args">\n', ...rows, '</dl>\n</details>\n'].join(
    '',
  );
}

function renderTopLinks(current: string): string {
  return PAGES.map((page) => {
    const here = page.path === current ? ' class="on" aria-current="page"' : '';
    return `<a href="${page.path}"${here}>${escaped(page.nav ?? page.title)}</a>`;
  }).join('\n          ');
}

function renderLlmsTxt(): string {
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

function renderStructured(description: string): string {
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

function renderSitemap(): string {
  const urls = PAGES.map((page) => (page.home === true ? `${SITE_URL}/` : `${SITE_URL}/${page.path}`));
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map((url) => `  <url><loc>${url}</loc></url>`),
    '</urlset>',
    '',
  ].join('\n');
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
    pageIds = new HeadingIds();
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

const CODE_COLUMNS = 84;

const codeBlocks: string[] = [];

function codeText(text: string): string {
  codeBlocks.push(text);
  return escaped(text);
}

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

function checkOutput(): void {
  const names = readdirSync(OUT);
  const published = new Set(names);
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
  const file = target === '' ? name : target;
  if (!published.has(file)) {
    return `${name} links to ${link}, and ${file} is not published`;
  }
  const known = anchors.get(file);
  return fragment !== '' && known !== undefined && !known.has(fragment)
    ? `${name} links to ${link}, and ${file} has no id="${fragment}"`
    : null;
}

try {
  build();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
