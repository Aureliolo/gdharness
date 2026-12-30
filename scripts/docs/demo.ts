import { readFileSync } from 'node:fs';
import { type Call, callsIn, dig, listed, worded } from '../demo/cut.js';
import { coloured, escaped } from './markup.js';

interface Recording {
  release: string;
  duration: unknown;
  steps: unknown;
  keys: unknown;
  calls: Call[];
}

const CANVAS = { width: 320, height: 144 };
const HUD = { x: 117, y: 4, width: 86, height: 19 };
const GATE_FROM_ITS_NODE = { x: -19, y: -64, width: 46, height: 64 };

const BUTTONS = ['Play', 'Run', 'Check', 'Stop', 'Fix', 'Proof'] as const;
const SHOWN = 'Check';

const CURSOR =
  '<svg viewBox="0 0 16 22" aria-hidden="true"><path d="M1 1v17l4.3-4 3 7 3.2-1.4-3-6.7H15z"/></svg>';

function found(recording: Recording, take: number, tool: string, is: (args: Call['args']) => boolean): Call {
  const match = recording.calls.find((made) => made.take === take && made.tool === tool && is(made.args));
  if (match === undefined) {
    throw new Error(`the demo's recording has no ${tool} call it shows, in take ${take}`);
  }
  return match;
}

function proven(truth: boolean, what: string): void {
  if (!truth) {
    throw new Error(`the demo's recording no longer shows that ${what}`);
  }
}

function percent(part: number, of: number): string {
  return `${((part / of) * 100).toFixed(2)}%`;
}

function box(name: string, rect: { x: number; y: number; width: number; height: number }): string {
  const style = [
    `left:${percent(rect.x, CANVAS.width)}`,
    `top:${percent(rect.y, CANVAS.height)}`,
    `width:${percent(rect.width, CANVAS.width)}`,
    `height:${percent(rect.height, CANVAS.height)}`,
  ].join(';');
  return `<div class="outline ${name}" style="${style}"></div>`;
}

function call(tool: string, args: string): string {
  return `<b>${tool}</b> ${coloured(args, 'json')}`;
}

function answer(json: string): string {
  return coloured(json, 'json').replaceAll('<i class="n">false</i>', '<i class="bad">false</i>');
}

function panel(name: string, said: string, lines: string[]): string {
  const current = name === SHOWN ? ' on' : '';
  return `<div class="beat${current}" data-beat="${name}"><p>${said}</p><pre tabindex="0"><code>${lines.join('\n')}</code></pre></div>`;
}

function panels(recording: Recording): string {
  const click = found(recording, 1, 'runtime_input', (args) => args['op'] === 'click').answer;
  const clicked = dig(click, 'pressed_signal') === true;
  const saved = (take: number): unknown =>
    found(recording, take, 'runtime_input', (args) => args['file'] !== undefined).answer;
  const first = saved(1);
  const second = saved(2);
  const passed = (run: unknown): boolean => dig(run, 'passed') === true;
  const expected = (run: unknown): unknown =>
    listed(dig(run, 'steps')).find((step) => worded(dig(step, 'did')).startsWith('expect'));
  const lit = Number(
    listed(dig(first, 'steps'))
      .flatMap((step) => dig(step, 'changed', '%Hud:lit', 1) ?? [])
      .at(-1),
  );
  const line = Number(found(recording, 1, 'debug_breakpoint', (args) => args['op'] === 'set').args['line']);
  const value = (expression: string): string =>
    worded(
      dig(found(recording, 1, 'debug_state', (args) => args['expression'] === expression).answer, 'value'),
    );
  proven(clicked, 'the click pressed Play');
  proven(lit === 5 && value('lit') === '5' && value('needed') === '5', 'five of five lanterns are lit');
  proven(value('lit > needed') === 'false', 'the comparison is false');
  proven(!passed(first) && passed(second), 'the saved play fails and then passes');

  const file = '{"op": "sequence", "file": "res://gate.play.json", …}';
  const verdict = (run: unknown): string[] => [
    answer(`{"passed": ${String(passed(run))}, "steps": [ …,`),
    answer(
      `  {"did": "${worded(dig(expected(run), 'did'))}", "ok": ${String(dig(expected(run), 'ok') === true)}}], …}`,
    ),
  ];
  return [
    panel('Play', 'The agent clicks Play by the word on the button.', [
      call('runtime_input', '{"op": "click", "says": "Play"}'),
      answer(`{"type": "clicked", "path": "${worded(dig(click, 'path'))}",`),
      answer(`  "pressed_signal": ${String(clicked)}, …}`),
    ]),
    panel('Run', 'It runs, jumps and lights the lanterns with one saved play.', [
      call('runtime_input', file),
      answer(`{…, "changed": {"%Hud:lit": [${lit - 1}, ${lit}]}, …}`),
    ]),
    panel('Check', 'All five lanterns are lit, but the gate is still shut.', [
      call('runtime_input', file),
      ...verdict(first),
    ]),
    panel('Stop', 'It stops the game on the gate’s own line. The engine says 5 &gt; 5 is false.', [
      call('debug_breakpoint', `{"op": "set", "scriptPath": "gate.gd", "line": ${line}, …}`),
      call('debug_state', '{"op": "evaluate", "expression": "lit > needed"}'),
      answer(`{"value": "${value('lit > needed')}", "type": "bool", …}`),
    ]),
    panel('Fix', 'The gate asked for more than five lanterns. The agent changes &gt; to &gt;=.', [
      `<b>gate.gd</b> line ${line}, edited by the agent`,
      `<i class="del">-   ${escaped('if lit > needed:')}</i>`,
      `<i class="add">+   ${escaped('if lit >= needed:')}</i>`,
    ]),
    panel('Proof', 'The same saved play runs again, and the gate opens.', [
      call('runtime_input', file),
      ...verdict(second),
    ]),
  ].join('');
}

