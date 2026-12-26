import assert from 'node:assert/strict';
import {
  editorArguments,
  engineFlags,
  engineFlagsAmongGameArgs,
  envValue,
  HIDDEN_WINDOW_FPS,
  hiddenWindowFlags,
  resolveHeadless,
  resolveSilent,
  runArguments,
  startedAs,
} from '../../src/launch.js';

export function testAHiddenWindowStartsWithVsyncOff(): void {
  const cap = String(HIDDEN_WINDOW_FPS);
  assert.deepEqual(hiddenWindowFlags([], false), ['--screen', '0', '--disable-vsync', '--max-fps', cap]);
  assert.deepEqual(hiddenWindowFlags(['--max-fps', '30'], false), ['--screen', '0', '--disable-vsync']);
  assert.deepEqual(hiddenWindowFlags([], true), ['--screen', '0', '--disable-vsync']);
  assert.deepEqual(
    hiddenWindowFlags(['--screen', '1'], true),
    ['--disable-vsync'],
    'a screen the caller names stands',
  );
  assert.deepEqual(
    runArguments({
      projectPath: '/p',
      headless: false,
      scene: 'a.tscn',
      engineArgs: ['--verbose'],
      hiddenWindow: { projectCapsFrames: false },
    }),
    ['--path', '/p', '--screen', '0', '--disable-vsync', '--max-fps', cap, '--verbose', 'res://a.tscn'],
  );
  assert.deepEqual(
    runArguments({
      projectPath: '/p',
      headless: false,
      scene: null,
      engineArgs: ['--max-fps', '30'],
      hiddenWindow: { projectCapsFrames: false },
    }),
    ['--path', '/p', '--screen', '0', '--disable-vsync', '--max-fps', '30'],
  );
  assert.deepEqual(
    runArguments({
      projectPath: '/p',
      headless: true,
      scene: null,
      hiddenWindow: { projectCapsFrames: false },
    }),
    ['--headless', '--path', '/p'],
  );
}

