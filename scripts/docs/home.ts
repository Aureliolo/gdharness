import { readFileSync } from 'node:fs';
import { marked, type Token, type Tokens } from 'marked';
import { PROMPT_SPECS } from '../../src/prompts.js';
import { RESOURCE_COUNT } from '../../src/resources.js';
import { runLine } from '../../src/runner.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { renderDemo } from './demo.js';
import { codeText, escaped } from './markup.js';
import { commonOf, matrixOf, renderMatrix } from './matrix.js';
import { filled, TOOL_COUNT } from './placeholders.js';
import { commandFigure, renderPicker } from './setup-blocks.js';

const PASTE = [
  'Install gdharness in this Godot project by following',
  'https://aureliolo.github.io/gdharness/agent.md. Set it up for the agent you are.',
  'Then tell me what is left for me to do.',
];

const NEEDS =
  'You need Godot 4.7 or newer, and Node 22 or newer. C# needs the .NET build of Godot and the .NET SDK.';

const FINDS = 'It finds the harnesses you have and asks before writing their config.';

const THEN =
  'Then restart your agent in the project folder and approve gdharness if it asks, open the project in Godot, and ask: "Run the game and tell me what is on the screen." On Windows the game runs out of sight, so ask for a visible run to watch it. If setup cannot find Godot, set GODOT_PATH to the full path of the program and run it again.';

const WITHOUT_AND_WITH = [
  [
    'It says the fix works. Nobody ran the game.',
    'It runs the game, presses the buttons by their text and reads what is on screen.',
  ],
  ['A crash is a line in a log.', 'It stops at a breakpoint and reads the variables.'],
  [
    'A bug shows once in ten runs.',
    'It plays the game with seeded random input and cuts the run down to the few steps that lead to the fault.',
  ],
  [
    'It changes something you wanted to keep.',
    'You see what each call changed and take it back, with Ctrl+Z in the open editor, or Cmd+Z on macOS.',
  ],
  [
    'You click through the menus again after every change.',
    'It saves that play as a test and runs it again with one command.',
  ],
  [
    'Multiplayer works on your desk and not for your players.',
    'It runs a host and a client with delay and packet loss between them.',
  ],
  [
    'You need a rock or a texture to try an idea.',
    'It fetches a free CC0 asset from Poly Haven or ambientCG into the project.',
  ],
  [
    'A change breaks the game and you find out weeks later.',
    'It writes a CI workflow that checks every pull request.',
  ],
] as const;

const RIVALS = 5;
const LEFT_OUT: readonly string[] = ['Godot MCP Native'];
const COMMON = [
  { label: 'Runs the game, reads its output', of: ['Runs the game, reads its output'], needs: 'all' },
  { label: 'Creates scenes, adds nodes', of: ['Creates scenes, adds nodes'], needs: 'all' },
  { label: 'Takes screenshots of the game', of: ['Screenshot'], needs: 'all' },
  { label: 'Presses keys, moves the mouse', of: ['Keys and mouse'], needs: 'all' },
  { label: 'Exports a build', of: ['Exports a build'], needs: 'all' },
  { label: 'Runs your test suite (gdUnit4 or GUT)', of: ['Runs gdUnit4', 'Runs GUT'], needs: 'any' },
  { label: 'Saved play tests', of: ['Saved play tests'], needs: 'all' },
  {
    label: 'Breakpoints and variables',
    of: ['Breakpoints and stepping', 'Stack and variables'],
    needs: 'all',
  },
] as const;
const DIFFERENCES = 4;

const SUM =
  'Eight features, the most common first, for gdharness and the five other well known servers of the {{servers}} compared, with Godot MCP Pro in its free edition.';

const FIRST_STEPS = [
  'Run the command in your project folder.',
  'Restart your agent there. Approve gdharness, or trust the project, if it asks.',
  'Open the project in Godot.',
  'Ask it: <q>Run the game and tell me what is on the screen.</q> On Windows the game runs out of sight, so ask for a visible run to watch it.',
];

