import { answerJson, type ToolResponse } from '../answer-json.js';
import { csprojOf } from '../csharp-build.js';
import { CSHARP_SERVER_INSTALL, CsharpLspClient, csharpServerProgram } from '../csharp-lsp.js';
import { handleLSPTool } from '../lsp-tools.js';
import { isSameDirectory } from '../paths.js';
import type { GodotServer } from '../server.js';
import { asParams, type OperationParams, readNonEmptyString } from '../tool-args.js';
import { checkedProject } from './project-checks.js';

export async function csharpLsp(
  server: GodotServer,
  project: string,
): Promise<{ ok: true; client: CsharpLspClient } | { ok: false; response: ToolResponse }> {
  if (csprojOf(project) === null) {
    return {
      ok: false,
      response: server.createErrorResponse(
        'The project has no .csproj beside project.godot, so the C# language server has nothing to load.',
        ['Make one in the .NET build of Godot with Project > Tools > C# > Create C# solution'],
      ),
    };
  }
  const program = csharpServerProgram();
  if (program === null) {
    return {
      ok: false,
      response: server.createErrorResponse(
        `C# lookups and renames need Microsoft's C# language server, and none is on PATH, in ~/.dotnet/tools or at GDHARNESS_CSHARP_LSP.`,
        [`Install it with: ${CSHARP_SERVER_INSTALL}`, 'GDHARNESS_CSHARP_LSP names one installed elsewhere'],
      ),
    };
  }
  const running = server.csharpLsp;
  if (running !== null && !isSameDirectory(running.project, project)) {
    server.csharpLsp = null;
    await running.disconnect();
  }
  server.csharpLsp ??= new CsharpLspClient(program, project);
  return { ok: true, client: server.csharpLsp };
}

export async function askCsharpInfo(
  server: GodotServer,
  toolName: string,
  asked: string,
  args: OperationParams,
): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  const found = await csharpLsp(server, readNonEmptyString(args, 'projectPath') ?? project.value.path);
  if (!found.ok) {
    return found.response;
  }
  const answer = await handleLSPTool(found.client, toolName, args);
  const { error } = asParams(JSON.parse(answer.content[0]?.text ?? '{}'));
  return error === undefined
    ? answer
    : server.createErrorResponse(
        `${asked} unavailable: ${typeof error === 'string' ? error : answerJson(error)}`,
      );
}
