import assert from 'node:assert/strict';
import { type ChildProcess, spawnHidden } from '../../src/spawn.js';
import { get } from '../support/json.js';
import {
  assertAFreedNodeIsNamedAndGone,
  assertAnObjectArgumentIsHandedOverByItsPath,
  assertAnObjectParameterRefusesWhatIsNotAPath,
  assertAPathFromTheCurrentSceneIsGivenTheRootsPath,
  assertStaticFunctionsOfAClassAreCalledByName,
} from '../support/regression/object-call-arguments.js';
import { assertListsAndMapsAreReadAndCalledThroughTheirNames } from '../support/regression/object-call-lists.js';
import {
  importObjectCallProject,
  writeObjectCallProject,
} from '../support/regression/object-call-project.js';
import {
  callOnTheGameAt,
  invokeOnTheGameMain,
  type ObjectCallRun,
  setOnTheGameMain,
} from '../support/regression/object-call-run.js';
import {
  assertACallThatOutlastsTheWaitIsCollected,
  assertEightQueuedConnectionsAreAllWelcomed,
} from '../support/regression/object-call-waits.js';
import {
  assertTheSameNamingOnAWrite,
  assertTypedContainersAreWrittenWithThePlainOne,
} from '../support/regression/object-call-writes.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { FAKE_EDITOR_PID, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';

export async function testACallTakesAnObjectByItsPath(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('object argument regression skipped (Godot not found)');
    return;
  }
  const held: { game: ChildProcess | null } = { game: null };
  await withAPlayingEditor(
    ({ adapter, project, runtimeDir }) =>
      (tool) => {
        if (tool === 'play_scene') {
          held.game = spawnHidden(engine, ['--headless', '--path', project], {
            stdio: 'ignore',
            env: {
              ...process.env,
              GDHARNESS_RUNTIME_DIR: runtimeDir,
              GDHARNESS_EDITOR_PID: String(FAKE_EDITOR_PID),
            },
          });
          return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
        }
        if (tool === 'playing_status') {
          return {
            ok: true,
            playing: held.game?.exitCode === null,
            scenePath: 'res://main.tscn',
            debugPort: adapter,
          };
        }
        if (tool === 'stop_playing') {
          held.game?.kill();
          return { ok: true };
        }
        return { ok: true };
      },
    async ({ server, project, runtimeDir, start }) => {
      writeObjectCallProject(project);
      await importObjectCallProject(engine, project);
      const started = await start(20_000);
      assert.equal(get(started.answer, 'runtime', 'listening'), true, JSON.stringify(started.answer));

      const invoke = (method: string, args: unknown[]): Promise<{ result: unknown; said: string }> =>
        invokeOnTheGameMain(server, method, args);
      const run: ObjectCallRun = {
        server,
        project,
        runtimeDir,
        held,
        invoke,
        wearing: async (index: number): Promise<unknown> => (await invoke('mounted_is', [index])).result,
        onClass: (nodePath: string, method: string, args: unknown[]): Promise<string> =>
          callOnTheGameAt(server, nodePath, method, args),
        set: (property: string, value: unknown) => setOnTheGameMain(server, property, value),
      };
      await assertAnObjectArgumentIsHandedOverByItsPath(run);
      await assertStaticFunctionsOfAClassAreCalledByName(run);
      await assertAnObjectParameterRefusesWhatIsNotAPath(run);
      await assertAPathFromTheCurrentSceneIsGivenTheRootsPath(run);
      await assertTheSameNamingOnAWrite(run);
      await assertTypedContainersAreWrittenWithThePlainOne(run);
      await assertACallThatOutlastsTheWaitIsCollected(run);
      await assertListsAndMapsAreReadAndCalledThroughTheirNames(run);
      await assertEightQueuedConnectionsAreAllWelcomed(run);
      await assertAFreedNodeIsNamedAndGone(run);
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    },
    { realAddon: true, engine, held, env: { GDHARNESS_RUNTIME_TIMEOUT_MS: '4000' } },
  );
}
