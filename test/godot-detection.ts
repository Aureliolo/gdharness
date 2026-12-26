import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';

import { godotCandidates, scanDirectoryForGodotBinaries } from '../src/detection.js';
import { GodotLocator } from '../src/godot-path.js';
import { sweep } from './support/sweep.js';

function testIgnoresEmptyAndMissingDirectories() {
  assert.deepEqual(scanDirectoryForGodotBinaries('', 'linux'), [], 'empty directory returns no candidates');
  assert.deepEqual(
    scanDirectoryForGodotBinaries('/nonexistent/path/xyz', 'linux'),
    [],
    'missing directory returns no candidates',
  );
}

function testDetectsVersionedWindowsBinaries() {
  const dir = mkdtempSync(join(tmpdir(), 'gdharness-detect-win-'));
  try {
    writeFileSync(join(dir, 'Godot_v4.4.1-stable_win64.exe'), '');
    writeFileSync(join(dir, 'Godot_v4.3-stable_win64.exe'), '');
    writeFileSync(join(dir, 'notepad.exe'), '');
    writeFileSync(join(dir, 'readme.txt'), '');

    const result = scanDirectoryForGodotBinaries(dir, 'win32');
    assert.equal(result.length, 2, 'should find both Godot exe files');
    assert.ok(
      result.every((p) => /\.exe$/i.test(p)),
      'all win32 candidates must be .exe',
    );
    assert.ok(
      result.some((p) => p.includes('Godot_v4.4.1-stable_win64.exe')),
      'should include the versioned 4.4.1 binary',
    );
    assert.ok(!result.some((p) => p.includes('notepad.exe')), 'should not include non-Godot executables');
  } finally {
    sweep(dir);
  }
}

function testDetectsVersionedLinuxBinaries() {
  const dir = mkdtempSync(join(tmpdir(), 'gdharness-detect-linux-'));
  try {
    writeFileSync(join(dir, 'godot_v4.4.1-stable_linux.x86_64'), '');
    writeFileSync(join(dir, 'godot4'), '');
    writeFileSync(join(dir, 'godot'), '');
    writeFileSync(join(dir, 'unrelated_tool'), '');

    const result = scanDirectoryForGodotBinaries(dir, 'linux');
    assert.equal(result.length, 3, 'should find all godot-prefixed binaries');
    assert.ok(
      result.some((p) => p.includes('godot_v4.4.1-stable_linux.x86_64')),
      'should include the versioned linux binary',
    );
    assert.ok(!result.some((p) => p.includes('unrelated_tool')), 'should not include non-godot files');
  } finally {
    sweep(dir);
  }
}

function testNewestFirstOrdering() {
  const dir = mkdtempSync(join(tmpdir(), 'gdharness-detect-order-'));
  try {
    writeFileSync(join(dir, 'Godot_v4.0-stable_win64.exe'), 'old');
    const past = new Date(Date.now() - 120_000);
    utimesSync(join(dir, 'Godot_v4.0-stable_win64.exe'), past, past);

    writeFileSync(join(dir, 'Godot_v4.4.1-stable_win64.exe'), 'new');

    const result = scanDirectoryForGodotBinaries(dir, 'win32');
    assert.equal(result.length, 2, 'both binaries found');
    assert.ok(
      result[0]?.includes('Godot_v4.4.1-stable_win64.exe'),
      `newest binary should be returned first, got: ${result[0]}`,
    );
  } finally {
    sweep(dir);
  }
}

function layDown(dir: string, names: readonly string[]) {
  for (const [index, name] of names.entries()) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
    const at = new Date(Date.now() - (index + 1) * 60_000);
    utimesSync(path, at, at);
  }
}

