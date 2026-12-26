import type { declaredIn, Script } from './class-graph.js';
import type { Position } from './gdscript-regions.js';
import type { ProjectText, Reach } from './project-scan.js';
import type { Plan } from './rename-plan.js';
import type { LeftAloneDetail } from './rename-report.js';
import type { Rewrite } from './rewrites.js';

export interface RenameRequest {
  readonly projectPath: string;
  readonly scriptPath: string;
  readonly symbol: string;
  readonly newName: string;
  readonly newScriptPath: string | null;
}

export interface NameTaken {
  readonly as: readonly string[];
  readonly declaredBy: string | null;
}

export function answerFor(answers: Readonly<Record<string, NameTaken>>, name: string): NameTaken | undefined {
  return Object.hasOwn(answers, name) ? answers[name] : undefined;
}

export interface RenameServices {
  namesTaken(names: readonly string[], base: string | null): Promise<Record<string, NameTaken>>;
  references(absolute: string, text: string, at: Position): Promise<Located[]>;
  definitions(absolute: string, text: string, at: Position): Promise<Located[]>;
}

export interface Located {
  readonly file: string;
  readonly line: number;
  readonly character: number;
}

export type RenameOutcome =
  | {
      readonly ok: true;
      readonly report: Record<string, unknown>;
      readonly rewrites: Rewrite[];
      readonly isClass: boolean;
      readonly moved: { readonly from: string; readonly to: string } | null;
      // An editor reloading a script type-checks it against its copies of what it uses, so declaring
      // scripts come first, each after the scripts it inherits from.
      readonly scriptsInOrder: string[];
      readonly detail: LeftAloneDetail | null;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly advice?: string[];
      readonly conflicts?: string[];
    };

export type Refused = Extract<RenameOutcome, { ok: false }>;

export interface RenameContext {
  readonly request: RenameRequest;
  readonly services: RenameServices;
  readonly declaringPath: string;
  readonly texts: readonly ProjectText[];
  readonly reach: Reach;
  readonly scripts: ReadonlyMap<string, Script>;
  readonly declaring: Script;
  readonly declared: ReturnType<typeof declaredIn>;
}

export interface Planned {
  readonly plan: Plan;
  readonly what: string;
  readonly resolvedBy: string;
  readonly took: LanguageServerTook | null;
  readonly overrides: string[];
  readonly declaringFiles: string[];
}

export function nameTaken(symbol: string, newName: string, conflicts: string[]): Refused {
  return { ok: false, reason: `${symbol} cannot be renamed to ${newName}: the name is taken.`, conflicts };
}

export interface LanguageServerTook {
  references: { asked: number; ms: number };
  definitions: { asked: number; ms: number };
}