const FORK =
  '<p class="small">Fork of <a href="https://github.com/HaD0Yun/Doyunha-Gopeak">GoPeak</a> v2.3.9, MIT: the original MCP server <a href="https://github.com/Coding-Solo/godot-mcp">godot-mcp</a> by <a href="https://github.com/Coding-Solo">Solomon Elias</a>, GoPeak by <a href="https://github.com/HaD0Yun">HaD0Yun</a>. Not affiliated with GoPeak or the Godot Foundation.</p>';

function inline(text: string): string {
  return marked.parseInline(text, { async: false });
}

function isTable(token: Token): token is Tokens.Table {
  return token.type === 'table';
}

function differencesOf(compare: string): string {
  const section = compare.split('## Why gdharness')[1]?.split('\n## ')[0] ?? '';
  const items = [...section.matchAll(/^- \*\*([\s\S]*?)\*\*([\s\S]*?)(?=^- |\n\n|(?![\s\S]))/gm)];
  return items
    .slice(0, DIFFERENCES)
    .map(([, term = '', said = '']) => {
      const rest = said.replace(/^[.,]?\s*/, '').replace(/^[a-z]/, (letter) => letter.toUpperCase());
      return `<div><dt>${inline(term.replace(/[,.]$/, ''))}</dt><dd>${inline(rest)}</dd></div>`;
    })
    .join('');
}

function renderWithout(): string {
  const rows = WITHOUT_AND_WITH.map(([without, withIt]) => `<tr><td>${without}</td><td>${withIt}</td></tr>`);
  return [
    '<section class="wrap band without"><h2>Without it, and with it</h2>',
    '<div class="scroll"><table><thead><tr><th>Your agent alone</th><th>With gdharness</th></tr></thead>',
    `<tbody>${rows.join('')}</tbody></table></div>`,
    '<p class="more"><a href="play-tests.html">Play tests and recordings</a></p></section>',
  ].join('');
}

function renderVersus(): string {
  const compare = readFileSync('docs/compare.md', 'utf8').replaceAll('\r\n', '\n');
  const tokens = marked.lexer(compare);
  const at = tokens.findIndex((token) => isTable(token) && matrixOf(token) !== undefined);
  const table = tokens[at];
  const matrix = table !== undefined && isTable(table) ? matrixOf(table) : undefined;
  if (matrix === undefined) {
    throw new Error('docs/compare.md has no table of marks for the home page');
  }
  const read = /^Read from [\s\S]*?\.$/m.exec(
    tokens
      .slice(at + 1)
      .map((token) => token.raw)
      .join(''),
  )?.[0];

  return [
    '<section class="band versus"><div class="wrap"><h2>How it compares</h2>',
    `<p class="sum">${inline(filled(SUM, false))}</p>`,
    renderMatrix(commonOf(matrix, COMMON, RIVALS, LEFT_OUT), 'How gdharness compares'),
    `<p class="more"><a href="compare.html">All ${matrix.columns.length} servers, feature by feature</a></p>`,
    read === undefined ? '' : `<p class="read">${inline(read)}</p>`,
    `<dl class="differs">${differencesOf(filled(compare, false))}</dl></div></section>`,
  ].join('');
}

function renderInstall(): string {
  return [
    '<section class="wrap band install" id="install"><h2>Install it</h2><div class="two">',
    '<div><h3>Hand it to your agent</h3>',
    `<figure class="code prompt"><pre tabindex="0"><code>${codeText(PASTE.join('\n'))}</code></pre></figure>`,
    '<p class="where">It reads the guide, installs the four addons, writes the config for the harness it is running in, and reports what is left for you.</p></div>',
    `<div><h3>Or run one command</h3>${commandFigure('setup')}<p class="where">${FINDS}</p>`,
    `<h4>Name your harness</h4>${renderPicker()}`,
    `<ol class="steps">${FIRST_STEPS.map((step) => `<li>${step}</li>`).join('')}</ol></div></div>`,
    `<p class="then">${escaped(NEEDS)} If setup cannot find Godot, set <code>GODOT_PATH</code> to the full path of the program and run it again. <a href="install.html">Every step, with what to check</a>. <a href="what-install-writes.html">What an install writes</a> has every harness it knows.</p>`,
    FORK,
    '</section>',
  ].join('\n');
}

