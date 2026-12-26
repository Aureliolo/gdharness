import assert from 'node:assert/strict';
import {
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
import { join } from 'node:path';
import { breakpointNotePath, readBreakpointNote } from '../../src/breakpoint-note.js';
import { listedSpelling, realAsFarAsItExists, resolveWithinProject } from '../../src/paths.js';
import { asArray, asString, get } from '../support/json.js';
import { parseTextContent } from '../support/json-rpc.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testABreakpointOnADeletedScriptIsTakenOff(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-gone-breakpoint-'));
  const linked = `${project}-linked`;
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-gone-breakpoint-rt-'));
  symlinkSync(project, linked, 'junction');
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n\n[application]\nconfig/name="Gone"\n');
  writeFileSync(join(project, 'gone.gd'), 'var first: int = 0\n\n\nvar second: int = 1\n');
  const serve = (): ServerProcess =>
    new ServerProcess({ env: { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: linked } });
  const breakpoint = async (server: ServerProcess, op: string, line?: number): Promise<unknown> =>
    parseTextContent(
      await server.request('tools/call', {
        name: 'debug_breakpoint',
        arguments: {
          projectPath: linked,
          op,
          ...(line === undefined ? {} : { scriptPath: 'gone.gd', line }),
        },
      }),
    );
  try {
    const setter = serve();
    try {
      await setter.initialize('regression-test');
      await breakpoint(setter, 'set', 1);
      const set = await breakpoint(setter, 'set', 4);
      assert.deepEqual(
        get(set, 'held'),
        [{ scriptPath: 'res://gone.gd', lines: [1, 4] }],
        JSON.stringify(set),
      );
      rmSync(join(project, 'gone.gd'));
      const removed = await breakpoint(setter, 'remove', 1);
      assert.deepEqual(
        [get(removed, 'removed'), get(removed, 'held')],
        [true, [{ scriptPath: 'res://gone.gd', lines: [4] }]],
        `the server that set it takes it off: ${JSON.stringify(removed)}`,
      );
    } finally {
      await setter.stop();
    }

    const successor = serve();
    try {
      await successor.initialize('regression-test');
      const listed = await breakpoint(successor, 'list');
      assert.deepEqual(
        get(listed, 'held'),
        [{ scriptPath: 'res://gone.gd', lines: [4] }],
        `the successor holds what was left: ${JSON.stringify(listed)}`,
      );
      const removed = await breakpoint(successor, 'remove', 4);
      assert.deepEqual(
        [get(removed, 'removed'), get(removed, 'held')],
        [true, []],
        `and takes it off as well: ${JSON.stringify(removed)}`,
      );
    } finally {
      await successor.stop();
    }
    assert.equal(
      realAsFarAsItExists(join(linked, 'missing', 'gone.gd')),
      join(realpathSync.native(project), 'missing', 'gone.gd'),
      'the part of a path that exists is resolved, and the rest kept as written',
    );
  } finally {
    rmSync(linked, { force: true });
    sweep(project, runtimeDir);
  }
}

