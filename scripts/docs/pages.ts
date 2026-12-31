import { renderToolsMarkdown } from '../../src/tool-reference.js';
import { renderHome, renderHomeText } from './home.js';
import { renderTools } from './tools-page.js';

export const SITE_URL = 'https://aureliolo.github.io/gdharness';

export type Group = 'start' | 'guides' | 'works' | 'testing' | 'reference';

export const GROUPS: readonly { readonly id: Group; readonly title: string }[] = [
  { id: 'start', title: 'Start here' },
  { id: 'guides', title: 'Guides' },
  { id: 'works', title: 'How it works' },
  { id: 'testing', title: 'Testing' },
  { id: 'reference', title: 'Reference' },
];

export interface Page {
  readonly source?: string;
  readonly sources?: readonly string[];
  readonly headline: string;
  readonly under?: string;
  readonly path: string;
  readonly text: string;
  readonly title: string;
  readonly nav?: string;
  readonly group: Group;
  readonly summary: string;
  readonly home?: boolean;
  readonly part?: boolean;
  readonly render?: () => string;
  readonly renderText?: () => string;
}

// Public by design: IndexNow reads the key from a file on the site, so it is no secret.
export const INDEXNOW_KEY = '9f3c1a7e5b2d4c8e9a61f04d7b3e2c58'; // gitleaks:allow
// Public by design: Google Search Console stops verifying the site if this file goes.
export const SEARCH_CONSOLE_PROOF = 'google80d556482e4b070b.html';
// Public by design: Bing Webmaster Tools stops verifying the site if this code goes.
export const BING_SITE_USER = '27D31FE3F09DC103F89BA4C93E628EC6'; // gitleaks:allow

export function urlOf(page: Page): string {
  return page.home === true ? `${SITE_URL}/` : `${SITE_URL}/${page.path}`;
}

