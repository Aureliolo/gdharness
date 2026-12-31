import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { declaredClassLines } from '../class-declarations.js';
import { dictionary } from '../dictionary.js';
import {
  DEPENDENCY_OPERATIONS,
  EDITOR_ANSWERS,
  EDITOR_CALLS,
  ENGINE_PASSES,
  HEADLESS_OPERATIONS,
} from '../headless-operations.js';
import { askManual, manualVersion } from '../manual.js';
import { keptInside } from '../paths.js';
import { withPreset } from '../presets.js';
import type { GodotServer } from '../server.js';
import {
  type OperationParams,
  readArray,
  readBoolean,
  readNonEmptyString,
  readNonNegativeNumber,
  readNumber,
  readPositiveNumber,
  readString,
  readStringArray,
} from '../tool-args.js';
import { handleAssets } from './assets.js';
import { handleViaBridge, noEditorYet } from './bridge-calls.js';
import { handleEditorCapture } from './capture.js';
import { sceneCallAfterCsharpBuild } from './csharp-before-run.js';
import { askCsharpInfo } from './csharp-language-server.js';
import { handleCreateCsharp, handleCsharpInfo, handleModifyCsharp, isCsharp } from './csharp-scripts.js';
import { dispatchDebugTool } from './debug-tools.js';
import { handleAndroid } from './deploy.js';
import { waitForBridge } from './editor-connection.js';
import {
  greetingWaitMs,
  handleCloseEditor,
  handleLaunchEditor,
  handleRestartEditor,
} from './editor-launch.js';
import { handleEditorStatus, handleRebindEditorServers } from './editor-status.js';
import { handleExplore } from './explore.js';
import {
  handleAddExportPreset,
  handleExportProject,
  handleRemoveExportPreset,
  handleSetExportPreset,
} from './export.js';
import { handleFixWarnings } from './fix-warnings.js';
import { handleRunProject } from './game-start.js';
import { headlessOutcomeAnswer, REFRESH_CLASS_CACHE, runHeadless } from './headless-ops.js';
import { handleHistory, handleRestore, recorded } from './history.js';
import { askScriptInfo } from './language-servers.js';
import { alsoSayWhatTheEditorCannotSee, handleMoveFile } from './move-file.js';
import { createProject } from './new-project.js';
import { handleRunProfile } from './profile.js';
import { checkedProject, containProjectFiles } from './project-checks.js';
import { handleCopyFile, handleDeleteFile, handleReplace, handleWriteText } from './project-files.js';
import { handleProjectInfo, handleSearchProject } from './project-info.js';
import { handleProjectReport } from './project-reports.js';
import { handleStopProject } from './project-stop.js';
import { handleRefreshUids, handleReimport, handleSetImportOptions } from './reimport.js';
import { rebuildClassCache } from './reload.js';
import { handleRescanFilesystem } from './rescan.js';
import { handleGetDebugOutput } from './run-output.js';
import { handleWaitForRun } from './run-wait.js';
import { handleLateAnswer } from './runtime-ask.js';
import { handleRuntimeCommand } from './runtime-calls.js';
import { handleRuntimeSequence } from './runtime-sequence.js';
import {
  handleFindRuntimeNodes,
  handleFrameRecord,
  handleRuntimeCapture,
  handleRuntimeClock,
  handleRuntimeWait,
  whichGame,
} from './runtime-tools.js';
import { patienceForFrames, runtimeTimeoutMs } from './runtime-waits.js';
import { readFromFile, saveFromTheEditor, viaEditorOrEngine } from './scene-writes.js';
import { handleScriptDiagnostics } from './script-diagnostics.js';
import { handleCreateScript, handleModifyScript, handleRenameSymbol } from './script-edits.js';
import { handleProjectSettingsWrite } from './settings-write.js';
import { handleRunTests } from './test-run.js';

