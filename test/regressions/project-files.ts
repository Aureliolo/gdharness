import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { declaredClasses, eachScript, scriptsInside } from '../../src/class-cache.js';
import { resPathOf } from '../../src/engine-launch.js';
import { projectSelfTypedExports, selfTypedExports, selfTypedSentence } from '../../src/engine-leaks.js';
import { EngineUsageError } from '../../src/errors.js';
import type { LogEntry } from '../../src/game-log.js';
import { notImportedNote } from '../../src/headless.js';
import { staleImports } from '../../src/import-freshness.js';
import { seedExtensionList } from '../../src/library-copies.js';
import {
  commandProjectRefusal,
  isGodotProject,
  isWithinRoot,
  notAGodotProject,
  relativeWithin,
  resolveWithinProject,
  sameEntry,
  sameIdentity,
} from '../../src/paths.js';
import type { SearchOptions, SearchResult } from '../../src/project-scan.js';
import {
  folderFiles,
  ignoredTexts,
  projectFiles,
  projectStructure,
  projectTexts,
  SHOWN_OF_A_LINE,
  scriptsWithoutUid,
  searchProject,
  steppedOverIn,
  VERSION_MARKER,
} from '../../src/project-scan.js';
import type { LeftOut, WalkedFile, WalkedFolder, WalkOptions } from '../../src/project-walk.js';
import { leftOutAt, walkProject } from '../../src/project-walk.js';
import { resourcePathOf } from '../../src/rename-symbol.js';
import { parseProjectGodot, settingKeys } from '../../src/resources.js';
import { callersOf } from '../../src/script-profile.js';
import { scriptsToDiagnose } from '../../src/server/script-diagnostics.js';
import type { ProjectReport } from '../../src/setup.js';
import {
  ADDONS,
  autoloadIsOurs,
  inspectProject,
  RUNTIME_AUTOLOAD,
  RUNTIME_SCRIPT,
  shippedLoader,
} from '../../src/setup.js';
import type { SpawnSyncReturns } from '../../src/spawn.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { ProjectScripts } from '../../src/suite-plan.js';
import { encodedUidCache, mendUidCache } from '../../src/uid-cache.js';
import { withHome } from '../support/cli-home.js';
import { asArray, get, text } from '../support/json.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { linkTo, writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { tmpDir } from '../support/regression/temp-folders.js';
import { sweep } from '../support/sweep.js';

/**
 * Section names and keys come out of project.godot, which is a file the project supplies. On
 * an ordinary object `result['constructor']` is the Object function and `result['__proto__']`
 * is Object.prototype, so a parser that indexes its result with those names writes the file's
 * keys onto one of them: every object in the process gains a property, and the section the
 * caller asked for is a function that JSON.stringify drops on the floor.
 */
export function testProjectGodotResistsPrototypeKeys(): void {
  const parsed = parseProjectGodot(
    [
      '[application]',
      'config/name="Pollution"',
      '',
      '[constructor]',
      'polluted="yes"',
      '',
      '[__proto__]',
      'polluted="yes"',
      '',
      '[misc]',
      '__proto__="data"',
      'kept="value"',
    ].join('\n'),
  );

  assert.equal(
    get(Object.prototype, 'polluted'),
    undefined,
    'a [__proto__] section must not put a property on every object in the process',
  );
  assert.equal(
    Reflect.get(Object, 'polluted'),
    undefined,
    'a [constructor] section must not write onto the Object constructor',
  );

  assert.equal(
    Object.getPrototypeOf(parsed),
    null,
    'the parsed project must carry no prototype for a section name to reach through',
  );
  assert.equal(
    Object.getPrototypeOf(parsed['misc']),
    null,
    'each section must carry no prototype for a key name to reach through',
  );

  assert.equal(typeof parsed.constructor, 'object', 'a [constructor] section must parse to data');
  assert.equal(
    get(parsed, 'constructor', 'polluted'),
    'yes',
    'a [constructor] section must keep its own keys',
  );
  // Through the descriptor rather than the accessor: reading it as a property would answer
  // with whatever prototype is behind the object when the section is not there as data.
  const protoSection: unknown = Object.getOwnPropertyDescriptor(parsed, '__proto__')?.value;
  assert.equal(get(protoSection, 'polluted'), 'yes', 'a [__proto__] section must keep its own keys');
  assert.equal(
    Object.getOwnPropertyDescriptor(parsed['misc'], '__proto__')?.value,
    'data',
    'a __proto__ key must land on the section as data',
  );
  assert.equal(get(parsed, 'misc', 'kept'), 'value', 'a key after a __proto__ key must survive');
  assert.equal(
    get(parsed, 'application', 'config/name'),
    'Pollution',
    'ordinary sections must be unaffected',
  );

  // What the resource handler returns. JSON.stringify drops a function value outright, so a
  // section parsed onto the Object constructor leaves the client a project with a hole in it.
  const serialised: unknown = JSON.parse(JSON.stringify(parsed));
  assert.equal(
    get(serialised, 'constructor', 'polluted'),
    'yes',
    'a [constructor] section must survive the JSON the resource handler hands back',
  );
}

/**
 * An argument meant for another op is refused too.
 *
 * The third way past the same door. The tool takes the word, so the tool-level check waves it
 * through, and then the op reads nothing of the sort and answers as though it had: `limit` on a
 * screen read was named in the schema, sent by every caller who wanted the top of a panel, and
 * thrown away, so two hundred lines came back with truncated saying false.
 */
/** A folder named project.godot is no project, and every entry point refuses it as one. */
export async function testAFolderNamedProjectGodotIsNoProject(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-folder-project-'));
  try {
    const folder = join(root, 'folder');
    const empty = join(root, 'empty');
    const real = join(root, 'real');
    mkdirSync(join(folder, 'project.godot'), { recursive: true });
    mkdirSync(empty);
    mkdirSync(real);
    writeFileSync(join(real, 'project.godot'), 'config_version=5\n');
    const folderWhy = 'holds a folder named project.godot where the project file belongs';
    assert.deepEqual(
      [notAGodotProject(folder), notAGodotProject(empty), notAGodotProject(real)],
      [folderWhy, 'holds no project.godot', null],
    );
    assert.deepEqual([isGodotProject(folder), isGodotProject(real)], [false, true]);
    const refusal = `Not a Godot project: ${folder} ${folderWhy}. Run from the project directory, or name it on the command line.`;
    assert.equal(commandProjectRefusal(folder), refusal);
    assert.equal(commandProjectRefusal(real), null);

    await withStdioServer(async (call) => {
      const said = await call('project_info', { projectPath: folder });
      assert.ok(said.startsWith(`Not a Godot project: ${folder} ${folderWhy}.`), said);
      const known = await call('project_info', { projectPath: real });
      assert.doesNotMatch(known, /Not a Godot project/, known);
    });

    const ran = spawnSyncHidden(process.execPath, [join(process.cwd(), 'build', 'cli.js'), 'test'], {
      cwd: folder,
      encoding: 'utf8',
    });
    assert.equal(ran.status, 2, `${ran.stdout}${ran.stderr}`);
    assert.ok(`${ran.stdout}${ran.stderr}`.includes(refusal), `${ran.stdout}${ran.stderr}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function testProjectGodotMultilineValues(): void {
  const parsed = parseProjectGodot(
    [
      '[input]',
      '',
      'move_left={',
      '"deadzone": 0.2,',
      '"events": [Object(InputEventKey,"physical_keycode":65)]',
      '}',
      '',
      '[rendering]',
      '',
      'renderer/rendering_method="gl_compatibility"',
      '',
      '[misc]',
      '',
      'brace_in_string="{"',
      'after_brace_in_string="kept"',
      'inline_dict={"x": [1, 2], "y": {"z": 3}}',
      'after_inline_dict=7',
    ].join('\n'),
  );

  assert.equal(
    get(parsed, 'input', 'move_left'),
    '{\n"deadzone": 0.2,\n"events": [Object(InputEventKey,"physical_keycode":65)]\n}',
    'multi-line dictionary values should be joined rather than truncated to their first line',
  );
  assert.equal(
    get(parsed, 'rendering', 'renderer/rendering_method'),
    'gl_compatibility',
    'a section following a multi-line value should still be parsed',
  );
  assert.equal(
    get(parsed, 'misc', 'brace_in_string'),
    '{',
    'a brace inside a quoted string should not start a continuation',
  );
  assert.equal(
    get(parsed, 'misc', 'after_brace_in_string'),
    'kept',
    'a key after a quoted brace should survive',
  );
  assert.equal(
    get(parsed, 'misc', 'inline_dict'),
    '{"x": [1, 2], "y": {"z": 3}}',
    'a balanced single-line dictionary should be left alone',
  );
  assert.equal(
    get(parsed, 'misc', 'after_inline_dict'),
    7,
    'a key after an inline dictionary should survive',
  );

  const unterminated = parseProjectGodot('[s]\nbroken={\n"k": 1\n');
  assert.equal(typeof get(unterminated, 's', 'broken'), 'string', 'an unterminated value should not hang');
}

/** A quoted value reads as Godot's VariantParser reads it, so a name saved with quotes keeps them. */
export function testProjectGodotStringEscapes(): void {
  const escaped = parseProjectGodot(
    [
      '[application]',
      String.raw`config/name="Probe \"Q\""`,
      String.raw`a="C:\\games\\x"`,
      String.raw`b="tab\there\nline\r\b\f"`,
      String.raw`c="\u00e9 \U01F600 \ud83d\ude00 \q"`,
      String.raw`d="\u00zz \U110000"`,
      String.raw`e='kept \"'`,
    ].join('\n'),
  )['application'];
  assert.deepEqual(
    { ...escaped },
    {
      'config/name': 'Probe "Q"',
      a: String.raw`C:\games\x`,
      b: 'tab\there\nline\r\b\f',
      c: 'é 😀 😀 q',
      d: String.raw`\u00zz \U110000`,
      e: String.raw`kept \"`,
    },
  );
}

