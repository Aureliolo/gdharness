/**
 * A headless operation: the engine run on a project with the operations script, one JSON object written to a file
 * as the answer. Parameters cross as snake_case in a file, and a run that wrote no answer failed, with the reason in what it printed.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cachedClasses, cachedClassesAsync } from './class-cache.js';
import { emptyRecord } from './dictionary.js';
import { docCacheCrash, docCachesWritten, editorCacheDirectory } from './doc-cache.js';
import { EXIT_LEAK, projectSelfTypedExports, selfTypedSentence } from './engine-leaks.js';
import { type EngineRun, howItEnded, runEngine } from './engine-run.js';
import type { Sample } from './engine-spent.js';
import { errorMessage } from './errors.js';
import type { GameLog, LogEntry } from './game-log.js';
import { HEADLESS_OPERATIONS } from './headless-operations.js';
import { IMPORTABLE_EXTENSIONS } from './import-freshness.js';
import { freeLibraryCopiesAsync, seedExtensionList } from './library-copies.js';
import { realAsFarAsItExists } from './paths.js';
import { isRecord } from './records.js';
import { forceNextImport } from './reimport.js';
import { discard, scratchDirectory } from './scratch.js';
import { notCompiledIn } from './script-origins.js';
import type { OperationParams } from './tool-args.js';

export interface HeadlessEngine {
  readonly godotPath: string;
  readonly script: string;
  readonly debug: boolean;
  /** Start the engine as an editor, the only engine that can make an exporter or leave a non-tool script a placeholder. */
  readonly editor?: boolean;
  /**
   * The project the run is for where its engine runs on another folder, which gives its slot that project's
   * repository and priority.
   */
  readonly project?: string;
  /** How long an operation's engine may run before it is ended. Ten minutes when not given. */
  readonly ceiling?: { readonly ms: number; readonly said: string };
  readonly sample?: () => Promise<Sample>;
}

interface Reported {
  readonly messages: readonly LogEntry[];
  readonly messagesOmitted?: number;
  /** What was reported once the answer was written, which is not the operation's. */
  readonly afterAnswerMessages?: readonly LogEntry[];
  readonly afterAnswerOmitted?: number;
  /**
   * What those messages mean when the default note is wrong: a class list rebuild compiles the autoloads against the
   * list the engine started with, so one failing to compile is not broken.
   */
  readonly afterAnswerNote?: string;
  readonly exitLeakNote?: string;
  readonly beforeOperationMessages?: readonly LogEntry[];
  readonly beforeOperationOmitted?: number;
  readonly engineNote?: string;
  readonly classListUnreadable?: true;
}

export type HeadlessOutcome =
  | (Reported & {
      readonly ok: true;
      readonly payload: OperationParams;
      readonly afterAnswer?: string;
    })
  | (Reported & {
      readonly ok: false;
      readonly message: string;
      readonly scriptsChanged?: true;
    });

/** The script reads snake_case, the tools take camelCase. Only parameter names are renamed: what they hold crosses as written. */
function snakeCased(params: OperationParams): OperationParams {
  const result: OperationParams = emptyRecord();
  for (const [key, value] of Object.entries(params)) {
    const name = key.startsWith('_') ? key : key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
    result[name] = value;
  }
  return result;
}

/**
 * What an answer carries of [param outcome] besides its payload: the problems reported, how many older were left out,
 * and an engine that did not exit cleanly.
 */
