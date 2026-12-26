import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { announcementPath, readAnnouncement } from '../../src/bridge-announce.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { FAILED_TOP_UP } from '../support/failed-top-up.js';
import { asNumber, get } from '../support/json.js';
import { isRecord, parseTextContent } from '../support/json-rpc.js';
import { delay } from '../support/regression/waiting.js';
import { PORT_BAND, reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

const SUPERSEDED_LIMIT_MS = 30_000;

export async function testASupersededServerGivesUpTheBridgeAndKeepsServing(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-superseded-'));
  const announced = announcementPath(project);
  const port = await reservePort();
  const env = { GDHARNESS_PROJECT: project, GDHARNESS_BRIDGE_PORT: String(port) };

  const first = new ServerProcess({ env });
  let second: ServerProcess | null = null;
  try {
    await first.initialize('regression-test');
    const mine = readAnnouncement(announced);
    assert.ok(mine, 'the first server should announce, or this proves nothing');
    assert.equal(mine.port, port, 'on the port it was configured with');

    second = new ServerProcess({ env });
    await second.initialize('regression-test');
    const theirs = readAnnouncement(announced);
    assert.notEqual(theirs?.pid, mine.pid, 'the second server should take the announcement over');

    const refused = async (): Promise<boolean> =>
      String(
        get(
          await first.request('tools/call', { name: 'editor_rescan', arguments: { projectPath: project } }),
          'result',
          'content',
          0,
          'text',
        ),
      ).includes('gave the editor bridge');
    let stoodDown = false;
    for (let waited = 0; waited < SUPERSEDED_LIMIT_MS && !stoodDown; waited += 250) {
      await delay(250);
      stoodDown = await refused();
    }
    assert.ok(
      stoodDown,
      `the superseded server should have given up the bridge within ${SUPERSEDED_LIMIT_MS}ms`,
    );
    assert.equal(first.exited, false, 'and carries on serving');

    assert.equal(
      readAnnouncement(announced)?.pid,
      theirs?.pid,
      'and leaves the live announcement where the editor reads it',
    );
    assert.equal(second.exited, false, 'while the server that replaced it carries on');

    const replacement = second;
    const editorOf = async (): Promise<unknown> =>
      get(
        parseTextContent(await replacement.request('tools/call', { name: 'editor_status', arguments: {} })),
        'editor',
      );
    let status = await editorOf();
    for (let waited = 0; get(status, 'bridgeHandover') !== undefined && waited < 20_000; waited += 250) {
      await delay(250);
      status = await editorOf();
    }
    assert.equal(
      get(status, 'port'),
      port,
      `the replacement took the configured port: ${JSON.stringify(status)}`,
    );
    assert.equal(get(status, 'portWanted'), undefined, JSON.stringify(status));
    assert.equal(readAnnouncement(announced)?.port, port, 'and announces that port');
  } finally {
    await first.stop();
    await second?.stop();
    sweep(project);
  }
}

export async function testATestServerTakesNoRealEditorsPort(): Promise<void> {
  const server = new ServerProcess();
  try {
    await server.initialize('regression-test');
    const status = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    const bridge = asNumber(
      get(status, 'editor', 'port'),
      `the bridge is on a port: ${JSON.stringify(status)}`,
    );
    assert.notEqual(bridge, 6505, 'and not the default a real editor dials');
    assert.ok(
      bridge >= PORT_BAND.first && bridge <= PORT_BAND.last,
      `and from the band, which no port-zero listener is handed: ${bridge}`,
    );
  } finally {
    await server.stop();
  }
  const ran = spawnSyncHidden(process.execPath, [FAILED_TOP_UP], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(ran.status, 0, `the failed top-up script ends cleanly: ${ran.stderr}`);
  const parsed: unknown = JSON.parse(ran.stdout.trim().split('\n').at(-1) ?? '{}');
  assert.ok(isRecord(parsed), `the script printed its result: ${ran.stdout}`);
  const told = parsed;
  assert.equal(told['unhandled'], 0, `a failed background top-up ends no run: ${ran.stdout}`);
  const taken = told['taken'];
  assert.ok(Array.isArray(taken) && taken.length === 24, `the pool gave its 24 numbers: ${ran.stdout}`);
  assert.ok(
    taken.every((port) => typeof port === 'number' && port >= PORT_BAND.first && port <= PORT_BAND.last),
    `and each from the band: ${ran.stdout}`,
  );
  assert.match(
    String(told['said']),
    /top-up failed: port 1120 /,
    'an empty pool names the top-up that failed',
  );
  assert.equal(told['next'], 1121, 'and a kept failure rejects no later reservation');
}