/** Indentation inside a multi-line string is content, so a later line comes back as it was written. */
export function testProjectGodotKeepsIndentInsideMultilineStrings(): void {
  const parsed = parseProjectGodot(
    '[application]\nconfig/description="first\n    indented\n\n  [not a section]\nkey=1"\nrun/x=2\n',
  );
  assert.equal(
    get(parsed, 'application', 'config/description'),
    'first\n    indented\n\n  [not a section]\nkey=1',
    'each later line keeps its leading whitespace',
  );
  assert.equal(get(parsed, 'application', 'run/x'), 2, 'the key after the string is still read');
  assert.equal(parsed['  [not a section]'], undefined, 'and a bracketed line in the string opens no section');

  const trailing = parseProjectGodot('[a]\nk="one  \n  two  "  \nd={\n  "x": 1,\n  "y": "p  q",  \n}\n');
  assert.equal(get(trailing, 'a', 'k'), 'one  \n  two  ', 'a space ending a line inside a string is kept');
  assert.equal(
    get(trailing, 'a', 'd'),
    '{\n"x": 1,\n"y": "p  q",\n}',
    'but the indentation of a dictionary entry, which is not in a string, is not',
  );

  const crlf = parseProjectGodot('[a]\r\nk="one\r\n\ttwo"\r\nafter=3\r\n');
  assert.equal(get(crlf, 'a', 'k'), 'one\n\ttwo', 'a CRLF file reads the same, tab kept');
  assert.equal(get(crlf, 'a', 'after'), 3);
}

/** A key Godot quoted reads without its quotes, and a quoted `=` does not end it. */
export function testProjectGodotReadsQuotedKeys(): void {
  const parsed = parseProjectGodot(
    [
      '[input]',
      '"move left"={',
      '"deadzone": 0.5',
      '}',
      '"a=b"={',
      '"deadzone": 0.25',
      '}',
      'jump=1',
      String.raw`"say \"hi\""=2`,
      '"Größe" = 3',
      'plain="x=y"',
    ].join('\n'),
  )['input'];
  assert.deepEqual(
    { ...parsed },
    {
      'move left': '{\n"deadzone": 0.5\n}',
      'a=b': '{\n"deadzone": 0.25\n}',
      jump: 1,
      'say "hi"': 2,
      Größe: 3,
      plain: 'x=y',
    },
  );
  assert.deepEqual(
    [...settingKeys('[input]\n"move left"=1\n').keys()],
    ['input/move left'],
    'the name a caller sets again has no quotes',
  );
}

/** The keys above the first header are their own section, apart from one a file calls `[root]`. */
export function testProjectGodotKeepsTopLevelKeysApartFromARootSection(): void {
  const file = 'config_version=5\n\n[root]\nconfig_version=9\nx=1\n\n[a]\nx=2\n';
  assert.deepEqual(
    Object.fromEntries(Object.entries(parseProjectGodot(file)).map(([name, keys]) => [name, { ...keys }])),
    { '': { config_version: 5 }, root: { config_version: 9, x: 1 }, a: { x: 2 } },
  );
  assert.deepEqual(
    [...settingKeys(file)],
    [
      ['config_version', 5],
      ['root/config_version', 9],
      ['root/x', 1],
      ['a/x', 2],
    ],
    'a top-level key is named alone, as Godot names it',
  );
}

/** A float Godot wrote with an exponent is a number, and one past a double stays text. */
export function testProjectGodotReadsExponentFloats(): void {
  const physics = parseProjectGodot(
    '[physics]\na=1e-05\nb=1.5e+10\nc=1.0\nd=inf\ne=-0.5\nf=2E3\ng=-4.5E-2\nh=1e999\ni=1e\n',
  )['physics'];
  assert.deepEqual(
    { ...physics },
    { a: 0.00001, b: 15_000_000_000, c: 1, d: 'inf', e: -0.5, f: 2000, g: -0.045, h: '1e999', i: '1e' },
  );
}

/** File ids past 2^53 that a plain number cannot tell apart are still told apart. */
export function testTwoFilesWhoseIdsCollideAsPlainNumbersAreNotOne(): void {
  const near = 2n ** 53n;
  assert.equal(Number(near), Number(near + 1n), 'the two ids are one plain number');
  assert.equal(sameIdentity({ ino: near, dev: 1n }, { ino: near + 1n, dev: 1n }), false);
  assert.equal(sameIdentity({ ino: near, dev: 1n }, { ino: near, dev: 1n }), true);
  assert.equal(sameIdentity({ ino: near, dev: 1n }, { ino: near, dev: 2n }), false);
  const holder = mkdtempSync(join(tmpdir(), 'gdharness-same-entry-'));
  try {
    const first = join(holder, 'a.txt');
    writeFileSync(first, 'a');
    writeFileSync(join(holder, 'b.txt'), 'b');
    assert.equal(sameEntry(first, join(holder, '.', 'a.txt')), true, 'one file by two spellings');
    assert.equal(sameEntry(first, join(holder, 'b.txt')), false, 'two files');
    assert.equal(sameEntry(first, join(holder, 'missing.txt')), false, 'a file that is not there');
  } finally {
    rmSync(holder, { recursive: true, force: true });
  }
}

/**
 * A path read as a location inside the project has to land inside it.
 *
 * The guard this replaces was `path.includes('..')`, which is neither necessary nor sufficient:
 * it refused ordinary names such as `archive..old.gd`, and it had nothing to say about the
 * spellings that carry no dots at all. Those are platform-shaped, so the hostile set is too: a
 * drive letter and a UNC share are absolute on Windows and ordinary filenames on Linux.
 */
export function testProjectPathsAreContained(): void {
  const onWindows = process.platform === 'win32';
  const root = onWindows ? 'C:\\game' : '/srv/game';

  assertHostilePathsAreRefused(root, onWindows);
  assertAUidIsRefusedForTheEngineToJudge(root);
  assertAnAbsolutePathIsOfferedTheEndOfItsOwn(root, onWindows);
  assertPathsBesideTheProjectAreRefused();
  assertOrdinaryPathsAreContained(root, onWindows);
  assertASiblingSharingTheProjectNameIsOutside(root, onWindows);
}

