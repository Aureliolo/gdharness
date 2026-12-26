import assert from 'node:assert/strict';
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { asArray, get, text } from '../support/json.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { reservePort } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAnotherCheckoutRunsTheEngineItsConfigNames(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('per-checkout engine regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-checkout-engine-'));
  try {
    const project = (name: string, engine: string): string => {
      const path = join(root, name);
      mkdirSync(join(path, 'engine'), { recursive: true });
      writeFileSync(
        join(path, 'project.godot'),
        `; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="${name}"\n`,
      );
      writeFileSync(
        join(path, '.mcp.json'),
        JSON.stringify({
          mcpServers: { gdharness: { command: 'npx', env: { GODOT_PATH: `engine/${engine}` } } },
        }),
      );
      return path;
    };
    const empty = `empty${extname(godotPath)}`;
    const own = project('own', empty);
    writeFileSync(join(own, 'engine', empty), '');
    const unstartable = project('unstartable', empty);
    writeFileSync(join(unstartable, 'engine', empty), '');
    const pinnedName = `pinned-${basename(godotPath)}`;
    const pinned = project('pinned', pinnedName);
    const pinnedEngine = join(pinned, 'engine', pinnedName);
    try {
      linkSync(godotPath, pinnedEngine);
    } catch {
      cpSync(godotPath, pinnedEngine);
    }
    cpSync(gdunit, join(pinned, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(pinned, 'test'));
    writeFileSync(
      join(pinned, 'test', 'engine_test.gd'),
      `extends GdUnitTestSuite\n\n\nfunc test_the_pinned_engine_runs() -> void:\n\tassert_str(OS.get_executable_path().get_file()).is_equal("${pinnedName}")\n`,
    );

    await withStdioServer(
      async (_call, request) => {
        const answer = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
          const response = await request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
          const blocks = asArray(get(response, 'result', 'content')).map((block) =>
            String(get(block, 'text')),
          );
          assert.notEqual(get(response, 'result', 'isError'), true, `${name} refused: ${blocks.join('\n')}`);
          return JSON.parse(blocks.find((one) => one.trimStart().startsWith('{')) ?? '{}') as unknown;
        };

        const ownInfo = await answer('project_info', { projectPath: own, include: ['classes'] });
        assert.equal(
          get(ownInfo, 'classes', 'error'),
          undefined,
          `the own project ran: ${JSON.stringify(ownInfo)}`,
        );
        assert.equal(
          get(ownInfo, 'engineNote'),
          undefined,
          `on the server's engine: ${JSON.stringify(ownInfo)}`,
        );

        const refused = await request(
          'tools/call',
          { name: 'project_info', arguments: { projectPath: unstartable, include: ['classes'] } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const refusedText = asArray(get(refused, 'result', 'content'))
          .map((block) => String(get(block, 'text')))
          .join('\n');
        assert.equal(
          get(refused, 'result', 'isError'),
          true,
          `a record that is no engine is refused: ${refusedText}`,
        );
        assert.ok(
          refusedText.includes(
            `The harness config of ${unstartable} names ${join(unstartable, 'engine', empty)} under GODOT_PATH, which `,
          ),
          refusedText,
        );

        const tested = await answer('project_test', { projectPath: pinned, path: 'res://test' });
        assert.equal(
          get(tested, 'passed'),
          true,
          `the suite ran in the pinned engine: ${JSON.stringify(tested)}`,
        );
        assert.match(
          text(get(tested, 'engineNote')),
          /^This ran Godot 4\.\S+ at .+, which the harness config of .+ names, rather than this server's engine at .+\.$/,
          JSON.stringify(tested),
        );
        assert.ok(text(get(tested, 'engineNote')).includes(pinnedEngine), JSON.stringify(tested));
      },
      { GDHARNESS_PROJECT: own, GDHARNESS_BRIDGE_PORT: String(await reservePort()) },
    );
  } finally {
    sweep(root);
  }
}
