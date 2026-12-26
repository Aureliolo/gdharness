import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asArray, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

async function withAShaderProject(
  files: Record<string, string>,
  body: (
    read: (resourcePath: string) => Promise<unknown>,
    write: (name: string, text: string) => void,
  ) => Promise<void>,
): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('shader include regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-shader-inc-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-shader-inc-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="ShaderInclude"\n',
  );
  const write = (name: string, contents: string): void => {
    writeFileSync(join(project, name), contents);
  };
  for (const [name, contents] of Object.entries(files)) {
    write(name, contents);
  }
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  try {
    await server.initialize('regression-test');
    await body(async (resourcePath) => {
      const response = await server.request(
        'tools/call',
        { name: 'resource_edit', arguments: { projectPath: project, op: 'read', resourcePath } },
        ENGINE_CALL_TIMEOUT_MS,
      );
      const answer = parseTextContent(response);
      assert.ok(answer !== null, `${resourcePath}: ${textOf(response) ?? JSON.stringify(response)}`);
      return answer;
    }, write);
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}

function compileOf(answer: unknown): [unknown, unknown[]] {
  return [
    get(answer, 'compiles'),
    asArray(get(answer, 'compileErrors') ?? []).map((error) => String(get(error, 'message'))),
  ];
}

export async function testAShaderReadWithAMissingIncludeSaysWhatTheEngineSays(): Promise<void> {
  await withAShaderProject(
    {
      'gone.gdshader':
        'shader_type canvas_item;\n#include "res://nowhere.gdshaderinc"\n\nvoid fragment() {\n\tCOLOR = vec4(1.0);\n}\n',
    },
    async (read) => {
      const answer = compileOf(await read('res://gone.gdshader'));
      assert.equal(answer[0], false, JSON.stringify(answer));
      assert.match(answer[1].join('\n'), /Tokenizer: Unknown character #35: '#'/);
    },
  );
}

export async function testAShaderReadWithNoIncludeIsUnchanged(): Promise<void> {
  await withAShaderProject(
    {
      'plain.gdshader': 'shader_type canvas_item;\n\nvoid fragment() {\n\tCOLOR = vec4(1.0);\n}\n',
      'bad.gdshader': 'shader_type canvas_item;\n\nvoid fragment() {\n\tCOLOR = vec4(1.0)\n}\n',
    },
    async (read) => {
      assert.deepEqual(compileOf(await read('res://plain.gdshader')), [true, []]);
      assert.deepEqual(compileOf(await read('res://bad.gdshader')), [false, ["Expected a ';'."]]);
    },
  );
}

export async function testAShaderWithNoTypeAndATranslationWithNoEditor(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('untyped shader and translation regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-stored-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-stored-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Stored"\n',
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const answered = async (args: Record<string, unknown>): Promise<unknown> => {
    const response = await server.request(
      'tools/call',
      { name: 'resource_edit', arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const answer = parseTextContent(response);
    assert.ok(answer !== null, `${JSON.stringify(args)}: ${textOf(response) ?? JSON.stringify(response)}`);
    return answer;
  };
  try {
    await server.initialize('regression-test');
    const untyped = await answered({
      op: 'create_shader',
      resourcePath: 'res://strings.gdshader',
      shaderType: 'canvas_item',
      code: 'key,en,de\nGREETING,Hello,Hallo\n',
    });
    assert.deepEqual(
      [get(untyped, 'compiles'), get(untyped, 'compileErrors')],
      [
        false,
        [
          {
            line: 1,
            message:
              "Expected 'shader_type' at the beginning of shader. Valid types are: spatial, canvas_item, particles, sky, fog.",
          },
        ],
      ],
      JSON.stringify(untyped),
    );
    const commented = await answered({
      op: 'create_shader',
      resourcePath: 'res://commented.gdshader',
      shaderType: 'canvas_item',
      code: '// A tint.\n/* Kept red. */\nshader_type canvas_item;\n\nvoid fragment() {\n\tCOLOR = vec4(1.0);\n}\n',
    });
    assert.deepEqual(
      [get(commented, 'compiles'), get(commented, 'compileErrors')],
      [true, undefined],
      JSON.stringify(commented),
    );

    const translated = await answered({
      op: 'create',
      resourcePath: 'res://strings.de.res',
      resourceType: 'Translation',
      properties: { locale: 'de', messages: { GREETING: 'Hallo', QUIT: 'Beenden' } },
    });
    assert.equal(get(translated, 'resourcePath'), 'res://strings.de.res', JSON.stringify(translated));
    const translation = JSON.stringify(await answered({ op: 'read', resourcePath: 'res://strings.de.res' }));
    assert.match(translation, /GREETING[\s\S]*Hallo[\s\S]*QUIT[\s\S]*Beenden/, translation);
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}