export function engineExtras(
  outcome: Reported & { readonly afterAnswer?: string | undefined },
): Record<string, unknown> {
  const after = outcome.afterAnswerMessages ?? [];
  const before = outcome.beforeOperationMessages ?? [];
  // Beside whichever list holds the report at exit: after the answer when there is one, else among the operation's own.
  const leakIn = (entries: readonly LogEntry[]): string | undefined =>
    entries.some((entry) => EXIT_LEAK.test(entry.text)) ? outcome.exitLeakNote : undefined;
  const notes = (...parts: (string | undefined)[]): string | undefined =>
    parts.filter((part) => part !== undefined).join(' ') || undefined;
  const ownNote = notes(notImportedNote(outcome.messages), leakIn(outcome.messages));
  return {
    ...(outcome.engineNote === undefined ? {} : { engineNote: outcome.engineNote }),
    ...(outcome.messages.length > 0 ? { engine_messages: outcome.messages } : {}),
    ...(ownNote === undefined ? {} : { engine_messages_note: ownNote }),
    ...(before.length > 0
      ? {
          engine_messages_before_operation: before,
          engine_messages_before_operation_note: withNotCompiled(BEFORE_OPERATION_NOTE, before),
        }
      : {}),
    ...(outcome.beforeOperationOmitted === undefined
      ? {}
      : { engine_messages_before_operation_omitted: outcome.beforeOperationOmitted }),
    ...(outcome.messagesOmitted === undefined ? {} : { engine_messages_omitted: outcome.messagesOmitted }),
    ...(after.length > 0
      ? {
          engine_messages_after_answer: after,
          engine_messages_after_answer_note: notes(
            outcome.afterAnswerNote ?? withNotCompiled(AFTER_ANSWER_NOTE, after),
            leakIn(after),
          ),
        }
      : {}),
    ...(outcome.afterAnswerOmitted === undefined
      ? {}
      : { engine_messages_after_answer_omitted: outcome.afterAnswerOmitted }),
    ...(outcome.afterAnswer === undefined ? {} : { engine_after_answer: outcome.afterAnswer }),
  };
}

/**
 * Why messages printed after an operation answered are kept apart: Godot starts the autoloads in every script run,
 * after `_init`, with no switch to leave them out. Mixed in, their errors read as the operation's.
 */
const AFTER_ANSWER_NOTE =
  "Printed after this operation had written its answer, while the engine ran the project's autoloads and shut down: Godot starts a project's autoloads in every script run and cannot be told not to. An error raised in a project script here is that autoload's own, and none of these changes the answer.";

/**
 * [param note] with what a script the autoloads could not compile means for the project. The note says no message changes
 * the answer, which left a caller who registered a broken autoload with `saved: true` to guess its effect.
 */
export function withNotCompiled(note: string, entries: readonly LogEntry[]): string {
  const path = entries.map(notCompiledIn).find((found) => found !== undefined);
  return path === undefined
    ? note
    : `${note} ${path} did not compile, so every run of this project starts its autoloads without it until it is fixed. Its errors are among these.`;
}

/**
 * What "No loader found" means for a file the engine imports: it is loaded from its import, so until first imported
 * the engine has no loader and a scene using it reports a resource that is on disk as non-existent.
 */
export function notImportedNote(entries: readonly LogEntry[]): string | undefined {
  const paths = [
    ...new Set(
      entries.flatMap((entry) => {
        const path = /^No loader found for resource: (res:\/\/.+?)(?: \(expected type: .*\))?$/.exec(
          entry.text,
        )?.[1];
        const extension = path?.split('.').pop()?.toLowerCase() ?? '';
        return path !== undefined && IMPORTABLE_EXTENSIONS.includes(extension) ? [path] : [];
      }),
    ),
  ];
  if (paths.length === 0) {
    return undefined;
  }
  const one = paths.length === 1;
  return `${paths.join(', ')} ${one ? 'has' : 'have'} no import the engine can load, which is how a file it imports stands before it is first imported, so what uses ${one ? 'it' : 'them'} reads ${one ? 'it' : 'them'} as missing although ${one ? 'it is' : 'they are'} on disk: project_import reimport imports ${one ? 'it' : 'them'}.`;
}

const BEFORE_OPERATION_NOTE =
  "Printed while the engine started the project's autoloads, before this operation ran: an operation that compiles the project's scripts waits for them, because the engine knows an autoload's name only once it is in the tree. An error raised in a project script here is that autoload's own.";