function screen(recording: Recording): string {
  const rect = (node: string): unknown =>
    found(recording, 1, 'runtime_inspect', (args) => args['nodePath'] === node).answer;
  const play = rect('%Play');
  const gate = rect('%Gate');
  const number = (value: unknown, ...path: string[]): number => Number(dig(value, 'canvas', ...path));
  const position = { x: number(play, 'position', 'x'), y: number(play, 'position', 'y') };
  const size = { x: number(play, 'size', 'x'), y: number(play, 'size', 'y') };
  const at = `left:${percent(position.x + size.x * 0.8, CANVAS.width)};top:${percent(position.y + size.y / 2, CANVAS.height)}`;
  const line = Number(found(recording, 1, 'debug_breakpoint', (args) => args['op'] === 'set').args['line']);
  return [
    '<div class="screen"><div class="stage">',
    '<video muted loop playsinline preload="none" width="1280" height="576" poster="demo/still.webp" data-src="demo/lampwend.mp4" aria-label="Recording of the agent playing Lampwend, a small platform game"></video>',
    box('lanterns', HUD),
    box('gate', {
      x: number(gate, 'x') + GATE_FROM_ITS_NODE.x,
      y: number(gate, 'y') + GATE_FROM_ITS_NODE.y,
      width: GATE_FROM_ITS_NODE.width,
      height: GATE_FROM_ITS_NODE.height,
    }),
    `<div class="pointer" style="${at}">${CURSOR}<b>agent</b></div>`,
    '</div>',
    '<div class="keys" aria-hidden="true"><span>agent presses</span><kbd data-key="Left">←</kbd><kbd data-key="Right">→</kbd><kbd data-key="Space">Space</kbd></div>',
    `<div class="card held" aria-hidden="true"><p>The agent holds the game at gate.gd:${line}</p><pre>if lit &gt; needed:\n   5  &gt;  5     <i class="bad">false</i></pre></div>`,
    `<div class="card fix" aria-hidden="true"><p>The agent edits gate.gd:${line}</p><pre><i class="del">- if lit &gt; needed:</i>\n<i class="add">+ if lit &gt;= needed:</i></pre></div>`,
    '</div>',
  ].join('');
}

export function renderDemo(): string {
  const kept: unknown = JSON.parse(readFileSync('docs/theme/demo/recording.json', 'utf8'));
  const recording: Recording = {
    release: worded(dig(kept, 'release')),
    duration: dig(kept, 'duration'),
    steps: dig(kept, 'steps'),
    keys: dig(kept, 'keys'),
    calls: callsIn(dig(kept, 'calls')),
  };
  const cues = JSON.stringify({ steps: recording.steps, keys: recording.keys, duration: recording.duration });
  const buttons = BUTTONS.map(
    (name) =>
      `<li><button type="button" data-step="${name}" aria-pressed="${name === SHOWN}">${name}</button></li>`,
  ).join('');
  return [
    `<figure class="demo" data-show="check" data-cues="${escaped(cues)}" aria-label="An agent plays a game with gdharness, finds a fault and fixes it">`,
    '<div class="bar"><span class="title">Lampwend (DEBUG)</span><span class="tag">the agent is playing</span><button type="button" class="pause" hidden>Pause</button></div>',
    screen(recording),
    `<div class="strip"><div class="beats">${panels(recording)}</div><ol>${buttons}</ol>`,
    `<p class="made">Recorded with gdharness ${recording.release}. Frames, calls and answers are real. The play follows a script, and the fault was put in on purpose.</p></div>`,
    '</figure>',
    '<script src="demo/demo.js" defer></script>',
  ].join('');
}
