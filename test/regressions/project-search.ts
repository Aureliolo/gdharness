import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import type { SearchOptions } from '../../src/project-scan.js';
import {
  ignoredTexts,
  projectStructure,
  projectTexts,
  SHOWN_OF_A_LINE,
  scriptsWithoutUid,
  searchProject,
  VERSION_MARKER,
} from '../../src/project-scan.js';
import { sweep } from '../support/sweep.js';

export function testTheProjectWalksAgreeAboutWhatIsInIt(): void {
  const sandbox = mkdtempSync(join(tmpdir(), 'gdharness-walks-'));
  try {
    const needle = 'extends Node\n\nconst WORD = "findable"\n';
    mkdirSync(join(sandbox, 'scripts'), { recursive: true });
    writeFileSync(join(sandbox, 'scripts', 'hero.gd'), needle);

    mkdirSync(join(sandbox, '.tools', 'godot'), { recursive: true });
    writeFileSync(join(sandbox, '.tools', 'godot', 'vendored.gd'), needle);

    mkdirSync(join(sandbox, 'export'), { recursive: true });
    writeFileSync(join(sandbox, 'export', '.gdignore'), '');
    writeFileSync(join(sandbox, 'export', 'shipped.gd'), needle);
    mkdirSync(join(sandbox, 'lib', 'vendor'), { recursive: true });
    writeFileSync(join(sandbox, 'lib', 'vendor', '.gdignore'), '');
    writeFileSync(join(sandbox, 'scripts', '.draft.gd'), needle);

    mkdirSync(join(sandbox, 'addons', 'gdharness_editor'), { recursive: true });
    writeFileSync(join(sandbox, 'addons', 'gdharness_editor', VERSION_MARKER), '1.2.15\n');
    writeFileSync(join(sandbox, 'addons', 'gdharness_editor', 'tooling.gd'), needle);
    mkdirSync(join(sandbox, 'addons', 'auto_reload'), { recursive: true });
    writeFileSync(join(sandbox, 'addons', 'auto_reload', 'theirs.gd'), needle);
    const kept = join(sandbox, 'export', 'reference', 'addons', 'gdharness_runtime');
    mkdirSync(kept, { recursive: true });
    writeFileSync(join(kept, VERSION_MARKER), '1.2.15\n');
    writeFileSync(join(kept, 'tooling.gd'), needle);

    const found = searchProject(sandbox, {
      query: 'findable',
      fileTypes: ['gd'],
      regex: false,
      caseSensitive: false,
      maxResults: 100,
    });
    assert.deepEqual(
      found.results.map((entry) => entry.file),
      ['res://addons/auto_reload/theirs.gd', 'res://scripts/hero.gd'],
      'the search should read the project and nothing standing beside it',
    );
    assert.equal(found.summary.files_searched, 2, 'and should not have opened the other three');
    assert.deepEqual(
      [...(found.not_searched ?? [])].toSorted(),
      ['res://export/', 'res://lib/vendor/'],
      'the search should name every directory a .gdignore kept out',
    );
    const plain = searchProject(join(sandbox, 'scripts'), {
      query: 'findable',
      regex: false,
      caseSensitive: false,
      maxResults: 100,
    });
    assert.equal(plain.summary.files_with_matches, 1, 'a project with nothing kept out is still searched');
    assert.equal(plain.not_searched, undefined, 'and says nothing was kept out');
    const inside = (place: string[]): ReturnType<typeof searchProject> =>
      searchProject(sandbox, {
        query: 'findable',
        within: join(sandbox, ...place),
        regex: false,
        caseSensitive: false,
        maxResults: 100,
      });
    const ignoredNamed = inside(['export']);
    assert.deepEqual(
      [ignoredNamed.results.map((entry) => entry.file), ignoredNamed.note],
      [
        ['res://export/shipped.gd'],
        'res://export/ is searched because path names it. A search of the whole project steps over it, since it holds a .gdignore.',
      ],
      JSON.stringify(ignoredNamed),
    );
    assert.deepEqual(
      [inside(['.tools', 'godot']).note, inside(['addons', 'gdharness_editor', 'tooling.gd']).note],
      [
        'res://.tools/ is searched because path names it. A search of the whole project steps over it, since its name starts with a dot.',
        'res://addons/gdharness_editor/ is searched because path names it. A search of the whole project steps over it, since gdharness installed it.',
      ],
      'a place inside one, a file among them, is told the same',
    );
    assert.equal(inside(['scripts']).note, undefined, 'and a place the whole search reads is told nothing');
    assert.equal(projectStructure(sandbox).scripts, 2, 'the count should agree with the search');
    assert.deepEqual(
      projectTexts(sandbox)
        .map((file) => file.path)
        .filter((path) => path.endsWith('.gd'))
        .toSorted(),
      ['res://addons/auto_reload/theirs.gd', 'res://scripts/hero.gd'],
      'and so should what a rename reads',
    );
    assert.deepEqual(
      ignoredTexts(sandbox).map((file) => file.path),
      ['res://export/shipped.gd'],
      'an installed addon is not one of the ignored copies a rename mentions either',
    );

    for (const file of [
      'level.tscn',
      'baked.scn',
      'ship.glb',
      'ship.glb.import',
      'scripts/hero.gd.uid',
      'intro.ogv',
      'water.gdshader',
      'tint.gdshaderinc',
      'notes.txt',
    ]) {
      writeFileSync(join(sandbox, file), '');
    }
    assert.deepEqual(
      projectStructure(sandbox),
      { scenes: 2, scripts: 2, assets: 4, other: 1 },
      'binary scenes are scenes, models, video, shaders and their includes are assets, and the sidecars are nothing',
    );
  } finally {
    sweep(sandbox);
  }
}