const OWN_ERROR = '[ERROR] ';

/** What the operations script prints once its answer is written. Mirrors `ANSWERED` in godot_operations.gd. */
export const ANSWERED = '[gdharness] answered';

/**
 * What the script prints in `_init` for an operation that waits for the autoloads, and when it begins. Mirrors
 * godot_operations.gd.
 */
export const WAITING = '[gdharness] waiting for the autoloads';
export const BEGUN = '[gdharness] begun';

/** What the script prints before an operation when the engine could not read the class list. Mirrors godot_operations.gd. */
const UNREADABLE_CLASS_LIST = '[gdharness] the class list could not be read';

/**
 * What the script prints around engine output it provokes for a question of its own, such as whether a script parsed.
 * Those errors are about a file the answer does not describe, so they are left out. Mirrors logger.gd.
 */
export const ASIDE = '[gdharness] aside';
export const RESUMED = '[gdharness] resumed';

export function withoutAsides(entries: readonly LogEntry[]): LogEntry[] {
  const kept: LogEntry[] = [];
  let aside = false;
  for (const entry of entries) {
    const mark = entry.source === 'stderr' ? entry.text : '';
    if (mark === ASIDE || mark === RESUMED) {
      aside = mark === ASIDE;
    } else if (!aside) {
      kept.push(entry);
    }
  }
  return kept;
}

const MESSAGES_KEPT = 200;
const OPERATION_CEILING = { ms: 600_000, said: 'ten minutes' } as const;

const ERRORS_NAMED = 3;

/**
 * Every problem [param log] holds: the engine's warnings and errors, and the script's own `[ERROR]` lines as errors,
 * which as ordinary lines were dropped from an answer that went on to say it had succeeded.
 */
function problemsIn(log: GameLog): LogEntry[] {
  return problemsAmong(log.everything());
}

function problemsAmong(entries: readonly LogEntry[]): LogEntry[] {
  return entries.flatMap((entry): LogEntry[] => {
    if (entry.severity !== 'info') {
      return [entry];
    }
    if (entry.source === 'stderr' && entry.text.startsWith(OWN_ERROR)) {
      return [{ ...entry, severity: 'error', text: entry.text.slice(OWN_ERROR.length) }];
    }
    return [];
  });
}

function reported(problems: readonly LogEntry[]): Reported {
  const omitted = Math.max(0, problems.length - MESSAGES_KEPT);
  return omitted === 0
    ? { messages: problems }
    : { messages: problems.slice(omitted), messagesOmitted: omitted };
}

/**
 * The reason a run failed: the script's own refusals first, then the engine's first errors, which are the cause more
 * often than what they set off, then stdout's last words for a run that reported nothing.
 */
function reason(log: GameLog, problems: readonly LogEntry[]): string {
  const own = refusalsIn(log);
  if (own.length > 0) {
    return own.map((entry) => entry.text.slice(OWN_ERROR.length)).join('; ');
  }
  const errors = problems.filter((entry) => entry.severity === 'error').map((entry) => entry.text);
  if (errors.length > 0) {
    const rest = errors.length - ERRORS_NAMED;
    return rest > 0
      ? `${errors.slice(0, ERRORS_NAMED).join('; ')}; and ${rest} more error${rest === 1 ? '' : 's'}`
      : errors.join('; ');
  }
  const printed = log.everything().filter((entry) => entry.source === 'stdout');
  return printed.at(-1)?.text ?? 'no output at all';
}

function refusalsIn(log: GameLog): LogEntry[] {
  return log
    .everything()
    .filter(
      (entry) => entry.source === 'stderr' && entry.severity === 'info' && entry.text.startsWith(OWN_ERROR),
    );
}

