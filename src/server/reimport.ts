/** Refreshing uids, reimporting files and setting import options, through the editor or the engine. */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { withAddonPathsCounted } from '../class-cache.js';
import { errorMessage } from '../errors.js';
import { AddonOfAnotherRelease } from '../godot-bridge.js';
import { engineExtras, runImport } from '../headless.js';
import { importedIntoTheProject } from '../import-freshness.js';
import { pathsInUidCache, scriptsWithoutUid } from '../project-scan.js';
import { isRecord } from '../records.js';
import type { GodotServer } from '../server.js';
import {
  asParams,
  type OperationParams,
  readNonEmptyString,
  readNumber,
  readPositiveNumber,
  readString,
} from '../tool-args.js';
import { editorIsScanningOrImporting } from './capture.js';
import { editorHasOpen } from './editor-connection.js';
import { headlessOperation, headlessOutcomeAnswer } from './headless-ops.js';
import { checkedProject, chosenEngine, containProjectFiles } from './project-checks.js';
import { handleRescanFilesystem } from './rescan.js';
import { untilTheEditorsScanIsWritten, withEngineNote, withScanWait } from './scan-wait.js';
import { writtenOutThroughALink } from './scene-writes.js';

/**
 * What refresh_uids says about the files the engine would not import, counted in their number:
 * the list is under stillWithoutUid, and the sentence is what says the engine declined them.
 */
export function uidsLeftNote(left: number): string {
  if (left === 0) {
    return 'No scene was written: this reads the project and imports it, and does not resave anything.';
  }
  const them = left === 1 ? 'it' : 'them';
  return `${left === 1 ? 'One file' : `${left} files`} still ${left === 1 ? 'has' : 'have'} no .uid, named under stillWithoutUid, which is the engine declining to import ${them} rather than this op skipping ${them}. No scene was written.`;
}

/**
 * How long project_import waits for a reimport by default. Downstream, the editor took 58 s over
 * 211 changed glTF scenes, so the wait is set well past a project of that size.
 */
const REIMPORT_TIMEOUT_MS = 300_000;

/** The path, status and reason of each resource a get_import_status answer lists. */
function importStatuses(payload: OperationParams): { path: string; status: string; reason?: string }[] {
  const listed = payload['resources'];
  if (!Array.isArray(listed)) {
    return [];
  }
  return listed.map((entry) => {
    const one = asParams(entry);
    const reason = readString(one, 'reason');
    return {
      path: readString(one, 'path') ?? '',
      status: readString(one, 'status') ?? 'unknown',
      ...(reason === undefined ? {} : { reason }),
    };
  });
}

/**
 * The sentence for options set_options wrote that the sidecar held no value for, or an empty one.
 * Only the importer knows which options it has, and without a reimport a misspelt name was answered
 * as written like any other, so a caller learned nothing until the import ignored it.
 */
function unheldNote(changed: unknown): string {
  if (!isRecord(changed)) {
    return '';
  }
  const unheld = Object.entries(changed)
    .filter(([, change]) => isRecord(change) && !('was' in change))
    .map(([name]) => name);
  if (unheld.length === 0) {
    return '';
  }
  const one = unheld.length === 1;
  return ` ${unheld.join(', ')} ${one ? 'was' : 'were'} not in the import file before, so only that reimport can tell whether the importer has ${one ? 'it' : 'them'}: one it lacks is dropped from the file then, and the reimport through set_options says which.`;
}

/** What a reimport answers: the payload, or the refusal. */
type ImportAnswer = { ok: true; payload: OperationParams } | { ok: false; response: ToolResponse };

/** What a reimport knows once it has found the files behind. */
interface ImportTargets {
  readonly projectPath: string;
  readonly resourcePath: string | undefined;
  readonly force: boolean;
  readonly timeoutMs: number;
  readonly sourceless: { missingSource?: string[] };
  readonly targets: string[];
}

/** What a reimport is working on once it has chosen the editor or the engine, passed from step to step. */
interface ImportRun {
  readonly projectPath: string;
  readonly timeoutMs: number;
  readonly force: boolean;
  readonly sourceless: { missingSource?: string[] };
  readonly targets: string[];
  readonly statusAsk: OperationParams;
  readonly extra: OperationParams;
  readonly viaEditor: boolean;
  readonly behindElsewhere: string[];
}

