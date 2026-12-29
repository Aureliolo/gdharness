import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchAsset, searchAssets } from '../../src/assets/library.js';
import { get } from '../support/json.js';
import { textOf } from '../support/json-rpc.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';
import { buildZip, DEFLATED } from '../support/zip.js';

const AMBIENT = 'https://ambientcg.com/api/v3/assets';
const ZIP = 'https://ambientcg.com/get?file=Bricks_1K-JPG.zip';
const MIRROR = 'https://files.example/Bricks_1K-JPG.zip';

function listing(): Response {
  return Response.json({
    assets: [
      {
        id: 'Bricks',
        title: 'Bricks 1',
        type: 'material',
        downloads: [
          { attributes: '1K-PNG', extension: 'zip', url: 'https://ambientcg.com/png' },
          { attributes: '1K-JPG', extension: 'zip', url: ZIP },
        ],
      },
    ],
  });
}

async function standingIn(
  answer: (address: string) => Response,
  run: (asked: { url: string; agent: string | null }[]) => Promise<void>,
): Promise<void> {
  const real = globalThis.fetch;
  const asked: { url: string; agent: string | null }[] = [];
  globalThis.fetch = Object.assign(
    (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      asked.push({ url, agent: new Headers(init?.headers).get('user-agent') });
      return Promise.resolve(answer(url));
    },
    { preconnect: real.preconnect },
  );
  try {
    await run(asked);
  } finally {
    globalThis.fetch = real;
  }
}

function zipped(names: readonly string[]): Response {
  const zip = buildZip(names.map((name) => ({ name, contents: name, method: DEFLATED })));
  return new Response(new Uint8Array(zip));
}

function served(names: readonly string[]): (address: string) => Response {
  return (address) => {
    if (address.startsWith(AMBIENT)) {
      return listing();
    }
    return address === ZIP
      ? new Response(null, { status: 302, headers: { location: MIRROR } })
      : zipped(names);
  };
}

export async function testAFetchedAssetKeepsOnlyAssetFilesAndNamesItsLicence(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'gdharness-assets-'));
  const folder = join(root, 'assets', 'Bricks');
  try {
    await standingIn(
      served(['Bricks_Color.jpg', 'maps/Normal.png', 'run.gd', 'scene.tscn']),
      async (asked) => {
        const fetched = await fetchAsset('ambientcg/Bricks', '1k', folder);
        assert.deepEqual(fetched.files, ['Bricks_Color.jpg', 'maps/Normal.png', 'SOURCE.txt']);
        assert.deepEqual(fetched.dropped, ['run.gd', 'scene.tscn']);
        assert.equal(readFileSync(join(folder, 'maps', 'Normal.png'), 'utf8'), 'maps/Normal.png');
        assert.equal(existsSync(join(folder, 'run.gd')), false);
        assert.match(
          readFileSync(join(folder, 'SOURCE.txt'), 'utf8'),
          /^Bricks 1 from ambientCG\nhttps:\/\/ambientcg\.com\/a\/Bricks\nLicence: CC0 1\.0 /,
        );
        assert.deepEqual(
          asked.map(({ url, agent }) => [url.split('?')[0], agent]),
          [
            [AMBIENT, 'gdharness'],
            ['https://ambientcg.com/get', 'gdharness'],
            [MIRROR, 'gdharness'],
          ],
        );
        await assert.rejects(fetchAsset('ambientcg/Bricks', '8k', join(root, 'none')), /has no 8k download/);
      },
    );
  } finally {
    sweep(root);
  }
}

export async function testADownloadThatLeavesItsFolderOrDropsHttpsWritesNothing(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'gdharness-assets-'));
  const folder = join(root, 'in', 'Bricks');
  try {
    for (const name of ['../../outside.png', '/outside.png', 'C:\\outside.png']) {
      await standingIn(served(['ok.png', name]), async () => {
        await assert.rejects(fetchAsset('ambientcg/Bricks', '1k', folder), /would leave its folder/, name);
      });
    }
    await standingIn(
      (address) =>
        address.startsWith(AMBIENT) ? listing() : Response.redirect('http://files.example/a.zip', 302),
      async (asked) => {
        await assert.rejects(fetchAsset('ambientcg/Bricks', '1k', folder), /is not an https address/);
        assert.equal(asked.length, 2, 'the plain address is never asked');
      },
    );
    assert.equal(existsSync(join(root, 'in')), false);
    assert.equal(existsSync(join(root, 'outside.png')), false);
  } finally {
    sweep(root);
  }
}

export async function testAssetSearchAnswersOneLibraryWhenTheOtherIsDown(): Promise<void> {
  await standingIn(
    (address) => (address.startsWith(AMBIENT) ? listing() : new Response('down', { status: 503 })),
    async () => {
      const answer = await searchAssets('brick wall', 'texture', 10);
      assert.deepEqual(answer.found, [
        {
          asset: 'ambientcg/Bricks',
          name: 'Bricks 1',
          kind: 'texture',
          page: 'https://ambientcg.com/a/Bricks',
        },
      ]);
      assert.match(answer.unreachable?.join(' ') ?? '', /api\.polyhaven\.com did not give .*HTTP 503/);
    },
  );
  await standingIn(
    (address) =>
      address.startsWith('https://api.polyhaven.com')
        ? Response.json({
            wall: { name: 'Brick Wall', type: 1, tags: ['red'], categories: [], download_count: 1 },
            sky: { name: 'Sky', type: 0, tags: [], categories: [], download_count: 2 },
          })
        : Response.json({ assets: [] }),
    async () => {
      const answer = await searchAssets('brick red', undefined, 10);
      assert.deepEqual(
        answer.found.map((one) => one.asset),
        ['polyhaven/wall'],
      );
    },
  );
}

export async function testFetchAssetRefusesATakenFolderAndAnUnknownNameBeforeAnyDownload(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-assets-project-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  mkdirSync(join(project, 'assets', 'Bricks'), { recursive: true });
  const server = new ServerProcess({ env: { GDHARNESS_PROJECT: project } });
  try {
    await server.initialize('regression-test');
    const call = async (args: Record<string, unknown>): Promise<string> => {
      const answer = await server.request('tools/call', {
        name: 'project_import',
        arguments: { projectPath: project, op: 'fetch_asset', ...args },
      });
      assert.equal(get(answer.result, 'isError'), true);
      return textOf(answer) ?? '';
    };
    assert.match(await call({ asset: 'ambientcg/Bricks' }), /res:\/\/assets\/Bricks already exists/);
    assert.match(await call({ asset: 'kenney/thing' }), /polyhaven\/<id> or ambientcg\/<id>/);
    assert.match(await call({ asset: 'ambientcg/Bricks', into: '../out' }), /resolves outside the project/);
  } finally {
    await server.stop();
    sweep(project);
  }
}
