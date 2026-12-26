import assert from 'node:assert/strict';
import { get, text } from '../support/json.js';
import { withAPlayingEditor } from '../support/regression/playing-editor.js';

export async function testAPlayThroughAnotherProcesssAdapterIsRefusedEachTime(): Promise<void> {
  const other = process.ppid;
  let plays = 0;
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) => {
        if (tool === 'play_scene') {
          plays += 1;
          return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
        }
        if (tool === 'playing_status') {
          return { ok: true, playing: false, scenePath: '', debugPort: adapter };
        }
        return { ok: true };
      },
    async ({ start }) => {
      for (const attempt of [1, 2]) {
        const refused = await start(1_000);
        assert.match(
          text(get(refused.answer, 'refused')),
          new RegExp(
            `belongs to process ${process.pid}, and the editor on this server's bridge is process ${other}\\.`,
          ),
          `start ${attempt} should be refused: ${JSON.stringify(refused.answer)}`,
        );
      }
      assert.equal(plays, 0, 'and the editor is never asked to play');
    },
    { editorPid: other },
  );
}