export async function testABreakpointBehindALinkOutIsSetUnchecked(): Promise<void> {
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-bp-link-'));
  const project = join(sandbox, 'project');
  const outside = join(sandbox, 'outside');
  const alias = join(sandbox, 'alias');
  const lines = (count: number): string =>
    `${Array.from({ length: count }, (_, at) => `var ${'xyz'[at] ?? 'w'} := ${at + 1}`).join('\n')}\n`;
  writeTree(project, {
    'project.godot': 'config_version=5\n',
    'a.gd': lines(3),
    'player.gd': lines(2),
    'real/r.gd': lines(2),
  });
  mkdirSync(join(outside, 'o.gd'), { recursive: true });
  mkdirSync(join(project, 'dir.gd'));
  writeTree(outside, { 'f.gd': lines(2) });
  const junction = (target: string, at: string): void => {
    symlinkSync(target, at, 'junction');
  };
  junction(join(project, 'real'), join(project, 'link'));
  junction(outside, join(project, 'shared'));
  junction(outside, join(project, 'my shared'));
  junction(join(outside, 'later'), join(project, 'later'));
  junction(join(project, 'ring2'), join(project, 'ring1'));
  junction(join(project, 'ring1'), join(project, 'ring2'));
  junction(join(project, 'real'), join(outside, 'back'));
  junction(project, alias);
  junction(project, join(project, 'loop'));
  let fileLinks = true;
  try {
    symlinkSync(join(outside, 'f.gd'), join(project, 'linked.gd'), 'file');
    symlinkSync(join(outside, 'made.gd'), join(project, 'made.gd'), 'file');
  } catch {
    fileLinks = false;
    console.log('  skipped the file links: the platform refuses one');
  }
  const ignoresCase = existsSync(join(project, 'A.GD'));
  const realProject = realpathSync.native(project);
  const linkOutAnswer = (script: string, link: string, line: number): string =>
    `Line ${line} of ${script} was not checked, since the script lies behind the link ${link}, which leads out of the project.`;
  try {
    if (process.platform === 'win32' && existsSync('C:\\PROGRA~1')) {
      assert.equal(listedSpelling('C:\\', 'PROGRA~1/Common Files'), 'Program Files/Common Files');
      const shortened = resolveWithinProject('C:\\Program Files', 'C:\\PROGRA~1\\COMMON~1', {
        forTheEngine: true,
      });
      assert.ok(shortened.ok && shortened.relativePath === 'Common Files', JSON.stringify(shortened));
    } else {
      console.log('  skipped the short name: no 8.3 names here');
    }
    await withStdioServer(
      async (call) => {
        const answer = async (
          scriptPath: string,
          line: number,
          op = 'set',
          projectPath = project,
        ): Promise<string> => await call('debug_breakpoint', { op, projectPath, scriptPath, line });
        const parsed = (said: string): unknown => {
          assert.ok(said.startsWith('{'), said);
          return JSON.parse(said) as unknown;
        };
        const heldIn = (said: string): string[] =>
          asArray(get(parsed(said), 'held')).map(
            (one) => `${asString(get(one, 'scriptPath'))}:${asArray(get(one, 'lines')).join(',')}`,
          );
        const noted = (): Map<string, number[]> => {
          assert.ok(existsSync(breakpointNotePath(project)), 'the project keeps a note of what is held');
          return new Map(
            asArray(
              get(JSON.parse(readFileSync(breakpointNotePath(project), 'utf8')) as unknown, 'breakpoints'),
            ).map((one) => [asString(get(one, 'script')), asArray(get(one, 'lines')).map(Number)]),
          );
        };

        const behind = await answer('res://shared/o.gd', 2);
        assert.equal(get(parsed(behind), 'set'), true, behind);
        assert.equal(
          get(parsed(behind), 'lineNotChecked'),
          linkOutAnswer('res://shared/o.gd', 'res://shared/', 2),
        );
        assert.equal(behind.split('the link res://shared/').length - 1, 1, behind);
        assert.ok(heldIn(behind).includes('res://shared/o.gd:2'), behind);
        assert.deepEqual(noted().get('shared/o.gd'), [2]);
        assert.deepEqual(
          readBreakpointNote(project).find((one) => one.scriptPath.endsWith('o.gd'))?.scriptPath,
          join(realProject, 'shared', 'o.gd'),
          'spelt through the link, not by the file under outside',
        );

        if (ignoresCase) {
          const cased = await answer('res://Shared/O.gd', 2);
          assert.ok(heldIn(cased).includes('res://shared/o.gd:2'), cased);
          assert.ok(!heldIn(cased).some((one) => one.startsWith('res://Shared')), cased);
          assert.deepEqual(
            [...noted().keys()].filter((one) => /^shared/i.test(one)),
            ['shared/o.gd'],
          );
          assert.equal(
            get(parsed(cased), 'lineNotChecked'),
            linkOutAnswer('res://shared/o.gd', 'res://shared/', 2),
          );
          const player = await answer('res://Player.gd', 1);
          assert.ok(heldIn(player).includes('res://player.gd:1'), player);
          assert.deepEqual(noted().get('player.gd'), [1]);
        } else {
          console.log('  skipped the case cases: this file system tells case apart');
        }

        assert.equal(
          await answer('res://link/r.gd', 9),
          'res://link/r.gd has 2 lines, so there is no line 9 to stop on.',
        );
        const inside = await answer('res://link/r.gd', 1);
        assert.equal(get(parsed(inside), 'lineNotChecked'), undefined, inside);
        assert.ok(heldIn(inside).includes('res://link/r.gd:1'), inside);
        assert.deepEqual(noted().get('link/r.gd'), [1]);

        assert.equal(
          await answer('res://a.gd', 4),
          'res://a.gd has 3 lines, so there is no line 4 to stop on.',
        );

        const dangling = await answer('res://later/x.gd', 1);
        assert.ok(dangling.includes('through the link res://later/'), dangling);
        const listed = await call('debug_breakpoint', { op: 'list', projectPath: project });
        assert.ok(!heldIn(listed).some((one) => one.startsWith('res://later/')), listed);

        const typo = await answer('res://shared/typo.gd', 1);
        assert.ok(typo.includes('Script file does not exist: res://shared/typo.gd'), typo);
        assert.ok(!typo.includes('leads out of the project'), typo);

        for (const folder of ['a.gd', 'ring1']) {
          const removed = parsed(await answer(`res://${folder}/x.gd`, 1, 'remove'));
          assert.equal(get(removed, 'removed'), false);
          assert.ok(
            asString(get(removed, 'why')).includes(
              `No breakpoint was held on line 1 of res://${folder}/x.gd`,
            ),
          );
          const missing = await answer(`res://${folder}/x.gd`, 1);
          assert.ok(missing.includes(`Script file does not exist: res://${folder}/x.gd`), missing);
        }

        assert.equal(
          await answer('res://shared/back/r.gd', 9),
          'res://shared/back/r.gd has 2 lines, so there is no line 9 to stop on.',
        );

        const spaced = await answer('res://my shared/o.gd', 1);
        assert.equal(
          get(parsed(spaced), 'lineNotChecked'),
          linkOutAnswer('res://my shared/o.gd', 'res://my shared/', 1),
        );
        assert.ok(heldIn(spaced).includes('res://my shared/o.gd:1'), spaced);

        if (fileLinks) {
          const file = await answer('res://linked.gd', 2);
          assert.equal(
            get(parsed(file), 'lineNotChecked'),
            linkOutAnswer('res://linked.gd', 'res://linked.gd', 2),
          );
          assert.ok(heldIn(file).includes('res://linked.gd:2'), file);
          const gone = await answer('res://made.gd', 1);
          assert.ok(gone.includes('through the link res://made.gd'), gone);
          assert.ok(
            !heldIn(await call('debug_breakpoint', { op: 'list', projectPath: project })).some((one) =>
              one.startsWith('res://made.gd'),
            ),
          );
        }

        const named = [alias];
        if (process.platform === 'win32') {
          named.push(project.toUpperCase());
        }
        const before = heldIn(await call('debug_breakpoint', { op: 'list', projectPath: project }));
        const noteBefore = readFileSync(breakpointNotePath(project), 'utf8');
        for (const root of named) {
          const through = await answer('res://shared/o.gd', 2, 'set', root);
          assert.deepEqual(heldIn(through), before, root);
          assert.equal(
            get(parsed(through), 'lineNotChecked'),
            linkOutAnswer('res://shared/o.gd', 'res://shared/', 2),
            root,
          );
          assert.equal(readFileSync(breakpointNotePath(project), 'utf8'), noteBefore, root);
        }
        for (const [projectPath, script] of [
          [alias, join(project, 'shared', 'o.gd')],
          [project, join(alias, 'shared', 'o.gd')],
        ] as const) {
          const mixed = await answer(script, 2, 'set', projectPath);
          assert.equal(
            get(parsed(mixed), 'lineNotChecked'),
            linkOutAnswer('res://shared/o.gd', 'res://shared/', 2),
            `${projectPath} ${script}`,
          );
        }
        const backIn = await answer(join(alias, 'link', 'r.gd'), 1, 'set', project);
        assert.ok(heldIn(backIn).includes('res://link/r.gd:1'), backIn);
        assert.ok(!heldIn(backIn).includes('res://real/r.gd:1'), backIn);

        for (const through of [project, alias]) {
          const looped = await answer(join(through, 'loop', 'real', 'r.gd'), 1, 'set', project);
          assert.ok(heldIn(looped).includes('res://loop/real/r.gd:1'), `${through}: ${looped}`);
          assert.ok(!heldIn(looped).includes('res://real/r.gd:1'), `${through}: ${looped}`);
        }
        if (ignoresCase) {
          const cased = resolveWithinProject(project, join(alias, 'REAL', 'R.GD'), { forTheEngine: true });
          assert.ok(cased.ok && cased.relativePath === 'real/r.gd', JSON.stringify(cased));
        }

        assert.equal(await answer('res://dir.gd', 1), 'res://dir.gd is a folder, not a script.');
        assert.ok(existsSync(join(project, 'a.gd')), 'the project is intact');
      },
      { GODOT_PATH: standInEngine() },
    );
  } finally {
    sweep(sandbox);
  }
}