export function testASearchReadsWhatItSaysItReads(): void {
  const sandbox = mkdtempSync(join(tmpdir(), 'gdharness-search-'));
  const search = (query: string, more: Partial<SearchOptions> = {}): ReturnType<typeof searchProject> =>
    searchProject(sandbox, { query, regex: false, caseSensitive: false, maxResults: 100, ...more });
  try {
    writeFileSync(join(sandbox, 'project.godot'), '[autoload]\n\nGameState="*res://state.gd"\n');
    writeFileSync(join(sandbox, 'Hero.cs'), 'public partial class Hero : Node { } // GameState\n');
    writeFileSync(
      join(sandbox, 'icon.png'),
      Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]), Buffer.from('GameState')]),
    );
    writeFileSync(join(sandbox, 'crlf.gd'), 'func _ready():\r\n\tpass # urgent TODO\r\n');

    const everywhere = search('GameState');
    assert.deepEqual(
      everywhere.results.map((entry) => entry.file),
      ['res://Hero.cs', 'res://project.godot'],
      `every text file is read, and a binary one is not: ${JSON.stringify(everywhere)}`,
    );
    assert.deepEqual(
      search('GameState', { fileTypes: ['cs'] }).results.map((entry) => entry.file),
      ['res://Hero.cs'],
      'fileTypes still narrows it',
    );

    const both = search('(?=.*TODO)(?=.*urgent)', { regex: true });
    assert.deepEqual(
      both.results.map((entry) => entry.file),
      ['res://crlf.gd'],
      `a lookahead that matches the empty string is a match: ${JSON.stringify(both)}`,
    );
    const ending = search('\\):$', { regex: true });
    assert.deepEqual(
      ending.results.map((entry) => entry.file),
      ['res://crlf.gd'],
      `$ meets the end of a CRLF line: ${JSON.stringify(ending)}`,
    );
    assert.throws(
      () => search('(', { regex: true }),
      {
        message:
          /^'\(' is not a regular expression: [a-z][^.]*\. With regex true, a character such as \( \) \[ \] \{ \} \. \* \+ \? \| \^ \$ or \\ stands for itself only after a backslash, as in \\\(\. Leave regex out to search for the text as written\.$/,
      },
      'a query that is not an expression is named as given, with the escape',
    );
    assert.deepEqual(
      search('(', { fileTypes: ['gd'] }).results.map((entry) => entry.file),
      ['res://crlf.gd'],
      'and the same text without regex is searched as written',
    );

    const exactly = search('GameState', { maxResults: 2 });
    assert.equal(exactly.summary.total_matches, 2);
    assert.equal(exactly.summary.truncated, false, 'matches that come to the limit exactly are all of them');
    mkdirSync(join(sandbox, 'zz_vendor'));
    writeFileSync(join(sandbox, 'zz_vendor', '.gdignore'), '');
    const cut = search('GameState', { maxResults: 1 });
    assert.equal(cut.summary.truncated, true, 'and one more than the limit is cut');
    assert.deepEqual(
      cut.results.map((entry) => entry.file),
      ['res://Hero.cs'],
      'a cut search shows the first file by name, whichever order the file system lists them in',
    );
    assert.deepEqual(
      [
        cut.results.flatMap((entry) => entry.matches).length,
        cut.summary.total_matches,
        cut.summary.files_with_matches,
        cut.summary.files_searched,
        cut.not_searched,
      ],
      [1, 2, 2, everywhere.summary.files_searched, ['res://zz_vendor/']],
      JSON.stringify(cut),
    );
    rmSync(join(sandbox, 'zz_vendor'), { recursive: true });

    writeFileSync(join(sandbox, 'shouted.gd'), 'var label := "GAMESTATE ready"\n');
    const spelled = search('GameState', { fileTypes: ['gd'] });
    assert.deepEqual(
      spelled.results.map((entry) => entry.matches.map((one) => [one.line, one.match])),
      [[[1, 'GAMESTATE']]],
      JSON.stringify(spelled),
    );
    assert.deepEqual(
      search('GameState', { fileTypes: ['cs'], caseSensitive: true }).results.map(
        (entry) => entry.matches[0]?.match,
      ),
      ['GameState'],
      'a search heeding case finds the query itself',
    );

    const cells = `tile_map_data = PackedByteArray(${'0, '.repeat(3000)}GameState, ${'1, '.repeat(3000)})`;
    const tail = `${'x'.repeat(5000)} GameState`;
    const atLimit = `${'y'.repeat(SHOWN_OF_A_LINE - 'GameState'.length)}GameState`;
    writeFileSync(join(sandbox, 'cells.tscn'), `${cells}\n\t${tail}\n${atLimit}\n`);
    const long = search('gamestate', { fileTypes: ['tscn'] }).results.flatMap((entry) => entry.matches);
    const around = cells.indexOf('GameState');
    const start = around - Math.floor((SHOWN_OF_A_LINE - 'GameState'.length) / 2);
    assert.deepEqual(
      long,
      [
        {
          line: 1,
          content: cells.slice(start, start + SHOWN_OF_A_LINE),
          match: 'GameState',
          shownFrom: start + 1,
          lineLength: cells.length,
        },
        {
          line: 2,
          content: `\t${tail}`.slice(-SHOWN_OF_A_LINE),
          match: 'GameState',
          shownFrom: tail.length + 2 - SHOWN_OF_A_LINE,
          lineLength: tail.length + 1,
        },
        { line: 3, content: atLimit, match: 'GameState' },
      ],
      'each long line is answered as the part around its match',
    );
    assert.deepEqual(
      search('Game[S]tate', { fileTypes: ['tscn'], regex: true }).results.flatMap((entry) =>
        entry.matches.map((one) => one.shownFrom),
      ),
      [start + 1, tail.length + 2 - SHOWN_OF_A_LINE, undefined],
      'and a regular expression is placed by where it matched',
    );
    rmSync(join(sandbox, 'cells.tscn'));

    mkdirSync(join(sandbox, 'scripts', 'empty'), { recursive: true });
    writeFileSync(join(sandbox, 'scripts', 'state.gd'), 'var GameState := 1\n');
    for (const [within, fileTypes, expected] of [
      [join(sandbox, 'scripts'), undefined, ['res://scripts/state.gd']],
      [join(sandbox, 'Hero.cs'), undefined, ['res://Hero.cs']],
      [join(sandbox, 'Hero.cs'), ['cs'], ['res://Hero.cs']],
    ] as const) {
      const scoped = search('GameState', { within, ...(fileTypes === undefined ? {} : { fileTypes }) });
      assert.deepEqual(
        scoped.results.map((entry) => entry.file),
        expected,
        `a search within ${within} reads only what is there: ${JSON.stringify(scoped)}`,
      );
      assert.equal(scoped.note, undefined, 'and a search that read files carries no note');
    }

    const unmatched = search('GameState', { fileTypes: ['nosuchext'] });
    assert.deepEqual(unmatched.summary.files_searched, 0);
    assert.equal(
      unmatched.note,
      'No file was searched: none there has the extension nosuchext. The extensions there are cs, gd, godot, png.',
      JSON.stringify(unmatched),
    );
    assert.equal(
      search('GameState', { fileTypes: ['nosuchext'], within: join(sandbox, 'scripts') }).note,
      'No file was searched: none there has the extension nosuchext. The extensions there are gd.',
      'the extensions named are the ones where the search looked',
    );
    assert.equal(
      search('GameState', { fileTypes: ['gd'], within: join(sandbox, 'scripts', 'empty') }).note,
      'No file was searched: there is no file there to search.',
    );
    const matched = search('nothing holds this', { fileTypes: ['gd'] });
    assert.equal(matched.summary.total_matches, 0);
    assert.equal(
      matched.note,
      undefined,
      `a type that matched files is no note, found or not: ${JSON.stringify(matched)}`,
    );
    writeFileSync(join(sandbox, 'alpha.txt'), 'cutword\n');
    writeFileSync(join(sandbox, 'Zed.txt'), 'cutword\n');
    assert.deepEqual(
      search('cutword', { maxResults: 1 }).results.map((entry) => entry.file),
      ['res://alpha.txt'],
      'a cut search shows the same file on every file system',
    );
  } finally {
    sweep(sandbox);
  }
}

