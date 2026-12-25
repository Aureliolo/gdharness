import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cacheHome } from '../../src/cache-home.js';
import { CACHE_MS, cacheFile, isNewer, registryFor, UpdateCheck } from '../../src/update-check.js';
import { asArray, get } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { sweep } from '../support/sweep.js';

export function testVersionOrdering(): void {
  const newer: [string, string][] = [
    ['0.4.3', '0.4.2'],
    ['0.5.0', '0.4.9'],
    ['1.0.0', '0.99.99'],
    ['0.4.10', '0.4.9'],
    ['1.0.0', '1.0.0-rc.1'],
  ];
  for (const [candidate, current] of newer) {
    assert.ok(isNewer(candidate, current), `${candidate} should count as newer than ${current}`);
  }
  const notNewer: [string, string][] = [
    ['0.4.2', '0.4.2'],
    ['0.4.1', '0.4.2'],
    ['0.4.2-rc.1', '0.4.2'],
    ['0.4.2+build.7', '0.4.2'],
    ['0.9.9', '1.0.0'],
  ];
  for (const [candidate, current] of notNewer) {
    assert.ok(!isNewer(candidate, current), `${candidate} should not count as newer than ${current}`);
  }
}

export function testAStaleUpdateAnswerIsNotHandedOut(): void {
  const home = mkdtempSync(join(tmpdir(), 'gdharness-stale-notice-'));
  const environment = {
    HOME: home,
    LOCALAPPDATA: home,
    XDG_CACHE_HOME: home,
    GDHARNESS_NO_UPDATE_CHECK: '',
  };
  const seed = (checkedAt: number): void => {
    writeFileSync(cacheFile(environment), JSON.stringify({ checkedAt, latest: '99.9.9' }), 'utf8');
  };
  const window = CACHE_MS;
  const pending = (): Promise<string | null> =>
    new Promise<string | null>(() => {
      // Never settles.
    });

  try {
    seed(Date.now());
    const fresh = new UpdateCheck('0.1.0', environment, pending);
    fresh.refresh();
    assert.equal(fresh.notice()?.latest, '99.9.9', 'an answer still inside the window is reported');

    seed(Date.now() - window - 60_000);
    const stale = new UpdateCheck('0.1.0', environment, pending);
    assert.equal(
      stale.notice()?.latest,
      '99.9.9',
      'the cache is read at construction, which is what makes it available to say',
    );
    stale.refresh();
    assert.equal(stale.notice(), null, 'and it is withheld once a refresh for it is in flight');
  } finally {
    sweep(home);
  }
}

export async function testAFreshServerAsksRatherThanInheritingAnAnswer(): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gdharness-fresh-ask-'));
  const environment = {
    HOME: home,
    LOCALAPPDATA: home,
    XDG_CACHE_HOME: home,
    GDHARNESS_NO_UPDATE_CHECK: '',
  };

  try {
    writeFileSync(
      cacheFile(environment),
      JSON.stringify({ checkedAt: Date.now(), latest: '0.13.34' }),
      'utf8',
    );

    let asks = 0;
    const registry = (): Promise<string | null> => {
      asks += 1;
      return Promise.resolve('0.13.36');
    };
    const check = new UpdateCheck('0.13.34', environment, registry);

    assert.equal(check.notice(), null, 'the inherited answer is not newer, so there is nothing to say');
    check.refresh();
    assert.equal(asks, 1, 'and the server asks anyway, because it has just started');

    await new Promise((settle) => {
      setTimeout(settle, 0);
    });
    assert.equal(check.notice()?.latest, '0.13.36', 'the release published since is what it reports');

    check.refresh();
    assert.equal(asks, 1, 'and a second call inside the window asks nothing further');
  } finally {
    sweep(home);
  }
}

export function testTheUpdateWindowTracksHowOftenThisShips(): void {
  assert.ok(
    CACHE_MS <= 15 * 60 * 1000,
    `an answer stands for ${Math.round(CACHE_MS / 60_000)} minutes, which is longer than the gap ` +
      'between releases here; a session would miss most of them',
  );
  assert.ok(CACHE_MS >= 60 * 1000, 'but not so short that it asks on every other call');
}

export function testTheRegistryIsHttpsOrNpm(): void {
  const npm = 'https://registry.npmjs.org/gdharness/latest';
  assert.equal(registryFor({}), npm, 'nothing named is npm');
  assert.equal(registryFor({ GDHARNESS_REGISTRY: '' }), npm, 'and so is an empty one');
  assert.equal(
    registryFor({ GDHARNESS_REGISTRY: 'https://npm.inside.example/' }),
    'https://npm.inside.example/gdharness/latest',
    'an https mirror is asked instead, for the same document',
  );
  for (const wrong of ['http://npm.inside.example', 'file:///etc/passwd', 'npm.inside.example', '::']) {
    assert.equal(registryFor({ GDHARNESS_REGISTRY: wrong }), npm, `${wrong} falls back to npm`);
  }
}

