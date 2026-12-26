import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { declaredClasses, eachScript, scriptsInside } from '../../src/class-declarations.js';
import { projectSelfTypedExports, selfTypedExports, selfTypedSentence } from '../../src/engine-leaks.js';
import { staleImports } from '../../src/import-freshness.js';
import { seedExtensionList } from '../../src/library-copies.js';
import { callersOf } from '../../src/profile-callers.js';
import {
  folderFiles,
  ignoredTexts,
  projectFiles,
  projectStructure,
  projectTexts,
  type SearchOptions,
  type SearchResult,
  scriptsWithoutUid,
  searchProject,
  steppedOverIn,
} from '../../src/project-scan.js';
import { ProjectScripts } from '../../src/project-scripts.js';
import {
  type LeftOut,
  leftOutAt,
  type WalkedFile,
  type WalkedFolder,
  type WalkOptions,
  walkProject,
} from '../../src/project-walk.js';
import { scriptsToDiagnose } from '../../src/server/script-diagnostics.js';
import { encodedUidCache, mendUidCache } from '../../src/uid-cache.js';
import { linkTo, tmpDir, writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

interface ReadWalk {
  folders: WalkedFolder[];
  files: (WalkedFile & { path: string })[];
  scripts: string[];
  leftOut: LeftOut[];
}

function tour(start: string, options: WalkOptions = {}): ReadWalk {
  const walk = walkProject(start, options);
  const folders = [...walk.folders];
  const files = folders.flatMap((from) => {
    const prefix = from.folder === '' ? '' : `${from.folder}/`;
    return from.files.map((file) => ({ ...file, path: `${prefix}${file.name}` }));
  });
  const scripts = files.map((file) => file.path).filter((path) => path.endsWith('.gd'));
  const leftOut = walk.leftOut.toSorted((a, b) => a.folder.localeCompare(b.folder));
  return { folders, files, scripts, leftOut };
}

export function testOneWalkStepsOverWhatTheEngineDoes(): void {
  const project = tmpDir();
  const gd = '';
  try {
    const addon = 'addons/gdharness_editor';
    writeTree(project, {
      'project.godot': '',
      'a.gd': gd,
      '.hidden/h.gd': gd,
      '.hidden/.gdignore': '',
      '.godot/g.gd': gd,
    });
    writeTree(project, { 'kit/.gdignore': '', 'kit/k.gd': gd, 'demo/project.godot': '', 'demo/d.gd': gd });
    writeTree(project, { [`${addon}/.gdharness-version`]: '', [`${addon}/e.gd`]: gd });
    const ours = { folder: addon, why: 'gdharness' };
    const nested = { folder: 'demo', why: 'project' };
    const ignored = { folder: 'kit', why: 'gdignore' };
    assert.deepEqual(tour(project).scripts, ['a.gd']);
    assert.deepEqual(tour(project).leftOut, [ours, nested, ignored]);
    assert.deepEqual(tour(project, { withOurs: true }).scripts.toSorted(), ['a.gd', `${addon}/e.gd`]);
    const demo = join(project, 'demo');
    assert.deepEqual(tour(demo).scripts, ['d.gd']);
    const named = (directory: string): string[] => folderFiles(project, directory, ['.gd']);
    assert.deepEqual([named(demo), named(join(project, 'kit')), named(project)], [[], [], ['a.gd']]);
    assert.deepEqual(steppedOverIn(project, demo), [{ folder: '', why: 'project' }]);
    assert.deepEqual(steppedOverIn(project, project), [ours, nested, ignored]);
    assert.deepEqual(leftOutAt(project, 'demo/sub/x.gd'), nested);
    assert.deepEqual(leftOutAt(project, 'kit/k.gd'), ignored);
    assert.deepEqual([leftOutAt(project, ''), leftOutAt(project, '.hidden/h.gd')], [null, null]);

    writeTree(project, { 'fake/f.gd': gd, 'fake/project.godot/x': '' });
    writeTree(project, { 'odd/o.gd': gd, 'odd/.gdignore/x': '' });
    const marked = tour(project);
    assert.deepEqual(
      marked.scripts.filter((name) => /^(fake|odd)/.test(name)),
      ['fake/f.gd', 'odd/o.gd'],
    );
    assert.deepEqual([marked.leftOut, leftOutAt(project, 'odd/o.gd')], [[ours, nested, ignored], null]);

    writeTree(project, { 'node_modules/pkg/m.gd': gd, 'godot/x.gd': gd, 'deep/godot/y.gd': gd });
    assert.ok(projectFiles(project, ['.gd']).includes('node_modules/pkg/m.gd'));
    assert.ok(tour(project).scripts.includes('godot/x.gd'));
    const hidden = '[application]\n\nconfig/use_hidden_project_data_directory=false\n';
    writeTree(project, { 'project.godot': hidden });
    const visible = tour(project);
    assert.deepEqual(
      [visible.scripts.includes('godot/x.gd'), visible.leftOut.some((left) => left.folder === 'godot')],
      [false, false],
    );
    assert.ok(visible.scripts.includes('deep/godot/y.gd'), JSON.stringify(visible.scripts));

    writeTree(project, { 'folders/Zeta/z.gd': gd, 'folders/alpha/a.gd': gd, 'folders/b.gd': gd });
    const forward = tour(project);
    const backward = tour(project, { reversed: true });
    const under = (read: ReadWalk): string[] =>
      read.folders.map((folder) => folder.folder).filter((folder) => folder.startsWith('folders'));
    assert.deepEqual(under(forward), ['folders/alpha', 'folders/Zeta', 'folders']);
    assert.deepEqual(under(backward), ['folders', 'folders/Zeta', 'folders/alpha']);
    assert.deepEqual(
      backward.files.map((file) => file.path),
      forward.files.map((file) => file.path).toReversed(),
    );
  } finally {
    sweep(project);
  }
}

export function testASearchCutAtItsLimitFollowsTheScanOrder(): void {
  inNested({ 'a.gd': '#x', 'z/y.gd': '#x' }, (project) => {
    const found = searchProject(project, { query: 'x', regex: false, caseSensitive: false, maxResults: 1 });
    const { total_matches: total, truncated } = found.summary;
    assert.deepEqual(
      [found.results.map((entry) => entry.file), total, truncated],
      [['res://z/y.gd'], 2, true],
    );
  });
}

export async function testAWalkFollowsLinksAndMarksTheOnesThatLeave(): Promise<void> {
  const base = tmpDir();
  const project = join(base, 'project');
  const outside = join(base, 'outside');
  const p = (...steps: string[]): string => join(project, ...steps);
  const gd = '# needle\n';
  try {
    const exporting = (name: string): string =>
      `class_name ${name}\n@export var next: Array[${name}] = []\n\n\nfunc f() -> void:\n\thelper()\n`;
    writeTree(project, {
      'project.godot': '',
      'real/r.gd': `${gd}${exporting('R')}`,
      'real/m.png': 'M',
      'sub/keep.txt': '',
    });
    writeTree(outside, { 'o.gd': `# outsider\n${exporting('O')}`, 'n.png': 'N' });
    linkTo(p('real'), p('link'));
    const walked = tour(project);
    const at = (read: ReadWalk, path: string): ReadWalk['files'][number] | undefined =>
      read.files.find((file) => file.path === path);
    const via = at(walked, 'link/r.gd');
    const direct = at(walked, 'real/r.gd');
    assert.deepEqual(
      [via?.twin, direct?.twin, via?.real === direct?.real, walked.leftOut],
      [true, false, true, []],
    );
    assert.deepEqual([projectStructure(project).scripts, scriptsWithoutUid(project)], [1, ['real/r.gd']]);
    const search = (query: string, more: Partial<SearchOptions> = {}): SearchResult =>
      searchProject(project, { query, regex: false, caseSensitive: false, maxResults: 100, ...more });
    const files = (found: SearchResult): string[] => found.results.map((entry) => entry.file);
    assert.deepEqual(
      [search('needle').summary.total_matches, files(search('needle'))],
      [1, ['res://real/r.gd']],
    );
    assert.deepEqual(scriptsToDiagnose(project, 'res://'), { ok: true, value: ['res://real/r.gd'] });
    assert.deepEqual(scriptsToDiagnose(project, 'res://link'), { ok: true, value: ['res://link/r.gd'] });
    assert.deepEqual(files(search('needle', { within: p('link') })), ['res://link/r.gd']);

    writeTree(project, { 'kit/.gdignore': '', 'kit/sub/s.gd': gd });
    linkTo(p('kit', 'sub'), p('via1'));
    linkTo(p('kit', 'sub'), p('via2'));
    const twice = tour(project);
    assert.deepEqual([at(twice, 'via1/s.gd')?.twin, at(twice, 'via2/s.gd')?.twin], [false, true]);

    if (existsSync(p('REAL')) && linkTo(p('REAL'), p('Upper'))) {
      const cased = tour(project);
      assert.equal(at(cased, 'Upper/r.gd')?.real, at(cased, 'real/r.gd')?.real);
    }

    linkTo(outside, p('shared'));
    const fileLinked = linkTo(join(outside, 'o.gd'), p('linked.gd'), 'file');
    assert.ok(tour(project).scripts.includes('shared/o.gd'));
    const held = tour(project, { inside: project });
    assert.deepEqual(
      [held.scripts.includes('shared/o.gd'), held.scripts.includes('linked.gd')],
      [false, false],
    );
    const out = held.leftOut.filter((left) => left.why === 'outside').map((left) => left.folder);
    assert.deepEqual(out, fileLinked ? ['linked.gd', 'shared'] : ['shared']);
    const imports = (await staleImports(project)).map((one) => one.path);
    assert.deepEqual(
      imports.filter((path) => path.endsWith('.png')),
      ['res://real/m.png', 'res://shared/n.png'],
      'the import check names a file behind a link out and a file behind a link in once',
    );

    const scanned: string[] = [];
    eachScript(project, (script) => scanned.push(script));
    const inside = scriptsInside(project);
    const sought = (scripts: readonly string[]): string[] =>
      scripts
        .filter((script) => /\/(r|o)\.gd$/.test(script) && !script.startsWith('res://Upper/'))
        .toSorted();
    assert.deepEqual(
      sought(scanned),
      ['res://link/r.gd', 'res://real/r.gd', 'res://shared/o.gd'],
      'the engine scans every path',
    );
    assert.deepEqual(
      sought(inside.map(([script]) => script)),
      ['res://real/r.gd'],
      'a reader of the project takes the file once and none behind a link out',
    );
    const calling = callersOf(
      {
        startedAt: 0,
        lastFrameAt: 1,
        frames: 1,
        complete: true,
        unreadable: 0,
        engineCalls: true,
        functions: {},
      },
      'helper',
      inside,
    );
    assert.deepEqual(
      calling.sites.map((site) => site.script),
      ['res://real/r.gd'],
      'one place, in a file of the project',
    );
    const loaded = new ProjectScripts(project).sources;
    const exported = projectSelfTypedExports(project);
    assert.deepEqual(exported, selfTypedExports(loaded));
    assert.deepEqual(
      sought(exported.filter((one) => one.property === 'next').map((one) => one.script)),
      ['res://link/r.gd', 'res://real/r.gd', 'res://shared/o.gd'],
      'the note on what the engine held names every path it loaded',
    );
    assert.equal(selfTypedSentence(exported), selfTypedSentence(selfTypedExports(loaded)));
    const outsider = search('outsider');
    assert.deepEqual([outsider.results, outsider.not_searched?.includes('res://shared/')], [[], true]);
    assert.deepEqual(folderFiles(project, p('shared'), ['.gd']), []);
    assert.deepEqual(steppedOverIn(project, p('shared')), [{ folder: '', why: 'outside' }]);
    assert.deepEqual(tour(outside, { inside: project }).leftOut, [{ folder: '', why: 'outside' }]);

    linkTo(p('real'), p('sub', 'l'));
    assert.deepEqual(folderFiles(project, p('sub'), ['.gd']), ['l/r.gd']);

    mkdirSync(p('tmp'));
    linkTo(project, p('loop'));
    linkTo(project, p('real', 'up'));
    linkTo(p('tmp'), p('gone'));
    rmSync(p('tmp'), { recursive: true });
    const ended = tour(project, { inside: project }).leftOut.filter((left) => left.why === 'link');
    const folders = ['gone', 'link/up', 'loop', 'real/up'];
    assert.deepEqual(
      ended.filter((left) => folders.includes(left.folder)),
      folders.map((folder) => ({ folder, why: 'link' })),
    );
    const skipped = search('needle').not_searched ?? [];
    assert.deepEqual(
      folders.map((f) => skipped.includes(`res://${f}/`)),
      [true, true, true, true],
    );
  } finally {
    sweep(base);
  }
}

function inNested(files: Record<string, string>, body: (project: string) => void): void {
  const project = tmpDir();
  try {
    writeTree(project, { 'project.godot': '', 'game_copy/project.godot': '', ...files });
    body(project);
  } finally {
    sweep(project);
  }
}

export function testAFolderHoldingAProjectIsNotCounted(): void {
  const files = {
    'scenes/main.tscn': '',
    'scripts/hero.gd': '',
    'game_copy/level.tscn': '',
    'game_copy/a.png': '',
  };
  inNested(files, (project) => {
    assert.deepEqual(projectStructure(project), { scenes: 1, scripts: 1, assets: 0, other: 1 });
  });
}

export function testTheFileWalksStepOverAFolderHoldingAProject(): void {
  const files = {
    'scripts/hero.gd': '',
    'scripts/deep/project.godot': '',
    'scripts/deep/h.gd': '',
    'game_copy/o.gd': '',
  };
  inNested(files, (project) => {
    const scripts = join(project, 'scripts');
    const copy = join(project, 'game_copy');
    assert.deepEqual(projectFiles(project, ['.gd']), ['scripts/hero.gd']);
    assert.deepEqual(folderFiles(project, scripts, ['.gd']), ['hero.gd']);
    assert.deepEqual(folderFiles(project, project, ['.gd']), ['scripts/hero.gd']);
    assert.deepEqual(folderFiles(project, copy, ['.gd']), []);
    const nested = ['game_copy', 'scripts/deep'].map((folder) => ({ folder, why: 'project' }));
    assert.deepEqual(steppedOverIn(project, project), nested);
    assert.deepEqual(steppedOverIn(project, scripts), [{ folder: 'deep', why: 'project' }]);
    assert.deepEqual(steppedOverIn(project, copy), [{ folder: '', why: 'project' }]);
  });
  inNested({ 'addons/game_copy/project.godot': '' }, (project) => {
    const refused = scriptsToDiagnose(project, 'addons');
    assert.ok(
      !refused.ok &&
        refused.reason.includes('addons/game_copy holds a project.godot of its own') &&
        !refused.reason.includes('game_copy/game_copy'),
      JSON.stringify(refused),
    );
  });
}

export function testScriptsWithoutAUidStepOverAFolderHoldingAProject(): void {
  inNested({ 'scripts/hero.gd': '', 'game_copy/other.gd': '' }, (project) => {
    assert.deepEqual(scriptsWithoutUid(project), ['scripts/hero.gd']);
  });
}

export function testASearchStepsOverAFolderHoldingAProject(): void {
  inNested({ 'scripts/hero.gd': '#find', 'game_copy/other.gd': '#find' }, (project) => {
    const options = { query: 'find', regex: false, caseSensitive: false, maxResults: 100 };
    const found = searchProject(project, options);
    const named = searchProject(project, { ...options, within: join(project, 'game_copy') });
    assert.deepEqual(
      [found.results.map((entry) => entry.file), found.not_searched, found.summary.files_searched],
      [['res://scripts/hero.gd'], ['res://game_copy/'], 2],
    );
    assert.deepEqual(
      named.results.map((entry) => entry.file),
      ['res://game_copy/other.gd'],
    );
    assert.ok(named.note?.startsWith('res://game_copy/ is searched because path names it.'));
    assert.ok(named.note?.endsWith('it holds a project.godot of its own, which makes it another project.'));
  });
}

export function testTheClassCacheStepsOverAFolderHoldingAProject(): void {
  inNested(
    {
      'scripts/hero.gd': 'class_name Hero\nextends Node\n',
      'game_copy/stowaway.gd': 'class_name Stowaway\nextends Node\n',
    },
    (project) => {
      assert.deepEqual([...declaredClasses(project).keys()], ['Hero']);
    },
  );
}

export function testTheUidCacheStepsOverAFolderHoldingAProject(): void {
  inNested(
    {
      'gdharness/loader.gd': 'extends Node\n',
      'gdharness/loader.gd.uid': 'uid://bil88s3xjahd0\n',
      'game_copy/copy.gd': 'extends Node\n',
      'game_copy/copy.gd.uid': 'uid://i\n',
    },
    (project) => {
      mkdirSync(join(project, '.godot'));
      writeFileSync(
        join(project, '.godot', 'uid_cache.bin'),
        encodedUidCache([
          [2972703169784048779n, 'res://boot/loader.gd'],
          [8n, 'res://copy.gd'],
        ]),
      );
      assert.deepEqual(mendUidCache(project), {
        moved: [[2972703169784048779n, 'res://boot/loader.gd', 'res://gdharness/loader.gd']],
        dropped: [[8n, 'res://copy.gd']],
        added: [],
      });
    },
  );
}

export async function testTheImportCheckStepsOverAFolderHoldingAProject(): Promise<void> {
  const project = tmpDir();
  try {
    writeTree(project, {
      'project.godot': '',
      'game_copy/project.godot': '',
      'raw.png': 'R',
      'game_copy/raw.png': 'R',
    });
    assert.deepEqual(await staleImports(project), [
      { path: 'res://raw.png', reason: 'it has not been imported' },
    ]);
  } finally {
    sweep(project);
  }
}

export function testTheExtensionListStepsOverAFolderHoldingAProject(): void {
  inNested(
    { 'native/b.gdextension': '[configuration]\n', 'game_copy/c.gdextension': '[configuration]\n' },
    (project) => {
      assert.deepEqual(seedExtensionList(project), ['res://native/b.gdextension']);
    },
  );
}

export function testTheTextsStepOverAFolderHoldingAProject(): void {
  inNested({ 'scripts/hero.gd': '', 'game_copy/copy.gd': '' }, (project) => {
    const gd = (path: string): boolean => path.endsWith('.gd');
    assert.deepEqual(
      projectTexts(project)
        .map((file) => file.path)
        .filter(gd),
      ['res://scripts/hero.gd'],
    );
    assert.deepEqual(
      ignoredTexts(project)
        .filter((file) => gd(file.path))
        .map((file) => [file.path, file.why, file.folder]),
      [['res://game_copy/copy.gd', 'project', 'res://game_copy/']],
    );
  });
}