export function testASearchNamesFilesWhateverWayTheProjectPathIsSpelled(): void {
  const sandbox = mkdtempSync(join(tmpdir(), 'gdharness-spelled-'));
  try {
    const project = join(sandbox, 'my proj');
    mkdirSync(join(project, 'scripts'), { recursive: true });
    mkdirSync(join(project, 'kit'), { recursive: true });
    writeFileSync(join(project, 'scripts', 'hero.gd'), '# findable\n');
    writeFileSync(join(project, 'kit', '.gdignore'), '');
    const options = { query: 'findable', regex: false, caseSensitive: false, maxResults: 100 };
    const forward = project.replaceAll('\\', '/');
    const spellings = [
      project,
      `${project}${sep}`,
      `${forward}/`,
      forward,
      join(project, 'scripts', '..'),
      join(project, 'scripts', '..') + sep,
      project.toLowerCase() === project ? project.toUpperCase() : project.toLowerCase(),
    ];
    for (const spelled of spellings) {
      if (!existsSync(spelled)) {
        continue;
      }
      const found = searchProject(spelled, options);
      assert.deepEqual(
        [found.results.map((entry) => entry.file), found.not_searched],
        [['res://scripts/hero.gd'], ['res://kit/']],
        `a project spelled ${JSON.stringify(spelled)}`,
      );
      const within = searchProject(spelled, { ...options, within: join(project, 'scripts') });
      assert.deepEqual(
        within.results.map((entry) => entry.file),
        ['res://scripts/hero.gd'],
        `a place within a project spelled ${JSON.stringify(spelled)}`,
      );
    }

    assert.throws(
      () => searchProject(project, { ...options, query: '' }),
      /empty query matches every line/u,
      'an empty query is refused rather than matching every line',
    );
    assert.throws(
      () => searchProject(project, { ...options, query: '', regex: true }),
      /empty query matches every line/u,
      'and so is an empty expression',
    );

    for (const name of ['gd', 'shader', 'png', 'tscn']) {
      writeFileSync(join(project, name), '');
    }
    assert.deepEqual(
      projectStructure(project),
      { scenes: 0, scripts: 1, assets: 0, other: 4 },
      'a file named gd, shader, png or tscn counts as other',
    );
    assert.deepEqual(scriptsWithoutUid(project), ['scripts/hero.gd'], 'and wants no uid file');
  } finally {
    sweep(sandbox);
  }
}
