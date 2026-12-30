import { readFile, realpath } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { answerJson, type ToolResponse } from './answer-json.js';
import type { GodotLSPClient } from './lsp_client.js';
import {
  linesIn,
  narrowedCompletions,
  shownDiagnostic,
  shownHover,
  shownSymbol,
  typedBefore,
} from './lsp-answers.js';
import {
  AnotherProjectsServer,
  ArgumentRefusal,
  LanguageServerNotListening,
  LSPTimeout,
  NoDiagnosticsPublished,
} from './lsp-errors.js';
import { notAGodotProject, resolveWithinProject } from './paths.js';
import { isRecord, type JsonRecord } from './records.js';
import { resourcePathOf } from './resource-paths.js';

function asToolResponse(payload: unknown): ToolResponse {
  return {
    content: [
      {
        type: 'text',
        text: answerJson(payload),
      },
    ],
  };
}

function protocolPosition(args: JsonRecord): { line: number; character: number } {
  const line = args['line'];
  const character = args['character'];
  if (
    typeof line !== 'number' ||
    typeof character !== 'number' ||
    !Number.isInteger(line) ||
    !Number.isInteger(character) ||
    line < 1 ||
    character < 1
  ) {
    throw new ArgumentRefusal(
      `line and character are counted from 1, as the editor shows them. This call gave line ${String(line)} and character ${String(character)}.`,
    );
  }
  return { line: line - 1, character: character - 1 };
}

export function notAScript(relativePath: string): string | null {
  if (relativePath.toLowerCase().endsWith('.gd')) {
    return null;
  }
  const said = `res://${relativePath} is not a GDScript file, and the language server reads .gd files only`;
  const kind = extname(relativePath).toLowerCase();
  if (kind === '.cs') {
    return `${said}: script_info structure reads a C# file's members, and script_diagnostics compiles it.`;
  }
  return kind === '.tscn' || kind === '.scn'
    ? `${said}: scene_tree reads a scene's nodes, and with properties the script each carries.`
    : kind === '.tres' || kind === '.res'
      ? `${said}: resource_edit read reads a resource.`
      : `${said}.`;
}

async function resolveLSPPaths(
  projectPathValue: string,
  scriptPathValue: string,
  extension: string,
): Promise<{ projectPath: string; scriptPath: string }> {
  const requestedProjectPath = resolve(projectPathValue);
  let projectPath: string;
  try {
    projectPath = await realpath(requestedProjectPath);
  } catch {
    throw new ArgumentRefusal(`Project path does not exist: ${requestedProjectPath}`);
  }
  const why = notAGodotProject(projectPath);
  if (why !== null) {
    throw new ArgumentRefusal(
      `Not a Godot project: ${projectPath} ${why}. Point projectPath at the directory holding project.godot.`,
    );
  }

  const contained = resolveWithinProject(projectPath, scriptPathValue);
  if (!contained.ok) {
    throw new ArgumentRefusal(contained.reason);
  }

  let scriptPath: string;
  try {
    scriptPath = await realpath(contained.absolutePath);
  } catch {
    throw new ArgumentRefusal(`Script file does not exist: res://${contained.relativePath}`);
  }
  const notScript = contained.relativePath.toLowerCase().endsWith(extension)
    ? null
    : notAScript(contained.relativePath);
  if (notScript !== null) {
    throw new ArgumentRefusal(notScript);
  }

  return { projectPath, scriptPath };
}

export async function handleLSPTool(
  client: GodotLSPClient,
  toolName: string,
  args: unknown,
): Promise<ToolResponse> {
  try {
    if (!isRecord(args)) {
      throw new ArgumentRefusal('Tool arguments must be an object.');
    }

    const parsedArgs = args;
    const projectPathValue = parsedArgs['projectPath'];
    const scriptPathValue = parsedArgs['scriptPath'];

    if (typeof projectPathValue !== 'string' || projectPathValue.length === 0) {
      throw new ArgumentRefusal('Missing required argument: projectPath');
    }

    if (typeof scriptPathValue !== 'string' || scriptPathValue.length === 0) {
      throw new ArgumentRefusal('Missing required argument: scriptPath');
    }

    const { projectPath, scriptPath } = await resolveLSPPaths(
      projectPathValue,
      scriptPathValue,
      client.extension,
    );
    const content = await readFile(scriptPath, 'utf8');

    await client.initialize(projectPath);

    return await runLspTool(client, toolName, parsedArgs, projectPath, scriptPath, content);
  } catch (error) {
    return lspFailure(error, client);
  }
}

async function runLspTool(
  client: GodotLSPClient,
  toolName: string,
  parsedArgs: Record<string, unknown>,
  projectPath: string,
  scriptPath: string,
  content: string,
): Promise<ToolResponse> {
  switch (toolName) {
    case 'lsp_get_diagnostics': {
      const diagnostics = await client.getDiagnostics(scriptPath, content);
      return asToolResponse({ diagnostics: diagnostics.map(shownDiagnostic) });
    }

    case 'lsp_get_completions': {
      const { line, character } = protocolPosition(parsedArgs);
      const completions = await client.getCompletions(scriptPath, content, line, character);
      return asToolResponse(narrowedCompletions(completions, typedBefore(content, line, character)));
    }

    case 'lsp_get_hover': {
      const { line, character } = protocolPosition(parsedArgs);
      const hover = await client.getHover(scriptPath, content, line, character);
      return asToolResponse({ hover: shownHover(hover) });
    }

    case 'lsp_get_definition':
    case 'lsp_get_references': {
      const { line, character } = protocolPosition(parsedArgs);
      const references = toolName === 'lsp_get_references';
      const found = references
        ? await client.getReferences(scriptPath, content, line, character)
        : await client.getDefinitions(scriptPath, content, line, character);
      const places = await shownPlaces(projectPath, found);
      return asToolResponse(references ? { references: places } : { definitions: places });
    }

    case 'lsp_get_symbols': {
      const symbols = await client.getDocumentSymbols(scriptPath, content);
      return asToolResponse({ symbols: symbols.map((symbol) => shownSymbol(symbol, linesIn(content))) });
    }

    default:
      return asToolResponse({ error: `Unknown LSP tool: ${toolName}` });
  }
}

async function shownPlaces(
  projectPath: string,
  found: readonly { file: string; line: number; character: number }[],
): Promise<Record<string, unknown>[]> {
  const read = new Map<string, string[]>();
  const places: Record<string, unknown>[] = [];
  for (const { file, line, character } of found) {
    const real = await realpath(file).catch(() => file);
    let lines = read.get(real);
    if (lines === undefined) {
      lines = (await readFile(real, 'utf8').catch(() => '')).split('\n');
      read.set(real, lines);
    }
    places.push({
      file: resourcePathOf(projectPath, real) ?? real,
      line: line + 1,
      column: character + 1,
      text: (lines[line] ?? '').trim(),
    });
  }
  return places;
}

function lspFailure(error: unknown, client: GodotLSPClient): ToolResponse {
  return asToolResponse({
    error: client.explain(error),
    ...(error instanceof AnotherProjectsServer ? { serves: error.serves } : {}),
    ...(error instanceof ArgumentRefusal ? { refusedArguments: true } : {}),
    ...(error instanceof NoDiagnosticsPublished ? { aboutThisFile: true } : {}),
    ...(error instanceof LSPTimeout && error.method === 'initialize' ? { stillReading: true } : {}),
    ...(error instanceof LanguageServerNotListening ? { stillReading: true } : {}),
  });
}
