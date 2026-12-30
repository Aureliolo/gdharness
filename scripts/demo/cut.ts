import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { asRecord } from '../../src/records.js';
import { spawnSyncHidden } from '../../src/spawn.js';

export interface Call {
  take: number;
  tool: string;
  args: Record<string, unknown>;
  answer: unknown;
}

export function dig(value: unknown, ...path: (string | number)[]): unknown {
  let found = value;
  for (const key of path) {
    found = typeof found === 'object' && found !== null ? Reflect.get(found, key) : undefined;
  }
  return found;
}

export function listed(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function worded(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function callsIn(value: unknown): Call[] {
  return listed(value).map((made) => ({
    take: Number(dig(made, 'take')),
    tool: worded(dig(made, 'tool')),
    args: asRecord(dig(made, 'args')),
    answer: dig(made, 'answer'),
  }));
}

interface Press {
  key: string;
  at: number;
  end: number;
}

interface Cues {
  duration: number;
  steps: { step: string; at: number; seek?: number }[];
  keys: Press[];
}

interface Event {
  frame: number;
  what: string;
}

interface Segment {
  step: 'play' | 'run' | 'check' | 'stop' | 'held' | 'fix' | 'proof';
  take: number;
  from: number;
  to: number;
  slow?: boolean;
  hold?: number;
}

interface Part {
  list: string[];
  steps: Cues['steps'];
  keys: Press[];
}

const OUT = join('docs', 'theme', 'demo');
const FPS = 60;
const KEPT_EVERY = 2;
const SHOT_FPS = FPS / KEPT_EVERY;
const DIP_SECONDS = 0.5;
const LOOP_SECONDS = 0.4;
const LOCAL_PATH = /[A-Za-z]:[\\/][^\s"',]*/g;

function eventsOf(calls: Call[], take: number): Event[] {
  const output = calls.find((call) => call.take === take && call.tool === 'editor_output');
  return listed(dig(output?.answer, 'entries')).flatMap((entry) => {
    const [, frame, what] = /^@ (\d+) (.+)$/.exec(worded(dig(entry, 'text'))) ?? [];
    return what === undefined ? [] : [{ frame: Number(frame), what }];
  });
}

function frameOf(events: Event[], what: string, nth = 0): number {
  const found = events.filter((event) => event.what === what)[nth];
  if (found === undefined) {
    throw new Error(`the recording never said "${what}"`);
  }
  return found.frame;
}

function segmentsOf(broken: Event[], fixed: Event[]): Segment[] {
  const play = frameOf(broken, 'play');
  const shut = frameOf(broken, 'arrive');
  const turned = frameOf(broken, 'down Right', 1);
  const held = frameOf(broken, 'arrive', 1);
  const opened = frameOf(fixed, 'open');
  return [
    { step: 'play', take: 1, from: play - 84, to: play },
    { step: 'run', take: 1, from: play, to: shut },
    { step: 'check', take: 1, from: shut, to: turned },
    { step: 'stop', take: 1, from: turned, to: held, slow: true },
    { step: 'held', take: 1, from: held - 1, to: held, hold: 2.6 },
    { step: 'fix', take: 1, from: held - 1, to: held, hold: 2.4 + DIP_SECONDS },
    {
      step: 'proof',
      take: 2,
      from: opened - 60,
      to: frameOf(fixed, 'up Right', 1),
      hold: 0.9 + LOOP_SECONDS,
    },
  ];
}

function framePath(work: string, take: number, frame: number): string {
  return join(work, `take${take}`, `f${String(frame).padStart(8, '0')}.png`);
}

function pressesOf(events: Event[], start: number, { from, to, slow }: Segment): Press[] {
  const rate = slow === true ? SHOT_FPS : FPS;
  const seen = (moment: number): number =>
    Number((start + (Math.min(Math.max(moment, from), to) - from) / rate).toFixed(2));
  return events.flatMap(({ frame, what }) => {
    if (!what.startsWith('down ') || frame >= to) {
      return [];
    }
    const key = what.slice('down '.length);
    const up = events.find((later) => later.frame > frame && later.what === `up ${key}`)?.frame ?? to;
    return up > from ? [{ key, at: seen(frame), end: seen(up) }] : [];
  });
}

function shownOf({ from, to, slow, hold }: Segment): number[] {
  const step = slow === true ? 1 : KEPT_EVERY;
  const played = from < to - 1 ? Math.ceil((to - from) / step) : 0;
  return [
    ...Array.from({ length: played }, (_, shot) => from + shot * step),
    ...Array.from({ length: Math.round((hold ?? 0) * SHOT_FPS) }, () => to - 1),
  ];
}

function partOf(work: string, segments: Segment[], keys: Record<number, Event[]>, start: number): Part {
  const part: Part = { list: [], steps: [], keys: [] };
  for (const segment of segments) {
    const at = start + part.list.length / SHOT_FPS;
    part.steps.push({ step: segment.step, at: Number(at.toFixed(2)) });
    part.keys.push(...pressesOf(keys[segment.take] ?? [], at, segment));
    part.list.push(...shownOf(segment).map((frame) => framePath(work, segment.take, frame)));
  }
  return part;
}

function ffmpeg(args: string[]): void {
  const run = spawnSyncHidden('ffmpeg', ['-y', '-v', 'error', ...args], { stdio: 'inherit' });
  if (run.status !== 0) {
    throw new Error(`ffmpeg ${args.join(' ')} failed`);
  }
}

function sequence(work: string, name: string, list: string[]): string[] {
  const folder = join(work, name);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  for (const [index, frame] of list.entries()) {
    copyFileSync(frame, join(folder, `${String(index).padStart(5, '0')}.png`));
  }
  return ['-framerate', String(SHOT_FPS), '-i', join(folder, '%05d.png')];
}

// The proof is another run of the game, so it goes through black. The last shots fade into the
// first one, so the loop has no cut.
function encode(work: string, before: Part, after: Part): Cues {
  const cues = cuesOf(before, after);
  const [first = ''] = before.list;
  const fade = Math.round(LOOP_SECONDS * SHOT_FPS);
  const dipAt = (before.list.length / SHOT_FPS - DIP_SECONDS).toFixed(5);
  // Half a shot early, so rounding never leaves the last shot short of the first one.
  const loopAt = ((before.list.length + after.list.length - fade - 0.5) / SHOT_FPS).toFixed(5);
  ffmpeg([
    ...sequence(work, 'before', before.list),
    ...sequence(work, 'after', after.list),
    ...sequence(
      work,
      'loop',
      Array.from({ length: fade + 1 }, () => first),
    ),
    '-filter_complex',
    `[0]fade=t=out:st=${dipAt}:d=${DIP_SECONDS}[out];[1]fade=t=in:d=${DIP_SECONDS}[in];` +
      `[out][in]concat,fps=${SHOT_FPS},settb=AVTB[both];[2]settb=AVTB[loop];` +
      `[both][loop]xfade=transition=fade:duration=${LOOP_SECONDS}:offset=${loopAt},` +
      'scale=1280:576:flags=neighbor,format=yuv420p',
    '-c:v',
    'libx264',
    '-preset',
    'veryslow',
    '-tune',
    'animation',
    '-crf',
    '28',
    '-g',
    '600',
    '-force_key_frames',
    cues.steps.map((cue) => cue.seek ?? cue.at).join(','),
    '-movflags',
    '+faststart',
    '-an',
    join(OUT, 'lampwend.mp4'),
  ]);
  return cues;
}

function cuesOf(before: Part, after: Part): Cues {
  const proven = after.steps.map((cue) => ({ ...cue, seek: Number((cue.at + DIP_SECONDS).toFixed(2)) }));
  return {
    duration: Number(((before.list.length + after.list.length) / SHOT_FPS).toFixed(2)),
    steps: [...before.steps, ...proven],
    keys: [...before.keys, ...after.keys],
  };
}

export function cut(work: string, calls: Call[]): void {
  const broken = eventsOf(calls, 1);
  const fixed = eventsOf(calls, 2);
  const segments = segmentsOf(broken, fixed);
  const keys = { 1: broken, 2: fixed };
  const before = partOf(
    work,
    segments.filter((segment) => segment.take === 1),
    keys,
    0,
  );
  const after = partOf(
    work,
    segments.filter((segment) => segment.take === 2),
    keys,
    before.list.length / SHOT_FPS,
  );
  mkdirSync(OUT, { recursive: true });
  const cues = encode(work, before, after);
  const still = join(work, 'still.png');
  copyFileSync(framePath(work, 1, frameOf(broken, 'arrive') + 40), still);
  ffmpeg([
    '-i',
    still,
    '-vf',
    'scale=640:288:flags=neighbor',
    '-c:v',
    'libwebp',
    '-lossless',
    '1',
    join(OUT, 'still.webp'),
  ]);
  const scrubbed = JSON.stringify(
    { release: '1.4.75', ...cues, calls },
    (_key, value: unknown) => (typeof value === 'string' ? value.replaceAll(LOCAL_PATH, '…') : value),
    2,
  );
  const recording = join(OUT, 'recording.json');
  writeFileSync(recording, `${scrubbed}\n`, 'utf8');
  spawnSyncHidden('bun', ['x', 'biome', 'format', '--write', recording], { stdio: 'inherit' });
}