export function renderHome(): string {
  return [
    '<section class="wrap hero"><h1>Your agent can <em>build</em> your game and <em>play</em> it.</h1>',
    `<div class="intro"><p>gdharness is a free Godot MCP server for Codex, Cursor, Claude Code and other AI coding agents. They build scenes, levels and scripts in your open Godot editor, press the buttons in the game and stop it at a breakpoint, with ${TOOL_COUNT} tools.</p>`,
    `<div class="quick">${commandFigure('setup')}<p class="finds">${FINDS}</p><p><a href="#install">Name your harness</a><a href="walkthrough.html">Walkthrough</a><a href="compare.html">Compare servers</a></p></div></div></section>`,
    `<div class="wrap">${renderDemo()}</div>`,
    renderWithout(),
    renderVersus(),
    renderInstall(),
  ].join('\n');
}

export function renderHomeText(): string {
  return [
    '# gdharness',
    '',
    'gdharness is a Godot MCP server for AI coding agents such as Codex, Cursor and Claude Code. With it',
    'the agent builds scenes, levels and scripts in your open Godot editor, then playtests the game, takes',
    'screenshots and debugs it.',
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
    'Or run it yourself:',
    '',
    '```bash',
    runLine('npx', SERVER_VERSION, 'setup'),
    '```',
    '',
    FINDS,
    NEEDS,
    '',
    '{{picker}}',
    '',
    THEN,
    '',
    '## Without it, and with it',
    '',
    '| Your agent alone | With gdharness |',
    '| --- | --- |',
    ...WITHOUT_AND_WITH.map(([without, withIt]) => `| ${without} | ${withIt} |`),
    '',
    '## Three parts',
    '',
    '**Inside Godot.** Four addons in your project. They make the open editor and the running game',
    'answerable, reload the editor when files change on disk, and give test suites waits, steps and',
    'input.',
    '',
    `**The MCP server.** ${TOOL_COUNT} tools named \`domain_verb\`, ${RESOURCE_COUNT} \`godot://\` resources and`,
    `${PROMPT_SPECS.length} prompts. An unknown op or argument is refused with the valid set listed, and`,
    'every answer is read back from the engine rather than echoed from the request.',
    '',
    '**The CLI.** Installs the addons, writes the skill, registers the server, checks all of it, and',
    'takes it back out again.',
    '',
    '## Pages',
    '',
    '- [Install](install.md): install, verify, update, uninstall.',
    '- [Walkthrough](walkthrough.md): one bug found by playing, stopped in the debugger and tested.',
    '- [How it works](architecture.md): the entry to seven pages, from what an install writes to how',
    '  a scene edit reaches the engine.',
    '- [Play tests](play-tests.md): play steps in the running game, save them and run them again.',
    '- [Multiplayer](multiplayer-testing.md): a host and a client on one PC with delay and loss.',
    '- [C#](csharp.md): read, edit and build C# scripts.',
    '- [Free assets](assets.md): fetch CC0 assets from Poly Haven and ambientCG.',
    '- [CI for your game](game-ci.md): a workflow that checks and tests your game.',
    '- [Test runs](test-runs.md): `gdharness test`, and which page below holds what.',
    '- [Test options](test-options.md): the command, its options and the result file.',
    '- [Suites](test-suites.md): which suites run, and what a suite can declare and use.',
    '- [Dealing and reuse](test-dealing.md): how suites are shared between engines, and `--changed-only`.',
    '- [Failed runs](test-failures.md): what fails a run, and what a failed run prints.',
    '- [Engine slots](engine-slots.md): the limit on engines every tool on the machine shares.',
    '- [Spread benches](spread.md): `gdharness spread`, a bench over several engines gathered back whole.',
    '- [Compare](compare.md): how gdharness compares with other Godot MCP servers, feature by feature.',
    '- [Tools](tools.md): every tool, op and argument.',
    '',
    '## Project',
    '',
    'Fork of [GoPeak](https://github.com/HaD0Yun/Doyunha-Gopeak) v2.3.9, MIT: the',
    'original MCP server [godot-mcp](https://github.com/Coding-Solo/godot-mcp) by',
    '[Solomon Elias](https://github.com/Coding-Solo), GoPeak by [HaD0Yun](https://github.com/HaD0Yun).',
    'Not affiliated with GoPeak or the Godot Foundation.',
    '',
  ].join('\n');
}