/**
 * The first runtime error raised inside the operations script itself. The engine aborts only the function that raised
 * it, so the operation still answers and exits 0 with part missing. Read from the error's location, not its backtrace,
 * since a failing project script an operation calls has operation frames further down.
 */
export function scriptFault(
  problems: readonly LogEntry[],
  script: string,
): { readonly text: string; readonly at: string } | undefined {
  const spelled = (path: string): string => `(${path.replaceAll('\\', '/').toLowerCase()}/`;
  // Both spellings, since the engine may print the resolved one: macOS reaches a temporary directory through /var.
  const directories = [...new Set([spelled(dirname(script)), spelled(realAsFarAsItExists(dirname(script)))])];
  for (const entry of problems) {
    const at = entry.detail.find((line) => line.startsWith('at: '));
    if (entry.severity !== 'error' || at === undefined) {
      continue;
    }
    const lowered = at.replaceAll('\\', '/').toLowerCase();
    if (directories.some((directory) => lowered.includes(directory))) {
      return { text: entry.text, at: at.slice('at: '.length) };
    }
  }
  return undefined;
}

export type ImportOutcome = (
  | (Reported & { readonly ok: true })
  | (Reported & { readonly ok: false; readonly message: string })
) & {
  readonly librariesRetried?: readonly string[];
  readonly librariesNotLoaded?: readonly string[];
  readonly extensionNote?: string;
  /** Present when a pass crashed on its way out over a stale class reference cache: see {@link docCacheCrash}. */
  readonly docCacheNote?: string;
  readonly extensionsListed?: readonly string[];
};

/**
 * The GDExtension libraries an engine could not load because it could not make its own copy. On Windows an editor-hint
 * engine loads each from a `~` copy beside the library, which a running editor holds. Measured on 4.7.2: the import printed
 * "Error copying library" and ran without it, and a rerun loaded it, since each pass moves the copy aside ({@link freeLibraryCopies}).
 */
export function librariesNotCopied(messages: readonly LogEntry[]): string[] {
  const found = new Set<string>();
  for (const entry of messages) {
    const library = /Error copying library: (.+)$/.exec(entry.text)?.[1]?.trim();
    if (library !== undefined && library !== '') {
      found.add(library);
    }
  }
  return [...found];
}

function extensionRetryNote(libraries: readonly string[], stillNotLoaded: readonly string[] = []): string {
  const second =
    stillNotLoaded.length === 0
      ? 'so the import was run again and loaded the extension, and the messages are from that second run.'
      : `so the import was run again, and it still could not load ${stillNotLoaded.join(' and ')}: this answer is from an import without ${stillNotLoaded.length === 1 ? 'it' : 'them'}, and its messages say what the engine hit.`;
  return (
    `The first import could not load ${libraries.join(' and ')}: on Windows an engine running as the editor ` +
    'loads a GDExtension from a ~ copy beside the library, and the editor open on this project holds its own ' +
    'copy there, so the first engine started beside it cannot make one. That failed attempt moves the ' +
    `editor's copy aside, ${second} The editor's copy is left beside the library as a ~RF….TMP file, which ` +
    'the next import, export or editor this server starts on the project deletes once the editor has exited.'
  );
}

/**
 * The engine's own import pass, which mints a missing `.uid`, run a second time when the first could not copy an
 * extension library or crashed over a stale class reference cache. Not an operation: no script or answer. It uses the scratch
 * log file of other headless calls, since the project's `user://logs/godot.log` is rotated on start. [param options].engine keeps it in its slot.
 */