/** What a project_import set_options call is working on, passed from step to step. */
interface ImportOptionsWrite {
  readonly project: { readonly value: { readonly path: string } };
  readonly contained: { readonly value: OperationParams };
  readonly args: OperationParams;
  readonly written: { readonly payload: Record<string, unknown> };
  readonly params: OperationParams;
  readonly given: string;
  readonly resource: string;
  readonly sidecar: string;
  readonly before: string | null;
}

/**
 * Gives every script and shader a current UID, by running the engine's own import pass.
 *
 * This used to load every scene and resave it, which is the one thing it must not do. Outside the
 * editor that round trip writes a header the engine rebuilt from what it could see, so `load_steps`
 * went and, worse, so did the scene's own `uid=`: an op whose whole purpose is keeping UID
 * references resolvable was deleting the UID that other resources point at, in every scene in the
 * project, on a call that named none of them. It reported `scripts_resaved` for those saves too,
 * while `ResourceSaver.save` on a script answers OK headlessly and writes no sidecar at all, so
 * the count said a UID had been made whenever none had.
 *
 * The import pass is what mints a `.uid`, and it leaves scenes byte for byte as they were. What is
 * reported is read off the directory either side of it rather than counted as the engine goes,
 * because the sidecar being there afterwards is the only thing a caller actually wanted to know.
 */
export async function handleRefreshUids(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  const projectPath = project.value.path;
  const engine = await chosenEngine(server, projectPath);
  if (!engine.ok) {
    return engine.response;
  }

  // The import pass is an engine on the project that writes the class cache itself, so it waits
  // for the open editor's scan the way every other engine started here does.
  const scanned = await untilTheEditorsScanIsWritten(server, projectPath);
  const before = scriptsWithoutUid(projectPath);
  const cachedBefore = pathsInUidCache(projectPath);
  const imported = await runImport(engine.value, projectPath);
  if (!imported.ok) {
    return headlessOutcomeAnswer(server, withScanWait(withEngineNote(imported, engine.note), scanned));
  }
  const after = scriptsWithoutUid(projectPath);
  const given = before.filter((script) => !after.includes(script));
  // Read off the cache itself, since a file named by path under namedByPath gains its uid there
  // and nowhere a caller could look: its own header already held it.
  const cachedAfter = pathsInUidCache(projectPath);
  const cached =
    cachedAfter === null
      ? null
      : [...cachedAfter].filter((path) => cachedBefore?.has(path) !== true).toSorted();

  return headlessOutcomeAnswer(
    server,
    withScanWait(
      {
        ok: true,
        messages: imported.messages,
        ...(imported.messagesOmitted === undefined ? {} : { messagesOmitted: imported.messagesOmitted }),
        ...(engine.note === null ? {} : { engineNote: engine.note }),
        payload: {
          uidsCreated: given,
          ...(cached === null
            ? {
                uidCacheNote:
                  'The import pass left no uid cache this server could read, .godot/uid_cache.bin.',
              }
            : { uidsCached: cached }),
          stillWithoutUid: after,
          // Said rather than implied: the op resaved every scene for as long as it existed, so a
          // caller who knows it by its diff needs telling that the diff is the bug and is gone.
          note: uidsLeftNote(after.length),
          ...(imported.extensionNote === undefined ? {} : { extensionNote: imported.extensionNote }),
          ...(imported.extensionsListed === undefined ? {} : { extensionsListed: imported.extensionsListed }),
          ...(imported.docCacheNote === undefined ? {} : { docCacheNote: imported.docCacheNote }),
        },
      },
      scanned,
    ),
  );
}

/**
 * project_import reimport: reimports what status says needs it, or everything named with force,
 * and answers from a second status read what the reimport left current.
 *
 * Through the editor when one serves the project, so the editor imports on its own thread and
 * reloads what it holds. An import pass beside it would leave it holding the old resources and
 * importing them all again on its next scan. Otherwise through the engine's own import pass,
 * which only reimports what it judges stale, so each resource is first made stale in its eyes.
 */
