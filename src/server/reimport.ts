import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { importRefusal, protectedRefusal } from '../access.js';
import { withAddonPathsCounted } from '../addon-counts.js';
import type { ToolResponse } from '../answer-json.js';
import { AddonOfAnotherRelease } from '../bridge-errors.js';
import { errorMessage } from '../errors.js';
import { engineExtras, runImport } from '../headless.js';
import { importedIntoTheProject } from '../import-freshness.js';
import { pathsInUidCache, resourcesWithoutUid, scriptsWithoutUid } from '../project-scan.js';
import { isRecord } from '../records.js';
import type { GodotServer } from '../server.js';
import {
  asParams,
  type OperationParams,
  readBoolean,
  readNonEmptyString,
  readNumber,
  readPositiveNumber,
  readString,
  readStringArray,
} from '../tool-args.js';
import { editorIsScanningOrImporting } from './capture.js';
import { editorHasOpen } from './editor-connection.js';
import { headlessOperation, headlessOutcomeAnswer } from './headless-ops.js';
import { checkedProject, chosenEngine, containProjectFiles } from './project-checks.js';
import { handleRescanFilesystem } from './rescan.js';
import { untilTheEditorsScanIsWritten, withEngineNote, withScanWait } from './scan-wait.js';
import { writtenOutThroughALink } from './scene-writes.js';

export function uidsLeftNote(left: number): string {
  if (left === 0) {
    return 'No scene was written: this reads the project and imports it, and does not resave anything.';
  }
  const them = left === 1 ? 'it' : 'them';
  return `${left === 1 ? 'One file' : `${left} files`} still ${left === 1 ? 'has' : 'have'} no .uid, named under stillWithoutUid, which is the engine declining to import ${them} rather than this op skipping ${them}. No scene was written.`;
}

const REIMPORT_TIMEOUT_MS = 300_000;

function importStatuses(
  payload: OperationParams,
  key: 'resources' | 'project' = 'resources',
): { path: string; status: string; reason?: string }[] {
  const listed = payload[key];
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

type ImportAnswer = { ok: true; payload: OperationParams } | { ok: false; response: ToolResponse };

interface ImportTargets {
  readonly projectPath: string;
  readonly resourcePath: string | undefined;
  readonly force: boolean;
  readonly timeoutMs: number;
  readonly sourceless: { missingSource?: string[] };
  readonly targets: string[];
  readonly project: ReturnType<typeof importStatuses>;
}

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

interface ImportOptionsWrite {
  readonly project: { readonly value: { readonly path: string } };
  readonly contained: { readonly value: OperationParams };
  readonly args: OperationParams;
  readonly written: { readonly payload: Record<string, unknown> };
  readonly params: OperationParams;
  readonly resource: string;
  readonly sidecar: string;
  readonly before: string | null;
}

const STAMPED_NOTE =
  'The scenes and resources under resourcesStamped had their header rewritten with a UID, and nothing else in them.';

async function stampResources(
  server: GodotServer,
  args: OperationParams,
  projectPath: string,
): Promise<{ report: Record<string, unknown> } | { refusal: ToolResponse }> {
  if (readBoolean(args, 'resources') !== true) {
    return { report: {} };
  }
  const kept = protectedRefusal(projectPath, resourcesWithoutUid(projectPath));
  if (kept !== null) {
    return { refusal: server.createErrorResponse(`${kept} Or leave resources out.`) };
  }
  const outcome = await headlessOperation(server, 'stamp_uids', {}, projectPath);
  if (!outcome.ok) {
    return { refusal: headlessOutcomeAnswer(server, outcome) };
  }
  const refused = readStringArray(outcome.payload, 'refused') ?? [];
  return {
    report: {
      resourcesStamped: readStringArray(outcome.payload, 'stamped') ?? [],
      ...(refused.length > 0 ? { resourcesRefused: refused } : {}),
      note: STAMPED_NOTE,
    },
  };
}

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

  const scanned = await untilTheEditorsScanIsWritten(server, projectPath);
  const stamped = await stampResources(server, args, projectPath);
  if ('refusal' in stamped) {
    return stamped.refusal;
  }
  const before = scriptsWithoutUid(projectPath);
  const cachedBefore = pathsInUidCache(projectPath);
  const imported = await runImport(engine.value, projectPath);
  if (!imported.ok) {
    return headlessOutcomeAnswer(server, withScanWait(withEngineNote(imported, engine.note), scanned));
  }
  const after = scriptsWithoutUid(projectPath);
  const given = before.filter((script) => !after.includes(script));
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
          note: uidsLeftNote(after.length),
          ...stamped.report,
          ...(imported.extensionNote === undefined ? {} : { extensionNote: imported.extensionNote }),
          ...(imported.extensionsListed === undefined ? {} : { extensionsListed: imported.extensionsListed }),
          ...(imported.docCacheNote === undefined ? {} : { docCacheNote: imported.docCacheNote }),
        },
      },
      scanned,
    ),
  );
}

