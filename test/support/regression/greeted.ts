import assert from 'node:assert/strict';
import { HELPER_COMPILE_MS } from '../../../src/compiled-helper.js';
import { ASK_TIMEOUT_MS } from '../../../src/process-children.js';
import { get, text } from '../json.js';
import { parseTextContent } from '../json-rpc.js';
import type { ServerProcess } from '../server.js';
import { delay } from './waiting.js';

const UNHEARD_MS = 10_000;

export async function untilGreeted(
  server: ServerProcess,
  project: string,
  editorPid?: number,
): Promise<unknown> {
  const began = Date.now();
  for (;;) {
    await delay(100);
    const status = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    const known =
      text(get(status, 'editor', 'projectPath')) === project &&
      (editorPid === undefined || get(status, 'editor', 'editorPid') === editorPid);
    if (known) {
      return status;
    }
    // The server names an editor only once it has read its command line, which starts a cold helper.
    const identifying = get(status, 'editor', 'identifying') === true;
    if (Date.now() - began >= (identifying ? HELPER_COMPILE_MS + ASK_TIMEOUT_MS : UNHEARD_MS)) {
      assert.fail(
        `the fixture editor of ${project} should have reached the server, or this proves nothing. editor_status answered ${JSON.stringify(status)}, and the server said:\n${server.stderr.slice(-4000)}`,
      );
    }
  }
}