export async function handleReimport(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  const contained = containProjectFiles(server, args);
  if (!contained.ok) {
    return contained.response;
  }
  // The import gives a uid to every script without one, as the editor's scan does, and those
  // sidecars land in the project beside the scripts, where version control sees them.
  const unminted = scriptsWithoutUid(project.value.path);
  const outcome = await reimport(
    server,
    project.value.path,
    readNonEmptyString(contained.value, 'resourcePath'),
    args['force'] === true,
    readPositiveNumber(args, 'timeoutMs') ?? REIMPORT_TIMEOUT_MS,
  );
  if (!outcome.ok) {
    return outcome.response;
  }
  const stillUnminted = scriptsWithoutUid(project.value.path);
  const uids = withAddonPathsCounted(
    unminted.filter((script) => !stillUnminted.includes(script)).map((script) => `res://${script}`),
  );
  return server.jsonTextResponse({
    ...outcome.payload,
    ...(uids.own.length === 0 ? {} : { uidsWritten: uids.own }),
    ...(Object.keys(uids.inAddons).length === 0 ? {} : { uidsWrittenInAddons: uids.inAddons }),
  });
}

/**
 * project_import set_options: the options written to the sidecar, then applied by a reimport
 * unless the caller said not to. Written alone, they reach the import only when the editor's next
 * scan finds the sidecar changed.
 */
export async function handleSetImportOptions(
  server: GodotServer,
  args: OperationParams,
): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  const contained = containProjectFiles(server, args);
  if (!contained.ok) {
    return contained.response;
  }
  const {
    op: _op,
    projectPath: _projectPath,
    reimport: _reimport,
    timeoutMs: _timeoutMs,
    ...params
  } = contained.value;
  const behindALink = writtenOutThroughALink(server, project.value.path, contained.value, ['resourcePath']);
  if (behindALink !== null) {
    return behindALink;
  }
  const given = readNonEmptyString(contained.value, 'resourcePath') ?? '';
  const resource = given.startsWith('res://') ? given : `res://${given}`;
  const sidecar = join(project.value.path, `${resource.slice('res://'.length)}.import`);
  const before = existsSync(sidecar) ? readFileSync(sidecar, 'utf8') : null;
  const written = await headlessOperation(server, 'set_import_options', params, project.value.path);
  const changed: unknown = written.ok ? written.payload['updated_options'] : null;
  if (
    written.ok &&
    Array.isArray(changed) &&
    changed.length === 0 &&
    written.payload['importer'] === undefined
  ) {
    return headlessOutcomeAnswer(server, {
      ...written,
      payload: {
        ...written.payload,
        note: 'Not reimported: every option given already held that value, so the import file was not written.',
      },
    });
  }
  if (!written.ok || args['reimport'] === false) {
    return headlessOutcomeAnswer(
      server,
      written.ok
        ? {
            ...written,
            payload: {
              ...written.payload,
              note: `Not reimported: the editor imports it with these options on its next scan, or project_import reimport does now.${unheldNote(written.payload['changed'])}`,
            },
          }
        : written,
    );
  }
  return await reimportAfterSetOptions(server, {
    project,
    contained,
    args,
    written,
    params,
    given,
    resource,
    sidecar,
    before,
  });
}

/** The reimport that applies options written to a sidecar, and what is said when it fails. */
async function reimportAfterSetOptions(
  server: GodotServer,
  write: ImportOptionsWrite,
): Promise<ToolResponse> {
  const { project, contained, args, written } = write;
  const applied = await reimport(
    server,
    project.value.path,
    readNonEmptyString(contained.value, 'resourcePath'),
    true,
    readPositiveNumber(args, 'timeoutMs') ?? REIMPORT_TIMEOUT_MS,
  );
  if (!applied.ok) {
    // The options are in the sidecar whatever the reimport did, and the refusal alone read as the
    // whole call failing, so a caller would set them again or conclude they had not been kept.
    const listed = written.payload['updated_options'];
    const updated = Array.isArray(listed) ? listed.map(String) : [];
    const which =
      updated.length === 0
        ? 'The options were'
        : `${updated.join(', ')} ${updated.length === 1 ? 'was' : 'were'}`;
    return {
      ...applied.response,
      content: [
        {
          type: 'text',
          text: `${which} written to the import file, and the reimport that applies them failed, so the resource is still imported the old way until the editor's next scan or project_import reimport imports it. Why the reimport failed:`,
        },
        ...applied.response.content,
      ],
    };
  }
  return await checkImporterAfterSetOptions(server, write, applied);
}