export function testAMirrorWithAQueryOrFragmentStillNamesTheDocument(): void {
  const at = (named: string): string => registryFor({ GDHARNESS_REGISTRY: named });
  assert.equal(
    at('https://npm.inside.example/?token=abc'),
    'https://npm.inside.example/gdharness/latest?token=abc',
  );
  assert.equal(at('https://npm.inside.example/#frag'), 'https://npm.inside.example/gdharness/latest');
  assert.equal(
    at('https://npm.inside.example/npm/?a=1'),
    'https://npm.inside.example/npm/gdharness/latest?a=1',
  );
  assert.equal(at('https://npm.inside.example/npm//'), 'https://npm.inside.example/npm/gdharness/latest');
  assert.equal(at('https://npm.inside.example:8443'), 'https://npm.inside.example:8443/gdharness/latest');
}

export function testPrereleasesAndALeadingVOrderAsSemanticVersionsDo(): void {
  const newer: [string, string][] = [
    ['1.3.10', '1.3.9'],
    ['v1.3.10', '1.3.9'],
    ['1.3.10', 'v1.3.9'],
    ['v2.0.0', 'v1.9.9'],
    ['1.0.0-rc.2', '1.0.0-rc.1'],
    ['1.0.0-rc.10', '1.0.0-rc.9'],
    ['1.0.0-beta', '1.0.0-alpha'],
    ['1.0.0-rc.1', '1.0.0-rc'],
    ['1.0.0-alpha.beta', '1.0.0-alpha.1'],
    ['1.0.0', '1.0.0-rc.1'],
    ['0.1.0', 'dev'],
    [' 1.3.10', '1.3.9'],
  ];
  for (const [candidate, current] of newer) {
    assert.equal(isNewer(candidate, current), true, `${candidate} is newer than ${current}`);
    assert.equal(isNewer(current, candidate), false, `and ${current} is not newer than ${candidate}`);
  }
  for (const same of [
    ['1.0.0-rc.1', '1.0.0-rc.1'],
    ['1.2.3+b2', '1.2.3+b1'],
    ['v1.2.3', '1.2.3'],
  ] as const) {
    assert.equal(isNewer(same[0], same[1]), false, `${same[0]} is not newer than ${same[1]}`);
  }
}

export async function testTheUpdateCheckKeepsItsCacheWithTheOthersAndDistrustsAFutureAnswer(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-update-folder-'));
  try {
    const environment = {
      XDG_CACHE_HOME: join(root, 'xdg'),
      LOCALAPPDATA: join(root, 'local'),
      HOME: join(root, 'home'),
      GDHARNESS_NO_UPDATE_CHECK: '',
    };
    assert.equal(
      cacheFile(environment),
      join(cacheHome(environment), 'update-check.json'),
      'the file is in the folder the cache owner names, with both variables set',
    );
    const off = { ...environment, XDG_CACHE_HOME: join(root, 'off-xdg'), GDHARNESS_NO_UPDATE_CHECK: '1' };
    const quiet = new UpdateCheck('0.1.0', off, () => Promise.resolve(null));
    quiet.refresh();
    assert.equal(existsSync(join(root, 'off-xdg')), false, 'a check that is off makes no cache folder');
    assert.equal(quiet.notice(), null);

    let asks = 0;
    const down = (): Promise<string | null> => {
      asks += 1;
      return Promise.resolve(null);
    };
    const settle = (): Promise<void> =>
      new Promise((done) => {
        setTimeout(done, 0);
      });
    const now = Date.now();
    writeFileSync(
      cacheFile(environment),
      JSON.stringify({ checkedAt: now + 365 * 24 * 3600_000, latest: '99.9.9' }),
    );
    const check = new UpdateCheck('0.1.0', environment, down);
    check.refresh(now);
    await settle();
    assert.equal(asks, 1, 'the first ask is made');
    assert.equal(
      check.notice(now)?.latest,
      '99.9.9',
      'and the kept one is still named while the registry is down',
    );
    check.refresh(now + 3 * 3600_000);
    await settle();
    assert.equal(asks, 2, "asked again once the retry window has passed, not only at the answer's date");

    let lookups = 0;
    const good = new UpdateCheck('0.1.0', environment, () => {
      lookups += 1;
      return Promise.resolve('99.9.9');
    });
    good.refresh(Date.now());
    await settle();
    good.refresh(Date.now() - 2 * 3600_000);
    await settle();
    assert.equal(lookups, 2, 'a clock set back two hours does not hold the asking off until it catches up');

    asks = 0;
    const failing = new UpdateCheck('0.1.0', { ...environment, XDG_CACHE_HOME: join(root, 'other') }, down);
    failing.refresh(now);
    await settle();
    failing.refresh(now - 2 * 3600_000);
    await settle();
    assert.equal(asks, 2, 'a retry window dated by a clock set back is not waited out');
  } finally {
    sweep(root);
  }
}