/** Every hostile spelling of a path, for each platform, is refused with a reason. */
function assertHostilePathsAreRefused(root: string, onWindows: boolean): void {
  const refused = [
    '../../../../etc/passwd',
    'scenes/../../outside.tscn',
    'res://../../outside.gd',
    'user://savegame.dat',
    '',
    '.',
    // Refused on both platforms, not on whichever one node:path happens to call absolute. A
    // leading `/` is absolute to node:path on POSIX and a leading `\` is on Windows, so a rule
    // leaning on isAbsolute alone would judge the same argument by which machine read it.
    '/etc/shadow/../passwd',
    '/../etc/passwd',
    '/etc/passwd',
    '\\Windows\\win.ini',
    'res:///etc/passwd',
    ...(onWindows
      ? ['C:\\Windows\\win.ini', 'C:/Windows/win.ini', 'D:\\other\\payload.gd', '\\\\server\\share\\x.gd']
      : []),
    // An absolute path is taken only inside the project: not the project itself, not a sibling
    // whose name begins with the project's, and not one that climbs out of it.
    root,
    `${root}-old${onWindows ? '\\' : '/'}player.gd`,
    `${root}${onWindows ? '\\' : '/'}..${onWindows ? '\\' : '/'}outside.gd`,
  ];

  for (const candidate of refused) {
    const answer = resolveWithinProject(root, candidate);
    assert.ok(!answer.ok, `${JSON.stringify(candidate)} should not resolve inside ${root}`);
    assert.match(
      answer.reason,
      /empty|null byte|scheme|absolute|outside the project|project directory itself/,
      `${JSON.stringify(candidate)} should be refused with a reason that says why`,
    );
  }
}

/** A UID is refused for the engine to judge, and not as a place outside the project. */
function assertAUidIsRefusedForTheEngineToJudge(root: string): void {
  // A UID names a file in this project, so it is not refused as somewhere else: it is refused because
  // where it is on disk is the engine's to say, and the remedy is the path.
  for (const uid of ['uid://bsrmp7ti1112c', 'res://uid://bsrmp7ti1112c']) {
    const answer = resolveWithinProject(root, uid);
    assert.ok(!answer.ok, `${uid} should not be contained without the engine`);
    assert.match(
      answer.reason,
      /is a UID, and a file is judged here by where it is on disk.*Give the file's res:\/\/ path/,
    );
    assert.doesNotMatch(answer.reason, /somewhere other than this project/);
  }
}

/** An absolute path outside the project is refused with an example made from the end of the path given. */
function assertAnAbsolutePathIsOfferedTheEndOfItsOwn(root: string, onWindows: boolean): void {
  // The example offered is the end of the path given, so an export's .exe is not offered a scene.
  for (const [candidate, example] of [
    ['/home/me/builds/game.exe', 'builds/game.exe'],
    ['\\Windows\\none.ini', 'Windows/none.ini'],
    ['/game.pck', 'game.pck'],
    ['/', 'scenes/main.tscn'],
    // Beside the project, its folder holds the project and is no folder inside it.
    ...(onWindows ? [] : [['/srv/escape.png', 'escape.png']]),
    ['/srv/other/x.png', 'other/x.png'],
    ...(onWindows ? [['C:\\Users\\me\\out\\game.exe', 'out/game.exe']] : []),
  ]) {
    const answer = resolveWithinProject(root, String(candidate));
    assert.ok(!answer.ok, `${candidate} should not be contained`);
    assert.equal(
      answer.reason,
      `Path '${candidate}' is absolute and outside the project. Give a path inside it, such as '${example}'.`,
    );
  }
}

/** A path beside the project, or to a file that is there, is refused with the reason that fits it. */
function assertPathsBesideTheProjectAreRefused(): void {
  // Beside the project, with its folder given through a link: a macOS temporary directory is given
  // under /var and holds a project whose real path is under /private/var.
  const holding = realpathSync(mkdtempSync(join(tmpdir(), 'gdharness-beside-')));
  try {
    const real = join(holding, 'real');
    mkdirSync(join(real, 'game'), { recursive: true });
    symlinkSync(real, join(holding, 'link'), 'junction');
    const given = join(holding, 'link', 'escape.png');
    const beside = resolveWithinProject(join(real, 'game'), given);
    assert.equal(
      beside.ok ? 'contained' : beside.reason,
      `Path '${given}' is absolute and outside the project. Give a path inside it, such as 'escape.png'.`,
    );
    // A file that is there, such as a game's save, is offered no project path made of its name,
    // beside the project or anywhere else.
    const saves = join(holding, 'app_userdata', 'Game');
    mkdirSync(saves, { recursive: true });
    for (const there of [join(saves, 'save.json'), join(real, 'notes.txt')]) {
      writeFileSync(there, '{}');
      const read = resolveWithinProject(join(real, 'game'), there);
      assert.equal(
        read.ok ? 'contained' : read.reason,
        `Path '${there}' names a file outside the project, and only paths inside it are taken here. Read that file with a file reader of your own, or give a path inside the project.`,
      );
    }
  } finally {
    sweep(holding);
  }
}

/** The other half of the refusals: ordinary paths resolve to a project-relative path and an absolute one. */
function assertOrdinaryPathsAreContained(root: string, onWindows: boolean): void {
  // The other half, or the fixture above passes against a function that refuses everything.
  const accepted: [string, string][] = [
    ['scenes/main.tscn', 'scenes/main.tscn'],
    ['res://scenes/main.tscn', 'scenes/main.tscn'],
    ['scenes/./main.tscn', 'scenes/main.tscn'],
    ['scenes/sub/../main.tscn', 'scenes/main.tscn'],
    ['archive..old.gd', 'archive..old.gd'],
    ['..config/player.gd', '..config/player.gd'],
    ...(onWindows ? [['scenes\\main.tscn', 'scenes/main.tscn'] as [string, string]] : []),
    // The file's absolute path, which a caller holding the project's path writes, in both
    // separators where the platform has two.
    [`${root}${onWindows ? '\\' : '/'}scenes${onWindows ? '\\' : '/'}main.tscn`, 'scenes/main.tscn'],
    ...(onWindows ? [['C:/game/scenes/main.tscn', 'scenes/main.tscn'] as [string, string]] : []),
  ];

  for (const [candidate, expected] of accepted) {
    const answer = resolveWithinProject(root, candidate);
    assert.ok(answer.ok, `${JSON.stringify(candidate)} names a file inside the project`);
    assert.equal(
      answer.relativePath,
      expected,
      `${JSON.stringify(candidate)} should reach the engine as a project-relative path`,
    );
    assert.equal(
      answer.absolutePath,
      join(root, ...expected.split('/')),
      `${JSON.stringify(candidate)} should resolve to the file under the project root`,
    );
  }
}

/** A sibling whose path begins with the project's text is outside it, and a file under the root is inside. */
function assertASiblingSharingTheProjectNameIsOutside(root: string, onWindows: boolean): void {
  // A sibling directory whose path merely begins with the project's text is not inside it,
  // which is what a prefix comparison gets wrong and `relative` does not.
  assert.equal(
    isWithinRoot(root, `${root}-old${onWindows ? '\\' : '/'}player.gd`),
    false,
    'a sibling directory sharing the project name prefix is outside the project',
  );
  assert.equal(
    isWithinRoot(root, join(root, 'scenes', 'main.tscn')),
    true,
    'a file under the project root is inside it',
  );
}

/**
 * A file of the project named through another spelling of its folder is a file of the project: a
 * `\\?\` prefix, a link above the project, the other slash, the other letter case, a `..` step and
 * a folder with a space. A neighbour with the same start is still outside.
 */