/** The importer a reimport used, put back when it is not the one asked for, and the options it dropped. */
async function checkImporterAfterSetOptions(
  server: GodotServer,
  write: ImportOptionsWrite,
  applied: { readonly payload: OperationParams },
): Promise<ToolResponse> {
  const { project, args, written, params, given, resource, sidecar, before } = write;
  const asked = readNonEmptyString(args, 'importer');
  // An importer the engine lacks is passed over for the default one, and the options cleared for
  // the switch would then be lost, so the file is put back and imported as it was.
  const importerIn = (text: string): string | undefined =>
    /^\[remap\][^[]*?^importer="([^"]*)"/ms.exec(text)?.[1];
  const took = importerIn(readFileSync(sidecar, 'utf8'));
  if (asked !== undefined && took !== asked && before !== null) {
    writeFileSync(sidecar, before);
    const was = importerIn(before);
    await reimport(
      server,
      project.value.path,
      given,
      true,
      readPositiveNumber(args, 'timeoutMs') ?? REIMPORT_TIMEOUT_MS,
    );
    return server.createErrorResponse(
      `The engine has no importer ${asked} for ${resource}, so it imported the file with ${took ?? 'none'} instead. The import file was put back as it was${was === undefined ? '' : `, on ${was},`} and imported again.`,
      ['project_import options names the importer a file uses now, under remap'],
    );
  }
  const dropped = await optionsTheImporterDropped(server, project.value.path, params, written.payload);
  if (dropped !== null) {
    return dropped;
  }
  return server.jsonTextResponse({ ...written.payload, reimport: applied.payload });
}

/**
 * A refusal naming the options the reimport dropped from the sidecar, or null when it kept every
 * one written. The importer is the only thing that knows which options it has, and a reimport
 * rewrites the sidecar with those alone: a texture given `filter`, which no texture import has,
 * was answered as updated and filtered as before. Read after the reimport rather than checked
 * against the sidecar before it, because a sidecar not yet imported lists only what was written
 * into it by hand.
 */
async function optionsTheImporterDropped(
  server: GodotServer,
  projectPath: string,
  params: OperationParams,
  written: Record<string, unknown>,
): Promise<ToolResponse | null> {
  const listed = written['updated_options'];
  const updated = Array.isArray(listed) ? listed.map(String) : [];
  const { options: _options, ...where } = params;
  const reread = await headlessOperation(server, 'get_import_options', where, projectPath);
  if (!reread.ok || updated.length === 0) {
    return null;
  }
  const held = reread.payload['params'];
  const kept = held !== null && typeof held === 'object' ? Object.keys(held) : [];
  const gone = updated.filter((name) => !kept.includes(name));
  if (gone.length === 0) {
    return null;
  }
  const applied = updated.filter((name) => kept.includes(name));
  const goneListed = gone.join(', ');
  return server.createErrorResponse(
    `${goneListed} ${gone.length === 1 ? 'is not an option' : 'are not options'} of this resource's importer: the reimport left ${gone.length === 1 ? 'it' : 'them'} out of the import file, so ${gone.length === 1 ? 'it changed' : 'they changed'} nothing.${applied.length === 0 ? '' : ` ${applied.join(', ')} ${applied.length === 1 ? 'was' : 'were'} applied.`} Its options are: ${kept.join(', ')}.`,
    ['project_import options lists every option with the value it holds'],
  );
}