function withDefined(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

const CSHARP_CALLS = dictionary<typeof handleCsharpInfo>({
  get_script_info: handleCsharpInfo,
  create_script: handleCreateCsharp,
  modify_script: handleModifyCsharp,
});
const RUN_ANSWER_MARGIN_MS = 3000;

const SCRIPT_INFO_CALLS = dictionary<readonly [request: string, label: string]>({
  symbols: ['lsp_get_symbols', 'Symbols'],
  completion: ['lsp_get_completions', 'Completion'],
  definition: ['lsp_get_definition', 'Definition'],
  references: ['lsp_get_references', 'References'],
});

const EDITOR_WORKSPACE_CALLS = dictionary<string>({
  selection: 'read_selection',
  select: 'select_nodes',
  scenes: 'list_open_scenes',
  open_scene: 'open_scene',
  close_scene: 'close_scene',
  script: 'read_open_script',
  open_script: 'open_script',
  message: 'show_message',
  main_screen: 'show_main_screen',
});

export async function dispatch(
  server: GodotServer,
  tool: string,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  if (tool !== 'editor_status' && server.godotBridge.isArriving()) {
    await waitForBridge(() => !server.godotBridge.isArriving(), Date.now() + greetingWaitMs());
  }
  const passed = withPreset(tool, op, args);
  return await recorded(server, tool, op, passed, async () => await dispatchPasses(server, tool, op, passed));
}

async function dispatchPasses(
  server: GodotServer,
  tool: string,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  if (ENGINE_PASSES[tool]?.includes(op) === true) {
    return op === 'reimport' ? await handleReimport(server, args) : await handleRefreshUids(server, args);
  }
  if (tool === 'project_settings') {
    return await dispatchProjectSettings(server, op, args);
  }
  if (tool === 'project_import' && op === 'set_options') {
    return await handleSetImportOptions(server, args);
  }
  if (tool === 'project_export' && op === 'add_preset') {
    return await handleAddExportPreset(server, args);
  }
  if (tool === 'project_export' && op === 'set_preset') {
    return await handleSetExportPreset(server, args);
  }
  if (tool === 'project_export' && op === 'remove_preset') {
    return await handleRemoveExportPreset(server, args);
  }
  if (tool.startsWith('scene_') && tool !== 'scene_tree') {
    return await dispatchAfterCsharpBuild(server, tool, op, args);
  }
  return await dispatchHeadless(server, tool, op, args);
}

async function dispatchAfterCsharpBuild(
  server: GodotServer,
  tool: string,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  const call = async (): Promise<ToolResponse> => await dispatchHeadless(server, tool, op, args);
  const project = checkedProject(server, args);
  return project.ok ? await sceneCallAfterCsharpBuild(project.value.path, call) : await call();
}

async function dispatchProjectSettings(
  server: GodotServer,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  const tool = 'project_settings';
  if (args['scope'] === 'editor') {
    return await editorCallers(server, tool, op, args).bridge(`${op}_editor_setting`);
  }
  const write = op === 'get' ? undefined : HEADLESS_OPERATIONS[tool]?.[op];
  return write === undefined
    ? await dispatchHeadless(server, tool, op, args)
    : await handleProjectSettingsWrite(server, op, write, args);
}

async function dispatchHeadless(
  server: GodotServer,
  tool: string,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  const headless = HEADLESS_OPERATIONS[tool]?.[op];
  if (headless !== undefined) {
    const { from: asked, ...answerable } = args;
    if (asked === 'editor') {
      return await readHeadlessFromEditor(server, tool, op, answerable);
    }
    return await dispatchHeadlessOperation(server, tool, headless, answerable, args);
  }
  return await dispatchTool(server, tool, op, args);
}

async function readHeadlessFromEditor(
  server: GodotServer,
  tool: string,
  op: string,
  answerable: OperationParams,
): Promise<ToolResponse> {
  const editorSide = EDITOR_ANSWERS[tool]?.[op];
  if (editorSide === undefined) {
    return server.createErrorResponse(`${tool} ${op} cannot be read from the editor, only from disk.`, [
      'Leave from unset, or pass from: "disk"',
    ]);
  }
  if (!server.godotBridge.isConnected()) {
    const refused = await noEditorYet(server, answerable, [
      `${tool} ${op} was asked of the editor. from: "disk" reads the file instead`,
    ]);
    if (refused !== null) {
      return refused;
    }
  }
  const { op: _dropped, ...asks } = answerable;
  const contained = containProjectFiles(server, asks);
  return contained.ok ? await handleViaBridge(server, editorSide, contained.value) : contained.response;
}

async function dispatchHeadlessOperation(
  server: GodotServer,
  tool: string,
  headless: string,
  answerable: OperationParams,
  args: OperationParams,
): Promise<ToolResponse> {
  const csharp = isCsharp(readString(answerable, 'scriptPath')) ? CSHARP_CALLS[headless] : undefined;
  if (csharp !== undefined) {
    return await csharp(server, answerable);
  }
  if (headless === 'create_script') {
    return await handleCreateScript(server, answerable);
  }
  if (headless === 'modify_script') {
    return await handleModifyScript(server, answerable);
  }
  if (tool === 'editor_classes') {
    const project = checkedProject(server, answerable);
    if (!project.ok) {
      return project.response;
    }
    const projectClasses = Object.fromEntries(declaredClassLines(project.value.path));
    return await runHeadless(server, headless, { ...answerable, projectClasses });
  }
  if (headless !== REFRESH_CLASS_CACHE) {
    return await runHeadless(server, headless, answerable);
  }
  const project = checkedProject(server, answerable);
  if (!project.ok) {
    return project.response;
  }
  const answered = headlessOutcomeAnswer(server, await rebuildClassCache(server, project.value.path));
  return server.godotBridge.isConnected()
    ? await alsoSayWhatTheEditorCannotSee(server, answered, args)
    : answered;
}

function editorCallers(
  server: GodotServer,
  tool: string,
  op: string,
  args: OperationParams,
): {
  bridge: (command: string, extra?: OperationParams) => Promise<ToolResponse>;
  editorOrEngine: (command: string, effect: 'reads' | 'writes') => Promise<ToolResponse>;
  editorCall: () => Promise<ToolResponse>;
} {
  const { op: _op, ...arguments_ } = args;
  const bridge = async (command: string, extra: OperationParams = {}): Promise<ToolResponse> => {
    const contained = containProjectFiles(server, { ...arguments_, ...extra });
    return contained.ok
      ? await handleViaBridge(server, command, contained.value, op === '' ? tool : `${tool} ${op}`)
      : contained.response;
  };
  const editorOrEngine = async (command: string, effect: 'reads' | 'writes'): Promise<ToolResponse> =>
    await viaEditorOrEngine(server, command, arguments_, `${tool} ${op}`, effect);
  const editorCall = async (): Promise<ToolResponse> => {
    const call = EDITOR_CALLS[tool]?.[op];
    if (call === undefined) {
      throw new Error(`${tool} ${op} has no editor command`);
    }
    return await editorOrEngine(...call);
  };
  return { bridge, editorOrEngine, editorCall };
}

async function handleManualPage(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  const settings = readFileSync(join(project.value.path, 'project.godot'), 'utf8');
  const asked = await askManual(manualVersion(settings, server.locator.ownVersion()), {
    words: readNonEmptyString(args, 'words'),
    page: readNonEmptyString(args, 'page'),
    part: readNumber(args, 'part') ?? 1,
  });
  return asked.ok
    ? server.jsonTextResponse(asked.payload)
    : server.createErrorResponse(asked.message, asked.solutions);
}

async function dispatchTool(
  server: GodotServer,
  tool: string,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  const { editorOrEngine } = editorCallers(server, tool, op, args);
  switch (tool) {
    case 'editor_classes':
      return await handleManualPage(server, args);
    case 'project_import':
      return await handleAssets(server, op, args);
    case 'project_info':
      return await handleProjectInfo(server, args);
    case 'project_search':
      return handleSearchProject(server, args);
    case 'project_settings':
      return await createProject(server, args);
    case 'project_dependencies': {
      if (op === 'unused' || op === 'map') {
        return await handleProjectReport(server, op, args);
      }
      return await runHeadless(
        server,
        DEPENDENCY_OPERATIONS[args['direction'] === 'reverse' ? 'reverse' : 'forward'],
        args,
      );
    }
    case 'project_export':
      return op === 'run'
        ? await handleExportProject(server, args)
        : await handleAndroid(server, op === 'deploy' ? 'deploy' : 'device_log', args);
    case 'project_test':
      return await handleRunTests(server, args);

    case 'scene_create':
      if (op === 'create') {
        return await editorOrEngine('create_scene', 'writes');
      }
      return args['from'] === undefined
        ? await editorOrEngine('save_scene', 'writes')
        : await saveFromTheEditor(server, args);
    default:
      return await dispatchSceneTool(server, tool, op, args);
  }
}

async function dispatchSceneTool(
  server: GodotServer,
  tool: string,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  const { bridge, editorCall } = editorCallers(server, tool, op, args);
  switch (tool) {
    case 'scene_tree': {
      const defaults = readBoolean(args, 'includeDefaults') ?? false;
      const asked = readBoolean(args, 'includeProperties');
      if (defaults && asked === false) {
        return server.createErrorResponse(
          'includeDefaults lists the defaults among the properties, and includeProperties false lists none: leave includeProperties out, or set it true.',
        );
      }
      const properties = asked ?? defaults;
      return await readFromFile(
        server,
        args,
        'scenePath',
        'read_scene_tree',
        (file) => ({
          scenePath: file,
          depth: readNumber(args, 'depth') ?? -1,
          includeProperties: properties,
          includeDefaults: defaults,
          from: readString(args, 'from') ?? '',
          className: readString(args, 'className') ?? '',
          namePattern: readString(args, 'namePattern') ?? '',
          group: readString(args, 'group') ?? '',
        }),
        async () => await bridge('list_scene_nodes', { includeProperties: properties }),
      );
    }
    case 'scene_node':
    case 'scene_signal':
      return await editorCall();
    default:
      return await dispatchAnimationAndScriptTool(server, tool, op, args);
  }
}

async function dispatchAnimationAndScriptTool(
  server: GodotServer,
  tool: string,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  const { bridge, editorCall } = editorCallers(server, tool, op, args);
  switch (tool) {
    case 'scene_animation':
      switch (op) {
        case 'read':
          return await readFromFile(
            server,
            args,
            'scenePath',
            'read_animations',
            (file) => ({
              scenePath: file,
              playerNodePath: readNonEmptyString(args, 'playerNodePath') ?? '.',
              animationName: readString(args, 'animationName') ?? '',
            }),
            async () => await bridge('read_animations'),
          );
        case 'read_states':
          return await readFromFile(
            server,
            args,
            'scenePath',
            'read_animation_states',
            (file) => ({
              scenePath: file,
              animTreePath: readString(args, 'animTreePath') ?? '',
              stateMachinePath: readString(args, 'stateMachinePath') ?? '',
            }),
            async () => await bridge('read_animation_states'),
          );
        default:
          return await editorCall();
      }

    case 'script_edit':
      return op === 'fix_warnings'
        ? await handleFixWarnings(server, args)
        : await handleRenameSymbol(server, args);
    case 'script_info':
      return await (isCsharp(readString(args, 'scriptPath')) ? askCsharpInfo : askScriptInfo)(
        server,
        ...(SCRIPT_INFO_CALLS[op] ?? ['lsp_get_hover', 'Hover']),
        args,
      );
    case 'script_diagnostics':
      return await handleScriptDiagnostics(server, args);

    default:
      return await dispatchResourceTool(server, tool, op, args);
  }
}

async function dispatchResourceTool(
  server: GodotServer,
  tool: string,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  const { bridge, editorCall } = editorCallers(server, tool, op, args);
  switch (tool) {
    case 'resource_edit':
      switch (op) {
        case 'repair':
          return await handleProjectReport(server, op, args);
        case 'move':
          return await handleMoveFile(server, args);
        case 'copy':
          return await handleCopyFile(server, args);
        case 'delete':
          return await handleDeleteFile(server, args);
        case 'replace':
          return await handleReplace(server, args);
        case 'write_text':
          return await handleWriteText(server, args);
        case 'history':
          return handleHistory(server, args);
        case 'restore':
          return await handleRestore(server, args);
        case 'read': {
          const { file, inner } = keptInside(readString(args, 'resourcePath') ?? '');
          const kept: OperationParams = inner === undefined ? {} : { resourcePath: file, subResource: inner };
          return await readFromFile(
            server,
            { ...args, ...kept },
            'resourcePath',
            'read_resource',
            (found) => ({
              resourcePath: inner === undefined ? found : `${found}::${inner}`,
              includeDefaults: readBoolean(args, 'includeDefaults') ?? false,
            }),
            async () => await bridge('read_resource', kept),
          );
        }
        default:
          return await editorCall();
      }

    default:
      return await dispatchEditorTool(server, tool, op, args);
  }
}

async function dispatchEditorLaunch(
  server: GodotServer,
  tool: string,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  const inEditor = EDITOR_WORKSPACE_CALLS[op];
  if (inEditor !== undefined) {
    return await editorCallers(server, tool, op, args).bridge(inEditor);
  }
  if (op === 'close') {
    return await handleCloseEditor(server);
  }
  if (op === 'rebind') {
    return await handleRebindEditorServers(server);
  }
  return op === 'restart' ? await handleRestartEditor(server, args) : await handleLaunchEditor(server, args);
}

async function dispatchEditorTool(
  server: GodotServer,
  tool: string,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  switch (tool) {
    case 'editor_launch':
      return await dispatchEditorLaunch(server, tool, op, args);
    case 'editor_run':
      if (op === 'stop') {
        return await handleStopProject(server, args);
      }
      if (op === 'wait') {
        return await handleWaitForRun(server, args);
      }
      if (op === 'profile') {
        return await handleRunProfile(server, args);
      }
      if (op === 'explore') {
        return await handleExplore(server, args);
      }
      return await handleRunProject(server, args, op);
    case 'editor_output':
      return await handleGetDebugOutput(server, args);
    case 'editor_status':
      return await handleEditorStatus(server);
    case 'editor_rescan':
      return await handleRescanFilesystem(server, args);

    default:
      return await dispatchCaptureAndInspectTool(server, tool, op, args);
  }
}

async function dispatchCaptureAndInspectTool(
  server: GodotServer,
  tool: string,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  switch (tool) {
    case 'editor_capture':
      return await handleEditorCapture(server, args);

    default:
      return await dispatchRuntimeInspectTool(server, tool, op, args);
  }
}

async function dispatchRuntimeInspectTool(
  server: GodotServer,
  tool: string,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  switch (tool) {
    case 'runtime_inspect': {
      const patience = readPositiveNumber(args, 'timeoutMs') ?? runtimeTimeoutMs();
      switch (op) {
        case 'tree': {
          const depth = readNonNegativeNumber(args, 'depth');
          return await handleRuntimeCommand(
            server,
            'get_tree',
            {
              ...whichGame(args),
              root: readNonEmptyString(args, 'nodePath') ?? '/root',
              depth: depth ?? 3,
              include_properties: readBoolean(args, 'includeProperties') ?? false,
              properties: readArray(args, 'properties') ?? [],
            },
            { tool: 'runtime_inspect', op, patience },
          );
        }
        case 'find':
          return await handleFindRuntimeNodes(server, args, patience);
        case 'text':
          return await handleRuntimeCommand(
            server,
            'read_text',
            {
              ...whichGame(args),
              root: readNonEmptyString(args, 'nodePath') ?? '/root',
              include_hidden: readBoolean(args, 'includeHidden') ?? false,
              limit: readPositiveNumber(args, 'limit') ?? 500,
            },
            { tool: 'runtime_inspect', op, patience },
          );
        default:
          return await inspectRuntimeMore(server, op, args, patience);
      }
    }
    default:
      return await dispatchRuntimeTool(server, tool, op, args);
  }
}

async function inspectRuntimeMore(
  server: GodotServer,
  op: string,
  args: OperationParams,
  patience: number,
): Promise<ToolResponse> {
  switch (op) {
    case 'rect':
      return await handleRuntimeCommand(
        server,
        'get_rect',
        { ...whichGame(args), path: readNonEmptyString(args, 'nodePath') ?? '', limit: args['limit'] },
        { tool: 'runtime_inspect', op, patience },
      );
    case 'property':
      return await handleRuntimeCommand(
        server,
        'get_property',
        {
          ...whichGame(args),
          path: readNonEmptyString(args, 'nodePath') ?? '',
          property: readNonEmptyString(args, 'property') ?? '',
        },
        { tool: 'runtime_inspect', op, patience },
      );
    case 'animation':
      return await handleRuntimeCommand(
        server,
        'get_animation',
        { ...whichGame(args), path: readNonEmptyString(args, 'nodePath') ?? '' },
        { tool: 'runtime_inspect', op, patience },
      );
    case 'accessibility':
      return await handleRuntimeCommand(
        server,
        'get_accessibility',
        {
          ...whichGame(args),
          ...withDefined({
            node_path: readNonEmptyString(args, 'nodePath'),
            says: readNonEmptyString(args, 'says'),
            properties: readStringArray(args, 'properties'),
            limit: readPositiveNumber(args, 'limit'),
          }),
        },
        {
          tool: 'runtime_inspect',
          op,
          patience: readPositiveNumber(args, 'timeoutMs') ?? Math.max(75_000, runtimeTimeoutMs()),
        },
      );
    default:
      if (args['frames'] !== undefined || args['seconds'] !== undefined) {
        return await handleFrameRecord(server, args);
      }
      return await handleRuntimeCommand(
        server,
        'get_metrics',
        { ...whichGame(args), metrics: readArray(args, 'metrics') ?? [] },
        { tool: 'runtime_inspect', op, patience },
      );
  }
}

function inGame(op: string, args: OperationParams): { command: string; params: OperationParams } {
  const read = args['properties'] === undefined ? {} : { properties: args['properties'] };
  if (op === 'commands') {
    return { command: 'list_commands', params: {} };
  }
  if (op === 'command') {
    const offered = { command: readString(args, 'command') ?? '', args: readArray(args, 'args') ?? [] };
    return { command: 'run_command', params: offered };
  }
  const path = readNonEmptyString(args, 'nodePath') ?? '';
  if (op === 'set') {
    const property = readString(args, 'property') ?? '';
    return { command: 'set_property', params: { path, property, value: args['value'] } };
  }
  const method = readString(args, 'method') ?? '';
  return { command: 'call_method', params: { path, method, args: readArray(args, 'args') ?? [], ...read } };
}

async function invokeInGame(server: GodotServer, op: string, args: OperationParams): Promise<ToolResponse> {
  if (op === 'result') {
    return handleLateAnswer(server, args);
  }
  if (op === 'freeze' || op === 'step' || op === 'resume') {
    return await handleRuntimeClock(server, op, args);
  }
  const patience = readPositiveNumber(args, 'timeoutMs') ?? runtimeTimeoutMs();
  const asked = { tool: 'runtime_invoke', op, patience };
  if (op === 'run') {
    const read = args['properties'] === undefined ? {} : { properties: args['properties'] };
    return await handleRuntimeCommand(
      server,
      'run_code',
      { ...whichGame(args), code: readString(args, 'code') ?? '', timeoutMs: patience, ...read },
      // The game ends the code at timeoutMs itself, so its answer is waited for a little longer.
      { ...asked, patience: patience + RUN_ANSWER_MARGIN_MS },
    );
  }
  const { command, params } = inGame(op, args);
  return await handleRuntimeCommand(server, command, { ...whichGame(args), ...params }, asked);
}

async function dispatchRuntimeTool(
  server: GodotServer,
  tool: string,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  switch (tool) {
    case 'runtime_invoke':
      return await invokeInGame(server, op, args);
    default:
      return await dispatchRuntimeCaptureTool(server, tool, op, args);
  }
}

async function dispatchRuntimeCaptureTool(
  server: GodotServer,
  tool: string,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  switch (tool) {
    case 'runtime_capture':
      return await handleRuntimeCapture(server, op, args);
    default:
      return await dispatchRuntimeInputTool(server, tool, op, args);
  }
}

async function dispatchRuntimeInputTool(
  server: GodotServer,
  tool: string,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  switch (tool) {
    case 'runtime_input':
      if (op === 'click') {
        return await clickInGame(server, op, args);
      }
      if (op === 'sequence') {
        return await handleRuntimeSequence(server, args);
      }
      return await chooseOrInjectInput(server, op, args);
    case 'runtime_wait':
      return await handleRuntimeWait(server, op, args);

    default:
      return await dispatchDebugTool(server, tool, op, args);
  }
}

async function clickInGame(server: GodotServer, op: string, args: OperationParams): Promise<ToolResponse> {
  if (readNonEmptyString(args, 'nodePath') === undefined && readNonEmptyString(args, 'says') === undefined) {
    return server.createErrorResponse(
      'runtime_input click needs nodePath, or says with the words on the control to click.',
    );
  }
  return await handleRuntimeCommand(
    server,
    'click',
    {
      ...whichGame(args),
      path: readNonEmptyString(args, 'nodePath') ?? '',
      button: args['button'] ?? 'left',
      double: readBoolean(args, 'doubleClick') ?? false,
      ...(readNonEmptyString(args, 'says') === undefined ? {} : { says: readNonEmptyString(args, 'says') }),
      ...(args['index'] === undefined ? {} : { index: args['index'] }),
      ...(args['x'] === undefined ? {} : { x: args['x'] }),
      ...(args['y'] === undefined ? {} : { y: args['y'] }),
    },
    { tool: 'runtime_input', op },
  );
}

async function chooseOrInjectInput(
  server: GodotServer,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  if (op === 'choose') {
    return await handleRuntimeCommand(
      server,
      'choose',
      {
        ...whichGame(args),
        path: readNonEmptyString(args, 'nodePath') ?? '',
        text: readString(args, 'text') ?? '',
        ...(args['index'] === undefined ? {} : { index: args['index'] }),
      },
      { tool: 'runtime_input', op },
    );
  }
  {
    const holding =
      op === 'mouse_drag' || op === 'touch_drag'
        ? (readPositiveNumber(args, 'frames') ?? 1) + 2
        : readPositiveNumber(args, 'holdFrames');
    return await handleRuntimeCommand(server, `inject_${op}`, args, {
      tool: 'runtime_input',
      op,
      ...(holding === undefined ? {} : { patience: patienceForFrames(holding, runtimeTimeoutMs()) }),
    });
  }
}
