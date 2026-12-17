import { tmpdir } from 'node:os';
import process from 'node:process';
import { type ChildProcessWithoutNullStreams, spawnHidden } from './spawn.js';

// UTF-8 out, because Windows PowerShell writes a pipe in the console's code page and garbles non-ASCII.
const SCRIPT = [
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
  '$in = [Console]::In',
  'while ($null -ne ($line = $in.ReadLine())) {',
  '  $parts = $line.Split(" ", 2)',
  '  try {',
  '    $asked = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($parts[1]))',
  '    $said = (& ([ScriptBlock]::Create($asked)) | Out-String -Width 1000000)',
  '    $tag = "OK"',
  '  } catch {',
  '    $said = $_.Exception.Message',
  '    $tag = "ERR"',
  '  }',
  '  [Console]::Out.Write($parts[0] + " " + $tag + " " + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($said)) + "`n")',
  '  [Console]::Out.Flush()',
  '}',
].join('\n');

export class WindowsAskFailure extends Error {
  constructor(how: string) {
    super(`PowerShell ${how}`);
  }
}

interface Question {
  readonly script: string;
  readonly withinMs: number;
  readonly resolve: (said: string) => void;
  readonly reject: (error: Error) => void;
}

interface Asked {
  readonly id: number;
  readonly question: Question;
  readonly timer: NodeJS.Timeout;
}

const START_ALLOWANCE_MS = 15_000;

export const helperIdle = { ms: 60_000 };
let idleTimer: NodeJS.Timeout | null = null;

function stopIdleTimer(): void {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function endWhenIdle(child: ChildProcessWithoutNullStreams): void {
  stopIdleTimer();
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (helper === child && out === null && queued.length === 0) {
      helper = null;
      child.kill();
    }
  }, helperIdle.ms);
  idleTimer.unref();
}

let helper: ChildProcessWithoutNullStreams | null = null;
let helperSpawnedAt = 0;
let helperAnswered = false;
let next = 1;
let out: Asked | null = null;
const queued: Question[] = [];

function holdOn(pipe: object, wanted: boolean): void {
  const call: unknown = Reflect.get(pipe, wanted ? 'ref' : 'unref');
  if (typeof call === 'function') {
    Reflect.apply(call, pipe, []);
  }
}

let held = false;

function holding(child: ChildProcessWithoutNullStreams, wanted: boolean): void {
  if (held === wanted) {
    return;
  }
  held = wanted;
  holdOn(child.stdout, wanted);
}

function running(): ChildProcessWithoutNullStreams {
  if (helper?.exitCode === null && helper.signalCode === null) {
    return helper;
  }
  const child = spawnHidden(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      Buffer.from(SCRIPT, 'utf16le').toString('base64'),
    ],
    // Not the server's directory: Windows PowerShell saves its module cache relative to where it runs
    // when the profile's local application data does not resolve.
    { cwd: tmpdir() },
  );
  let buffered = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffered += chunk;
    for (let end = buffered.indexOf('\n'); end !== -1; end = buffered.indexOf('\n')) {
      const line = buffered.slice(0, end).trim();
      buffered = buffered.slice(end + 1);
      if (helper === child) {
        helperAnswered = true;
        answered(line);
      }
    }
  });
  child.stderr.resume();
  child.stdin.on('error', () => {
    // Its exit answers the question.
  });
  const gone = (): void => {
    if (helper !== child) {
      return;
    }
    helper = null;
    if (out !== null) {
      clearTimeout(out.timer);
      out.question.reject(new WindowsAskFailure('exited before it answered'));
      out = null;
    }
    sendNext();
  };
  child.once('exit', gone);
  child.once('error', gone);
  child.unref();
  holdOn(child.stdin, false);
  holdOn(child.stderr, false);
  held = true;
  holding(child, false);
  helper = child;
  helperSpawnedAt = Date.now();
  helperAnswered = false;
  return child;
}

function answered(line: string): void {
  const [id, tag, body] = line.split(' ');
  if (out === null || out.id !== Number(id)) {
    return;
  }
  const { question, timer } = out;
  clearTimeout(timer);
  out = null;
  const said = Buffer.from(body ?? '', 'base64').toString('utf8');
  if (tag === 'OK') {
    question.resolve(said);
  } else {
    question.reject(new WindowsAskFailure(`refused the question: ${said.trim() || 'no reason given'}`));
  }
  sendNext();
}

function sendNext(): void {
  const question = queued.shift();
  if (question === undefined) {
    if (helper !== null) {
      holding(helper, false);
      endWhenIdle(helper);
    }
    return;
  }
  stopIdleTimer();
  const child = running();
  holding(child, true);
  const id = next;
  next += 1;
  const timer = setTimeout(() => {
    if (out?.id !== id) {
      return;
    }
    out = null;
    question.reject(new WindowsAskFailure(`did not answer within ${question.withinMs}ms`));
    const starting = !helperAnswered && Date.now() - helperSpawnedAt < START_ALLOWANCE_MS;
    if (helper === child && !starting) {
      helper = null;
      child.kill();
    }
    sendNext();
  }, question.withinMs);
  out = { id, question, timer };
  child.stdin.write(`${id} ${Buffer.from(question.script, 'utf8').toString('base64')}\n`);
}

export function askWindows(script: string, withinMs: number): Promise<string> {
  if (process.platform !== 'win32') {
    return Promise.reject(new WindowsAskFailure('is asked only on Windows'));
  }
  return new Promise<string>((resolve, reject) => {
    queued.push({ script, withinMs, resolve, reject });
    if (out === null) {
      sendNext();
    }
  });
}