export async function reimport(
  server: GodotServer,
  projectPath: string,
  resourcePath: string | undefined,
  force: boolean,
  timeoutMs: number,
): Promise<{ ok: true; payload: OperationParams } | { ok: false; response: ToolResponse }> {
  const ask: OperationParams = resourcePath === undefined ? { includeUpToDate: force } : { resourcePath };
  const before = await headlessOperation(server, 'get_import_status', ask, projectPath);
  if (!before.ok) {
    return { ok: false, response: headlessOutcomeAnswer(server, before) };
  }
  const listed = importStatuses(before.payload);
  const missingSource = listed.filter((one) => one.status === 'missing_source').map((one) => one.path);
  // Said on every whole-project answer, empty included, because that listing walked the project:
  // left out when empty, and left off the answer when nothing needed reimporting, a clean project
  // read the same as a check that never looked (reported from game-a). One
  // resourcePath asks about that file alone, so it says nothing about the rest.
  const sourceless = resourcePath === undefined ? { missingSource } : {};
  if (resourcePath !== undefined && missingSource.length > 0) {
    return {
      ok: false,
      response: server.createErrorResponse(
        `${missingSource[0]} is not on disk, so there is nothing to import.`,
      ),
    };
  }
  const never = listed.find((one) => one.status === 'not_imported');
  if (resourcePath !== undefined && never !== undefined) {
    return {
      ok: false,
      response: server.createErrorResponse(
        `${never.path} is not something the engine imports: ${never.reason ?? 'it has no importer'}.`,
      ),
    };
  }
  const targets = listed
    .filter(
      (one) =>
        one.status !== 'missing_source' &&
        one.status !== 'not_imported' &&
        (force || one.status !== 'up_to_date'),
    )
    .map((one) => one.path);
  if (targets.length === 0) {
    return {
      ok: true,
      payload: {
        reimported: [],
        notReimported: [],
        ...sourceless,
        note:
          resourcePath === undefined
            ? 'Nothing needed reimporting. Pass force to reimport what is current.'
            : `${listed[0]?.path ?? resourcePath} is current. Pass force to reimport it anyway.`,
      },
    };
  }

  return await reimportTargets(server, { projectPath, resourcePath, force, timeoutMs, sourceless, targets });
}

/** The import of the files behind, through the editor when one has the project open and else the engine. */
async function reimportTargets(server: GodotServer, start: ImportTargets): Promise<ImportAnswer> {
  const { projectPath, resourcePath, force, timeoutMs, sourceless, targets } = start;
  const viaEditor = editorHasOpen(server, projectPath);
  const extra: OperationParams = {};
  const statusAsk: OperationParams =
    resourcePath === undefined ? { includeUpToDate: true } : { resourcePath };
  // The engine's import pass, and the editor's scan before its reimport, take in every file that
  // is behind, not only the one asked for. Unsaid, a second file imported beside the first was
  // answered next as already current, with nothing to show what had imported it.
  let behindElsewhere: string[] = [];
  if (resourcePath !== undefined) {
    const whole = await headlessOperation(server, 'get_import_status', {}, projectPath);
    if (whole.ok) {
      behindElsewhere = importStatuses(whole.payload)
        .filter(
          (one) =>
            one.status !== 'up_to_date' &&
            one.status !== 'missing_source' &&
            one.status !== 'not_imported' &&
            !targets.includes(one.path),
        )
        .map((one) => one.path);
    }
  }
  const run: ImportRun = {
    projectPath,
    timeoutMs,
    force,
    sourceless,
    targets,
    statusAsk,
    extra,
    viaEditor,
    behindElsewhere,
  };
  const through = viaEditor
    ? await reimportThroughTheEditor(server, run)
    : await reimportThroughTheEngine(server, run);
  if (through !== null) {
    return through;
  }
  return await readBackReimport(server, run);
}