export function testAFileInsideTheProjectIsContainedWhateverWayItsFolderIsSpelled(): void {
  const holding = realpathSync(mkdtempSync(join(tmpdir(), 'gdharness-spelled-')));
  try {
    const real = join(holding, 'real');
    const project = join(real, 'my game');
    mkdirSync(join(project, 'scenes'), { recursive: true });
    mkdirSync(`${project}-beside`, { recursive: true });
    writeFileSync(join(project, 'scenes', 'main.tscn'), '');
    const link = join(holding, 'link');
    symlinkSync(real, link, 'junction');
    const onWindows = process.platform === 'win32';
    const spellings = [
      join(link, 'my game', 'scenes', 'main.tscn'),
      join(project, 'scenes', '..', 'scenes', 'main.tscn'),
      ...(onWindows
        ? [
            `${project.replaceAll('\\', '/')}/scenes/main.tscn`,
            `\\\\?\\${join(project, 'scenes', 'main.tscn')}`,
            join(project, 'scenes', 'main.tscn').toUpperCase(),
            join(project, 'scenes', 'main.tscn').toLowerCase(),
          ]
        : []),
    ];
    // The project itself given through the link, and as written.
    for (const given of [project, join(link, 'my game')]) {
      for (const spelled of spellings) {
        const answer = resolveWithinProject(given, spelled);
        assert.deepEqual(
          // A Windows path keeps the case it was given in, so only the letters are compared loosely.
          answer.ok ? answer.relativePath.toLowerCase() : answer.reason,
          'scenes/main.tscn',
          `${spelled} inside ${given}`,
        );
      }
    }
    const beside = resolveWithinProject(project, join(`${project}-beside`, 'main.tscn'));
    assert.equal(beside.ok, false, 'a sibling folder sharing the start of the name is outside');
    const above = resolveWithinProject(project, join(link, 'my game', '..', 'main.tscn'));
    assert.equal(above.ok, false, 'a file one step above the project is outside');

    // The one containment rule every caller shares: a folder that merely starts with two dots is
    // inside, a step up, a sibling and another share or drive are outside.
    const root = join(holding, 'my game');
    assert.deepEqual(
      [
        relativeWithin(root, join(root, '..config', 'a.gd')),
        relativeWithin(root, join(root, 'a', 'b.gd')),
        relativeWithin(root, root),
        relativeWithin(root, `${root}${sep}`),
        relativeWithin(root, join(root, '..', 'a.gd')),
        relativeWithin(root, `${root}-beside${sep}a.gd`),
        ...(onWindows
          ? [
              relativeWithin(root, '\\\\server\\share\\a.gd'),
              relativeWithin(root, 'D:\\a.gd'),
              relativeWithin(root.toUpperCase(), join(root, 'x.gd').toLowerCase()),
            ]
          : []),
      ],
      ['..config/a.gd', 'a/b.gd', '', '', null, null, ...(onWindows ? [null, null, 'x.gd'] : [])],
    );
    assert.equal(
      resourcePathOf(project, join(project, '..config', 'a.gd')),
      'res://..config/a.gd',
      'a project folder named with two leading dots is inside the project',
    );
    assert.equal(
      resPathOf(join('..config', 'a.gd'), project, holding),
      'res://..config/a.gd',
      'a launch entry in a folder named with two leading dots is inside the project',
    );
    assert.throws(
      () => resPathOf(join('..', 'a.gd'), project, holding),
      EngineUsageError,
      'and one a step up is not',
    );
    assert.equal(resourcePathOf(project, project), null, 'the project folder is no file of it');
    assert.equal(resourcePathOf(project, `${project}-beside${sep}a.gd`), null, 'nor is a sibling');
  } finally {
    sweep(holding);
  }
}

/**
 * The same, through the tools, because the check is only worth anything where it is called.
 *
 * Every argument below is documented as a path inside the project and is read as one: the
 * operations script prefixes `res://` and opens it, the export path is a destination the engine
 * writes. Several of these were not checked at all, and the rest were checked by a substring
 * test that an absolute path walks straight past.
 */
