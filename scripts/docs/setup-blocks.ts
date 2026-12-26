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

export function renderPicker(): string {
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
    return [
      `<div class="panel panel-${harness.id}">`,
      `<pre><code>${codeText(command)}</code></pre>`,
      `<p>${where}${how} The skill goes to ${skillFolders(harness)}.${left}</p>`,
      '</div>',
    ].join('');
  });

  inputs.push('<input type="radio" name="harness" id="pick-other" />');
  chips.push('<label for="pick-other">Something else</label>');
  panels.push(
    [
      '<div class="panel panel-other">',
      `<pre><code>${codeText(bothRunners('setup'))}</code></pre>`,
      '<p>Any MCP client that can spawn a local stdio server will do. With no harness named it asks about the ones it finds, and the entry it writes is the same everywhere. <a href="what-install-writes.html">What an install writes</a> has every file and key, and says which ones it cannot write for you.</p>',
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

export function renderPickerText(): string {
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
