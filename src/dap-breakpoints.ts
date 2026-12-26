import { type DAPBody, DapWire, type ReceivedMessage, said } from './dap-wire.js';
import { errorMessage } from './errors.js';
import { isRecord } from './records.js';

function fileKey(path: string): string {
  return process.platform === 'win32' ? path.replaceAll('\\', '/').toLowerCase() : path;
}

export function withoutBreakpoint(
  held: readonly HeldBreakpoint[],
  scriptPath: string,
  line: number,
): HeldBreakpoint[] | null {
  const key = fileKey(scriptPath);
  const holds = (one: HeldBreakpoint): boolean => fileKey(one.scriptPath) === key && one.lines.includes(line);
  if (!held.some(holds)) {
    return null;
  }
  return held.flatMap((one) => {
    if (!holds(one)) {
      return [one];
    }
    const lines = one.lines.filter((other) => other !== line);
    return lines.length > 0 ? [{ scriptPath: one.scriptPath, lines }] : [];
  });
}

export interface HeldBreakpoint {
  readonly scriptPath: string;
  readonly lines: readonly number[];
}

interface RefusedBreakpoint {
  readonly scriptPath: string;
  readonly reason: string;
}

export abstract class DapBreakpoints extends DapWire {
  private readonly breakpoints = new Map<string, Set<number>>();
  private readonly spelled = new Map<string, string>();
  private readonly inEditor = new Map<string, Set<number>>();
  private onBreakpointsChanged: ((held: HeldBreakpoint[]) => void) | null = null;
  private onRemovedNotHeld: ((scriptPath: string, line: number) => void) | null = null;

  protected forgetSession(): void {
    this.inEditor.clear();
  }

  protected handleBreakpointEvent(event: ReceivedMessage): void {
    const body = event.body;
    const breakpoint = body?.['breakpoint'];
    const source = isRecord(breakpoint) ? breakpoint['source'] : undefined;
    const path = isRecord(source) ? source['path'] : undefined;
    const line = isRecord(breakpoint) ? breakpoint['line'] : undefined;
    if (typeof path !== 'string' || typeof line !== 'number') {
      return;
    }
    const key = fileKey(path);
    if (!this.spelled.has(key)) {
      this.spelled.set(key, path);
    }
    if (said(body, 'reason') === 'removed') {
      this.forgetBreakpointHeld(key, line, path);
      return;
    }
    const known = this.inEditor.get(key) ?? new Set<number>();
    known.add(line);
    this.inEditor.set(key, known);
  }

  private forgetBreakpointHeld(key: string, line: number, path: string): void {
    this.inEditor.get(key)?.delete(line);
    const held = this.breakpoints.get(key);
    if (held?.delete(line) !== true) {
      this.onRemovedNotHeld?.(path, line);
      return;
    }
    if (held.size === 0) {
      this.breakpoints.delete(key);
    }
    this.onBreakpointsChanged?.(this.breakpointsHeld());
  }

  async setBreakpoint(filePath: string, line: number): Promise<DAPBody> {
    const wanted = new Set([...(this.breakpoints.get(fileKey(filePath)) ?? []), line]);
    return await this.sendBreakpoints(filePath, wanted);
  }

  async removeBreakpoint(filePath: string, line: number): Promise<DAPBody> {
    const wanted = new Set(this.breakpoints.get(fileKey(filePath)));
    wanted.delete(line);
    return await this.sendBreakpoints(filePath, wanted, line);
  }

  private async sendBreakpoints(
    filePath: string,
    mine: ReadonlySet<number>,
    clearing?: number,
  ): Promise<DAPBody> {
    await this.ensureConnected();
    await this.initialize();
    const key = fileKey(filePath);
    this.spelled.set(key, filePath);
    const lines = new Set([...mine, ...(this.inEditor.get(key) ?? [])]);
    if (clearing !== undefined) {
      lines.delete(clearing);
    }
    const sorted = Array.from(lines).toSorted((a, b) => a - b);
    const answer = await this.sendRequest('setBreakpoints', {
      source: { path: filePath },
      breakpoints: sorted.map((breakpointLine) => ({ line: breakpointLine })),
    });
    if (mine.size === 0) {
      this.breakpoints.delete(key);
    } else {
      this.breakpoints.set(key, new Set(mine));
    }
    if (lines.size === 0) {
      this.inEditor.delete(key);
    } else {
      this.inEditor.set(key, lines);
    }
    return answer;
  }

  setBreakpointsSink(sink: (held: HeldBreakpoint[]) => void): void {
    this.onBreakpointsChanged = sink;
  }

  setRemovedNotHeldSink(sink: (scriptPath: string, line: number) => void): void {
    this.onRemovedNotHeld = sink;
  }

  breakpointsInEditor(): HeldBreakpoint[] {
    const theirs: HeldBreakpoint[] = [];
    for (const [key, lines] of this.inEditor) {
      const mine = this.breakpoints.get(key);
      const rest = Array.from(lines)
        .filter((line) => !mine?.has(line))
        .toSorted((a, b) => a - b);
      if (rest.length > 0) {
        theirs.push({ scriptPath: this.spelled.get(key) ?? key, lines: rest });
      }
    }
    return theirs;
  }

  async reapplyBreakpoints(): Promise<{ applied: HeldBreakpoint[]; refused: RefusedBreakpoint[] }> {
    const applied: HeldBreakpoint[] = [];
    const refused: RefusedBreakpoint[] = [];
    for (const [key, lines] of Array.from(this.breakpoints)) {
      const filePath = this.spelled.get(key) ?? key;
      try {
        await this.sendBreakpoints(filePath, lines);
        applied.push({ scriptPath: filePath, lines: Array.from(lines).toSorted((a, b) => a - b) });
      } catch (error) {
        this.breakpoints.delete(key);
        refused.push({
          scriptPath: filePath,
          reason: errorMessage(error),
        });
      }
    }
    if (refused.length > 0) {
      this.onBreakpointsChanged?.(this.breakpointsHeld());
    }
    return { applied, refused };
  }

  breakpointsHeld(): HeldBreakpoint[] {
    return Array.from(this.breakpoints, ([key, lines]) => ({
      scriptPath: this.spelled.get(key) ?? key,
      lines: Array.from(lines).toSorted((a, b) => a - b),
    }));
  }

  forgetBreakpoint(scriptPath: string, line: number): boolean {
    const key = fileKey(scriptPath);
    const lines = this.breakpoints.get(key);
    if (lines === undefined) {
      return false;
    }
    const held = lines.delete(line);
    if (lines.size === 0) {
      this.breakpoints.delete(key);
      this.spelled.delete(key);
    }
    return held;
  }

  holdBreakpoints(held: readonly HeldBreakpoint[]): void {
    for (const { scriptPath, lines } of held) {
      const key = fileKey(scriptPath);
      const fileBreakpoints = this.breakpoints.get(key) ?? new Set<number>();
      for (const line of lines) {
        fileBreakpoints.add(line);
      }
      if (fileBreakpoints.size > 0) {
        this.breakpoints.set(key, fileBreakpoints);
        this.spelled.set(key, scriptPath);
      }
    }
  }
}
