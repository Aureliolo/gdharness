import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contradictedDiagnostics, externalMemberIn } from '../../src/missing-members.js';
import { get } from '../support/json.js';
import { parseTextContent } from '../support/json-rpc.js';
import { withFakeLanguageServer } from '../support/regression/fake-language-server.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testDiagnosticsNameAStaleEnumMember(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-stale-enum-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    mkdirSync(join(project, 'core'), { recursive: true });
    writeFileSync(
      join(project, 'core', 'token.gd'),
      'class_name Token\nextends RefCounted\n\nenum Kind { LUCK, ZZ_PROBE }\n\nvar rope: Rope = null\n',
    );
    writeFileSync(join(project, 'core', 'rope.gd'), 'class_name Rope\nextends RefCounted\n');
    writeFileSync(
      join(project, 'core', 'bell.gd'),
      'class_name Bell\nextends Node\n\n\nfunc toll() -> int:\n\treturn 1\n',
    );
    writeFileSync(
      join(project, 'probe.gd'),
      'extends Node\n\n\nfunc kind() -> Token.Kind:\n\treturn Token.Kind.ZZ_PROBE\n',
    );
    writeFileSync(
      join(project, '.godot', 'global_script_class_cache.cfg'),
      [
        'list=[{\n"class": &"Token",\n"path": "res://core/token.gd"\n}, ',
        '{\n"class": &"Rope",\n"path": "res://core/rope.gd"\n}, ',
        '{\n"class": &"Bell",\n"path": "res://core/bell.gd"\n}]\n',
      ].join(''),
    );
    await withFakeLanguageServer(
      (uri) => uri,
      async (lspPort) => {
        const server = new ServerProcess({
          env: {
            GDHARNESS_BRIDGE_PORT: String(await reservePort()),
            GDHARNESS_LSP_PORT: String(lspPort),
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        try {
          await server.initialize('regression-test');
          const answer = parseTextContent(
            await server.request('tools/call', {
              name: 'script_diagnostics',
              arguments: { projectPath: project, scriptPath: 'res://probe.gd' },
            }),
          );
          assert.equal(get(answer, 'errors'), 3, `every diagnostic is passed on: ${JSON.stringify(answer)}`);
          assert.deepEqual(
            get(answer, 'contradictedByTheFile'),
            [
              {
                kind: 'enum member',
                member: 'ZZ_PROBE',
                type: 'Token',
                enum: 'Kind',
                declaredIn: 'res://core/token.gd',
              },
              { kind: 'method', member: 'toll', type: 'Bell', declaredIn: 'res://core/bell.gd' },
            ],
            `the members the files declare are named, and the follow-on is not: ${JSON.stringify(answer)}`,
          );
          const said = String(get(answer, 'staleAnalysis'));
          assert.match(
            said,
            /For Token\.Kind\.ZZ_PROBE, run editor_rescan with reloadScript set to res:\/\/core\/token\.gd first\./,
            'and the remedy is the reload of the script that declares it',
          );
          assert.match(said, /depend on no other global class/, `Bell's lever is its own: ${said}`);
          assert.doesNotMatch(said, /changing Rope/, `and does not borrow Token's dependency: ${said}`);
        } finally {
          await server.stop();
        }
      },
      undefined,
      [
        'Cannot find member "ZZ_PROBE" in base "Token.Kind".',
        'The argument 3 of the function "per()" requires the subtype "Token.Kind" but the supertype "Variant" was provided.',
        'The method "toll()" is not present on the inferred type "Bell".',
      ],
    );
  } finally {
    sweep(project);
  }
}

export async function testDiagnosticsFindAMemberInAProjectBase(): Promise<void> {
  const classes = new Map([
    ['A', 'res://a.gd'],
    ['B', 'res://b.gd'],
  ]);
  const looping = (path: string): string =>
    path === 'res://a.gd' ? 'class_name A\nextends B\n' : 'class_name B\nextends A\n';
  assert.deepEqual(
    contradictedDiagnostics(['Cannot find member "NOWHERE" in base "A".'], classes, looping),
    [],
    'a chain that loops ends, finding nothing',
  );
  assert.equal(
    externalMemberIn(
      'Could not resolve external class member "MAX".',
      '\treturn Held.MAX',
      new Map([['Kept', 'x']]),
    ),
    null,
    'a member reached through something other than a class is left unread',
  );

  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-stale-base-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    mkdirSync(join(project, 'core'), { recursive: true });
    writeFileSync(
      join(project, 'core', 'price_list.gd'),
      'class_name PriceList\nextends RefCounted\n\n\nstatic func item_sells() -> int:\n\treturn 1\n',
    );
    writeFileSync(join(project, 'core', 'store.gd'), 'class_name Store\nextends PriceList\n');
    writeFileSync(
      join(project, 'core', 'part_reads.gd'),
      'class_name PartReads\nextends RefCounted\n\nconst READ_PER_RUN: int = 3\n',
    );
    writeFileSync(join(project, 'core', 'part_kinds.gd'), 'class_name PartKinds\nextends "part_reads.gd"\n');
    writeFileSync(
      join(project, 'probe.gd'),
      'extends Node\n\n\nfunc sold() -> int:\n\treturn PartKinds.READ_PER_RUN + Store.item_sells() + Store.never_sold()\n',
    );
    writeFileSync(
      join(project, '.godot', 'global_script_class_cache.cfg'),
      [
        'list=[{\n"class": &"PriceList",\n"path": "res://core/price_list.gd"\n}, ',
        '{\n"class": &"Store",\n"path": "res://core/store.gd"\n}, ',
        '{\n"class": &"PartReads",\n"path": "res://core/part_reads.gd"\n}, ',
        '{\n"class": &"PartKinds",\n"path": "res://core/part_kinds.gd"\n}]\n',
      ].join(''),
    );
    await withFakeLanguageServer(
      (uri) => uri,
      async (lspPort) => {
        const server = new ServerProcess({
          env: {
            GDHARNESS_LSP_PORT: String(lspPort),
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        try {
          await server.initialize('regression-test');
          const answer = parseTextContent(
            await server.request('tools/call', {
              name: 'script_diagnostics',
              arguments: { projectPath: project, scriptPath: 'res://probe.gd' },
            }),
          );
          assert.deepEqual(
            get(answer, 'contradictedByTheFile'),
            [
              {
                kind: 'static method',
                member: 'item_sells',
                type: 'Store',
                declaredIn: 'res://core/price_list.gd',
              },
              {
                kind: 'member',
                member: 'READ_PER_RUN',
                type: 'PartKinds',
                declaredIn: 'res://core/part_reads.gd',
              },
            ],
            `each found in the base that declares it, and never_sold in none: ${JSON.stringify(answer)}`,
          );
          const said = String(get(answer, 'staleAnalysis'));
          assert.match(
            said,
            /res:\/\/core\/price_list\.gd/,
            `the remedy reloads the declaring base: ${said}`,
          );
          assert.match(said, /res:\/\/core\/part_reads\.gd/, said);
        } finally {
          await server.stop();
        }
      },
      undefined,
      [
        { message: 'Could not resolve external class member "READ_PER_RUN".', line: 4, character: 18 },
        'Static function "item_sells()" not found in base "Store".',
        'Static function "never_sold()" not found in base "Store".',
      ],
    );
  } finally {
    sweep(project);
  }
}
