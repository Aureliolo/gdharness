import { renderToolsMarkdown } from '../../src/tool-reference.js';
import { renderHome, renderHomeText } from './home.js';
import { renderTools } from './tools-page.js';

export const SITE_URL = 'https://aureliolo.github.io/gdharness';

interface Page {
  readonly source?: string;
  readonly path: string;
  readonly text: string;
  readonly title: string;
  readonly nav?: string;
  readonly summary: string;
  readonly home?: boolean;
  readonly part?: boolean;
  readonly render?: () => string;
  readonly renderText?: () => string;
}

export const PAGES: readonly Page[] = [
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
    summary: 'The entry to how it works: one page for each subject, and what each holds.',
  },
  {
    source: 'what-install-writes.md',
    path: 'what-install-writes.html',
    text: 'what-install-writes.md',
    title: 'What an install writes',
    summary: 'What an install puts where, what setup decides, every harness and the skill.',
    part: true,
  },
  {
    source: 'parts.md',
    path: 'parts.html',
    text: 'parts.md',
    title: 'The parts and their answers',
    summary: 'The CLI, the server and the addons, and how a failed call answers.',
    part: true,
  },
  {
    source: 'connections.md',
    path: 'connections.html',
    text: 'connections.md',
    title: 'What connects to what',
    summary: 'The ports and protocols, the server log, and which tools use which.',
    part: true,
  },
  {
    source: 'project-files.md',
    path: 'project-files.html',
    text: 'project-files.md',
    title: "The project's files",
    summary: 'Renames and moves, the class cache, warnings and what a boot leaves alone.',
    part: true,
  },
  {
    source: 'running-games.md',
    path: 'running-games.html',
    text: 'running-games.md',
    title: 'Running games',
    summary: 'Played and spawned runs, the keeper, and reading a running game.',
    part: true,
  },
  {
    source: 'headless.md',
    path: 'headless.html',
    text: 'headless.md',
    title: 'Headless engine calls',
    summary: 'Headless operations, and reads and writes with no editor.',
    part: true,
  },
  {
    source: 'values-and-scenes.md',
    path: 'values-and-scenes.html',
    text: 'values-and-scenes.md',
    title: 'Values and scene writes',
    summary: 'How values cross JSON, and how a scene file is edited.',
    part: true,
  },
  {
    source: 'test-runs.md',
    path: 'test-runs.html',
    text: 'test-runs.md',
    title: 'Test runs',
    summary: 'gdharness test: running and judging the suites of a game, and where each part is described.',
  },
  {
    source: 'test-options.md',
    path: 'test-options.html',
    text: 'test-options.md',
    title: 'Test options',
    summary: 'The gdharness test command, its options, when it imports first and the result file.',
  },
  {
    source: 'test-suites.md',
    path: 'test-suites.html',
    text: 'test-suites.md',
    title: 'Suites',
    summary: 'Which suites run, expected errors, windows, waits and profiling.',
  },
  {
    source: 'test-dealing.md',
    path: 'test-dealing.html',
    text: 'test-dealing.md',
    title: 'Dealing and reuse',
    summary: 'How suites are shared between engines, what --changed-only leaves out, and the runner.',
  },
  {
    source: 'test-failures.md',
    path: 'test-failures.html',
    text: 'test-failures.md',
    title: 'Failed runs',
    summary: 'What fails a test run, what it prints, and when an engine is ended.',
  },
  {
    source: 'engine-slots.md',
    path: 'engine-slots.html',
    text: 'engine-slots.md',
    title: 'Engine slots',
    summary: 'The limit on running engines that every tool on the machine shares, and how to join it.',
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

export const AGENT_GUIDE = {
  source: 'agent.md',
  text: 'agent.md',
  summary: 'Do this to install gdharness into a project. Terse, imperative, for an agent.',
} as const;
