import { codeText, escaped } from './markup.js';
import { TOOL_COUNT } from './placeholders.js';
import { renderPicker } from './setup-blocks.js';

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

const NEEDS =
  'You need Godot 4.7 or 4.8, and Node 22 or newer. C# needs the .NET build of Godot and the .NET SDK.';

const THEN =
  'Then restart your agent in the project folder and approve gdharness if it asks, open the project in Godot, and ask: "Run the game and tell me what is on the screen." On Windows the game runs out of sight, so ask for a visible run to watch it. If setup cannot find Godot, set GODOT_PATH to the full path of the program and run it again.';

export function renderHome(): string {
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
    `<p class="note">${escaped(THEN)} <a href="what-install-writes.html">What an install writes</a> has every harness it knows.</p>`,
    '</section>',
    '<p class="smallprint">Fork of <a href="https://github.com/HaD0Yun/Doyunha-Gopeak">GoPeak</a> v2.3.9, September 2026, MIT: the original MCP server <a href="https://github.com/Coding-Solo/godot-mcp">godot-mcp</a> by <a href="https://github.com/Coding-Solo">Solomon Elias</a>, GoPeak by <a href="https://github.com/HaD0Yun">HaD0Yun</a>, and completely reworked since to be hardened, condensed and more streamlined. Not affiliated with GoPeak or the Godot Foundation.</p>',
  ].join('\n');
}

export function renderHomeText(): string {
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
    '- [How it works](architecture.md): the entry to seven pages, from what an install writes to how',
    '  a scene edit reaches the engine.',
    '- [Test runs](test-runs.md): `gdharness test`, and which page below holds what.',
    '- [Test options](test-options.md): the command, its options and the result file.',
    '- [Suites](test-suites.md): which suites run, and what a suite can declare and use.',
    '- [Dealing and reuse](test-dealing.md): how suites are shared between engines, and `--changed-only`.',
    '- [Failed runs](test-failures.md): what fails a run, and what a failed run prints.',
    '- [Engine slots](engine-slots.md): the limit on engines every tool on the machine shares.',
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