export async function runImport(
  godotPath: string,
  projectPath: string,
  options: {
    /** `res://` paths every pass reimports. Armed for the second pass too, since a resource the first imported reads as
     * up to date to it. */
    readonly forcing?: readonly string[];
    readonly engine?: ImportEngine;
  } = {},
): Promise<ImportOutcome> {
  const engine = options.engine ?? defaultImportEngine(godotPath, projectPath);
  const caches = editorCacheDirectory(godotPath);
  let listed: readonly string[] | undefined;
  const pass = async (): Promise<ImportOutcome> => {
    const seeded = seedExtensionList(projectPath);
    if (seeded !== null && seeded.length > 0) {
      listed = seeded;
    }
    for (const target of options.forcing ?? []) {
      forceNextImport(projectPath, target);
    }
    await freeLibraryCopiesAsync(projectPath);
    const cachesBefore = docCachesWritten(caches);
    const ran = await engine(['--headless', '--path', projectPath, '--import']);
    return judgeImport(ran, docCacheCrash(ran, cachesBefore, docCachesWritten(caches), 'import'));
  };
  const outcome = await twice(pass);
  return listed === undefined ? outcome : { ...outcome, extensionsListed: listed };
}

async function twice(pass: () => Promise<ImportOutcome>): Promise<ImportOutcome> {
  const first = await pass();
  const collided = librariesNotCopied(first.messages);
  const crash = first.docCacheNote;
  if (collided.length === 0 && crash === undefined) {
    return first;
  }
  const { docCacheNote: _, ...again } = await pass();
  const second =
    again.ok || crash === undefined
      ? again
      : { ...again, message: `${again.message.replace(/[.\s]+$/, '')}. ${crash}` };
  const still = librariesNotCopied(second.messages);
  return {
    ...second,
    ...(collided.length === 0
      ? {}
      : {
          librariesRetried: collided,
          ...(still.length === 0 ? {} : { librariesNotLoaded: still }),
          extensionNote: extensionRetryNote(collided, still),
        }),
    ...(crash === undefined ? {} : { docCacheNote: crash }),
  };
}

const NO_BLENDER = 'Blender path is invalid or not set';

const BLENDER_STOPPED =
  'the import pass stopped at a .blend file and imported nothing: the engine imports .blend files through Blender, which the editor setting filesystem/import/blender/blender_path names, and here it names none. Set it in an editor, or set the project setting filesystem/import/blender/enabled to false with project_settings set, which has the engine leave .blend files unimported.';

export type ImportEngine = (args: readonly string[]) => Promise<EngineRun>;

function defaultImportEngine(godotPath: string, projectPath: string): ImportEngine {
  return async (args) => {
    const logDir = scratchDirectory('import');
    try {
      return await runEngine(
        godotPath,
        [
          '--headless',
          '--log-file',
          join(logDir, 'engine.log'),
          ...args.filter((arg) => arg !== '--headless'),
        ],
        { project: projectPath, slotless: true },
      );
    } finally {
      discard(logDir);
    }
  };
}

export function judgeImport(ran: EngineRun, docCacheNote: string | null): ImportOutcome {
  const problems = problemsIn(ran.log);
  const crash = docCacheNote;
  // The engine exits 0 having imported nothing, the files before the .blend included, so it is a failure.
  if (problems.some((entry) => entry.text.startsWith(NO_BLENDER))) {
    return {
      ok: false,
      message: BLENDER_STOPPED,
      ...reported(problems),
      ...(crash === null ? {} : { docCacheNote: crash }),
    };
  }
  if (ran.exitCode === 0 && ran.failure === null) {
    return { ok: true, ...reported(problems), ...(crash === null ? {} : { docCacheNote: crash }) };
  }
  return {
    ok: false,
    message: `the import pass failed (${howItEnded(ran)}): ${reason(ran.log, problems)}`,
    ...reported(problems),
    ...(crash === null ? {} : { docCacheNote: crash }),
  };
}

/**
 * [param operation] run by the operations script on [param projectPath], with the scripts the engine never frees named
 * when it reported at exit what it still held.
 */