export async function testARegistryThatIsDownIsAskedOnADoublingWindow(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-update-retry-'));
  try {
    const environment = { XDG_CACHE_HOME: root, GDHARNESS_NO_UPDATE_CHECK: '' };
    const settle = (): Promise<void> =>
      new Promise((done) => {
        setTimeout(done, 0);
      });
    for (const failure of [
      (): Promise<string | null> => Promise.resolve(null),
      (): Promise<string | null> => Promise.reject(new Error('the registry is down')),
    ]) {
      let asks = 0;
      const check = new UpdateCheck('0.1.0', environment, () => {
        asks += 1;
        return failure();
      });
      const base = Date.now() + 10 * 24 * 3600_000;
      const at = async (seconds: number): Promise<number> => {
        check.refresh(base + seconds * 1000);
        await settle();
        return asks;
      };
      assert.equal(await at(0), 1, 'the first ask is made');
      assert.equal(await at(29), 1, 'nothing is asked inside the first window of thirty seconds');
      assert.equal(await at(30), 2, 'and the second is asked as it ends');
      assert.equal(await at(89), 2, 'the window then doubles, so nothing is asked inside sixty seconds');
      assert.equal(await at(90), 3, 'and the third is asked as that ends');
      assert.equal(await at(90 + 119), 3, 'and the next window is one hundred and twenty seconds');
      assert.equal(await at(90 + 120), 4);
    }
  } finally {
    sweep(root);
  }
}

export async function testUpdateNoticeRidesOnAnAnswer(): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gdharness-update-home-'));
  const environment = {
    HOME: home,
    LOCALAPPDATA: home,
    XDG_CACHE_HOME: home,
    GDHARNESS_NO_UPDATE_CHECK: '',
    GDHARNESS_REGISTRY: 'https://127.0.0.1:1',
  };
  try {
    writeFileSync(
      cacheFile(environment),
      JSON.stringify({ checkedAt: Date.now(), latest: '99.9.9' }),
      'utf8',
    );
    await withStdioServer(async (_call, request) => {
      const carrying = await request('tools/call', { name: 'editor_status', arguments: {} });
      const first = textOf(carrying) ?? '';
      assert.match(first, /update_available/, 'the first answer should carry the notice');
      assert.match(first, /99\.9\.9/, 'naming the version that is out');
      assert.match(first, /releases\/tag\/v99\.9\.9/, 'and where the notes for it are');
      assert.match(
        first,
        /(?:npx -y|bunx) gdharness@99\.9\.9 upgrade/,
        'and the command that takes it, spelled for this runtime',
      );
      assert.doesNotMatch(first, /upgrade <project>/, 'without a placeholder path to fill in');
      const block = asArray(get(carrying, 'result', 'content'))
        .map((one) => String(get(one, 'text')))
        .find((one) => one.includes('"update_available"'));
      const told = get(JSON.parse(block ?? '{}'), 'update_available', 'what_to_do');
      assert.match(String(told), /only with their agreement: a yes now, or a standing instruction of theirs/);
      assert.match(String(told), /Without either, offer it and wait/);

      const answer = parseTextContent(carrying);
      assert.ok(
        isRecord(answer) && isRecord(answer['editor']) && isRecord(answer['godot']),
        `the answer under the notice should still be readable: ${first}`,
      );

      const again = await request('tools/call', { name: 'editor_status', arguments: {} });
      const second = textOf(again) ?? '';
      const payload = parseTextContent(again);
      assert.ok(
        isRecord(payload) && isRecord(payload['editor']) && isRecord(payload['godot']),
        `the second answer should still be an editor_status answer: ${second}`,
      );
      assert.doesNotMatch(second, /update_available/, 'and it should not repeat the notice');
    }, environment);
  } finally {
    sweep(home);
  }
}

export async function testUpdateCheckHasAnOffSwitch(): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gdharness-update-off-'));
  const environment = {
    HOME: home,
    LOCALAPPDATA: home,
    XDG_CACHE_HOME: home,
    GDHARNESS_NO_UPDATE_CHECK: '1',
  };
  try {
    writeFileSync(
      cacheFile(environment),
      JSON.stringify({ checkedAt: Date.now(), latest: '99.9.9' }),
      'utf8',
    );
    await withStdioServer(async (_call, request) => {
      const answered = await request('tools/call', { name: 'editor_status', arguments: {} });
      const said = textOf(answered) ?? '';
      const payload = parseTextContent(answered);
      assert.ok(
        isRecord(payload) && isRecord(payload['editor']) && isRecord(payload['godot']),
        `editor_status should still answer with the switch on: ${said}`,
      );
      assert.doesNotMatch(
        said,
        /update_available/,
        'GDHARNESS_NO_UPDATE_CHECK should stop the notice as well as the request',
      );
    }, environment);
  } finally {
    sweep(home);
  }
}
