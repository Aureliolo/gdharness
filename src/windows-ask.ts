import { tmpdir } from 'node:os';
import process from 'node:process';
import { type ChildProcessWithoutNullStreams, spawnHidden } from './spawn.js';

/**
 * One PowerShell for every question this process asks Windows about processes. A PowerShell per question cost about 800 ms idle, and past the listing's fifteen seconds under full load.
 * The helper reads one question per line, answers each on one line, and ends when its input does, so a killed server takes it along.
 * Nothing about it keeps this process alive except a question waiting for its answer.
 */

// UTF-8 out, because Windows PowerShell writes a pipe in the console's code page, which garbles a non-ASCII command line so no path comparison matches it.
// Questions and answers go as base64 of UTF-8, so a line break in either is not a frame.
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

/**
 * A question the helper did not answer, and how: a timeout, the helper going, and PowerShell
 * refusing are three causes with three different next steps.
 */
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

/**
 * How long a helper that has answered nothing yet is given to start. A question's budget measures
 * the question, so a start slower than the budget would otherwise end every helper before it could
 * answer, and the next question would pay for another start.
 */
const START_ALLOWANCE_MS = 15_000;

/**
 * How long a helper with nothing to answer is kept. A server that sits idle between sessions'
 * calls would otherwise hold a PowerShell for its whole life. Settable so a case need not wait it out.
 */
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
/**
 * The question out now, and the ones waiting behind it. One at a time, because PowerShell answers one at a time and a budget has to measure the question rather than the queue.
 */
let out: Asked | null = null;
const queued: Question[] = [];

/**
 * Holds this process open on [param pipe], or lets go of it, where the pipe has the call: Node hands
 * a pipe over as a socket that does. Bun's pipes have no such calls, and asked for them regardless
 * every question threw before it was asked.
 */
function holdOn(pipe: object, wanted: boolean): void {
  const call: unknown = Reflect.get(pipe, wanted ? 'ref' : 'unref');
  if (typeof call === 'function') {
    Reflect.apply(call, pipe, []);
  }
}

/** Whether the helper's output is holding this process open, so each change is made once. */
let held = false;

/**
 * Whether anything is out or waiting, which is what keeps this process alive for the answer. Only
 * on a change: Bun counts its refs, so two questions sent back to back and one release at the end
 * left the pipe held and the process running after its last answer.
 */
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
    // In the temporary directory rather than the server's, which is usually somebody's project: Windows PowerShell saves its module cache relative to where it runs
    // when the profile's local application data does not resolve.
    { cwd: tmpdir() },
  );
  // Per helper: the unfinished end of an ended helper's answer must not join the next one's line.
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
    // A helper that went while a question was being written: its exit answers for the question.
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
  // A new pipe holds the process until it is let go of.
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
    // Ended rather than waited on: a PowerShell stuck on one question answers none after it. The
    // next question starts another. Not while the helper is still starting, which a question's
    // budget was never meant to cover: its late answer to this question is dropped by id.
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

/**
 * What [param script] prints, run in the helper once the questions ahead of it are answered. It
 * has [param withinMs] from being sent, after which it is refused and the helper ended.
 */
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