export async function runOperation(
  engine: HeadlessEngine,
  operation: string,
  params: OperationParams,
  projectPath: string,
): Promise<HeadlessOutcome> {
  // Read before the engine starts, since every start drops the entries whose script is gone, and the rebuild could then
  // answer them neither as removed nor, moved to another declarer, as changed.
  const listedBefore = operation === REFRESH_CLASS_LIST ? await cachedClassesAsync(projectPath) : null;
  const run = await operationOutcome(engine, operation, params, projectPath);
  const outcome = listedBefore === null ? run : answeredAgainst(run, listedBefore, projectPath);
  const heldAtExit = [...outcome.messages, ...(outcome.afterAnswerMessages ?? [])].some((entry) =>
    EXIT_LEAK.test(entry.text),
  );
  const note = heldAtExit ? selfTypedSentence(projectSelfTypedExports(projectPath)) : undefined;
  return note === undefined ? outcome : { ...outcome, exitLeakNote: note };
}

const REFRESH_CLASS_LIST = 'refresh_class_cache';

/**
 * The operations of project_import, the class rebuild among them, which take no engine slot: short steps that every other
 * call waits behind.
 */
const SLOTLESS_OPERATIONS: ReadonlySet<string> = new Set(
  Object.values(HEADLESS_OPERATIONS['project_import'] ?? {}),
);

/**
 * [param outcome] of a class list rebuild against [param listedBefore], the list before the start dropped what names a
 * gone script: `removed` is every class it held that the list no longer does, a class at another path is `changed`. A list
 * the engine could not read gave it no class, so each class it wrote stays `added`.
 */
function answeredAgainst(
  outcome: HeadlessOutcome,
  listedBefore: ReadonlyMap<string, string>,
  projectPath: string,
): HeadlessOutcome {
  if (!outcome.ok) {
    return outcome;
  }
  const unreadable = outcome.payload['unreadableList'] === true;
  const names = (key: string): string[] | null => {
    const answered = outcome.payload[key];
    return Array.isArray(answered)
      ? answered.filter((name): name is string => typeof name === 'string')
      : null;
  };
  const [added, removed, changed] = [names('added'), names('removed'), names('changed')];
  if (added === null || removed === null || changed === null) {
    return outcome;
  }
  const listedAfter = cachedClasses(projectPath) ?? new Map<string, string>();
  const unanswered = [...listedBefore.keys()].filter(
    (name) => !listedAfter.has(name) && !removed.includes(name),
  );
  const moved = unreadable ? [] : added.filter((name) => listedBefore.has(name));
  if (unanswered.length === 0 && moved.length === 0) {
    return outcome;
  }
  const payload = {
    ...outcome.payload,
    added: added.filter((name) => !moved.includes(name)),
    removed: [...removed, ...unanswered],
    changed: [
      ...changed,
      ...moved.filter((name) => listedBefore.get(name) !== listedAfter.get(name)),
    ].toSorted(),
  };
  return { ...outcome, payload };
}

async function operationOutcome(
  engine: HeadlessEngine,
  operation: string,
  params: OperationParams,
  projectPath: string,
): Promise<HeadlessOutcome> {
  // Parameters go via a file, since a JSON blob on argv meets Windows command-line parsing of \t, \r and \".
  const paramsDir = scratchDirectory('params');
  const paramsFile = join(paramsDir, `${operation}.json`);
  const answerFile = join(paramsDir, 'answer.json');
  writeFileSync(paramsFile, JSON.stringify(snakeCased(params)), 'utf8');
  const args = [
    '--headless',
    ...(engine.editor === true ? ['--editor'] : []),
    // Away from the project's `user://logs/godot.log`: the engine rotates that file at start, so a boot here would rotate a
    // running bench's log out from under it, and the bench kept writing at its old offset, leaving a zero-filled gap.
    '--log-file',
    join(paramsDir, 'engine.log'),
    '--path',
    projectPath,
    '--script',
    engine.script,
    operation,
    `@file:${paramsFile}`,
    answerFile,
    ...(engine.debug ? ['--debug-godot'] : []),
  ];

  let ran: EngineRun;
  let answer: ReturnType<typeof answerIn>;
  try {
    // One that never finishes holds an engine slot and a core for as long as the server lives.
    ran = await runEngine(engine.godotPath, args, {
      timeout: engine.ceiling ?? OPERATION_CEILING,
      project: engine.project ?? projectPath,
      ...(SLOTLESS_OPERATIONS.has(operation) ? { slotless: true } : {}),
      ...(engine.sample === undefined ? {} : { sample: engine.sample }),
    });
    answer = answerIn(answerFile);
  } finally {
    discard(paramsDir);
  }
  const outcome = judgedOutcome(operation, engine, ran, answer);
  const unreadable = withoutAsides(ran.log.everything()).some(
    (entry) => entry.source === 'stderr' && entry.text === UNREADABLE_CLASS_LIST,
  );
  return unreadable ? { ...outcome, classListUnreadable: true } : outcome;
}

