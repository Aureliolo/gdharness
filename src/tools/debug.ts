import { PROJECT_PATH, RUNNING_PID, SCRIPT_PATH, type ToolSpec } from './shared.js';

export const DEBUG_TOOLS: readonly ToolSpec[] = [
  {
    name: 'debug_breakpoint',
    title: 'Breakpoints',
    description:
      'Sets, removes and lists breakpoints. One set before editor_run holds from the first frame. The set is kept in the project until removed. The addon turns on network/debug_adapter/sync_breakpoints.',
    answer: [
      'Every answer lists the whole set under held. With an editor of this project connected, the ones set in its gutter are under setInEditor. A set on a line the engine never stops on is refused. The refusal names the next line it does stop on. A set on a script behind a link that leads out of the project is not read, so its line is not checked. lineNotChecked names the link.',
      "With an editor of this project connected a set goes through the editor's debug adapter. With none, or with an editor that has another project open, it is held here. editor_run start starts the game itself unless silent: false lets a connected editor play it.",
      'A game this server started is handed every breakpoint held here as it starts, and one set while it runs reaches it too. The set answers once the game has taken it, which it does between frames. So a call made after the answer stops there (runningGame says so).',
      'A game this server started carries on past a script error, and editor_output has the error with where it happened. Started with editor_run start stopOnError: true, it stops at the first one instead, a script that does not parse included. debug_state reads the stack and variables there, in the callers too, debug_control continue goes on, and heldAt names the error. An error an evaluate raises does not stop it.',
      "The editor keeps a breakpoint set through its adapter for one play. So every breakpoint this server holds is sent again before each play editor_run starts, and the start answer lists them under breakpoints. The set is also kept in the project, for the server that comes after a reconnect. A breakpoint stays until it is removed here, whichever server set it. Setting one here never takes the ones set in the editor's gutter away.",
      'Removing a line here clears it whoever set it. A remove takes any line. With no editor connected it answers removed false when none was held there, and says why.',
      'breakpointsAtRisk names an editor whose network/debug_adapter/sync_breakpoints was turned off, here and in editor_status, since Godot then clears breakpoints when a debug session opens.',
    ].join('\n\n'),
    parameters: {
      projectPath: PROJECT_PATH,
      scriptPath: { ...SCRIPT_PATH, ops: ['set', 'remove'] },
      line: { type: 'integer', minimum: 1, ops: ['set', 'remove'], description: 'From 1.' },
      pid: { ...RUNNING_PID, ops: ['set', 'remove'] },
    },
    requires: ['projectPath'],
    operations: {
      set: { effect: 'additive', summary: '', requires: ['scriptPath', 'line'] },
      remove: {
        effect: 'destructive',
        summary: "remove a breakpoint, whoever set it, the editor's gutter included",
        requires: ['scriptPath', 'line'],
      },
      list: {
        effect: 'read',
        summary: "held breakpoints under held, and the connected editor's gutter under setInEditor",
        requires: [],
      },
    },
  },
  {
    name: 'debug_control',
    title: 'Step the debugger',
    changes: 'Acts on the running game. Writes no file.',
    description:
      'Pauses, resumes and steps the debugged game. Variables and stack: debug_state. A step answers the stack once stopped again, or heldAgain false after ten seconds. pause and step_out need a game this server started. To stop an editor-played game, set a breakpoint. runtime_invoke freeze pauses without the debugger.',
    answer: [
      "A game the editor plays is moved through the editor's debug adapter. It answers a pause by reporting the game stopped while leaving it running, and implements no stepOut. A game this server started itself has its keeper as its debugger, which does both.",
      'pause breaks into the game wherever it is, a script spinning in a loop included. That is how a game hung on its first frame is asked where it is. A pause answers paused false after thirty seconds, with the request still standing. A loop that runs few lines between sleeps can take seconds to stop.',
      "A pause or step that lands between frames or in the runtime addon is stepped on to the game's next script line. Stepping on lasts up to five seconds. A stack still in the addon says so in a note. A step that stops on a line holding a breakpoint says onBreakpoint under held, whether the step ended there or ran into it.",
      "A pause that reaches a game a breakpoint has just stopped makes the engine print an error. The run's output keeps it as info with raisedBy debug_control pause.",
      "step_out runs to the end of the current function and stops at the next line run at its caller's depth. That is in its caller, or wherever script runs next when the call was the last thing its caller did. A function the engine called, such as _process, is stepped through to its end. It stops at the next line of script the game runs, which can be the same function on another node.",
    ].join('\n\n'),
    parameters: { pid: RUNNING_PID },
    requires: [],
    operations: {
      pause: {
        effect: 'additive',
        summary: 'stop now, answer the stack',
        requires: [],
      },
      continue: { effect: 'additive', summary: 'resume', requires: [] },
      step_over: { effect: 'additive', summary: 'run the current line', requires: [] },
      step_into: {
        effect: 'additive',
        summary: 'run the line, stopping inside calls',
        requires: [],
      },
      step_out: {
        effect: 'additive',
        summary: 'finish the function',
        requires: [],
      },
    },
  },
  {
    name: 'debug_state',
    title: 'Debugger state',
    description:
      "Reads where the debugged game is stopped. Game errors are in editor_output. evaluate runs the expression's calls, which can change the game.",
    answer: [
      "For a game this server started, this server's own debugger answers. held says which thread stopped and why, and output is what the game printed. A typed array or dictionary is typed as declared, such as Array[String]. A list or a dictionary shows its first 20 entries and says how many more it holds. An evaluate such as items.slice(20, 40) reads the rest.",
      'messages lists what a game this server started sent with EngineDebugger.send_message under a prefix of its own, such as "inventory:changed", the newest 200. Its values are given as text. The engine lists no threads: the one a game is held on is held.thread.',
      "For a game the editor plays, the editor's debug adapter answers. After a reconnect a game still at its breakpoint shows a thread and no frames, and the refusal says held rather than running. debug_control continue lets it go, and the next stop carries its stack. With no runtime addon, the reason an evaluate failed reaches only the editor's Debugger panel. So a null there carries a note saying it may be either.",
      "stack names each frame's script as the project spells it under script and on this machine under path. A function that awaited is resumed with no caller below it, so its frame is the only one.",
      "variables lists members, the script's variables and not its constants, which an evaluate reads by name. An object is given as its class and instance id only, and evaluate reads into it. The compiler's own locals, named with @ such as a for loop's @counter_pos, are left out. A frame the stack no longer holds is refused. A scope whose values did not arrive in time answers variables null and is named under valuesMissing.",
      "evaluate is worked out by the game at the frame, with the frame's instance as self. The frame's locals, the globals and every global class are in scope. On Godot 4.7 a frame with no instance, a static function's called on its class, is refused, and the frame below it has one. Godot 4.8 evaluates there. An error the expression raises does not break the game.",
      "evaluate of an expression that does not parse, or fails as it runs, comes to null with failed saying why. A null with no failed is the value. The error the engine prints for it is in the run's output as info with raisedBy debug_state evaluate. It does not count among the run's errors.",
      'A global class that does not parse makes the first evaluate of a run fail, and the answer says so under note. stack, variables and evaluate are then refused until the game next stops. For a game the editor plays, the stack still reads true, and only variables and evaluate are refused.',
      "An expression evaluated while the game is held inside a runtime_invoke call reports what it raises as raised by that call. The call's answer says so under errorsNote.",
    ].join('\n\n'),
    parameters: {
      pid: RUNNING_PID,
      frameId: {
        type: 'number',
        ops: ['variables', 'evaluate'],
        description: 'From a stack answer. Default the innermost.',
      },
      expression: {
        type: 'string',
        ops: ['evaluate'],
        description:
          "GDScript, with self's members, locals, autoloads and global classes in scope, such as wave.spawned[0] or Ledger.entries.size().",
      },
    },
    requires: [],
    operations: {
      stack: { effect: 'read', summary: '', requires: [] },
      variables: {
        effect: 'read',
        summary: 'locals, members and globals at a frame',
        requires: [],
      },
      evaluate: {
        effect: 'destructive',
        summary: 'an expression at a frame, the first loading every global class',
        requires: ['expression'],
      },
      output: { effect: 'read', summary: 'debug adapter console', requires: [] },
      messages: { effect: 'read', summary: "the game's own EngineDebugger messages", requires: [] },
    },
    defaultOperation: 'stack',
  },
  {
    name: 'debug_objects',
    title: 'Object snapshots',
    description:
      "Counts the running game's objects by class and compares snapshots to show what an action kept alive. Only for a game this server started, whose editor_run start answered through gdharness. Needs an engine with debug features.",
    answer:
      "A scripted object is counted under its script's class_name, or under the script's path when it declares none, with its engine class beside it. An inner class is counted apart under its outer script's name and its own, as Gait.Limb, when gait.gd declares class_name Gait, or res://game/gait.gd::Limb when it declares none, and a nested one chains on (Gait.Limb.Deep). An object whose script has no file and that no script in the snapshot declares as an inner class is counted under its native class, and note says how many. kind says whether a class is RefCounted, a Node or neither, and refCounted and nodes total them. The editor's ObjectDB Profiler takes every snapshot a game the editor plays sends, which is why it is only for a game this server started.",
    parameters: {
      pid: RUNNING_PID,
      before: {
        type: 'string',
        ops: ['diff'],
        description: 'Earlier snapshot id, such as s1.',
      },
      after: {
        type: 'string',
        ops: ['diff'],
        description: 'Later id. Default a new snapshot.',
      },
    },
    requires: [],
    operations: {
      snapshot: {
        effect: 'read',
        summary: 'count by class, most first, kept under an id',
        requires: [],
      },
      diff: {
        effect: 'read',
        summary: 'changed classes between two snapshots of a run, biggest first',
        requires: ['before'],
      },
    },
  },
];
