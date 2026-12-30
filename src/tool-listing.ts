import type { ToolResponse } from './answer-json.js';
import { UsageError } from './cli/arguments.js';
import { envValue } from './launch.js';
import { nearest } from './nearest.js';
import { validateArguments } from './server/validation.js';
import type { GodotServer } from './server.js';
import { asParams, type OperationParams, readString } from './tool-args.js';
import { buildToolDefinitions, TOOL_FAMILIES, TOOL_SPECS, toolSpec } from './tool-definitions.js';
import type { ToolSpec } from './tools/shared.js';

const TOOLS_VARIABLE = 'GDHARNESS_TOOLS';
export const TOOLS_FLAG = '--tools';

const TOOL_HELP: ToolSpec = {
  name: 'tool_help',
  title: 'Read about a tool',
  description:
    'Without tool, lists every tool tool_call can run, with its ops. With tool, gives its description and arguments. Read them before the first call of a tool.',
  answer: '',
  parameters: { tool: { type: 'string', description: 'Such as "scene_node".' } },
  requires: [],
  effect: 'read',
};

const TOOL_CALL: ToolSpec = {
  name: 'tool_call',
  title: 'Run a tool',
  description: `Run a gdharness tool by name. ${Object.entries(TOOL_FAMILIES)
    .map(([family, specs]) => `${family}: ${specs.map((spec) => spec.name).join(', ')}.`)
    .join(' ')}`,
  answer: '',
  parameters: {
    tool: { type: 'string', description: 'Such as "scene_node".' },
    arguments: { type: 'object', description: "The tool's own, as tool_help gives them." },
  },
  requires: ['tool'],
  effect: 'destructive',
};

const LEAN_SPECS: readonly ToolSpec[] = [TOOL_HELP, TOOL_CALL];

export interface ToolListing {
  readonly setting: string;
  readonly specs: readonly ToolSpec[];
  readonly lean: boolean;
}

export function flagValue(flag: string, args: readonly string[]): string | undefined {
  const at = args.findIndex((arg) => arg === flag || arg.startsWith(`${flag}=`));
  if (at === -1) {
    return undefined;
  }
  const [, joined] = (args[at] ?? '').split('=', 2);
  return joined ?? args[at + 1] ?? '';
}

export function toolListing(
  args: readonly string[] = process.argv.slice(2),
  variables: NodeJS.ProcessEnv = process.env,
): ToolListing {
  const flag = flagValue(TOOLS_FLAG, args);
  const setting = (flag ?? envValue(TOOLS_VARIABLE, variables) ?? 'all').trim();
  if (setting === 'all') {
    return { setting, specs: TOOL_SPECS, lean: false };
  }
  if (setting === 'lean') {
    return { setting, specs: LEAN_SPECS, lean: true };
  }
  const named = setting.split(',').map((name) => name.trim());
  const families = Object.keys(TOOL_FAMILIES);
  const unknown = named.find((name) => !families.includes(name));
  if (unknown !== undefined) {
    const [close] = nearest(unknown, families);
    throw new UsageError(
      `${flag === undefined ? TOOLS_VARIABLE : TOOLS_FLAG} takes all, lean, or families from ${families.join(', ')} with commas between, not "${unknown}".${close === undefined ? '' : ` Did you mean ${close}?`}`,
    );
  }
  return {
    setting,
    specs: named.flatMap((name) => TOOL_FAMILIES[name] ?? []),
    lean: false,
  };
}

export function listingNote(listing: ToolListing): string {
  if (listing.lean) {
    return "The tools named here are not in your tool list: read one's arguments with tool_help, then run it with tool_call.";
  }
  return listing.specs === TOOL_SPECS
    ? ''
    : `Only the ${listing.setting} tools are listed, as ${TOOLS_VARIABLE} or ${TOOLS_FLAG} says.`;
}

function familyOf(name: string): string {
  return (
    Object.entries(TOOL_FAMILIES).find(([, specs]) => specs.some((spec) => spec.name === name))?.[0] ?? ''
  );
}

function notListed(listing: ToolListing, name: string): string | null {
  if (toolSpec(name) === undefined) {
    return LEAN_SPECS.some((spec) => spec.name === name)
      ? `${name} is not in this server's tool list. ${TOOLS_VARIABLE}=lean (or ${TOOLS_FLAG} lean) lists it.`
      : null;
  }
  if (listing.specs.some((spec) => spec.name === name)) {
    return null;
  }
  return listing.lean
    ? `${name} is not in this server's tool list, under ${TOOLS_VARIABLE}=lean. Run it with tool_call {"tool": "${name}", "arguments": {...}}, or set ${TOOLS_VARIABLE}=all to list it.`
    : `${name} is not in this server's tool list, which holds ${listing.setting}. ${TOOLS_VARIABLE}=${listing.setting},${familyOf(name)} (or ${TOOLS_FLAG} with the same value) lists it, and so does leaving both unset.`;
}

function helpText(tool: string | undefined): string | null {
  if (tool === undefined) {
    return Object.entries(TOOL_FAMILIES)
      .flatMap(([family, specs]) => [
        `${family}:`,
        ...specs.map((spec) => {
          const ops = spec.operations ? ` Ops: ${Object.keys(spec.operations).join(', ')}.` : '';
          return `  ${spec.name}: ${spec.title}.${ops}`;
        }),
      ])
      .join('\n');
  }
  const spec = toolSpec(tool);
  return spec === undefined ? null : JSON.stringify(buildToolDefinitions([spec])[0]);
}

type Taken = { readonly name: string; readonly args: OperationParams } | { readonly response: ToolResponse };

export function takenCall(
  server: GodotServer,
  listing: ToolListing,
  name: string,
  args: OperationParams,
): Taken {
  const own = listing.lean ? LEAN_SPECS.find((spec) => spec.name === name) : undefined;
  if (own === undefined) {
    const refused = notListed(listing, name);
    return refused === null ? { name, args } : { response: server.createErrorResponse(refused) };
  }
  const checked = validateArguments(server, own, args);
  if (!checked.ok) {
    return { response: checked.response };
  }
  const tool = readString(args, 'tool');
  if (own === TOOL_CALL) {
    return { name: tool ?? '', args: asParams(args['arguments']) };
  }
  const said = helpText(tool);
  return {
    response:
      said === null
        ? server.createErrorResponse(
            `There is no tool "${String(tool)}". tool_help without tool lists them all.`,
          )
        : { content: [{ type: 'text', text: said }] },
  };
}
