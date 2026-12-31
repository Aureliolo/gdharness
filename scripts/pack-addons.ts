import { createHash } from 'node:crypto';
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { installAddons } from '../src/setup.js';

const README = `# gdharness

Lets an AI coding agent play, test and debug your Godot game. You need Godot 4.7 or 4.8 and Node 22 or newer.

An agent needs the gdharness server to use these addons. In a terminal, go to your project folder and run:

    npx -y gdharness@latest setup

Setup connects your MCP client, turns the plugins on and brings the addons to the version of the server.

Guide and tool list: https://aureliolo.github.io/gdharness

Licensed under the MIT licence, see LICENSE in this folder.
`;

// Every entry is dated 1980-01-01, the first day a zip can name, so the bytes depend on the files alone.
const DOS_DATE = 0x21;
const MADE_BY_UNIX = (3 << 8) | 20;
const REGULAR_FILE = (0o100644 << 16) >>> 0;
const DEFLATED = 8;

function zipOf(entries: ReadonlyArray<readonly [string, Buffer]>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [entryName, contents] of entries) {
    const name = Buffer.from(entryName, 'utf8');
    const body = deflateRawSync(contents, { level: 9 });

    // Version needed, flags, method, time, date, CRC, both sizes, name length and extra length.
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0);
    shared.writeUInt16LE(DEFLATED, 4);
    shared.writeUInt16LE(DOS_DATE, 8);
    shared.writeUInt32LE(crc32(contents), 10);
    shared.writeUInt32LE(body.length, 14);
    shared.writeUInt32LE(contents.length, 18);
    shared.writeUInt16LE(name.length, 22);

    const local = Buffer.alloc(4);
    local.writeUInt32LE(0x04034b50);
    locals.push(local, shared, name, body);

    const central = Buffer.alloc(6);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(MADE_BY_UNIX, 4);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(REGULAR_FILE, 6);
    tail.writeUInt32LE(offset, 10);
    centrals.push(central, shared, tail, name);

    offset += local.length + shared.length + name.length + body.length;
  }

  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

// The addons are installed into an empty project first, so they carry the marks `setup` writes.
export async function packAddons(addons: string, licence: string, archivePath: string): Promise<void> {
  const project = await mkdtemp(path.join(os.tmpdir(), 'gdharness-addon-zip-'));
  try {
    installAddons(project, addons);
    const editor = path.join(project, 'addons', 'gdharness_editor');
    await cp(licence, path.join(editor, 'LICENSE'));
    await writeFile(path.join(editor, 'README.md'), README, 'utf8');

    const names = (await readdir(project, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(project, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
      .toSorted();
    const entries = await Promise.all(
      names.map(async (name) => [name, await readFile(path.join(project, name))] as const),
    );

    const archive = zipOf(entries);
    await writeFile(archivePath, archive);
    const checksum = createHash('sha256').update(archive).digest('hex');
    await writeFile(`${archivePath}.sha256`, `${checksum}  ${path.basename(archivePath)}\n`, 'utf8');
  } finally {
    await rm(project, { recursive: true, force: true });
  }
}