export function testRunArgumentsLeaveTheLocalDebuggerOff(): void {
  assert.deepEqual(runArguments({ projectPath: '/p', headless: true, scene: null }), [
    '--headless',
    '--path',
    '/p',
  ]);
  assert.deepEqual(runArguments({ projectPath: '/p', headless: false, scene: null }), ['--path', '/p']);

  const opened = [
    '--path',
    '/p',
    '--lsp-port',
    '6005',
    '--dap-port',
    '6006',
    '--log-file',
    '/p/.godot/gdharness-editor.log',
  ];
  assert.deepEqual(
    editorArguments('/p', { lsp: 6005, dap: 6006 }, '/p/.godot/gdharness-editor.log', false, true),
    ['-e', '--audio-driver', 'Dummy', ...opened],
  );
  assert.deepEqual(
    editorArguments('/p', { lsp: 6005, dap: 6006 }, '/p/.godot/gdharness-editor.log', false, false),
    ['-e', ...opened],
  );
  assert.deepEqual(
    editorArguments('/p', { lsp: 6005, dap: 6006 }, '/p/.godot/gdharness-editor.log', true, true, 'linux'),
    ['-e', '--headless', ...opened],
  );
  assert.deepEqual(
    editorArguments('/p', { lsp: 6005, dap: 6006 }, '/p/.godot/gdharness-editor.log', true, false, 'win32'),
    ['-e', '--headless', ...opened],
    'a hidden editor on Windows draws nothing, and is still started on the hidden desktop by its launcher',
  );
  assert.deepEqual(
    editorArguments(
      '/p',
      { lsp: 6005, dap: 6006 },
      '/p/.godot/gdharness-editor.log',
      true,
      false,
      'win32',
      null,
      true,
    ),
    [
      '-e',
      '--screen',
      '0',
      '--disable-vsync',
      '--max-fps',
      '60',
      '--audio-driver',
      'Dummy',
      ...opened,
      '--',
      '--gdharness-hidden',
    ],
  );
  assert.deepEqual(
    [
      startedAs(
        editorArguments('/p', { lsp: 1, dap: 2 }, '/log', true, false, 'win32', null, true)
          .map((word) => `"${word}"`)
          .join(' '),
      ),
      startedAs(
        editorArguments('/p', { lsp: 1, dap: 2 }, '/log', true, false, 'win32')
          .map((word) => `"${word}"`)
          .join(' '),
      ),
      startedAs('godot -e --path /p'),
      startedAs(
        editorArguments('/p', { lsp: 1, dap: 2 }, '/log', false, false, 'linux', 4242)
          .map((word) => `"${word}"`)
          .join(' '),
      ),
    ],
    [
      { hidden: true, silent: true, until: null, draws: true },
      { hidden: true, silent: true, until: null, draws: false },
      { hidden: false, silent: false, until: null, draws: false },
      { hidden: false, silent: false, until: 4242, draws: false },
    ],
    'and a restart reads it back as hidden, and as held by the process it quits with',
  );
  assert.deepEqual(
    editorArguments(
      '/p',
      { lsp: 6005, dap: 6006 },
      '/p/.godot/gdharness-editor.log',
      true,
      true,
      'linux',
      4242,
    ),
    ['-e', '--headless', ...opened, '--', '--gdharness-until=4242'],
  );
  assert.deepEqual(
    editorArguments(
      '/p',
      { lsp: 6005, dap: 6006 },
      '/p/.godot/gdharness-editor.log',
      true,
      true,
      'win32',
      4242,
      true,
    ).slice(-3),
    ['--', '--gdharness-hidden', '--gdharness-until=4242'],
  );
  assert.deepEqual(runArguments({ projectPath: '/p', headless: false, scene: 'scenes/-odd.tscn' }), [
    '--path',
    '/p',
    'res://scenes/-odd.tscn',
  ]);
  assert.deepEqual(runArguments({ projectPath: '/p', headless: true, scene: 'a.tscn', quitAfter: 3 }), [
    '--headless',
    '--path',
    '/p',
    '--quit-after',
    '3',
    'res://a.tscn',
  ]);
  assert.deepEqual(
    runArguments({ projectPath: '/p', headless: true, scene: null, userArgs: ['--screen=shop'] }),
    ['--headless', '--path', '/p', '--', '--screen=shop'],
  );
  assert.deepEqual(runArguments({ projectPath: '/p', headless: false, scene: null, userArgs: [] }), [
    '--path',
    '/p',
  ]);
  assert.deepEqual(
    runArguments({ projectPath: '/p', headless: false, scene: 'a.tscn', userArgs: ['--x'], silent: true }),
    ['--path', '/p', '--audio-driver', 'Dummy', 'res://a.tscn', '--', '--x'],
  );
  assert.deepEqual(runArguments({ projectPath: '/p', headless: true, scene: null, silent: true }), [
    '--headless',
    '--path',
    '/p',
  ]);
  assert.deepEqual(
    runArguments({
      projectPath: '/p',
      headless: true,
      scene: 'a.tscn',
      quitAfter: 3,
      userArgs: ['--x'],
      engineArgs: ['--verbose', '--fixed-fps', '30'],
    }),
    [
      '--headless',
      '--path',
      '/p',
      '--quit-after',
      '3',
      '--verbose',
      '--fixed-fps',
      '30',
      'res://a.tscn',
      '--',
      '--x',
    ],
  );
}

