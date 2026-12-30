import { displayPath } from '../../src/harness-detection.js';
import { HARNESSES, type Harness } from '../../src/harnesses.js';
import { runLine } from '../../src/runner.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { skillDirectories } from '../../src/skill.js';
import { codeText, escaped } from './markup.js';

export function renderHarnesses(): string {
  const table = (scope: Harness['scope']): string[] => [
    '| Harness | Flag | Config |',
    '| --- | --- | --- |',
    ...pickable()
      .filter((harness) => harness.scope === scope)
      .map(
        (harness) =>
          `| ${harness.name} | \`--${harness.id}\` | ${writtenPaths(harness, (path) => `\`${path}\``)} |`,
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

export function renderFlow(): string {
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

export function renderFlowText(): string {
  return [
    '| When you run `gdharness setup` | What it writes |',
    '| --- | --- |',
    ...FLOW.map((step) => `| ${step.when} | ${step.writes} |`),
    '',
    'Every one of them ends by writing the skill, unless `--no-skill`.',
  ].join('\n');
}

const SYSTEMS = [
  { platform: 'win32', name: 'Windows' },
  { platform: 'darwin', name: 'macOS' },
  { platform: 'linux', name: 'Linux' },
] as const;

function writtenPaths(harness: Harness, wrap: (path: string) => string): string {
  const paths = SYSTEMS.map(({ platform, name }) => ({ name, path: displayPath(harness, platform) }));
  if (new Set(paths.map(({ path }) => path)).size === 1) {
    return wrap(displayPath(harness, 'linux'));
  }
  const said = paths.map(({ name, path }) => `${wrap(path)} on ${name}`);
  return `${said.slice(0, -1).join(', ')} and ${said.at(-1) ?? ''}`;
}

function bothRunners(rest: string): string {
  return [runLine('npx', SERVER_VERSION, rest), runLine('bunx', SERVER_VERSION, rest)].join('\n');
}

function skillFolders(harness: Harness): string {
  const named = (ownExists: boolean): string[] =>
    skillDirectories([harness], '', () => ownExists).map(
      (directory) => `<code>${escaped(directory.replaceAll('\\', '/'))}</code>`,
    );
  const written = named(false);
  const alsoWritten = named(true).find((directory) => !written.includes(directory));
  const extra =
    alsoWritten === undefined
      ? ''
      : `, and to ${alsoWritten} as well if the project already has that <code>skills</code> folder`;
  return `${written.join(' and ')}${extra}`;
}

function pickable(): readonly Harness[] {
  return [...HARNESSES].toSorted((left, right) => left.name.localeCompare(right.name, 'en'));
}

export function commandFigure(rest: string): string {
  const command = runLine('npx', SERVER_VERSION, rest);
  return `<figure class="code cmd one"><pre tabindex="0"><code>${codeText(command)}</code></pre></figure>`;
}

function panel(id: string, rest: string, said: string): string {
  return `<div class="panel panel-${id}">${commandFigure(rest)}<p>${said} With Bun, use <code>bunx</code> in place of <code>npx -y</code>.</p></div>`;
}

export function renderPicker(): string {
  const chosen = pickable();

  const options = chosen.map((harness) => `<option value="${harness.id}">${escaped(harness.name)}</option>`);
  const panels = chosen.map((harness) => {
    const paths = writtenPaths(harness, (path) => `<code>${escaped(path)}</code>`);
    const where =
      harness.scope === 'project'
        ? `Writes ${paths} inside the project.`
        : `${escaped(harness.name)} has no project-level config, so this writes ${paths} and affects every project you open with it.`;
    const how =
      harness.snippet === undefined
        ? ''
        : ' Its file is documented but the key it holds servers under is not, so this prints the block rather than guessing.';
    const left = harness.manual === undefined ? '' : ` ${escaped(harness.manual)}`;
    return panel(
      harness.id,
      `setup --${harness.id}`,
      `${where}${how} The skill goes to ${skillFolders(harness)}.${left}`,
    );
  });

  options.unshift('<option value="" selected>Choose yours</option>');
  options.push('<option value="other">Something else</option>');
  panels.push(
    panel(
      'other',
      'setup',
      'Any MCP client that can spawn a local stdio server will do. With no harness named it asks about the ones it finds, and the entry it writes is the same everywhere. <a href="what-install-writes.html">What an install writes</a> has every file and key, and says which ones it cannot write for you.',
    ),
  );

  const rules = [...chosen.map((harness) => harness.id), 'other']
    .map((id) => `.picker:has(option[value="${id}"]:checked) .panel-${id}`)
    .join(',');

  return [
    '<div class="picker">',
    `<style>${rules}{display:block}</style>`,
    `<p class="for"><label for="harness">Harness</label><select id="harness">${options.join('')}</select><span>${chosen.length} harnesses</span></p>`,
    ...panels,
    '</div>',
  ].join('\n');
}

export function renderPickerText(): string {
  const rows = pickable().map(
    (harness) =>
      `| ${harness.name} | \`--${harness.id}\` | ${writtenPaths(harness, (path) => `\`${path}\``)} |`,
  );
  return [
    'Or name your harness. Every one takes the same command with its own flag, under either runner:',
    '',
    '```bash',
    bothRunners('setup --<harness>'),
    '```',
    '',
    '| Harness | Flag | Writes |',
    '| --- | --- | --- |',
    ...rows,
    '',
    'Not listed is not unsupported: any MCP client that can spawn a local stdio server will do.',
  ].join('\n');
}
