import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { headingIdsOf } from '../../scripts/doc-slug.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { CRASHING_ENGINE_SOURCE } from '../support/crashing-engine.js';
import { writeTree } from '../support/regression/scene-trees.js';

export function testDocsHeadingsHaveTheIdsMarkdownlintComputes(): void {
  const markdown = [
    "# A gate's lanes file",
    '## Intro',
    '## Intro',
    '## Intro',
    '## Use foo_bar here',
    '## See [the docs](https://example.com/x)',
    '## A &amp; B',
    '## A & B',
    '## <code>x</code> y',
    '## `Code` and **bold**',
    '## The v1.2 format (and more)',
    '## Plain - dashes',
    '## Fenêtres ä',
    '',
  ].join('\n');
  const ids = headingIdsOf(markdown);
  assert.deepEqual(ids, [
    'a-gates-lanes-file',
    'intro',
    'intro-1',
    'intro-2',
    'use-foo_bar-here',
    'see-the-docs',
    'a--b',
    'a--b-1',
    'x-y',
    'code-and-bold',
    'the-v12-format-and-more',
    'plain---dashes',
    'fenêtres-ä',
  ]);
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-slug-'));
  try {
    writeTree(directory, {
      '.markdownlint-cli2.jsonc': '{"config": {"default": false, "MD033": false, "MD051": true}}',
      'ok.md': `${markdown}\n${ids.map((id) => `- [to](#${id})`).join('\n')}\n`,
      'wrong.md': `${markdown}\n- [to](#no-such-heading)\n`,
    });
    const lint = (file: string): number | null =>
      spawnSyncHidden(
        process.execPath,
        [join('node_modules', 'markdownlint-cli2', 'markdownlint-cli2-bin.mjs'), join(directory, file)],
        { encoding: 'utf8', cwd: process.cwd() },
      ).status;
    assert.equal(lint('ok.md'), 0, 'markdownlint accepts a link to each id the site gives');
    assert.notEqual(lint('wrong.md'), 0, 'and refuses one to an id no heading has, so it is judging');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function takeInsideAGdscriptString(
  source: string,
  at: number,
  quote: string,
): { text: string; at: number; closed: boolean } {
  const char = source[at] ?? '';
  if (char === '\\') {
    return { text: char + (source[at + 1] ?? ''), at: at + 1, closed: false };
  }
  return { text: char, at, closed: char === quote };
}

function gdscriptBracketDepthChange(char: string): number {
  if (char === '(' || char === '[' || char === '{') {
    return 1;
  }
  return char === ')' || char === ']' || char === '}' ? -1 : 0;
}

interface GdscriptArgumentScan {
  found: string[];
  depth: number;
  quote: string | null;
  current: string;
}

function scanOneGdscriptCharacter(scan: GdscriptArgumentScan, source: string, at: number): number | null {
  const char = source[at] ?? '';
  if (scan.quote !== null) {
    const taken = takeInsideAGdscriptString(source, at, scan.quote);
    scan.current += taken.text;
    scan.quote = taken.closed ? null : scan.quote;
    return taken.at;
  }
  if (char === '#') {
    const end = source.indexOf('\n', at);
    return end === -1 ? source.length : end - 1;
  }
  if (char === ',' && scan.depth === 0) {
    scan.found.push(scan.current.trim());
    scan.current = '';
    return at;
  }
  if (scan.depth === 0 && gdscriptBracketDepthChange(char) < 0) {
    return null;
  }
  if (char === '"' || char === "'") {
    scan.quote = char;
  } else {
    scan.depth += gdscriptBracketDepthChange(char);
  }
  scan.current += char;
  return at;
}

function gdscriptArguments(source: string, open: number): string[] {
  const scan: GdscriptArgumentScan = { found: [], depth: 0, quote: null, current: '' };
  for (let at = open + 1; at < source.length; at += 1) {
    const last = scanOneGdscriptCharacter(scan, source, at);
    if (last === null) {
      const final = scan.current.trim();
      return final === '' ? scan.found : [...scan.found, final];
    }
    at = last;
  }
  return scan.found;
}

export function testEveryProcessStartsThroughTheHiddenSpawn(): void {
  const starters = [
    ['child', 'process'].join('_'),
    ['Bun', 'spawn'].join('.'),
    ['Bun', '$'].join('.'),
    ['Create', 'ProcessW('].join(''),
    ['Start', 'Process'].join('-'),
    ['Process', 'Start'].join('.'),
    ['Shell', 'Execute'].join(''),
    ['new', 'Worker'].join(' '),
  ];
  const shell = new RegExp(['from', "'bun'"].join(' '));
  const roots = ['src', 'scripts', 'test'];
  const walked = roots.flatMap((root) =>
    readdirSync(root, { recursive: true })
      .map(String)
      .filter((entry) => /\.[cm]?[jt]s$/.test(entry))
      .map((entry) => join(root, entry)),
  );
  assert.ok(walked.length >= 110, `the sources were walked: ${walked.length}`);
  const starting = walked
    .filter((file) => {
      const source = readFileSync(file, 'utf8');
      return starters.some((word) => source.includes(word)) || shell.test(source);
    })
    .toSorted();
  assert.deepEqual(
    starting,
    [
      join('src', 'desktop-source-interop.ts'),
      join('src', 'desktop-source-run.ts'),
      join('src', 'spawn.ts'),
      join('test', 'support', 'crashing-engine.ts'),
      join('test', 'support', 'hidden-spawn.ts'),
      join('test', 'support', 'kill-nothing.ts'),
      join('test', 'support', 'memory-engine.ts'),
      join('test', 'support', 'renderer-less-engine.ts'),
    ],
    'start a process with spawnHidden, runHidden, runSyncHidden or spawnSyncHidden from src/spawn.ts, ' +
      'spawnShown for a game somebody asked to see, or HIDDEN_SPAWN_PRELUDE in a script handed to Node',
  );
  const standInStarts = ['renderer-less-engine.ts', 'memory-engine.ts'].flatMap((file) =>
    readFileSync(join('test', 'support', file), 'utf8')
      .split(['Bun', 'spawn'].join('.'))
      .slice(1),
  );
  assert.ok(standInStarts.length > 0, 'the stand-in engine starts the engine it hands a start to');
  assert.deepEqual(
    standInStarts.filter((start) => !/^\w*\([^;]*windowsHide: true/.test(start)),
    [],
    'every start the stand-in engine makes passes windowsHide',
  );
  const crashingStarts = CRASHING_ENGINE_SOURCE.split(['Process', 'Start('].join('.')).length - 1;
  assert.ok(crashingStarts >= 1, 'the crashing stand-in starts the engine it hands a start to');
  assert.equal(
    CRASHING_ENGINE_SOURCE.split('CreateNoWindow = true;').length - 1,
    crashingStarts,
    'every start the crashing stand-in makes passes CreateNoWindow',
  );

  const consoleArgument: Record<string, number> = { create_process: 2, execute: 4 };
  const awkward = 'OS.create_process("a, (b", [\'c)\'],  # , true)\n\tfalse)';
  assert.deepEqual(
    gdscriptArguments(awkward, awkward.indexOf('(')),
    ['"a, (b"', "['c)']", 'false'],
    'the arguments are read as GDScript reads them',
  );
  const scripts = ['src', 'test'].flatMap((root) =>
    readdirSync(root, { recursive: true })
      .map(String)
      .filter((entry) => entry.endsWith('.gd'))
      .map((entry) => join(root, entry)),
  );
  const starts: string[] = [];
  const consoles: string[] = [];
  const unchecked: string[] = [];
  for (const script of scripts) {
    const source = readFileSync(script, 'utf8');
    for (const call of source.matchAll(
      /\bOS\s*\.\s*(execute_with_pipe|create_instance|shell_open|shell_show_in_file_manager)\s*\(/g,
    )) {
      unchecked.push(`${script} ${call[1] ?? ''}`);
    }
    for (const call of source.matchAll(/\bOS\s*\.\s*(create_process|execute)\s*\(/g)) {
      const name = call[1] ?? '';
      const given = gdscriptArguments(source, call.index + call[0].length - 1);
      starts.push(`${script} ${name}`);
      const asked = given[consoleArgument[name] ?? Number.POSITIVE_INFINITY];
      if (asked !== undefined && asked !== 'false') {
        consoles.push(`${script} ${name}(${given.join(', ')})`);
      }
    }
  }
  assert.ok(starts.length > 0, `the scripts' process starts were found: ${JSON.stringify(starts)}`);
  assert.deepEqual(consoles, [], 'a process a script starts opens no console window');
  assert.deepEqual(unchecked, [], 'a script starts programs through create_process or execute alone');
}

export function testEveryDesktopStartGoesThroughOneCall(): void {
  const files = readdirSync('src', { recursive: true })
    .map(String)
    .filter((entry) => entry.endsWith('.ts'))
    .map((entry) => join('src', entry));
  assert.ok(files.length > 50, `the sources were walked: ${files.length}`);
  const calling = (needle: string): string[] =>
    files.filter((file) => readFileSync(file, 'utf8').includes(needle)).toSorted();
  assert.deepEqual(calling(['through', 'Helper('].join('')), [join('src', 'desktop.ts')], 'the spec writer');
  assert.deepEqual(
    calling(['[DESKTOP', 'VARIABLE]'].join('_')),
    [join('src', 'desktop.ts')],
    'the desktop variable is named in one place',
  );
}
