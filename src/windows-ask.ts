import { tmpdir } from 'node:os';
import process from 'node:process';
import { errorMessage } from './errors.js';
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
  constructor(how: string, who = 'PowerShell') {
    super(`${who} ${how}`);
  }
}

// The helper could not be started, or ended before it wrote a line.
export class WindowsAskRefused extends WindowsAskFailure {}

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

function holdOn(pipe: object, wanted: boolean): void {
  const call: unknown = Reflect.get(pipe, wanted ? 'ref' : 'unref');
  if (typeof call === 'function') {
    Reflect.apply(call, pipe, []);
  }
}

export class LineHelper {
  private readonly named: string;
  private readonly start: () => ChildProcessWithoutNullStreams;
  private readonly idle: { readonly ms: number };
  private idleTimer: NodeJS.Timeout | null = null;
  private helper: ChildProcessWithoutNullStreams | null = null;
  private spawnedAt = 0;
  private heard = false;
  private held = false;
  private next = 1;
  private out: Asked | null = null;
  private readonly queued: Question[] = [];

  constructor(named: string, start: () => ChildProcessWithoutNullStreams, idle: { readonly ms: number }) {
    this.named = named;
    this.start = start;
    this.idle = idle;
  }

  ask(script: string, withinMs: number): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      this.queued.push({ script, withinMs, resolve, reject });
      if (this.out === null) {
        this.sendNext();
      }
    });
  }

  private stopIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private endWhenIdle(child: ChildProcessWithoutNullStreams): void {
    this.stopIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.helper === child && this.out === null && this.queued.length === 0) {
        this.helper = null;
        child.kill();
      }
    }, this.idle.ms);
    this.idleTimer.unref();
  }

  private holding(child: ChildProcessWithoutNullStreams, wanted: boolean): void {
    if (this.held === wanted) {
      return;
    }
    this.held = wanted;
    holdOn(child.stdout, wanted);
  }

  private running(): ChildProcessWithoutNullStreams {
    if (this.helper?.exitCode === null && this.helper.signalCode === null) {
      return this.helper;
    }
    const child = this.start();
    let buffered = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffered += chunk;
      for (let end = buffered.indexOf('\n'); end !== -1; end = buffered.indexOf('\n')) {
        const line = buffered.slice(0, end).trim();
        buffered = buffered.slice(end + 1);
        if (this.helper === child) {
          this.heard = true;
          this.answered(line);
        }
      }
    });
    child.stderr.resume();
    child.stdin.on('error', () => {
      // Its exit answers the question.
    });
    const gone = (): void => {
      if (this.helper !== child) {
        return;
      }
      this.helper = null;
      if (this.out !== null) {
        clearTimeout(this.out.timer);
        const Failure = this.heard ? WindowsAskFailure : WindowsAskRefused;
        this.out.question.reject(new Failure('exited before it answered', this.named));
        this.out = null;
      }
      this.sendNext();
    };
    child.once('exit', gone);
    child.once('error', gone);
    child.unref();
    holdOn(child.stdin, false);
    holdOn(child.stderr, false);
    this.held = true;
    this.holding(child, false);
    this.helper = child;
    this.spawnedAt = Date.now();
    this.heard = false;
    return child;
  }

  private answered(line: string): void {
    const [id, tag, body] = line.split(' ');
    if (this.out === null || this.out.id !== Number(id)) {
      return;
    }
    const { question, timer } = this.out;
    clearTimeout(timer);
    this.out = null;
    const said = Buffer.from(body ?? '', 'base64').toString('utf8');
    if (tag === 'OK') {
      question.resolve(said);
    } else {
      question.reject(
        new WindowsAskFailure(`refused the question: ${said.trim() || 'no reason given'}`, this.named),
      );
    }
    this.sendNext();
  }

  private sendNext(): void {
    const question = this.queued.shift();
    if (question === undefined) {
      if (this.helper !== null) {
        this.holding(this.helper, false);
        this.endWhenIdle(this.helper);
      }
      return;
    }
    this.stopIdleTimer();
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.running();
    } catch (error) {
      question.reject(new WindowsAskRefused(`did not start: ${errorMessage(error)}`, this.named));
      this.sendNext();
      return;
    }
    this.holding(child, true);
    const id = this.next;
    this.next += 1;
    const timer = setTimeout(() => {
      if (this.out?.id !== id) {
        return;
      }
      this.out = null;
      question.reject(new WindowsAskFailure(`did not answer within ${question.withinMs}ms`, this.named));
      const starting = !this.heard && Date.now() - this.spawnedAt < START_ALLOWANCE_MS;
      if (this.helper === child && !starting) {
        this.helper = null;
        child.kill();
      }
      this.sendNext();
    }, question.withinMs);
    this.out = { id, question, timer };
    child.stdin.write(`${id} ${Buffer.from(question.script, 'utf8').toString('base64')}\n`);
  }
}

const powerShell = new LineHelper(
  'PowerShell',
  () =>
    spawnHidden(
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
    ),
  helperIdle,
);

export function askWindows(script: string, withinMs: number): Promise<string> {
  if (process.platform !== 'win32') {
    return Promise.reject(new WindowsAskFailure('is asked only on Windows'));
  }
  return powerShell.ask(script, withinMs);
}
