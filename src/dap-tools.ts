import { answerJson, type ToolResponse } from './answer-json.js';
import { type GodotDAPClient, ReadRefusal } from './dap-client.js';
import { errorMessage, Refusal } from './errors.js';

interface ToolArgs {
  scriptPath?: unknown;
  line?: unknown;
  frameId?: unknown;
  expression?: unknown;
}

type DAPToolHandler = (client: GodotDAPClient, args: ToolArgs, toolName: string) => Promise<ToolResponse>;

function textResponse(text: string): ToolResponse {
  return { content: [{ type: 'text', text }] };
}

function frameIdOf(args: ToolArgs): number | undefined {
  return typeof args.frameId === 'number' ? args.frameId : undefined;
}

function breakpointTarget(args: ToolArgs, toolName: string): { scriptPath: string; line: number } {
  if (typeof args.scriptPath !== 'string' || typeof args.line !== 'number') {
    throw new Refusal(`${toolName} requires { scriptPath: string, line: number }`);
  }
  return { scriptPath: args.scriptPath, line: args.line };
}

async function stepAnswer(client: GodotDAPClient, toolName: string): Promise<ToolResponse> {
  const heldAgain = await client.step(toolName === 'dap_step_into' ? 'stepIn' : 'next');
  const answer = heldAgain
    ? { stepped: true, heldAgain, stack: await client.getStackTrace() }
    : {
        stepped: true,
        heldAgain,
        note: `The game had not stopped again ${client.stepPatienceMs / 1000}s after the step: the step is still running, it went on without stopping anywhere, or the game was not held when it was asked. debug_state stack answers once it stops.`,
      };
  return textResponse(answerJson(answer));
}

async function variablesAnswer(client: GodotDAPClient, args: ToolArgs): Promise<ToolResponse> {
  const scopes = await client.getScopes(frameIdOf(args));
  const missing = scopes.filter((scope) => scope.variables === null).map((scope) => scope.name);
  const answer =
    missing.length === 0
      ? { scopes }
      : {
          scopes,
          valuesMissing: missing,
          note: `The values of ${missing.join(', ')} did not arrive from the game within ${client.scopesPatienceMs / 1000}s, so they are unknown rather than empty. Ask again.`,
        };
  return textResponse(answerJson(answer));
}

async function evaluateAnswer(client: GodotDAPClient, args: ToolArgs): Promise<ToolResponse> {
  const expression = typeof args.expression === 'string' ? args.expression : '';
  const evaluated = await client.evaluate(expression, frameIdOf(args));
  const nil = evaluated.type === 'Nil' || evaluated.value === 'null' || evaluated.value === '<null>';
  return textResponse(
    answerJson({
      frame: evaluated.frame,
      expression,
      value: evaluated.value,
      ...(evaluated.type === undefined ? {} : { type: evaluated.type }),
      ...(nil
        ? {
            note: "null is also what an expression comes to when it does not parse or fails as it runs. For a game the editor plays, why reaches only the editor's Debugger panel, so this cannot say which it was.",
          }
        : {}),
    }),
  );
}

const DAP_TOOL_HANDLERS = new Map<string, DAPToolHandler>([
  [
    'dap_get_output',
    (client) => Promise.resolve(textResponse(JSON.stringify(client.outputSoFar(), null, 2))),
  ],
  [
    'dap_set_breakpoint',
    async (client, args, toolName) => {
      const target = breakpointTarget(args, toolName);
      return textResponse(answerJson(await client.setBreakpoint(target.scriptPath, target.line)));
    },
  ],
  [
    'dap_remove_breakpoint',
    async (client, args, toolName) => {
      const target = breakpointTarget(args, toolName);
      return textResponse(answerJson(await client.removeBreakpoint(target.scriptPath, target.line)));
    },
  ],
  [
    'dap_continue',
    async (client) => {
      await client.continue();
      return textResponse(JSON.stringify({ continued: true }, null, 2));
    },
  ],
  ['dap_step_over', (client, _args, toolName) => stepAnswer(client, toolName)],
  ['dap_step_into', (client, _args, toolName) => stepAnswer(client, toolName)],
  ['dap_get_stack_trace', async (client) => textResponse(answerJson(await client.getStackTrace()))],
  ['dap_get_variables', (client, args) => variablesAnswer(client, args)],
  ['dap_evaluate', (client, args) => evaluateAnswer(client, args)],
]);

function refusalCure(error: unknown, toolName: string): string {
  if (error instanceof ReadRefusal) {
    return '';
  }
  if (toolName === 'dap_set_breakpoint' || toolName === 'dap_remove_breakpoint') {
    return 'Breakpoints need the editor open, not a running game: editor_status says whether one is connected, and the path is the script as the project spells it.';
  }
  return 'The debug tools answer for a game the editor is playing: start one with editor_run.';
}

export async function handleDAPTool(
  client: GodotDAPClient,
  toolName: string,
  args: unknown,
): Promise<ToolResponse> {
  const safeArgs: ToolArgs = args && typeof args === 'object' ? args : {};

  try {
    const handler = DAP_TOOL_HANDLERS.get(toolName);
    if (handler === undefined) {
      throw new Error(`Unknown DAP tool: ${toolName}`);
    }
    return await handler(client, safeArgs, toolName);
  } catch (error) {
    const message = errorMessage(error);
    const cure = refusalCure(error, toolName);
    return {
      isError: true,
      content: [
        { type: 'text', text: `DAP tool '${toolName}' failed: ${message}.${cure === '' ? '' : ` ${cure}`}` },
      ],
    };
  }
}
