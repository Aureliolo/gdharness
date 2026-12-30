import {
  type GetPromptResult,
  type McpServer,
  type Prompt,
  ProtocolError,
  ProtocolErrorCode,
} from '@modelcontextprotocol/server';

export type ProtocolServer = McpServer['server'];

interface PromptStep {
  readonly tool: string;
  readonly op?: string;
  readonly passes: readonly string[];
  readonly fixed?: Readonly<Record<string, unknown>>;
  readonly chooses?: readonly string[];
  readonly why: string;
}

interface PromptSpec {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly arguments: readonly {
    readonly name: string;
    readonly description: string;
    readonly required: boolean;
  }[];
  readonly steps: readonly PromptStep[];
  readonly report: string;
}

const PROJECT_PATH = {
  name: 'projectPath',
  description: 'The directory holding project.godot.',
  required: true,
} as const;

const SCENE_TO_RUN = {
  name: 'scene',
  description: 'A scene to run instead of the main one, as res:// or project-relative.',
  required: false,
} as const;

const SCENE_PATH = {
  name: 'scenePath',
  description: 'The scene file, as res:// or project-relative.',
  required: true,
} as const;

export const PROMPT_SPECS: readonly PromptSpec[] = [
  {
    name: 'run_and_check',
    title: 'Run the game and check it',
    description: 'Run the project from the editor, let the run end, and report every error it raised.',
    arguments: [PROJECT_PATH, SCENE_TO_RUN],
    steps: [
      {
        tool: 'editor_status',
        passes: [],
        why: 'see whether an editor is connected and runs the addon this server ships. Without one the run is a game of its own, not a fault',
      },
      { tool: 'editor_run', op: 'start', passes: ['projectPath', 'scene'], why: 'start the run' },
      {
        tool: 'editor_run',
        op: 'wait',
        passes: ['projectPath'],
        why: 'wait for it to end. For a game that never quits on its own, editor_run stop instead once it has run long enough',
      },
      { tool: 'editor_output', op: 'run', passes: [], why: 'read what it printed, with the clean verdict' },
    ],
    report:
      'Report the clean verdict, then every error and warning with its backtrace and the script and line it points at, most serious first.',
  },
  {
    name: 'diagnose_project',
    title: 'Diagnose the project',
    description:
      'Check the editor connection, the project health report, export validation and the import state.',
    arguments: [PROJECT_PATH],
    steps: [
      {
        tool: 'editor_status',
        passes: [],
        why: 'see whether an editor is connected and, if one is, whether it runs the addon this server ships. No editor is no fault in the project, so leave it out of what is wrong',
      },
      {
        tool: 'project_info',
        passes: ['projectPath'],
        fixed: { include: ['health', 'validation'] },
        why: 'read the health report and export validation',
      },
      {
        tool: 'project_import',
        op: 'status',
        passes: ['projectPath'],
        why: 'find resources that are outdated or failed to import',
      },
    ],
    report:
      'Report what is wrong, most serious first, naming the file and line or setting for each, and what would fix it.',
  },
  {
    name: 'run_tests',
    title: 'Run the tests',
    description: "Run the project's test suites and report the failures.",
    arguments: [
      PROJECT_PATH,
      {
        name: 'path',
        description: 'A suite file or directory to run instead of every suite.',
        required: false,
      },
    ],
    steps: [{ tool: 'project_test', passes: ['projectPath', 'path'], why: 'run the suites' }],
    report:
      'Report how many passed and failed, then each failure with its suite, case, file and line and the assertion message.',
  },
  {
    name: 'start_scene',
    title: 'Start a new scene',
    description: 'Create a scene, add its first nodes and check that it loads.',
    arguments: [
      PROJECT_PATH,
      SCENE_PATH,
      { name: 'rootNodeType', description: 'The class of the root node, such as Node2D.', required: false },
      { name: 'goal', description: 'What the scene is for.', required: false },
    ],
    steps: [
      {
        tool: 'scene_create',
        op: 'create',
        passes: ['projectPath', 'scenePath', 'rootNodeType'],
        why: 'create the scene',
      },
      {
        tool: 'scene_node',
        op: 'add',
        passes: ['projectPath', 'scenePath'],
        chooses: ['nodeName', 'nodeType'],
        why: 'add each node the scene needs, one call each, with parentNodePath for a node below another',
      },
      { tool: 'scene_tree', passes: ['projectPath', 'scenePath'], why: 'read back what the file holds' },
      {
        tool: 'editor_run',
        op: 'check',
        passes: ['projectPath'],
        chooses: ['scene'],
        why: 'boot the new scene, giving its path as scene, and see that it raises nothing',
      },
    ],
    report: 'Report the node tree and anything the check raised.',
  },
  {
    name: 'triage_error',
    title: 'Triage an error',
    description: 'Reproduce an error, find its line and read the state there.',
    arguments: [
      PROJECT_PATH,
      { name: 'error', description: 'The error text, as the engine printed it.', required: true },
      { name: 'repro', description: 'What leads to the error.', required: false },
      SCENE_TO_RUN,
    ],
    steps: [
      { tool: 'editor_run', op: 'start', passes: ['projectPath', 'scene'], why: 'reproduce the error' },
      {
        tool: 'editor_output',
        op: 'run',
        passes: [],
        why: 'find the error with its backtrace, after the steps that lead to it',
      },
      {
        tool: 'script_diagnostics',
        passes: ['projectPath'],
        chooses: ['scriptPath'],
        why: 'check the script the backtrace points at',
      },
      {
        tool: 'debug_breakpoint',
        op: 'set',
        passes: ['projectPath'],
        chooses: ['scriptPath', 'line'],
        why: 'hold the game just before the line that fails',
      },
      { tool: 'editor_run', op: 'start', passes: ['projectPath', 'scene'], why: 'run into the breakpoint' },
      {
        tool: 'debug_state',
        op: 'stack',
        passes: [],
        why: 'see that the game is held there, and how it got there',
      },
      { tool: 'debug_state', op: 'variables', passes: [], why: 'read what is in scope' },
      {
        tool: 'debug_breakpoint',
        op: 'remove',
        passes: ['projectPath'],
        chooses: ['scriptPath', 'line'],
        why: 'take the breakpoint off again, since it is kept for every later start',
      },
      { tool: 'editor_run', op: 'stop', passes: ['projectPath'], why: 'end the run' },
    ],
    report: 'Report the cause with its script and line, the values that show it, and what would fix it.',
  },
  {
    name: 'review_scene',
    title: 'Review a scene',
    description: "Read a scene's nodes and scripts and check that it loads cleanly.",
    arguments: [PROJECT_PATH, SCENE_PATH],
    steps: [
      {
        tool: 'scene_tree',
        passes: ['projectPath', 'scenePath'],
        fixed: { includeProperties: true },
        why: 'read every node, its class, its script and what it sets',
      },
      {
        tool: 'script_diagnostics',
        passes: ['projectPath'],
        chooses: ['scriptPath'],
        why: 'check each script the nodes use, one call each',
      },
      {
        tool: 'editor_run',
        op: 'check',
        passes: ['projectPath'],
        chooses: ['scene'],
        why: 'boot the scene, giving its path as scene, and see that it raises nothing',
      },
    ],
    report:
      'Report what is wrong, most serious first, naming the node or the script and line for each, and what would fix it.',
  },
  {
    name: 'check_motion',
    title: 'Check that something moves',
    description: 'Record a property of a running game while something changes it.',
    arguments: [
      PROJECT_PATH,
      { name: 'nodePath', description: 'The node in the running game, as /root/....', required: true },
      { name: 'property', description: 'The property to record, such as position:x.', required: true },
      SCENE_TO_RUN,
    ],
    steps: [
      { tool: 'editor_run', op: 'start', passes: ['projectPath', 'scene'], why: 'start the game' },
      {
        tool: 'runtime_wait',
        op: 'watch',
        passes: ['projectPath', 'nodePath', 'property'],
        why: 'record every change from here on, before anything causes one',
      },
      {
        tool: 'runtime_input',
        op: 'action',
        passes: ['projectPath'],
        chooses: ['action'],
        why: 'start the motion. Leave this out for one that starts by itself, or make the click or runtime_invoke call that starts it instead',
      },
      {
        tool: 'runtime_wait',
        op: 'seconds',
        passes: ['projectPath'],
        chooses: ['seconds'],
        why: 'let it move',
      },
      {
        tool: 'runtime_wait',
        op: 'recorded',
        passes: ['projectPath'],
        chooses: ['watch'],
        why: 'read the changes, giving as watch what the watch call answered',
      },
      { tool: 'editor_run', op: 'stop', passes: ['projectPath'], why: 'end the run' },
    ],
    report:
      'Report whether it moved, from which value to which, over how much game_time, and any jump or stall between the readings.',
  },
];