/** The reimport run in the editor: its scan first, then what is still behind. Null once it has finished. */
async function reimportThroughTheEditor(server: GodotServer, run: ImportRun): Promise<ImportAnswer | null> {
  const { projectPath, timeoutMs, sourceless, targets } = run;
  // A scan first: the editor's reimport passes over a file its own file system has not taken in,
  // without a word. Downstream, 143 images an installer had just written came back as 143 files
  // not reimported, each needing the import it had just been asked for, and a rescan straight
  // after imported every one. The scan imports what it finds, so only what is still behind
  // afterwards is handed to the reimport, unless force asks for everything again.
  const scan = await handleRescanFilesystem(server, { projectPath, timeoutMs });
  if (scan.isError === true) {
    return { ok: false, response: scan };
  }
  const scanned = asParams(JSON.parse(scan.content[0]?.text ?? '{}'));
  if (scanned['stillWorking'] === true) {
    return {
      ok: true,
      payload: {
        via: 'editor',
        stillImporting: true,
        asked: targets,
        ...sourceless,
        note: `The editor's scan of the project had not finished after ${timeoutMs} ms, and the reimport waits for it. project_import status says what it has done so far. Pass a longer timeoutMs to wait it out.`,
      },
    };
  }
  const behind = await stillBehindAfterTheScan(server, run);
  if (!behind.ok) {
    return behind;
  }
  const inEditor =
    behind.remaining.length === 0
      ? { ok: true as const, finished: true }
      : await reimportInTheEditor(server, behind.remaining, timeoutMs);
  if (!inEditor.ok) {
    return inEditor;
  }
  if (!inEditor.finished) {
    return {
      ok: true,
      payload: {
        via: 'editor',
        stillImporting: true,
        asked: targets,
        ...sourceless,
        note: `The editor had not finished after ${timeoutMs} ms. project_import status says what it has done so far. Pass a longer timeoutMs to wait it out.`,
      },
    };
  }
  return null;
}

/** The targets the editor's scan did not already import, unless force asks for all of them again. */
async function stillBehindAfterTheScan(
  server: GodotServer,
  run: ImportRun,
): Promise<{ ok: true; remaining: string[] } | { ok: false; response: ToolResponse }> {
  const { projectPath, force, targets, statusAsk, extra } = run;
  if (force) {
    return { ok: true, remaining: targets };
  }
  const between = await headlessOperation(server, 'get_import_status', statusAsk, projectPath);
  if (!between.ok) {
    return { ok: false, response: headlessOutcomeAnswer(server, between) };
  }
  const fresh = new Map(importStatuses(between.payload).map((one) => [one.path, one.status]));
  const caughtUp = targets.filter((path) => fresh.get(path) === 'up_to_date');
  if (caughtUp.length > 0) {
    extra['importedByTheScan'] = caughtUp;
  }
  return { ok: true, remaining: targets.filter((path) => !caughtUp.includes(path)) };
}

/** The reimport run by the engine on the project. Null once it has imported. */
async function reimportThroughTheEngine(server: GodotServer, run: ImportRun): Promise<ImportAnswer | null> {
  const { projectPath, targets, extra } = run;
  const engine = await chosenEngine(server, projectPath);
  if (!engine.ok) {
    return { ok: false, response: engine.response };
  }
  const scanned = await untilTheEditorsScanIsWritten(server, projectPath);
  const imported = withEngineNote(
    await runImport(engine.value, projectPath, { forcing: targets }),
    engine.note,
  );
  if (!imported.ok) {
    return { ok: false, response: headlessOutcomeAnswer(server, withScanWait(imported, scanned)) };
  }
  Object.assign(extra, engineExtras(imported));
  if (imported.extensionNote !== undefined) {
    extra['extensionNote'] = imported.extensionNote;
  }
  if (imported.extensionsListed !== undefined) {
    extra['extensionsListed'] = imported.extensionsListed;
  }
  if (imported.docCacheNote !== undefined) {
    extra['docCacheNote'] = imported.docCacheNote;
  }
  return null;
}

