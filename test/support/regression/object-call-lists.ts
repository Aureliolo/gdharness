import assert from 'node:assert/strict';
import { asArray, asObject, get } from '../json.js';
import { parseTextContent, textOf } from '../json-rpc.js';
import type { ObjectCallRun } from './object-call-run.js';
import { ENGINE_CALL_TIMEOUT_MS } from './played-games.js';

export async function assertListsAndMapsAreReadAndCalledThroughTheirNames({
  server,
}: ObjectCallRun): Promise<void> {
  const tool = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ parsed: unknown; said: string }> => {
    const response = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
    return { parsed: parseTextContent(response), said: textOf(response) ?? '' };
  };
  const read = async (property: string): Promise<{ parsed: unknown; said: string }> =>
    await tool('runtime_inspect', { op: 'property', nodePath: '/root/Main', property });
  assert.equal(get((await read('items:size()')).parsed, 'value'), 5, (await read('items:size()')).said);
  assert.equal(get((await read('board:size()')).parsed, 'value'), 0, 'an empty list has a size too');
  assert.deepEqual(get((await read('by_name:keys()')).parsed, 'value'), ['head'], 'a map answers its keys');
  const ledgerOrder = ['zeta', 'alpha', 'mid'];
  assert.deepEqual(Object.keys(asObject(get((await read('ledger')).parsed, 'value'))), ledgerOrder);
  assert.deepEqual(get((await read('ledger:keys()')).parsed, 'value'), ledgerOrder, 'as keys() lists it');
  assert.match((await read('board:back()')).said, /is an empty list, so it has no back\(\)/);
  assert.match((await read('items:clear()')).said, /not one of the calls a path makes on one/);
  assert.equal(get((await read('items:size()')).parsed, 'value'), 5, 'and the refused call changed nothing');

  assert.equal(get((await read('names:1')).parsed, 'value'), 'Bram', (await read('names:1')).said);
  assert.equal(get((await read('names:size()')).parsed, 'value'), 2, 'a packed list answers its size');
  assert.match((await read('names:9')).said, /names is a packed list of 2, so there is no 9 in it/);
  assert.match((await read('names:sort()')).said, /not one of the calls a path makes on one.*size\(\)/);
  assert.deepEqual(
    get((await read('sign:to_utf32_buffer():to_int32_array()')).parsed, 'value'),
    [105, 110, 160, 50],
    (await read('sign:to_utf32_buffer():to_int32_array()')).said,
  );
  assert.equal(get((await read('sign:length()')).parsed, 'value'), 4, (await read('sign:length()')).said);
  assert.match(
    (await read('sign:0')).said,
    /sign is a string, so a path makes only calls on it, which read it and take no arguments: length\(\), /,
  );
  assert.match((await read('sign:sort()')).said, /sign is a string, and sort\(\) is not one of the calls/);
  const bytes = (await read('sign:to_utf8_buffer():to_byte_array()')).said;
  assert.match(
    bytes,
    /is a packed list, and to_byte_array\(\) is not one of the calls .*to_int32_array\(\)/,
    bytes,
  );
  assert.doesNotMatch(bytes, /: [^;]*to_byte_array\(\)/, bytes);
  const upper = await tool('runtime_invoke', {
    op: 'call',
    nodePath: '/root/Main',
    method: 'sign:to_upper()',
  });
  assert.equal(get(upper.parsed, 'result'), 'IN 2', upper.said);
  const renamed = await tool('runtime_invoke', {
    op: 'set',
    nodePath: '/root/Main',
    property: 'names:0',
    value: 'Cass',
  });
  assert.equal(get(renamed.parsed, 'new_value'), 'Cass', renamed.said);
  assert.deepEqual(
    get((await read('names')).parsed, 'value'),
    ['Cass', 'Bram'],
    'an element written through a path is written into the list the game holds',
  );
  const call = (method: string, args: unknown[]): Promise<{ parsed: unknown; said: string }> =>
    tool('runtime_invoke', { op: 'call', nodePath: '/root/Main', method, args });
  const appended = (await call('board:append', [7])).said;
  assert.match(
    appended,
    /append\(\) changes the list: to change it, give \/root\/Main:board its new value whole with runtime_invoke set, property board, or call a method of the game that changes it/,
    appended,
  );
  assert.doesNotMatch(appended, /on the element/, appended);
  const given = await tool('runtime_invoke', {
    op: 'set',
    nodePath: '/root/Main',
    property: 'board',
    value: [7],
  });
  assert.deepEqual(get(given.parsed, 'new_value'), [7], given.said);
  assert.deepEqual(get((await read('board')).parsed, 'value'), [7], 'and the write it names takes');
  await tool('runtime_invoke', { op: 'set', nodePath: '/root/Main', property: 'board', value: [] });
  assert.deepEqual(get((await read('board')).parsed, 'value'), [], 'the board is emptied again');
  const lookedIn = (await call('ledger:has', ['zeta'])).said;
  assert.match(
    lookedIn,
    /To look in the map with has\(\), read \/root\/Main:ledger whole with runtime_inspect property, property ledger, and look in what comes back/,
    lookedIn,
  );
  const copied = (await call('ledger:duplicate():erase', ['zeta'])).said;
  assert.match(
    copied,
    /erase\(\) changes the map: to change it, call a method of the game that changes it, since \/root\/Main:ledger:duplicate\(\) is returned by a call/,
    copied,
  );
  const elementWise = (await call('names:to_upper', [])).said;
  assert.match(elementWise, /is called on the element, as in \/root\/Main:names:0:to_upper/, elementWise);
  assert.equal(get((await call('names:0:to_upper()', [])).parsed, 'result'), 'CASS', 'as that names it');

  const tree = async (depth: unknown): Promise<{ parsed: unknown; said: string }> =>
    await tool('runtime_inspect', { op: 'tree', nodePath: '/root', depth, properties: ['name'] });
  const alone = await tree(0);
  assert.equal(get(alone.parsed, 'root', 'path'), '/root', alone.said);
  assert.equal(get(alone.parsed, 'root', 'children'), undefined, `depth 0 has no children: ${alone.said}`);
  const oneLevel = await tree(1);
  const children = asArray(get(oneLevel.parsed, 'root', 'children'));
  assert.ok(children.length > 0, `depth 1 lists the children: ${oneLevel.said}`);
  assert.ok(
    children.every((child) => get(child, 'children') === undefined),
    `and nothing under them: ${oneLevel.said}`,
  );
  assert.match((await tree(-1)).said, /runtime_inspect takes depth of 0 or more, not -1\./);

  const waitFor = async (timeoutMs: number): Promise<unknown> =>
    (
      await tool('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        property: 'board:size()',
        value: 1,
        timeoutMs,
      })
    ).parsed;
  const unmet = await waitFor(500);
  assert.equal(get(unmet, 'met'), false, `a list still empty is not waited out: ${JSON.stringify(unmet)}`);
  await tool('runtime_invoke', { op: 'set', nodePath: '/root/Main', property: 'board', value: [7] });
  const met = await waitFor(5_000);
  assert.equal(
    get(met, 'met'),
    true,
    `a wait on a list's size is met when it gets there: ${JSON.stringify(met)}`,
  );
}