export const PAGES: readonly Page[] = [
  {
    path: 'index.html',
    text: 'index.md',
    title: 'gdharness: Godot MCP server for AI coding agents',
    headline: 'gdharness: Godot MCP server for AI coding agents',
    sources: [
      'scripts/docs/home.ts',
      'scripts/docs/scene.ts',
      'scripts/docs/setup-blocks.ts',
      'docs/compare.md',
      'docs/walkthrough.md',
    ],
    nav: 'Overview',
    group: 'start',
    summary:
      'A free Godot MCP server that lets Codex, Cursor, Claude Code and other AI coding agents build, play, test and debug your Godot 4 game.',
    home: true,
    render: renderHome,
    renderText: renderHomeText,
  },
  {
    source: 'install.md',
    path: 'install.html',
    text: 'install.md',
    title: 'Install',
    headline: 'Install the gdharness Godot MCP server',
    group: 'start',
    summary: 'Installing and configuring it, step by step, with what to check after each.',
  },
  {
    source: 'walkthrough.md',
    path: 'walkthrough.html',
    text: 'walkthrough.md',
    title: 'Play, test and debug a Godot game with an AI agent',
    headline: 'Debug a Godot game with an AI agent · gdharness',
    nav: 'Walkthrough',
    group: 'start',
    summary:
      'One bug found and fixed by an AI agent in a running Godot game: click, read the screen, break, test.',
  },
  {
    source: 'play-tests.md',
    path: 'play-tests.html',
    text: 'play-tests.md',
    title: 'Play tests and input recordings for Godot',
    headline: 'Godot play tests and input replay · gdharness',
    nav: 'Play tests',
    group: 'guides',
    summary:
      'Saved play tests, freezing the clock, recording and replaying input, and random play for a Godot game.',
  },
  {
    source: 'multiplayer-testing.md',
    path: 'multiplayer-testing.html',
    text: 'multiplayer-testing.md',
    title: 'Test a multiplayer Godot game on one PC',
    headline: 'Test Godot multiplayer with lag and loss · gdharness',
    nav: 'Multiplayer',
    group: 'guides',
    summary: 'A host and a client on one PC with delay and packet loss between them.',
  },
  {
    source: 'csharp.md',
    path: 'csharp.html',
    text: 'csharp.md',
    title: 'C# Godot games with an AI agent',
    headline: 'C# Godot MCP server support · gdharness',
    nav: 'C#',
    group: 'guides',
    summary: 'What an AI agent can read, check and run in a C# Godot project, and what it cannot.',
  },
  {
    source: 'assets.md',
    path: 'assets.html',
    text: 'assets.md',
    title: 'Free textures, skies and models for Godot',
    headline: 'Fetch CC0 assets into a Godot project · gdharness',
    nav: 'Free assets',
    group: 'guides',
    summary: 'Search Poly Haven and ambientCG and bring a CC0 asset into the project.',
  },
  {
    source: 'game-ci.md',
    path: 'game-ci.html',
    text: 'game-ci.md',
    title: 'CI for your own Godot game',
    headline: 'GitHub Actions CI for a Godot game · gdharness',
    nav: 'CI for your game',
    group: 'guides',
    summary: 'One command writes a workflow that checks and tests your game on each pull request.',
  },
  {
    source: 'architecture.md',
    path: 'architecture.html',
    text: 'architecture.md',
    title: 'How it works',
    headline: 'How gdharness drives the Godot editor and game',
    nav: 'Overview',
    group: 'works',
    summary: 'The entry to how it works: one page for each subject, and what each holds.',
  },
  {
    source: 'what-install-writes.md',
    path: 'what-install-writes.html',
    text: 'what-install-writes.md',
    title: 'What an install writes',
    headline: 'What a gdharness install writes to a Godot project',
    under: 'architecture.html',
    nav: 'What an install writes',
    group: 'works',
    summary: 'What an install puts where, what setup decides, every harness and the skill.',
    part: true,
  },
  {
    source: 'parts.md',
    path: 'parts.html',
    text: 'parts.md',
    title: 'The parts and their answers',
    headline: 'gdharness CLI, MCP server and Godot addons',
    under: 'architecture.html',
    nav: 'Parts and answers',
    group: 'works',
    summary: 'The CLI, the server and the addons, and how a failed call answers.',
    part: true,
  },
  {
    source: 'connections.md',
    path: 'connections.html',
    text: 'connections.md',
    title: 'What connects to what',
    headline: 'Ports and protocols between gdharness and Godot',
    under: 'architecture.html',
    group: 'works',
    summary: 'The ports and protocols, the server log, and which tools use which.',
    part: true,
  },
  {
    source: 'project-files.md',
    path: 'project-files.html',
    text: 'project-files.md',
    title: "The project's files",
    headline: 'Godot project files, renames and caches · gdharness',
    under: 'architecture.html',
    group: 'works',
    summary: 'Renames and moves, the class cache, warnings and what a boot leaves alone.',
    part: true,
  },
  {
    source: 'running-games.md',
    path: 'running-games.html',
    text: 'running-games.md',
    title: 'Running games',
    headline: 'Run and inspect a live Godot game · gdharness',
    under: 'architecture.html',
    group: 'works',
    summary: 'Played and spawned runs, the keeper, and reading a running game.',
    part: true,
  },
  {
    source: 'headless.md',
    path: 'headless.html',
    text: 'headless.md',
    title: 'Headless engine calls',
    headline: 'Headless Godot calls with no editor · gdharness',
    under: 'architecture.html',
    group: 'works',
    summary: 'Headless operations, and reads and writes with no editor.',
    part: true,
  },
  {
    source: 'values-and-scenes.md',
    path: 'values-and-scenes.html',
    text: 'values-and-scenes.md',
    title: 'Values and scene writes',
    headline: 'Edit Godot scenes and values over JSON · gdharness',
    under: 'architecture.html',
    group: 'works',
    summary: 'How values cross JSON, and how a scene file is edited.',
    part: true,
  },
  {
    source: 'test-runs.md',
    path: 'test-runs.html',
    text: 'test-runs.md',
    title: 'Test runs',
    headline: 'Run gdUnit4 tests in Godot · gdharness',
    group: 'testing',
    summary: 'gdharness test: running and judging the suites of a game, and where each part is described.',
  },
  {
    source: 'test-options.md',
    path: 'test-options.html',
    text: 'test-options.md',
    title: 'Test options',
    headline: 'gdharness test command options for gdUnit4',
    under: 'test-runs.html',
    group: 'testing',
    summary: 'The gdharness test command, its options, when it imports first and the result file.',
  },
  {
    source: 'test-suites.md',
    path: 'test-suites.html',
    text: 'test-suites.md',
    title: 'Suites',
    headline: 'Which gdUnit4 suites run, and waits · gdharness',
    under: 'test-runs.html',
    group: 'testing',
    summary: 'Which suites run, expected errors, windows, waits and profiling.',
  },
  {
    source: 'test-dealing.md',
    path: 'test-dealing.html',
    text: 'test-dealing.md',
    title: 'Dealing and reuse',
    headline: 'Run Godot tests across several engines · gdharness',
    under: 'test-runs.html',
    group: 'testing',
    summary: 'How suites are shared between engines, what --changed-only leaves out, and the runner.',
  },
  {
    source: 'test-failures.md',
    path: 'test-failures.html',
    text: 'test-failures.md',
    title: 'Failed runs',
    headline: 'Why a Godot test run fails · gdharness',
    under: 'test-runs.html',
    group: 'testing',
    summary: 'What fails a test run, what it prints, and when an engine is ended.',
  },
  {
    source: 'engine-slots.md',
    path: 'engine-slots.html',
    text: 'engine-slots.md',
    title: 'Engine slots',
    headline: 'Limit how many Godot engines run · gdharness',
    under: 'test-runs.html',
    group: 'testing',
    summary: 'The limit on running engines that every tool on the machine shares, and how to join it.',
  },
  {
    source: 'spread.md',
    path: 'spread.html',
    text: 'spread.md',
    title: 'Spread benches',
    headline: 'Spread Godot benchmarks over engines · gdharness',
    group: 'testing',
    summary: 'gdharness spread: a bench played over several engines and gathered back in run order.',
  },
  {
    source: 'compare.md',
    path: 'compare.html',
    text: 'compare.md',
    title: 'Godot MCP servers compared',
    headline: 'Godot MCP servers compared · gdharness',
    nav: 'Compare',
    group: 'reference',
    summary:
      'Which Godot MCP server to pick: what each one can do with a running game, a debugger and tests.',
  },
  {
    path: 'tools.html',
    text: 'tools.md',
    title: 'Tools',
    headline: 'Godot MCP tool reference · gdharness',
    sources: ['src/tool-definitions.ts', 'src/tools'],
    group: 'reference',
    summary: 'Every tool, every op and every argument, generated from the server itself.',
    render: renderTools,
    renderText: renderToolsMarkdown,
  },
];

export const AGENT_GUIDE = {
  source: 'agent.md',
  text: 'agent.md',
  summary: 'Do this to install gdharness into a project. Terse, imperative, for an agent.',
} as const;