export function testEngineFlagsAreAListNotAPassage(): void {
  assert.deepEqual(engineFlags([]), { ok: true });
  assert.deepEqual(engineFlags(['--verbose', '--debug-collisions', '--print-fps']), { ok: true });
  assert.deepEqual(
    engineFlags([
      '--fixed-fps',
      '60',
      '--time-scale',
      '0.5',
      '--windowed',
      '--resolution',
      '640x360',
      '--quiet',
    ]),
    { ok: true },
  );
  const refused = (given: string[]): string => {
    const checked = engineFlags(given);
    if (checked.ok) {
      assert.fail(`${JSON.stringify(given)} should be refused`);
    }
    return checked.reason;
  };
  for (const unsafe of [
    ['--script', 'res://x.gd'],
    ['--path', '/elsewhere'],
    ['-e'],
    ['--export-release', 'Linux', '/tmp/x'],
    ['--log-file', '/tmp/x'],
    ['--verbose', '-s', 'x.gd'],
    ['res://other.tscn'],
  ]) {
    assert.match(
      refused(unsafe),
      /is not one of the engine flags engineArgs takes, which are those that change what the engine logs.*--verbose, --quiet/,
      `${JSON.stringify(unsafe)} names what is taken`,
    );
  }
  for (const inherited of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    assert.match(refused([inherited]), /is not one of the engine flags/, inherited);
  }
  assert.match(refused(['--headless']), /--headless is set by this tool's own argument, headless/);
  assert.match(
    refused(['--audio-driver', 'Dummy']),
    /--audio-driver is set by this tool's own argument, silent/,
  );
  assert.match(refused(['--quit-after', '5']), /--quit-after is set by this tool's own argument, frames/);
  assert.match(
    refused(['--fixed-fps']),
    /--fixed-fps takes a number as the next entry, and nothing followed it/,
  );
  assert.match(
    refused(['--fixed-fps', '--script']),
    /--fixed-fps takes a number as the next entry, and "--script" is not one/,
  );
  assert.match(refused(['--max-fps', '-1']), /"-1" is not one/);
  assert.match(
    refused(['--resolution', '1280']),
    /--resolution takes a size such as 1280x720.*"1280" is not one/,
  );
  assert.match(refused(['--resolution', '1280x720', '--resolution']), /nothing followed it/);
  assert.deepEqual(engineFlags(['--write-movie', 'D:/out/trailer.avi', '--fixed-fps', '60']), { ok: true });
  assert.match(
    refused(['--write-movie']),
    /--write-movie takes a file path as the next entry, and nothing followed it/,
  );
  assert.match(refused(['--write-movie', '--verbose']), /"--verbose" is not one/);
  assert.deepEqual(engineFlags(['--rendering-driver', 'vulkan', '--rendering-method', 'mobile']), {
    ok: true,
  });
  assert.deepEqual(engineFlags(['--rendering-driver', 'opengl3', '--rendering-method', 'gl_compatibility']), {
    ok: true,
  });
  assert.match(
    refused(['--rendering-driver', 'directx']),
    /--rendering-driver takes a rendering driver: vulkan, d3d12, .* "directx" is not one/,
  );
  assert.match(refused(['--rendering-driver', 'vulkan --script x.gd']), /is not one/);
  assert.match(
    refused(['--rendering-method', 'forward']),
    /--rendering-method takes a rendering method: forward_plus, mobile or gl_compatibility.* "forward" is not one/,
  );
  assert.match(refused(['--rendering-method']), /nothing followed it/);
  assert.deepEqual(engineFlags(['--accessibility', 'always']), { ok: true });
  assert.match(
    refused(['--accessibility', 'on']),
    /--accessibility takes an accessibility mode: auto, always or disabled.* "on" is not one/,
  );

  assert.deepEqual(engineFlagsAmongGameArgs(['--level=2', '--verbose', '--headless', 'toString']), [
    '--verbose',
    '--headless',
  ]);
  assert.deepEqual(engineFlagsAmongGameArgs(['--level=2']), []);
}

export function testWhatThisServerStartsIsSilentUnlessAsked(): void {
  assert.equal(resolveSilent(undefined), true, 'not asked');
  assert.equal(resolveSilent(true), true, 'asked for silence');
  assert.equal(resolveSilent(false), false, 'asked for sound');
  const silentEditor = editorArguments('/p', { lsp: 1, dap: 2 }, '/log', false, true);
  assert.deepEqual(
    silentEditor.slice(silentEditor.indexOf('--audio-driver'), silentEditor.indexOf('--audio-driver') + 2),
    ['--audio-driver', 'Dummy'],
    `an editor this server opens is silent: ${silentEditor.join(' ')}`,
  );
  assert.ok(
    !editorArguments('/p', { lsp: 1, dap: 2 }, '/log', false, false).includes('--audio-driver'),
    'and one asked for sound is not',
  );
  assert.ok(
    !editorArguments('/p', { lsp: 1, dap: 2 }, '/log', true, true, 'linux').includes('--audio-driver'),
    'a headless editor is silent already',
  );
}

export function testHeadlessFollowsTheDisplay(): void {
  const linux = (variables: NodeJS.ProcessEnv) => ({ platform: 'linux' as const, variables });

  assert.equal(resolveHeadless(true, linux({ DISPLAY: ':0' })), true, 'an explicit true wins over a desktop');
  assert.equal(resolveHeadless(false, linux({})), false, 'an explicit false wins over no display');
  assert.equal(resolveHeadless(undefined, linux({})), true, 'no display means headless');
  assert.equal(resolveHeadless(undefined, linux({ DISPLAY: '' })), true, 'an empty DISPLAY is no display');
  assert.equal(resolveHeadless(undefined, linux({ DISPLAY: ':0' })), false, 'an X display is a desktop');
  assert.equal(resolveHeadless(undefined, linux({ WAYLAND_DISPLAY: 'wayland-0' })), false, 'so is Wayland');
  assert.equal(resolveHeadless('yes', linux({})), true, 'anything but a boolean is left to the environment');
  for (const platform of ['win32', 'darwin'] as const) {
    assert.equal(
      resolveHeadless(undefined, { platform, variables: {} }),
      false,
      `${platform} always has a display`,
    );
  }

  assert.equal(envValue('X', { X: '' }), undefined, 'exported empty reads as unset');
  assert.equal(envValue('X', {}), undefined);
  assert.equal(envValue('X', { X: 'set' }), 'set');
}