function judgedOutcome(
  operation: string,
  engine: HeadlessEngine,
  ran: EngineRun,
  answer: ReturnType<typeof answerIn>,
): HeadlessOutcome {
  const seen = operationLogOf(ran, engine.editor === true);
  const { problems, afterAnswered } = seen;

  if (answer.kind === 'unreadable') {
    return {
      ok: false,
      message: `${operation} wrote an answer that could not be read (${answer.why})`,
      ...reported(problems),
      ...afterAnswered,
    };
  }
  // No answer is a refusal or an engine that never reached the script, whatever the exit status says.
  if (answer.kind === 'none') {
    return unansweredOutcome(operation, ran, seen);
  }
  if (answer.payload['scriptsChangedAtInstance'] === true) {
    const refused = unansweredOutcome(operation, ran, seen);
    return refused.ok ? refused : { ...refused, scriptsChanged: true };
  }
  const fault = scriptFault(problems, engine.script);
  if (fault !== undefined) {
    return {
      ok: false,
      message:
        `${operation} hit an error in the operations script, so its answer is left out: part of it was ` +
        `never computed. ${fault.text} (${fault.at})`,
      ...reported(problems),
      ...afterAnswered,
    };
  }
  const afterAnswer = unclean(ran, seen);
  return {
    ok: true,
    payload: answer.payload,
    ...reported(problems),
    ...afterAnswered,
    ...(afterAnswer === undefined ? {} : { afterAnswer }),
  };
}

interface OperationLog {
  readonly problems: readonly LogEntry[];
  readonly startup: readonly LogEntry[];
  readonly after: readonly LogEntry[];
  readonly answered: number;
  readonly waiting: number;
  readonly begun: number;
  readonly afterAnswered: Asides;
}

type Asides = Pick<
  Reported,
  'afterAnswerMessages' | 'afterAnswerOmitted' | 'beforeOperationMessages' | 'beforeOperationOmitted'
>;

/**
 * What an engine started as the editor says as it ends: it aborts its file scan and reports its windowless servers and
 * held objects as leaked. None of it is about the operation or the project.
 */
const EDITOR_EXIT_NOISE =
  /^Scan thread aborted\.\.\.$|^\d+ RID allocations of type .* were leaked at exit\.$|^\d+ RIDs of type ".*" were leaked\.$|^\d+ ObjectDB instances were leaked at exit/;

function operationLogOf(ran: EngineRun, editor: boolean): OperationLog {
  const everything = withoutAsides(ran.log.everything()).filter(
    (entry) => !editor || !EDITOR_EXIT_NOISE.test(entry.text),
  );
  const marked = (text: string): number =>
    everything.findIndex((entry) => entry.source === 'stderr' && entry.text === text);
  const answered = marked(ANSWERED);
  const waiting = marked(WAITING);
  const begun = marked(BEGUN);
  const ended = answered === -1 ? everything.length : answered;
  // An operation that waited ran between the two marks. Before the first is its own start, between them the autoloads'.
  const problems =
    waiting === -1
      ? problemsAmong(everything.slice(0, ended))
      : problemsAmong([
          ...everything.slice(0, waiting),
          ...(begun === -1 ? [] : everything.slice(begun + 1, ended)),
        ]);
  const startup =
    waiting === -1 ? [] : problemsAmong(everything.slice(waiting + 1, begun === -1 ? ended : begun));
  const after = answered === -1 ? [] : problemsAmong(everything.slice(answered + 1));
  return { problems, startup, after, answered, waiting, begun, afterAnswered: asidesOf(after, startup) };
}