function testOnlyEnginesAreListedNotInstallersTemplatesOrArchives() {
  const dir = mkdtempSync(join(tmpdir(), 'gdharness-detect-only-'));
  try {
    layDown(dir, [
      'godot-export-templates-installer.exe',
      'GodotSteamSetup.exe',
      'Godots.exe',
      'Godot_v4.4.1-stable_win64_console.exe',
      'Godot_v4.4.1-stable_win64.exe',
      'Godot_v4.3-stable_mono_win64.exe',
      'godot4.exe',
      'Godot_v4.4.1-stable_export_templates.tpz',
      'godot-4.4.1-stable.tar.xz',
      'godot-build.sh',
      'godot.png',
      'Godot_v4.4.1-stable_linux.x86_64',
    ]);
    assert.deepEqual(
      scanDirectoryForGodotBinaries(dir, 'win32').map((path) => basename(path)),
      ['Godot_v4.4.1-stable_win64.exe', 'Godot_v4.3-stable_mono_win64.exe', 'godot4.exe'],
      'win32 lists the engines only, and the plain program stands in for its console wrapper',
    );
    assert.deepEqual(
      scanDirectoryForGodotBinaries(dir, 'linux').map((path) => basename(path)),
      ['Godot_v4.4.1-stable_linux.x86_64'],
      'linux lists the engine, not the archive, the template pack, the script or the picture',
    );
  } finally {
    sweep(dir);
  }
}

function testAConsoleWrapperIsListedOnlyWhenThePlainProgramIsMissing() {
  const dir = mkdtempSync(join(tmpdir(), 'gdharness-detect-console-'));
  try {
    layDown(dir, ['Godot_v4.7.2-stable_win64_console.exe', 'Godot_v4.7.2-stable_win64.exe']);
    assert.deepEqual(
      scanDirectoryForGodotBinaries(dir, 'win32').map((path) => basename(path)),
      ['Godot_v4.7.2-stable_win64.exe'],
      'the newer wrapper does not come first',
    );
    const alone = mkdtempSync(join(tmpdir(), 'gdharness-detect-console-alone-'));
    try {
      layDown(alone, ['Godot_v4.7.2-stable_win64_console.exe', 'Godot_v4.6-stable_win64_console.exe']);
      assert.deepEqual(
        scanDirectoryForGodotBinaries(alone, 'win32').map((path) => basename(path)),
        ['Godot_v4.7.2-stable_win64_console.exe', 'Godot_v4.6-stable_win64_console.exe'],
        'and is kept when it is all there is',
      );
    } finally {
      sweep(alone);
    }
  } finally {
    sweep(dir);
  }
}

function testMacAppBundlesAreFoundByTheirProgram() {
  const dir = mkdtempSync(join(tmpdir(), 'gdharness-detect-mac-'));
  try {
    layDown(dir, [
      'Godot_mono.app/Contents/MacOS/Godot',
      'Godot_v4.4.1.app/Contents/MacOS/Godot',
      'Godot_empty.app/Contents/Resources/x',
    ]);
    assert.deepEqual(
      scanDirectoryForGodotBinaries(dir, 'darwin')
        .map((path) => relative(dir, path).replaceAll('\\', '/'))
        .toSorted(),
      ['Godot_mono.app/Contents/MacOS/Godot', 'Godot_v4.4.1.app/Contents/MacOS/Godot'],
      'a bundle with a program is listed by the program, one without is not',
    );
  } finally {
    sweep(dir);
  }
}

function testIgnoresDirectoriesMatchingPattern() {
  const dir = mkdtempSync(join(tmpdir(), 'gdharness-detect-dir-'));
  try {
    mkdirSync(join(dir, 'Godot_temp'));
    writeFileSync(join(dir, 'Godot_v4.4.1-stable_win64.exe'), '');

    const result = scanDirectoryForGodotBinaries(dir, 'win32');
    assert.equal(result.length, 1, 'should only return files, not directories');
    assert.ok(result[0]?.includes('Godot_v4.4.1-stable_win64.exe'));
  } finally {
    sweep(dir);
  }
}

