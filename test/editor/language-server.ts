import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { type Editor, TOOL_TIMEOUT_MS } from '../support/editor/session.js';
import { asArray, asNumber, asObject, asString, get, text } from '../support/json.js';

const LSP_READY_TIMEOUT_MS = 90_000;

function symbolNames(symbols: unknown[]): string[] {
  return symbols.flatMap((symbol) => [
    asString(get(symbol, 'name'), 'name'),
    ...symbolNames(asArray(get(symbol, 'children') ?? [], 'children')),
  ]);
}

function lspMessages(bytes: Buffer): Record<string, unknown>[] {
  const messages: Record<string, unknown>[] = [];
  let at = 0;
  for (;;) {
    const headerEnd = bytes.indexOf('\r\n\r\n', at);
    if (headerEnd < 0) {
      return messages;
    }
    const length = Number(
      /Content-Length: (\d+)/i.exec(bytes.subarray(at, headerEnd).toString('ascii'))?.[1],
    );
    const bodyStart = headerEnd + 4;
    if (!Number.isInteger(length) || bytes.length < bodyStart + length) {
      return messages;
    }
    messages.push(
      asObject(JSON.parse(bytes.subarray(bodyStart, bodyStart + length).toString('utf8')), 'an LSP message'),
    );
    at = bodyStart + length;
  }
}

export async function testTheLspCommandBridgesToTheEditor({ project, lspPort }: Editor): Promise<void> {
  const recorded = readdirSync(join(project, '.godot', 'gdharness-editors')).map((name): unknown =>
    JSON.parse(readFileSync(join(project, '.godot', 'gdharness-editors', name), 'utf8')),
  );
  assert.ok(
    recorded.some((one) => get(one, 'lsp_port') === lspPort && typeof get(one, 'pid') === 'number'),
    `the editor recorded the port it serves: ${JSON.stringify(recorded)}`,
  );
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env['GDHARNESS_LSP_PORT'];
  const bridge = spawnHidden(process.execPath, ['build/cli.js', 'lsp', project, '--wait', '60'], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = Buffer.alloc(0);
  let said = '';
  bridge.stdout.on('data', (chunk: Buffer) => {
    out = Buffer.concat([out, chunk]);
  });
  bridge.stderr.on('data', (chunk: Buffer) => {
    said += String(chunk);
  });
  const ended = new Promise<number | null>((resolveEnd) => {
    bridge.once('exit', (code) => {
      resolveEnd(code);
    });
  });
  try {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { processId: null, rootPath: project, rootUri: pathToFileURL(project).href, capabilities: {} },
    });
    bridge.stdin.write(`Content-Length: ${String(Buffer.byteLength(body))}\r\n\r\n${body}`);
    const until = Date.now() + LSP_READY_TIMEOUT_MS;
    let messages = lspMessages(out);
    while (
      !messages.some((message) => message['id'] === 1) &&
      Date.now() < until &&
      bridge.exitCode === null
    ) {
      await delay(100);
      messages = lspMessages(out);
    }
    const answer = messages.find((message) => message['id'] === 1);
    assert.ok(answer !== undefined, `the editor answered initialize through the bridge: ${said}`);
    assert.equal(typeof get(answer, 'result', 'capabilities'), 'object', JSON.stringify(answer));
    assert.deepEqual(
      messages.filter((message) => message['method'] === 'gdscript_client/changeWorkspace'),
      [],
      'and answered it for this project',
    );
    bridge.stdin.end();
    assert.equal(await ended, 0, `the client ending its input ends the bridge: ${said}`);
  } finally {
    bridge.kill();
  }

  const elsewhere = mkdtempSync(join(tmpdir(), 'gdharness-lsp-elsewhere-'));
  try {
    writeFileSync(join(elsewhere, 'project.godot'), 'config_version=5\n');
    const refused = spawnSyncHidden(
      process.execPath,
      ['build/cli.js', 'lsp', elsewhere, '--port', String(lspPort), '--wait', '0'],
      { encoding: 'utf8', env, timeout: TOOL_TIMEOUT_MS },
    );
    assert.equal(refused.status, 1, refused.stderr);
    assert.equal(refused.stdout, '', 'nothing but LSP traffic goes to standard output');
    assert.match(
      refused.stderr,
      new RegExp(
        `no language server of .+ answered in 0 s\\.\\n {2}port ${String(lspPort)} \\(--port\\): The language server on port ${String(lspPort)} belongs to the editor of .+\\. No editor of .+ answers there\\.`,
      ),
      refused.stderr,
    );
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
}