function listedPrompts(): Prompt[] {
  return PROMPT_SPECS.map((spec) => ({
    name: spec.name,
    title: spec.title,
    description: spec.description,
    arguments: spec.arguments.map((argument) => ({ ...argument })),
  }));
}

function renderedPrompt(
  spec: PromptSpec,
  given: Readonly<Record<string, string>>,
): { ok: true; result: GetPromptResult } | { ok: false; reason: string } {
  const takes = new Set(spec.arguments.map((argument) => argument.name));
  const unknown = Object.keys(given).filter((name) => !takes.has(name));
  if (unknown.length > 0) {
    return {
      ok: false,
      reason: `${spec.name} does not take ${unknown.join(', ')}. It takes ${[...takes].join(', ')}.`,
    };
  }
  const missing = spec.arguments.filter((argument) => argument.required && !given[argument.name]);
  if (missing.length > 0) {
    return {
      ok: false,
      reason: `${spec.name} needs ${missing.map((argument) => argument.name).join(', ')}.`,
    };
  }
  const lines = spec.steps.map((step, index) => {
    const call = step.op === undefined ? step.tool : `${step.tool} ${step.op}`;
    const passed = step.passes
      .filter((name) => given[name])
      .map((name) => `${name}: ${JSON.stringify(given[name])}`);
    const fixed = Object.entries(step.fixed ?? {}).map(
      ([name, value]) => `${name}: ${JSON.stringify(value)}`,
    );
    const withArguments = [...passed, ...fixed];
    const chosen = step.chooses === undefined ? '' : ` and your own ${step.chooses.join(', ')}`;
    const arguments_ = withArguments.length > 0 ? ` with ${withArguments.join(', ')}${chosen}` : '';
    return `${index + 1}. Call ${call}${arguments_}, to ${step.why}.`;
  });
  const told = spec.arguments
    .map((argument) => argument.name)
    .filter((name) => given[name] && !spec.steps.some((step) => step.passes.includes(name)))
    .map((name) => `${name}: ${JSON.stringify(given[name])}`);
  const text = [spec.description, ...told, '', ...lines, '', spec.report].join('\n');
  return {
    ok: true,
    result: { description: spec.description, messages: [{ role: 'user', content: { type: 'text', text } }] },
  };
}

export function setupPromptHandlers(server: ProtocolServer): void {
  server.setRequestHandler('prompts/list', () => ({ prompts: listedPrompts() }));
  server.setRequestHandler('prompts/get', (request) => {
    const spec = PROMPT_SPECS.find((one) => one.name === request.params.name);
    if (spec === undefined) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `No prompt is named ${request.params.name}. Prompts: ${PROMPT_SPECS.map((one) => one.name).join(', ')}.`,
      );
    }
    const rendered = renderedPrompt(spec, request.params.arguments ?? {});
    if (!rendered.ok) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, rendered.reason);
    }
    return rendered.result;
  });
}