function testDownloadsAreTriedAfterTheConventionalPaths() {
  const home = mkdtempSync(join(tmpdir(), 'gdharness-detect-home-'));
  try {
    const hosts = {
      win32: {
        directory: 'Downloads',
        binary: 'Godot_v4.4.1-stable_win64.exe',
        named: `${home}\\Godot\\Godot.exe`,
      },
      linux: {
        directory: 'Desktop',
        binary: 'godot_v4.3-stable_linux.x86_64',
        named: `${home}/.local/bin/godot`,
      },
      darwin: {
        directory: 'Applications',
        binary: 'Godot_mono.app',
        named: `${home}/Applications/Godot.app/Contents/MacOS/Godot`,
      },
    } as const;
    const platform =
      process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'linux';
    const host = hosts[platform];

    mkdirSync(join(home, host.directory));
    const executable =
      platform === 'darwin'
        ? join(home, host.directory, host.binary, 'Contents', 'MacOS', 'Godot')
        : join(home, host.directory, host.binary);
    mkdirSync(dirname(executable), { recursive: true });
    writeFileSync(executable, '');
    writeFileSync(join(home, host.directory, `${host.binary}.zip`), '');
    writeFileSync(
      join(home, host.directory, platform === 'win32' ? 'godot_linux.x86_64' : 'Godot_win64.exe'),
      '',
    );

    const candidates = godotCandidates(platform, home);
    const downloaded = candidates.indexOf(executable);
    assert.ok(downloaded !== -1, `the download should be a candidate: ${candidates.join(', ')}`);
    assert.equal(candidates[0], 'godot', 'PATH is asked first');
    assert.ok(candidates.indexOf(host.named) < downloaded, 'named paths come before the scan');
    assert.ok(!candidates.some((p) => p.endsWith('.zip')), 'the archive is not a candidate');
    assert.ok(
      !candidates.some((p) => p.endsWith(platform === 'win32' ? 'linux.x86_64' : 'win64.exe')),
      "the other platform's build is not a candidate",
    );

    for (const other of ['win32', 'linux', 'darwin'] as const) {
      const shaped = godotCandidates(other, home);
      assert.equal(shaped[0], 'godot', `${other} asks PATH first`);
      assert.ok(shaped.includes(hosts[other].named), `${other} lists its home install: ${shaped.join(', ')}`);
    }
  } finally {
    sweep(home);
  }
}

function testAnUnpackedZipIsFoundOneFolderDownNewestFirst() {
  const home = mkdtempSync(join(tmpdir(), 'gdharness-detect-unpacked-'));
  const platform = process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'linux';
  const named = (version: string) =>
    platform === 'win32'
      ? `Godot_v${version}-stable_win64.exe`
      : platform === 'linux'
        ? `Godot_v${version}-stable_linux.x86_64`
        : join(`Godot_v${version}.app`, 'Contents', 'MacOS', 'Godot');
  try {
    const downloads = join(home, 'Downloads');
    const unpacked = join(downloads, named('4.8').split(/[\\/]/)[0] ?? '', named('4.8'));
    const top = join(downloads, named('4.7'));
    const desktop = join(home, 'Desktop', 'godot 4', named('4.8'));
    const elsewhere = join(downloads, 'other', named('4.9'));
    layDown(
      home,
      [unpacked, top, desktop, elsewhere].map((path) => relative(home, path)),
    );
    const found = godotCandidates(platform, home).filter((path) => path.startsWith(home) && existsSync(path));
    assert.deepEqual(found, [unpacked, top, desktop]);

    if (platform !== 'darwin') {
      assert.ok(
        godotCandidates(platform, home).some((path) => /Steam.*Godot Engine.*opt\.tools\.64/.test(path)),
        "Steam's Godot is looked for",
      );
    }
    const refusal = GodotLocator.refusal({ ok: false, named: null }).advice.join('\n');
    assert.match(
      refusal,
      process.platform === 'win32' ? /\$env:GODOT_PATH = "C:/ : /export GODOT_PATH="/,
      refusal,
    );
  } finally {
    sweep(home);
  }
}

function testNoHomeMeansNoHomeCandidates() {
  for (const platform of ['win32', 'linux', 'darwin'] as const) {
    const candidates = godotCandidates(platform, '');
    assert.ok(candidates.length > 1, `${platform} still has the conventional paths`);
    assert.ok(
      candidates.every((p) => !p.includes('undefined') && !p.startsWith('/Downloads') && !p.startsWith('\\')),
      `${platform} candidates should not be built from a missing home: ${candidates.join(', ')}`,
    );
  }
}

function main() {
  testIgnoresEmptyAndMissingDirectories();
  testDetectsVersionedWindowsBinaries();
  testDetectsVersionedLinuxBinaries();
  testNewestFirstOrdering();
  testOnlyEnginesAreListedNotInstallersTemplatesOrArchives();
  testAConsoleWrapperIsListedOnlyWhenThePlainProgramIsMissing();
  testMacAppBundlesAreFoundByTheirProgram();
  testIgnoresDirectoriesMatchingPattern();
  testDownloadsAreTriedAfterTheConventionalPaths();
  testNoHomeMeansNoHomeCandidates();
  testAnUnpackedZipIsFoundOneFolderDownNewestFirst();
  console.log('godot detection tests passed');
}

main();