export async function testToolsRefusePathsOutsideTheProject(): Promise<void> {
  const sandbox = mkdtempSync(join(tmpdir(), 'gdharness-containment-'));
  const projectPath = join(sandbox, 'project');
  mkdirSync(projectPath, { recursive: true });
  writeFileSync(join(projectPath, 'project.godot'), 'config_version=5\n');
  writeFileSync(join(projectPath, 'inside.gd'), 'extends Node\n');
  // A preset for the accepted export to name, which is checked before the engine is started.
  writeFileSync(join(projectPath, 'export_presets.cfg'), '[preset.0]\n\nname="Linux"\nplatform="Linux"\n');
  writeFileSync(join(sandbox, 'outside.gd'), 'extends Node\n');
  writeFileSync(join(sandbox, 'outside.png'), 'not a png');

  const outsideScript = '../outside.gd';
  const hostile: [string, Record<string, unknown>][] = [
    ['script_edit', { op: 'create', scriptPath: '../escaped.gd' }],
    [
      'script_edit',
      { op: 'modify', scriptPath: outsideScript, modifications: [{ type: 'add_signal', name: 'died' }] },
    ],
    ['script_info', { scriptPath: outsideScript }],
    ['project_import', { op: 'uid', resourcePath: '../outside.png' }],
    ['project_import', { op: 'status', resourcePath: '../outside.png' }],
    ['project_import', { op: 'options', resourcePath: '../outside.png' }],
    ['project_import', { op: 'set_options', resourcePath: '../outside.png', options: { flag: true } }],
    ['project_import', { op: 'reimport', resourcePath: '../outside.png' }],
    ['project_dependencies', { resourcePath: outsideScript }],
    ['project_dependencies', { direction: 'reverse', resourcePath: '../outside.png' }],
    ['project_settings', { op: 'add_autoload', name: 'Escaped', path: outsideScript }],
    ['project_settings', { op: 'set_main_scene', scenePath: '../outside.tscn' }],
    ['editor_run', { scene: '../outside.tscn' }],
    ['project_export', { op: 'run', preset: 'Linux', outputPath: '../escaped.bin' }],
    ['project_settings', { op: 'enable_plugin', pluginName: '../../outsideplugin' }],
    ['project_settings', { op: 'disable_plugin', pluginName: '../../outsideplugin' }],
    // The editor-side tools are judged here before the editor is even asked for.
    ['scene_tree', { scenePath: '../outside.tscn' }],
    ['scene_node', { op: 'get', scenePath: '../outside.tscn', nodePath: '.' }],
    // A path inside `properties`, which no argument name announces as one. The server cannot know
    // which properties hold a Resource, so what it judges is the one thing a caption never does:
    // walk out of the project.
    [
      'scene_node',
      {
        op: 'set',
        scenePath: 'inside.tscn',
        nodePath: 'S',
        properties: { texture: 'res://../outside.png' },
      },
    ],
    ['scene_create', { op: 'save_as', scenePath: 'inside.tscn', newPath: '../copy.tscn' }],
    ['scene_create', { op: 'save', scenePath: '../outside.tscn', from: 'editor' }],
    ['resource_edit', { op: 'create', resourcePath: '../outside.tres', resourceType: 'Resource' }],
    [
      'resource_edit',
      { op: 'create', resourcePath: 'inside.tres', resourceType: 'Resource', script: '/etc/x.gd' },
    ],
  ];

  // An absolute destination is the one that matters most for the export: the engine writes it,
  // and no amount of looking for `..` in it finds anything.
  const absoluteOutput = process.platform === 'win32' ? 'C:\\Windows\\Temp\\pwn.exe' : '/tmp/pwn.bin';

  try {
    await withStdioServer(
      async (call, request) => {
        for (const [tool, args] of hostile) {
          const answer = await call(tool, { projectPath, ...args });
          assert.match(
            answer,
            /is absolute|resolves outside the project directory/,
            `${tool} should refuse ${JSON.stringify(args)}`,
          );
        }

        assert.match(
          await call('project_export', {
            projectPath,
            op: 'run',
            preset: 'Linux',
            outputPath: absoluteOutput,
          }),
          /is absolute|resolves outside the project directory/,
          'project_export should refuse an absolute destination outside the project',
        );

        // The accepting half. These reach the engine, which is not Godot here, so each answer is
        // that run failing, named after the operation that was asked for. Naming it is the point:
        // an answer that merely fails to be the containment refusal is also what a crash, a
        // timeout or an unrelated refusal looks like.
        const accepted: [string, Record<string, unknown>, RegExp][] = [
          ['script_edit', { op: 'create', scriptPath: 'scripts/player.gd' }, /create_script failed \(exit/],
          ['project_import', { op: 'uid', resourcePath: 'inside.gd' }, /get_uid failed \(exit/],
          ['script_info', { scriptPath: 'inside.gd' }, /get_script_info failed \(exit/],
          [
            'project_export',
            { op: 'run', preset: 'Linux', outputPath: 'builds/game.bin' },
            /did not produce builds\/game\.bin/,
          ],
        ];
        for (const [tool, args, reached] of accepted) {
          assert.match(
            await call(tool, { projectPath, ...args }),
            reached,
            `${tool} should accept ${JSON.stringify(args)} and ask the engine`,
          );
        }

        // And the export made the directory it was told to write into. Godot's command-line
        // exporter does not, where its own export dialog does, and what it says about a missing one
        // is "The given export path doesn't exist", which reads as a wrong path in the preset. Two
        // projects lost their first export to that message. Asserted here rather than in a suite of
        // its own because the directory is made before the engine is asked, so it happens whether
        // the engine is Godot or, as here, something that is not going to export anything.
        assert.ok(
          existsSync(join(projectPath, 'builds')),
          'project_export should create the directory its outputPath names',
        );

        // The LSP tools ask the same question of the same helper, before they open a socket, so
        // the refusal is observable with no language server anywhere. Only the refusal: the
        // accepting side would connect to whatever editor is serving 6005 on this machine.
        assert.match(
          await call('script_diagnostics', { projectPath, scriptPath: '../outside.gd' }),
          /resolves outside the project directory/,
          'script_diagnostics should refuse a script outside the project',
        );

        // The resource handler reads the same kind of path out of a URI. The URL parser folds
        // away a plain `..`, so the traversal that reaches it is the encoded one.
        const escaped = await request('resources/read', {
          uri: 'godot://script/..%2f..%2foutside.gd',
        });
        assert.match(
          escaped.error?.message ?? text(get(escaped.result, 'contents', 0, 'text')),
          /is absolute|resolves outside the project directory/,
          'a godot:// URI with an encoded traversal should be refused',
        );
      },
      { GODOT_PATH: standInEngine() },
    );
  } finally {
    sweep(sandbox);
  }
}

/**
 * A debug tool with nothing to debug refuses, rather than answering with an empty stack.
 *
 * An empty array was the answer to three different situations: no game, a game this server
 * spawned and no debugger behind it, and a game running freely. None of them is a stack, and
 * a caller cannot tell which one it got, which is the shape of a check that agrees with
 * everything. The console is the exception: the adapter buffers it, and that buffer outlives
 * the game it came from.
 */
export async function testDebugToolsRefuseWithoutASession(): Promise<void> {
  await withStdioServer(async (call) => {
    for (const [tool, args] of [
      ['debug_state', { op: 'stack' }],
      ['debug_state', { op: 'variables' }],
      ['debug_control', { op: 'continue' }],
      ['debug_control', { op: 'step_over' }],
      ['debug_control', { op: 'step_into' }],
      ['debug_control', { op: 'step_out' }],
      ['debug_control', { op: 'pause' }],
    ] as [string, Record<string, unknown>][]) {
      assert.match(
        await call(tool, args),
        /No game is running[\s\S]*editor_run start/,
        `${tool} ${JSON.stringify(args)} should refuse and name the command that starts one`,
      );
    }

    // The buffer answers with itself, empty, rather than with a refusal. Asserted as the buffer
    // it is: "does not say no game is running" is true of every other refusal there is.
    assert.match(
      await call('debug_state', { op: 'output' }),
      /"lines": 0[\s\S]*"output": \[\]/,
      'the buffered console is readable without a session, because it outlives the game',
    );
  });
}

/**
 * The two walks over a project directory answer about the same set of files.
 *
 * `project_info` counted what it found and `project_search` searched somewhere else: one skipped
 * every directory spelled with a dot and the other skipped four of them by name, so a vendored
 * engine under `.tools/` was absent from the counts and searched anyway. Neither honoured a
 * `.gdignore`, which the class cache and the engine-side walks both do, so a project with one was
 * answered about three different ways depending on which question was asked.
 *
 * The match that should be found is asserted beside the two that should not, because a search
 * that had stopped reading files at all satisfies the absences perfectly.
 */
export function testTheProjectWalksAgreeAboutWhatIsInIt(): void {
  const sandbox = mkdtempSync(join(tmpdir(), 'gdharness-walks-'));
  try {
    const needle = 'extends Node\n\nconst WORD = "findable"\n';
    mkdirSync(join(sandbox, 'scripts'), { recursive: true });
    writeFileSync(join(sandbox, 'scripts', 'hero.gd'), needle);

    // Hidden, so the engine's own scanner never looks inside it either.
    mkdirSync(join(sandbox, '.tools', 'godot'), { recursive: true });
    writeFileSync(join(sandbox, '.tools', 'godot', 'vendored.gd'), needle);

    // Marked, which is the project saying the same thing about a directory that is not hidden.
    mkdirSync(join(sandbox, 'export'), { recursive: true });
    writeFileSync(join(sandbox, 'export', '.gdignore'), '');
    writeFileSync(join(sandbox, 'export', 'shipped.gd'), needle);
    mkdirSync(join(sandbox, 'lib', 'vendor'), { recursive: true });
    writeFileSync(join(sandbox, 'lib', 'vendor', '.gdignore'), '');
    // A file spelled with a dot, which the engine steps over as it does such a directory.
    writeFileSync(join(sandbox, 'scripts', '.draft.gd'), needle);

    // An addon gdharness installed, which nobody on the project wrote, beside the project's own
    // addon under a name the package also uses: only the marker setup writes tells them apart.
    mkdirSync(join(sandbox, 'addons', 'gdharness_editor'), { recursive: true });
    writeFileSync(join(sandbox, 'addons', 'gdharness_editor', VERSION_MARKER), '1.2.15\n');
    writeFileSync(join(sandbox, 'addons', 'gdharness_editor', 'tooling.gd'), needle);
    mkdirSync(join(sandbox, 'addons', 'auto_reload'), { recursive: true });
    writeFileSync(join(sandbox, 'addons', 'auto_reload', 'theirs.gd'), needle);
    // And one inside a project kept for reference under the ignored directory, which is the only
    // place an installed addon could pass for one of the ignored copies a rename mentions.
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
    // Named, because an answer missing a copy the caller can see on disk reads as a search fault.
    // A hidden directory and our own addon are not the project's to have marked.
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
    // A folder the whole-project search steps over, named as the place to search, is searched as
    // asked, and the note says why the whole search leaves it out. What it holds that the walk steps
    // over, the reference project's installed addon, stays out.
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

    // What the structure counts as scenes and assets, which was text scenes and a short list of
    // images, fonts and sound: a project saving binary scenes had none, and its models were other.
    // The .import and .uid files the engine writes beside a file are not files of their own, and
    // counted as other, a project of a hundred imported images had a hundred others.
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

/**
 * A search with no fileTypes reads every text file, and says what it found as it found it.
 *
 * Found in review, four ways a search said less than was there. The default was a list of eight
 * extensions described as every text file, so project.godot and C# were never read and an autoload
 * registered only in project.godot came back used nowhere. A lookahead matched the empty string,
 * which was read as no match. `$` met only the end of a CRLF line's `\r`. And a search whose matches
 * came to the limit exactly was called truncated.
 */
export function testASearchReadsWhatItSaysItReads(): void {
  const sandbox = mkdtempSync(join(tmpdir(), 'gdharness-search-'));
  const search = (query: string, more: Partial<SearchOptions> = {}): ReturnType<typeof searchProject> =>
    searchProject(sandbox, { query, regex: false, caseSensitive: false, maxResults: 100, ...more });
  try {
    writeFileSync(join(sandbox, 'project.godot'), '[autoload]\n\nGameState="*res://state.gd"\n');
    writeFileSync(join(sandbox, 'Hero.cs'), 'public partial class Hero : Node { } // GameState\n');
    // The word in it, after a NUL, so reading a binary file as text would find it.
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
    // The runtime's own reason sits between the two, and Node and Bun word it differently.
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
    // Cut in what it answers, not in what it counts or where it looked.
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

    // The text found, as the line spells it, rather than the query: a search ignoring case
    // answered "GameState" on a line holding "gamestate". Spelled unlike both the query and its
    // lowered form, since the search compares the lowered one.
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

    // A line too long to answer whole, as a scene keeps a tile map's cells, is answered as the part
    // around its first match. The answer says where that part starts and how long the line is. A
    // match near the end of a line is shown with the end, and a line at the limit is whole.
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

    // A folder or one file, answered by the file's place in the project rather than in the folder.
    mkdirSync(join(sandbox, 'scripts', 'empty'), { recursive: true });
    writeFileSync(join(sandbox, 'scripts', 'state.gd'), 'var GameState := 1\n');
    // The one file asked for is judged by its own extension when fileTypes is given too.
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

    // An extension nothing has, which answered as a search where nothing held the query.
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
    // Names that order differently by letter case and by character code, which a Windows listing
    // does and a Linux one does not.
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

/**
 * A project path spelled with a trailing separator, in the other slash or with a `..` in it names
 * the same res:// files, a file named like an extension is no file of that kind, and a search
 * needs something to look for.
 */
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

    // Names that are an extension and nothing more, which are files of no kind.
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

/**
 * No project named means the one you are standing in, and only if it is one.
 *
 * `doctor` is the command to prove it with: it reads the project directory and starts no engine,
 * so this holds on a machine with no Godot on it. The refusal matters as much as the default,
 * because a command that acts on the working directory has to be sure what the working directory
 * is before it acts.
 */
export function testProjectDefaultsToTheWorkingDirectory(): void {
  const sandbox = mkdtempSync(join(tmpdir(), 'gdharness-cwd-'));
  const project = join(sandbox, 'game');
  const elsewhere = join(sandbox, 'not-a-project');
  const cli = (cwd: string): { status: number | null; output: string } => {
    const run = spawnSyncHidden(process.execPath, [join(process.cwd(), 'build', 'cli.js'), 'doctor'], {
      encoding: 'utf8',
      cwd,
      timeout: 60000,
      env: withHome(process.env, join(sandbox, 'home')),
    });
    return { status: run.status, output: `${run.stdout}${run.stderr}` };
  };
  try {
    mkdirSync(project, { recursive: true });
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');

    const here = cli(project);
    assert.match(
      here.output,
      /4 addons are not installed \(gdharness_editor, /,
      `doctor with no argument should report on the directory it ran in: ${here.output}`,
    );

    // A flag where the path used to be. With the directory optional this is the natural thing to
    // type, and it is what the install guide tells people to run. Taken positionally, `--json`
    // was resolved as a directory and the command refused itself.
    const flagged = spawnSyncHidden(
      process.execPath,
      [join(process.cwd(), 'build', 'cli.js'), 'doctor', '--json'],
      { encoding: 'utf8', cwd: project, timeout: 60000, env: withHome(process.env, join(sandbox, 'home')) },
    );
    // Parsing at all is half the assertion: a flag taken as the path refuses with a sentence.
    // The directory it settled on is compared by name rather than in full, because the spelling
    // of a temporary directory is the platform's business: macOS resolves /var/folders to
    // /private/var/folders, and a Windows runner reports Temp under an 8.3 short name.
    const report: unknown = JSON.parse(flagged.stdout);
    assert.equal(
      basename(text(get(report, 'projectPath'))),
      'game',
      `a flag is not a path: ${flagged.stdout}${flagged.stderr}`,
    );
    assert.ok(
      asArray(get(report, 'problems')).length > 0,
      'and the report is about that project, not an empty answer',
    );

    // A flag nobody recognises stops the command before it starts. `setup --curser` once installed
    // the addons, enabled the plugins, registered the autoload and rebuilt the class list. It
    // refused the option only afterwards, and the project was left half configured.
    // The refusal names the two commands that list flags between them. It used to send every
    // reader to `gdharness harnesses`, which lists no `--no-skill`, `--yes` or `--json`.
    const run = (line: readonly string[]) =>
      spawnSyncHidden(process.execPath, [join(process.cwd(), 'build', 'cli.js'), ...line], {
        encoding: 'utf8',
        cwd: project,
        timeout: 60000,
        env: withHome(process.env, join(sandbox, 'home')),
      });
    const help = run(['help']).stdout;
    for (const flag of ['--no-runtime', '--no-connect', '--no-skill', '--yes', '--json']) {
      assert.ok(help.includes(flag), `gdharness help, which the refusal names, lists ${flag}: ${help}`);
    }
    assert.match(run(['harnesses']).stdout, /--cursor/, 'and gdharness harnesses lists the harness flags');
    // A typo is offered the flag it is nearest, and one near none is offered nothing.
    for (const [typo, offered] of [
      [['setup', '--curser'], ' Did you mean --cursor?'],
      [['doctor', '--jsonn'], ' Did you mean --json?'],
      [['uninstall', '--claude'], ' Did you mean --claude-code?'],
      [['setup', '--zzzz'], ''],
    ] as const) {
      const refused = run(typo);
      assert.equal(
        refused.stderr.trim(),
        `gdharness: Unknown option ${typo[1]}.${offered} gdharness help lists each command's flags, and gdharness harnesses lists the harness flags.`,
        `${typo.join(' ')} should be refused, naming where the flags are listed`,
      );
      assert.equal(refused.status, 2, 'as a usage error');
      assert.ok(
        !existsSync(join(project, 'addons')),
        `${typo.join(' ')} should have written nothing before refusing`,
      );
    }
    // Asking a command for its help prints the help. It was refused as an unknown option, sending
    // its reader to the help they had just asked for.
    for (const asked of [
      ['doctor', '--help'],
      ['setup', '-h'],
      ['runtime', '--help'],
      ['test', '--help'],
    ]) {
      const answered = run(asked);
      assert.equal(answered.status, 0, `${asked.join(' ')} should succeed: ${answered.stderr}`);
      assert.equal(answered.stdout, help, `${asked.join(' ')} should print gdharness help`);
      assert.ok(!existsSync(join(project, 'addons')), `${asked.join(' ')} should have written nothing`);
    }
    // A runtime with no state is told what it takes, and a wrong word is named back.
    assert.equal(
      run(['runtime']).stderr.trim(),
      'gdharness: gdharness runtime takes on or off. Example: gdharness runtime on path/to/project',
    );
    assert.equal(
      run(['runtime', 'maybe']).stderr.trim(),
      'gdharness: gdharness runtime takes on or off, not maybe. Example: gdharness runtime on path/to/project',
    );

    const nowhere = cli(elsewhere);
    assert.match(
      nowhere.output,
      /Not a Godot project/,
      `and refuse where there is no project.godot: ${nowhere.output}`,
    );
    // 2 is what a usage error exits with, as against 1 for a project that has problems: telling
    // the two apart is the point, because only one of them means "you are in the wrong place".
    assert.equal(nowhere.status, 2, 'as a usage error rather than a project with problems');
  } finally {
    sweep(sandbox);
  }
}

/**
 * An autoload naming a file the repository does not carry.
 *
 * project.godot is committed and what it names may not be. `setup` registers the runtime addon by
 * its path under addons/, and a project that installs its addons rather than committing them, the
 * way it treats gdUnit4, is then one line away from a clone that boots with a missing script.
 * Nothing said so at the moment it was created, on either of the two projects it happened to.
 *
 * Three states, because the question is what a clone gets: a file a rule ignores, a file nobody
 * ever added, and a file a rule ignores that somebody added anyway. Only the middle one is a fault.
 * It is every project between installing an addon and committing it. A rule ignoring a file is the
 * project deciding the repository does not carry it, with an install step putting it there before
 * setup runs, so it is said and not failed: failing it failed every fresh clone of such a project,
 * since setup ends on this report.
 *
 * Engine-free, like the doctor cases: this is git and project.godot and nothing else.
 */
export function testAnAutoloadGitWillNotCarry(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-ignored-'));
  // A git hook in a linked worktree exports these, and git then reads them before the working
  // directory: `git init` here set `core.bare` on the repository the suite was run from.
  const env = { ...process.env };
  delete env['GIT_DIR'];
  delete env['GIT_WORK_TREE'];
  delete env['GIT_INDEX_FILE'];
  const git = (...gitArgs: string[]): SpawnSyncReturns<string> =>
    spawnSyncHidden('git', gitArgs, { cwd: project, encoding: 'utf8', timeout: 60000, env });
  const doctor = (where: string, ...more: string[]): SpawnSyncReturns<string> =>
    spawnSyncHidden(process.execPath, [join(process.cwd(), 'build', 'cli.js'), 'doctor', ...more], {
      encoding: 'utf8',
      cwd: where,
      timeout: 60000,
      env: withHome(env, join(project, '.home')),
    });
  const report = (where: string): unknown => JSON.parse(doctor(where, '--json').stdout);
  const troubles = (where: string): string[] =>
    asArray(get(report(where), 'problems'))
      .map(text)
      .filter((problem) => problem.includes('autoload names'));
  const ignoredOf = (where: string): unknown => get(report(where), 'ignoredAutoloads');
  try {
    if (git('init').status !== 0) {
      console.log('autoload tracking regression skipped (no git)');
      return;
    }
    writeFileSync(join(project, '.gitignore'), 'addons/\n');
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[autoload]\n\nIgnored="*res://addons/thing/autoload.gd"\n' +
        'NeverAdded="*res://scripts/forgotten.gd"\n' +
        'Committed="*res://scripts/loader.gd"\n',
    );
    mkdirSync(join(project, 'addons', 'thing'), { recursive: true });
    mkdirSync(join(project, 'scripts'), { recursive: true });
    writeFileSync(join(project, 'addons', 'thing', 'autoload.gd'), 'extends Node\n');
    writeFileSync(join(project, 'scripts', 'forgotten.gd'), 'extends Node\n');
    writeFileSync(join(project, 'scripts', 'loader.gd'), 'extends Node\n');
    assert.equal(git('add', 'scripts/loader.gd').status, 0);

    const said = troubles(project);
    assert.deepEqual(
      said,
      [
        'the NeverAdded autoload names res://scripts/forgotten.gd, which git does not carry, so a clone boots with a missing script. Commit that file, or point the autoload at one the project tracks',
      ],
      'the one nobody added is the fault, and neither the ignored nor the committed one is',
    );
    assert.deepEqual(ignoredOf(project), [{ name: 'Ignored', path: 'addons/thing/autoload.gd' }]);
    // Said in the text doctor prints, and in none of the problems that fail the report setup ends on.
    const read = doctor(project);
    assert.match(
      read.stdout,
      /^autoload Ignored: res:\/\/addons\/thing\/autoload\.gd is ignored by git, so a clone has it only once the project's own install step has put it there$/m,
    );
    const problems = asArray(get(report(project), 'problems')).map(text);
    assert.ok(problems.length > 0, 'the fixture has its other problems, so the report was read');
    assert.deepEqual(
      problems.filter((problem) => problem.includes('addons/thing')),
      [],
      problems.join(' | '),
    );

    // And a rule matching a file somebody added anyway is not the question either: -f puts it in
    // the index, a clone gets it, and doctor has nothing to say about it.
    assert.equal(git('add', '-f', 'addons/thing/autoload.gd').status, 0);
    const forced = troubles(project);
    assert.equal(forced.length, 1, `only the one nobody added is left: ${forced.join(' | ')}`);
    assert.match(forced[0] ?? '', /NeverAdded/);
    assert.deepEqual(ignoredOf(project), [], 'a file in the index is not one git ignores');

    // Outside a repository there is no answer, and a missing answer is not a clean bill: doctor
    // says nothing rather than reporting every autoload as lost. Every file the entries name is
    // put on disk first, because a file that is not there is reported whether or not there is a
    // repository, and this case is about git having no answer rather than about absent files.
    const elsewhere = mkdtempSync(join(tmpdir(), 'gdharness-nogit-'));
    try {
      const outside = spawnSyncHidden('git', ['rev-parse', '--git-dir'], {
        cwd: elsewhere,
        encoding: 'utf8',
        env,
      });
      if (outside.status !== 0) {
        cpSync(join(project, 'project.godot'), join(elsewhere, 'project.godot'));
        mkdirSync(join(elsewhere, 'addons', 'thing'), { recursive: true });
        mkdirSync(join(elsewhere, 'scripts'), { recursive: true });
        writeFileSync(join(elsewhere, 'addons', 'thing', 'autoload.gd'), 'extends Node\n');
        writeFileSync(join(elsewhere, 'scripts', 'forgotten.gd'), 'extends Node\n');
        writeFileSync(join(elsewhere, 'scripts', 'loader.gd'), 'extends Node\n');
        assert.deepEqual(troubles(elsewhere), [], 'no repository is no verdict');
        assert.deepEqual(ignoredOf(elsewhere), [], 'and nothing is ignored where nothing is asked');
      }
    } finally {
      sweep(elsewhere);
    }
  } finally {
    sweep(project);
  }
}

/**
 * An autoload naming a file that is not there is reported, and the loader line says so too.
 *
 * The section of doctor about autoloads exists because a clone boots with a missing script, and it
 * was silent about the project in front of it doing exactly that. A loader recognised by its
 * filename is recognised whether or not the file is on disk, so a project whose loader had gone
 * read `runtime autoload: registered through res://tools/gdharness_loader.gd`, with no problem
 * line and exit 0, while the comment beside the swallowed read error said doctor reported it
 * elsewhere. Nothing did.
 *
 * Our own addon's script is the one exception, because the addon line has already said the addon
 * is not installed and a second sentence about the same absence is noise. Asserted as an absence
 * beside the positives, so it cannot pass by the whole check having gone quiet.
 */
export function testAnAutoloadNamingAFileThatIsNotThere(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-gone-'));
  const doctor = (...more: string[]): SpawnSyncReturns<string> =>
    spawnSyncHidden(process.execPath, [join(process.cwd(), 'build', 'cli.js'), 'doctor', ...more], {
      encoding: 'utf8',
      cwd: project,
      timeout: 60000,
      env: withHome(process.env, join(project, '.home')),
    });
  try {
    mkdirSync(join(project, '.godot'), { recursive: true });
    writeFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'list=Array[Dictionary]([])\n');
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[autoload]\n\n' +
        'GdharnessLoader="*res://tools/gdharness_loader.gd"\n' +
        'Gone="*res://tools/not_here.gd"\n' +
        `${RUNTIME_AUTOLOAD.name}="*res://${RUNTIME_SCRIPT}"\n`,
    );

    const json = doctor('--json');
    assert.equal(json.status, 1, `a project that boots with a missing script is not clean: ${json.stdout}`);
    const report: unknown = JSON.parse(json.stdout);
    const said = asArray(get(report, 'problems')).map(text);
    assert.match(
      said.join('\n'),
      /GdharnessLoader autoload names res:\/\/tools\/gdharness_loader\.gd, which is not in this project/,
      'the loader that is gone is named',
    );
    assert.match(
      said.join('\n'),
      /Gone autoload names res:\/\/tools\/not_here\.gd, which is not in this project/,
      'and so is any other entry naming nothing',
    );
    assert.equal(
      said.filter((problem) => problem.includes(RUNTIME_SCRIPT)).length,
      0,
      `our own script is covered by the addon line and not said twice: ${said.join(' | ')}`,
    );
    assert.deepEqual(
      said.filter((problem) => problem.includes('not installed')),
      [`${ADDONS.length} addons are not installed (${ADDONS.join(', ')}). Run gdharness setup`],
      'which is the line that covers it, one line naming every addon',
    );
    const loader = get(report, 'runtimeLoaderAutoload');
    assert.equal(get(loader, 'exists'), false, 'and the loader entry says its file is not there');

    const plain = doctor();
    assert.match(
      plain.stdout,
      /runtime autoload: registered through res:\/\/tools\/gdharness_loader\.gd, as GdharnessLoader, and that file is not in this project/,
      'the status line says so as well, rather than naming a file as though it could be opened',
    );

    // The positive: put the loader back and the loader line is clean, so the sentence above is
    // this check and not the whole command going quiet.
    mkdirSync(join(project, 'tools'), { recursive: true });
    writeFileSync(
      join(project, 'tools', 'gdharness_loader.gd'),
      `extends Node\nconst RUNTIME = "res://${RUNTIME_SCRIPT}"\n`,
    );
    const restored: unknown = JSON.parse(doctor('--json').stdout);
    assert.equal(get(get(restored, 'runtimeLoaderAutoload'), 'exists'), true, 'restored, the file is there');
    assert.doesNotMatch(
      asArray(get(restored, 'problems')).map(text).join('\n'),
      /gdharness_loader\.gd, which is not in this project/,
      'and is no longer reported as missing',
    );
    assert.match(
      asArray(get(restored, 'problems')).map(text).join('\n'),
      /Gone autoload names res:\/\/tools\/not_here\.gd, which is not in this project/,
      'while the one still missing still is',
    );
  } finally {
    sweep(project);
  }
}

/**
 * A throwaway project holding [param projectGodot] and [param files], inspected and swept. The
 * class cache is written so that its absence is not among the problems.
 */
function inspectedFrom(projectGodot: string, files: Record<string, string> = {}): ProjectReport {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-inspect-'));
  try {
    mkdirSync(join(project, '.godot'), { recursive: true });
    writeFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'list=Array[Dictionary]([])\n');
    writeFileSync(join(project, 'project.godot'), projectGodot);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(project, path)), { recursive: true });
      writeFileSync(join(project, path), content);
    }
    return inspectProject(project);
  } finally {
    sweep(project);
  }
}

/**
 * Whether the runtime counts as registered is read from the autoloads by what each one names, in
 * every shape project.godot takes: no section, the entry, a commented one, a name holding the word,
 * Windows line ends, and the section last. An entry under another name that names the addon's
 * script or the shipped loader is ours, and a file that merely has gdharness in its name is not.
 */
export function testTheRuntimeAutoloadIsFoundByWhatItNames(): void {
  const head = 'config_version=5\n\n';
  const loader = `res://${RUNTIME_AUTOLOAD.path}`;
  const registered = (report: ProjectReport): [boolean, string | null, string | null] => [
    report.runtimeAutoload,
    report.runtimeAutoloadPath,
    report.runtimeLoaderAutoload?.name ?? null,
  ];
  assert.deepEqual(registered(inspectedFrom(`${head}[application]\nconfig/name="X"\n`)), [false, null, null]);
  assert.deepEqual(
    registered(inspectedFrom(`${head}[autoload]\n\n${RUNTIME_AUTOLOAD.name}="*${loader}"\n\n[display]\n`)),
    [true, loader, null],
    'the entry itself is read, with the section followed by another',
  );
  assert.deepEqual(
    registered(inspectedFrom(`${head}[autoload]\n\n;${RUNTIME_AUTOLOAD.name}="*${loader}"\n`)),
    [false, null, null],
    'a commented entry registers nothing',
  );
  assert.deepEqual(
    registered(
      inspectedFrom(`${head}[autoload]\n\nGdharnessNotes="*res://tools/notes.gd"\n`, {
        'tools/notes.gd': 'extends Node\n',
      }),
    ),
    [false, null, null],
    'an autoload whose name holds the word is not the runtime',
  );
  assert.deepEqual(
    registered(
      inspectedFrom(`${head}[autoload]\n\nOther="*res://tools/gdharness_notes.gd"\n`, {
        'tools/gdharness_notes.gd': 'extends Node\n',
      }),
    ),
    [false, null, null],
    'nor is a script of the project that only has gdharness in its filename',
  );
  assert.deepEqual(
    registered(
      inspectedFrom(`${head}[autoload]\n\nBoot="*res://${RUNTIME_SCRIPT}"\n`.replaceAll('\n', '\r\n')),
    ),
    [true, null, 'Boot'],
    'the addon script under another name is ours, in a file with Windows line ends',
  );
  assert.deepEqual(
    registered(
      inspectedFrom(`${head}[autoload]\n\nBoot="*${loader}"\n`, {
        [RUNTIME_AUTOLOAD.path]: readFileSync(shippedLoader(), 'utf8'),
      }),
    ),
    [true, null, 'Boot'],
    'the shipped loader under another name is ours, as the last section of the file',
  );
  const gone = inspectedFrom(`${head}[autoload]\n\nBoot="*res://${RUNTIME_SCRIPT}"\n`);
  assert.equal(gone.runtimeLoaderAutoload?.exists, false, 'and says its file is not there when it is not');
  assert.deepEqual(
    registered(inspectedFrom(`${head}[autoload]\n\nLoad="*res://tools/gdharness_loader.gd"\n`)),
    [true, null, 'Load'],
    'a loader known only by its name, with its file gone, is still taken for one',
  );
}

/**
 * An autoload the project names by uid is read through the file that declares the uid. One that no
 * file declares boots with a missing script and is reported like a path with no file.
 */
export function testAnAutoloadNamedByUidIsResolvedOrReported(): void {
  const uid = readFileSync(`${shippedLoader()}.uid`, 'utf8').trim();
  const report = inspectedFrom(
    `config_version=5\n\n[autoload]\n\n${RUNTIME_AUTOLOAD.name}="*${uid}"\nGone="*uid://dgq6lk2yqnw4a"\n`,
    {
      [RUNTIME_AUTOLOAD.path]: readFileSync(shippedLoader(), 'utf8'),
      [`${RUNTIME_AUTOLOAD.path}.uid`]: `${uid}\n`,
    },
  );
  assert.equal(
    report.runtimeAutoloadPath,
    `res://${RUNTIME_AUTOLOAD.path}`,
    'the runtime entry names its file',
  );
  assert.equal(autoloadIsOurs(report.runtimeAutoloadPath), true, 'so it is read as ours');
  const said = report.problems.join('\n');
  assert.doesNotMatch(said, /which is not in this project/, 'the loader that is there is not called missing');
  assert.match(
    said,
    /the Gone autoload names uid:\/\/dgq6lk2yqnw4a, which no file in this project declares/,
    'and the entry no file declares is named',
  );
}

/**
 * The note beside a "No loader found" for a file the engine imports, which the engine's words
 * leave reading as a file that is not there: a scene using an image never imported came back
 * calling the image a non-existent resource while it sat on disk.
 */
export function testANeverImportedFileIsSaidToBeOne(): void {
  const entry = (line: string): LogEntry => ({
    index: 0,
    severity: 'error',
    source: 'stderr',
    text: line,
    detail: [],
  });
  const image = 'No loader found for resource: res://art/hero.png (expected type: Texture2D)';
  assert.equal(
    notImportedNote([entry(image), entry(image)]),
    'res://art/hero.png has no import the engine can load, which is how a file it imports stands before it is first imported, so what uses it reads it as missing although it is on disk: project_import reimport imports it.',
  );
  assert.equal(
    notImportedNote([
      entry(image),
      entry('No loader found for resource: res://sound/step.ogg (expected type: AudioStream)'),
    ]),
    'res://art/hero.png, res://sound/step.ogg have no import the engine can load, which is how a file it imports stands before it is first imported, so what uses them reads them as missing although they are on disk: project_import reimport imports them.',
  );
  // A file the engine reads as it is has no import to be missing, so its missing loader is another fault.
  assert.equal(
    notImportedNote([entry('No loader found for resource: res://data/table.json (expected type: JSON)')]),
    undefined,
  );
  assert.equal(notImportedNote([]), undefined);
}

/** A never-imported file is named whole when its path holds a space, in a folder or in its name. */
export function testANeverImportedFileWithASpaceIsSaidToBeOne(): void {
  const entry = (line: string): LogEntry => ({
    index: 0,
    severity: 'error',
    source: 'stderr',
    text: line,
    detail: [],
  });
  for (const path of ['res://my art/hero.png', 'res://art/hero idle.png', 'res://a b/c d/e f.OGG']) {
    assert.match(
      notImportedNote([entry(`No loader found for resource: ${path} (expected type: Texture2D)`)]) ?? '',
      new RegExp(`^${path.replaceAll('.', '\\.')} has no import the engine can load`),
      path,
    );
  }
  assert.match(
    notImportedNote([entry('No loader found for resource: res://my art/hero.png')]) ?? '',
    /^res:\/\/my art\/hero\.png has no import/,
    'a message with no expected type after the path',
  );
  assert.equal(
    notImportedNote([entry('No loader found for resource: res://my art/table.json (expected type: JSON)')]),
    undefined,
    'and a file the engine reads as it is still has none',
  );
}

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
    // The data folder is the project's own, so a godot folder lower down is walked like any other.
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

export function testAWalkFollowsLinksAndMarksTheOnesThatLeave(): void {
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
    const imports = staleImports(project).map((one) => one.path);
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

/** The class cache holds no class a nested project declares, and holds the project's own. */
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

/** A uid a nested project's files declare is declared by nothing, and the project's own still is. */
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

/** The import check leaves a nested project's files out, and still names the project's own. */
export function testTheImportCheckStepsOverAFolderHoldingAProject(): void {
  inNested({ 'raw.png': 'R', 'game_copy/raw.png': 'R' }, (project) => {
    assert.deepEqual(staleImports(project), [{ path: 'res://raw.png', reason: 'it has not been imported' }]);
  });
}

/** A native extension manifest in a nested project is not listed as the project's. */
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