export async function handleReimport(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  const contained = containProjectFiles(server, args);
  if (!contained.ok) {
    return contained.response;
  }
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
    resource,
    sidecar,
    before,
  });
}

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

async function checkImporterAfterSetOptions(
  server: GodotServer,
  write: ImportOptionsWrite,
  applied: { readonly payload: OperationParams },
): Promise<ToolResponse> {
  const { project, args, written, params, resource, sidecar, before } = write;
  const asked = readNonEmptyString(args, 'importer');
  const importerIn = (text: string): string | undefined =>
    /^\[remap\][^[]*?^importer="([^"]*)"/ms.exec(text)?.[1];
  const took = importerIn(readFileSync(sidecar, 'utf8'));
  if (asked !== undefined && took !== asked && before !== null) {
    writeFileSync(sidecar, before);
    const was = importerIn(before);
    await importAgain(
      server,
      project.value.path,
      resource,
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

async function importAgain(
  server: GodotServer,
  projectPath: string,
  resource: string,
  timeoutMs: number,
): Promise<void> {
  const viaEditor = editorHasOpen(server, projectPath);
  const run: ImportRun = {
    projectPath,
    timeoutMs,
    force: true,
    sourceless: {},
    targets: [resource],
    statusAsk: {},
    extra: {},
    viaEditor,
    behindElsewhere: [],
  };
  await (viaEditor ? reimportThroughTheEditor(server, run) : reimportThroughTheEngine(server, run));
}

async function optionsTheImporterDropped(
  server: GodotServer,
  projectPath: string,
  params: OperationParams,
  written: Record<string, unknown>,
): Promise<ToolResponse | null> {
  const listed = written['updated_options'];
  const updated = Array.isArray(listed) ? listed.map(String) : [];
  if (updated.length === 0) {
    return null;
  }
  const { options: _options, ...where } = params;
  const reread = await headlessOperation(server, 'get_import_options', where, projectPath);
  if (!reread.ok) {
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
  const ask: OperationParams = {
    includeUpToDate: force,
    ...(resourcePath === undefined ? {} : { resourcePath, besideProject: true }),
  };
  const before = await headlessOperation(server, 'get_import_status', ask, projectPath);
  if (!before.ok) {
    return { ok: false, response: headlessOutcomeAnswer(server, before) };
  }
  const listed = importStatuses(before.payload);
  const missingSource = listed.filter((one) => one.status === 'missing_source').map((one) => one.path);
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

  const behind = importStatuses(before.payload, 'project')
    .filter((one) => one.status !== 'up_to_date' && one.status !== 'missing_source')
    .map((one) => one.path);
  const kept = await importRefusal(projectPath, [...targets, ...behind]);
  if (kept !== null) {
    return { ok: false, response: server.createErrorResponse(kept) };
  }
  return await reimportTargets(server, {
    projectPath,
    resourcePath,
    force,
    timeoutMs,
    sourceless,
    targets,
    project: importStatuses(before.payload, 'project'),
  });
}

async function reimportTargets(server: GodotServer, start: ImportTargets): Promise<ImportAnswer> {
  const { projectPath, resourcePath, force, timeoutMs, sourceless, targets } = start;
  const viaEditor = editorHasOpen(server, projectPath);
  const extra: OperationParams = {};
  const statusAsk: OperationParams =
    resourcePath === undefined ? { includeUpToDate: true } : { resourcePath };
  const behindElsewhere = start.project
    .filter(
      (one) =>
        one.status !== 'up_to_date' &&
        one.status !== 'missing_source' &&
        one.status !== 'not_imported' &&
        !targets.includes(one.path),
    )
    .map((one) => one.path);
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

async function reimportThroughTheEditor(server: GodotServer, run: ImportRun): Promise<ImportAnswer | null> {
  const { projectPath, timeoutMs, sourceless, targets } = run;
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

async function readBackReimport(server: GodotServer, run: ImportRun): Promise<ImportAnswer> {
  const { projectPath, targets, statusAsk, extra, viaEditor, behindElsewhere, sourceless } = run;
  const ask =
    behindElsewhere.length === 0 ? statusAsk : { ...statusAsk, includeUpToDate: true, besideProject: true };
  const after = await headlessOperation(server, 'get_import_status', ask, projectPath);
  if (!after.ok) {
    return { ok: false, response: headlessOutcomeAnswer(server, after) };
  }
  const now = new Map(importStatuses(after.payload).map((one) => [one.path, one]));
  const reimported = targets.filter((path) => now.get(path)?.status === 'up_to_date');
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
    const current = new Set(
      importStatuses(after.payload, 'project')
        .filter((one) => one.status === 'up_to_date')
        .map((one) => one.path),
    );
    alsoImported = behindElsewhere.filter((path) => current.has(path));
    if (alsoImported.length > 0) {
      extra['alsoImported'] = alsoImported;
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
      // Asked again.
    }
  }
  return { ok: true, finished: false };
}