export async function testLanguageServer({ call, attempt, project }: Editor): Promise<void> {
  const sound = { projectPath: project, scriptPath: 'res://sound.gd' };

  const ready = Date.now() + LSP_READY_TIMEOUT_MS;
  let attempted = await attempt('script_diagnostics', sound);
  while (!attempted.ok && Date.now() < ready) {
    await delay(500);
    attempted = await attempt('script_diagnostics', sound);
  }
  if (!attempted.ok) {
    const symbols = await attempt('script_info', { ...sound, op: 'symbols' });
    assert.fail(
      `the language server never published diagnostics: ${attempted.text}\n` +
        `symbols ${symbols.ok ? 'answered' : 'was refused'}: ${symbols.text.slice(0, 400)}`,
    );
  }

  const clean = await call('script_diagnostics', sound);
  assert.equal(get(clean, 'clean'), true, 'a script that parses should come back clean');
  assert.equal(get(clean, 'errors'), 0);
  assert.equal(get(clean, 'warnings'), 0, 'and with no warnings on it either');
  assert.equal(get(clean, 'checkedBy'), 'language server', JSON.stringify(clean));
  const both = await call('script_diagnostics', {
    projectPath: project,
    scriptPath: ['res://sound.gd', 'res://broken.gd'],
  });
  assert.deepEqual(
    [get(both, 'scriptsChecked'), get(both, 'checkedBy')],
    [2, 'language server'],
    JSON.stringify(both),
  );

  const broken = await call('script_diagnostics', { projectPath: project, scriptPath: 'res://broken.gd' });
  assert.equal(get(broken, 'clean'), false, 'and a script that does not parse should not');
  assert.ok(asNumber(get(broken, 'errors'), 'errors') >= 1, 'with the errors counted');
  assert.match(
    asArray(get(broken, 'diagnostics'), 'diagnostics')
      .map((entry) => asString(get(entry, 'message'), 'message'))
      .join('\n'),
    /Expected parameter name/,
    'and the parser saying what it wanted',
  );

  const symbols = symbolNames(
    asArray(get(await call('script_info', { ...sound, op: 'symbols' }), 'symbols')),
  );
  for (const declared of ['ring', 'count', 'rang']) {
    assert.ok(symbols.includes(declared), `symbols should name ${declared}: ${symbols.join(', ')}`);
  }

  const brokenLines = asArray(get(broken, 'diagnostics'), 'diagnostics').map((entry) => get(entry, 'line'));
  assert.ok(brokenLines.includes(4), `the parse error is answered at line 4: ${JSON.stringify(broken)}`);

  const hover = await call('script_info', { ...sound, op: 'hover', line: 9, character: 7 });
  assert.match(
    text(get(hover, 'hover', 'contents', 'value')),
    /var count: int/,
    'hover should answer with the declaration under the cursor',
  );

  const narrowed = await call('script_info', { ...sound, op: 'completion', line: 10, character: 4 });
  const labels = asArray(get(narrowed, 'completions'), 'completions').map((entry) =>
    asString(get(entry, 'label'), 'label'),
  );
  assert.equal(get(narrowed, 'typed'), 'ra', JSON.stringify(narrowed));
  assert.ok(labels.includes('rang'), `completions should offer the script's own names: ${labels.join(', ')}`);
  assert.ok(
    labels.every((label) => label.toLowerCase().startsWith('ra')),
    `and only what starts with what was typed: ${labels.join(', ')}`,
  );
  assert.equal(get(narrowed, 'total'), labels.length, JSON.stringify(narrowed));

  const everything = await call('script_info', { ...sound, op: 'completion', line: 9, character: 2 });
  const offered = asArray(get(everything, 'completions'), 'completions');
  assert.equal(get(everything, 'typed'), undefined, JSON.stringify(get(everything, 'total')));
  assert.equal(offered.length, 100, `capped at a hundred: ${offered.length}`);
  assert.equal(
    asNumber(get(everything, 'omitted'), 'omitted'),
    asNumber(get(everything, 'total'), 'total') - 100,
    'with the rest counted',
  );

  writeFileSync(
    join(project, 'unseen_base.gd'),
    'class_name UnseenBase\nextends Node\n\nvar health: int = 3\n',
  );
  writeFileSync(join(project, 'unseen_child.gd'), 'extends UnseenBase\n\n\nfunc hit() -> void:\n\tself.\n');
  const child = {
    projectPath: project,
    scriptPath: 'res://unseen_child.gd',
    op: 'completion',
    line: 5,
    character: 7,
  };
  try {
    const blind = await call('script_info', child);
    assert.deepEqual(
      get(blind, 'unseenByEditor'),
      [{ className: 'UnseenBase', path: 'res://unseen_base.gd' }],
      JSON.stringify(blind),
    );
    assert.match(
      text(get(blind, 'unseenNote')),
      /^The editor cannot see UnseenBase yet, though its script declares it/,
    );
    await call('editor_rescan', { projectPath: project });
    const seen = await call('script_info', child);
    const offeredNow = asArray(get(seen, 'completions'), 'completions').map((entry) =>
      asString(get(entry, 'label'), 'label'),
    );
    assert.ok(
      offeredNow.includes('health'),
      `once scanned, the base's members are offered: ${offeredNow.join(', ')}`,
    );
    assert.equal(get(seen, 'unseenByEditor'), undefined, JSON.stringify(get(seen, 'unseenNote')));
  } finally {
    rmSync(join(project, 'unseen_base.gd'), { force: true });
    rmSync(join(project, 'unseen_child.gd'), { force: true });
    await call('editor_rescan', { projectPath: project });
  }
}