function asidesOf(after: readonly LogEntry[], startup: readonly LogEntry[]): Asides {
  return {
    ...(after.length === 0 ? {} : { afterAnswerMessages: after.slice(-MESSAGES_KEPT) }),
    ...(after.length > MESSAGES_KEPT ? { afterAnswerOmitted: after.length - MESSAGES_KEPT } : {}),
    ...(startup.length === 0 ? {} : { beforeOperationMessages: startup.slice(-MESSAGES_KEPT) }),
    ...(startup.length > MESSAGES_KEPT ? { beforeOperationOmitted: startup.length - MESSAGES_KEPT } : {}),
  };
}

function unansweredOutcome(operation: string, ran: EngineRun, seen: OperationLog): HeadlessOutcome {
  const { problems, startup, waiting, begun, afterAnswered } = seen;
  if (waiting !== -1 && begun === -1) {
    return {
      ok: false,
      message:
        `${operation} never ran: the engine ended (${howItEnded(ran)}) while it started the project's ` +
        `autoloads, which this operation waits for. The last it reported: ${reason(ran.log, startup)}`,
      ...reported(problems),
      ...afterAnswered,
    };
  }
  // A refusal the script made is the whole message. Prefixed with the script and exit status it read as a crash in
  // something the caller never called, and came back again under engine_messages.
  const refusals = refusalsIn(ran.log);
  if (refusals.length > 0) {
    const said = new Set(refusals.map((entry) => entry.index));
    return {
      ok: false,
      message: refusals.map((entry) => entry.text.slice(OWN_ERROR.length)).join('; '),
      ...reported(problems.filter((entry) => !said.has(entry.index))),
    };
  }
  const ending =
    ran.exitCode === 0 && ran.failure === null ? 'produced no result' : `failed (${howItEnded(ran)})`;
  return {
    ok: false,
    message: `${operation} ${ending}: ${reason(ran.log, problems)}`,
    ...reported(problems),
  };
}

function unclean(ran: EngineRun, seen: OperationLog): string | undefined {
  // The answer is written before the engine shuts down and the autoloads run, so a later failure did not undo it.
  const onTheWayOut = seen.answered === -1 ? seen.problems : seen.after;
  return ran.exitCode === 0 && ran.failure === null
    ? undefined
    : `The operation finished and wrote this answer, and then the engine did not exit cleanly (${howItEnded(ran)}). ${
        onTheWayOut.length === 0
          ? 'It printed no error or warning on the way out.'
          : `What it reported on the way out is under ${seen.answered === -1 ? 'engine_messages' : 'engine_messages_after_answer'}.`
      }`;
}

export function answerIn(
  file: string,
):
  | { readonly kind: 'none' }
  | { readonly kind: 'answer'; readonly payload: OperationParams }
  | { readonly kind: 'unreadable'; readonly why: string } {
  if (!existsSync(file)) {
    return { kind: 'none' };
  }
  const text = readFileSync(file, 'utf8');
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed)
      ? { kind: 'answer', payload: parsed }
      : { kind: 'unreadable', why: `it is JSON but not an object: ${text.slice(0, 200)}` };
  } catch (error) {
    return {
      kind: 'unreadable',
      why: `${errorMessage(error)}: ${text.slice(0, 200)}`,
    };
  }
}