/** What a reimport answers, read back from the import status once the files have been imported. */
async function readBackReimport(server: GodotServer, run: ImportRun): Promise<ImportAnswer> {
  const { projectPath, targets, statusAsk, extra, viaEditor, behindElsewhere, sourceless } = run;
  const after = await headlessOperation(server, 'get_import_status', statusAsk, projectPath);
  if (!after.ok) {
    return { ok: false, response: headlessOutcomeAnswer(server, after) };
  }
  const now = new Map(importStatuses(after.payload).map((one) => [one.path, one]));
  const reimported = targets.filter((path) => now.get(path)?.status === 'up_to_date');
  // One entry per status and reason, with the files sharing them, because a folder that failed
  // for one reason was answered as that reason written out once per file: 143 identical rows.
  const groups = new Map<string, { status: string; reason?: string; paths: string[] }>();
  for (const path of targets.filter((one) => now.get(one)?.status !== 'up_to_date')) {
    const status = now.get(path)?.status ?? 'unknown';
    const reason = now.get(path)?.reason;
    const key = `${status}\u0000${reason ?? ''}`;
    const group = groups.get(key) ?? { status, ...(reason === undefined ? {} : { reason }), paths: [] };
    group.paths.push(path);
    groups.set(key, group);
  }
  const notReimported = [...groups.values()];
  let alsoImported: string[] = [];
  if (behindElsewhere.length > 0) {
    const whole = await headlessOperation(
      server,
      'get_import_status',
      { includeUpToDate: true },
      projectPath,
    );
    if (whole.ok) {
      const current = new Set(
        importStatuses(whole.payload)
          .filter((one) => one.status === 'up_to_date')
          .map((one) => one.path),
      );
      alsoImported = behindElsewhere.filter((path) => current.has(path));
      if (alsoImported.length > 0) {
        extra['alsoImported'] = alsoImported;
      }
    }
  }
  const wroteInProject = importedIntoTheProject(projectPath, [...reimported, ...alsoImported]);
  if (Object.keys(wroteInProject).length > 0) {
    extra['wroteInProject'] = wroteInProject;
  }
  return {
    ok: true,
    payload: {
      via: viaEditor ? 'editor' : 'engine',
      reimported,
      notReimported,
      ...sourceless,
      ...extra,
    },
  };
}

/**
 * The editor's own reimport of `paths`, waited for. Started by the addon on the frame after it is
 * asked, because the import runs on the editor's main thread and outlasts the wait on any one
 * command, so the end is read off the addon's count of reimports it finished. A status question
 * asked while the editor is importing can go unanswered for the length of the bridge's wait, and
 * is asked again rather than taken as a failure.
 */
async function reimportInTheEditor(
  server: GodotServer,
  paths: readonly string[],
  timeoutMs: number,
): Promise<{ ok: true; finished: boolean } | { ok: false; response: ToolResponse }> {
  const started = Date.now();
  let completedBefore: number | undefined;
  for (;;) {
    while (Date.now() - started < timeoutMs && (await editorIsScanningOrImporting(server))) {
      await new Promise((settle) => {
        setTimeout(settle, 100);
      });
    }
    let answer: OperationParams;
    try {
      answer = asParams(await server.godotBridge.invokeTool('reimport_files', { paths: [...paths] }));
    } catch (error) {
      const message = errorMessage(error);
      return {
        ok: false,
        response:
          error instanceof AddonOfAnotherRelease
            ? server.createErrorResponse(message, [
                'Or close the editor, and project_import reimport runs the engine import instead',
              ])
            : server.createErrorResponse(`The editor answered reimport_files with an error: ${message}`),
      };
    }
    if (answer['started'] !== false) {
      completedBefore = readNumber(answer, 'reimportsCompletedBefore');
      break;
    }
    if (Date.now() - started >= timeoutMs) {
      return { ok: true, finished: false };
    }
    await new Promise((settle) => {
      setTimeout(settle, 100);
    });
  }
  return await untilTheReimportsAreCounted(server, timeoutMs, started, completedBefore);
}

/** Waits until the addon's count of finished reimports passes the count from before the call. */
async function untilTheReimportsAreCounted(
  server: GodotServer,
  timeoutMs: number,
  started: number,
  completedBefore: number | undefined,
): Promise<{ ok: true; finished: boolean }> {
  while (Date.now() - started < timeoutMs) {
    await new Promise((settle) => {
      setTimeout(settle, 250);
    });
    try {
      const status = asParams(await server.godotBridge.invokeTool('scan_status', {}));
      const completed = readNumber(status, 'reimportsCompleted');
      if (completedBefore !== undefined && completed !== undefined && completed > completedBefore) {
        return { ok: true, finished: true };
      }
    } catch {
      // Unanswered while the editor imports. The next question is asked all the same.
    }
  }
  return { ok: true, finished: false };
}
