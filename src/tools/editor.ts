import { IDLE_CLOSE_MINUTES, IDLE_CLOSE_SETTING } from '../idle-close.js';
import { HIDDEN_WINDOW_FPS } from '../launch.js';
import {
  CLASSES_REBUILT,
  IMPORTED_FIRST,
  PICTURE_CHECK,
  PROJECT_PATH,
  RUNNING_PID,
  SCENE_PATH,
  SCRIPT_PATH,
  type ToolSpec,
} from './shared.js';

export const EDITOR_TOOLS: readonly ToolSpec[] = [
  {
    name: 'editor_launch',
    title: 'The editor: open, restart, close, and what it has open',
    description:
      "Opens, restarts or closes a project's editor, and works with its selection, scene tabs, script editor and main screen without raising its window. Most tools need none. open and close save project.godot, dropping keys set to their default. close and restart save the open scenes. Restarting an editor this server opened quits and relaunches it, so ending this server between them, as a reconnect does, leaves no editor. close also ends an unconnected editor this server opened. Games a visible editor plays open a window.",
    answer: [
      'close answers settingsDropped, what its save took out of project.godot. It is left out when the save took nothing. settingsNote says when the file could not be read to tell. An editor stopped before it connected is answered with beforeConnecting.',
      'close and restart name under savedScenes the open scenes that had unsaved changes and were saved on the way out. The list is empty when none had. A scene that would not save refuses the close or restart and leaves the editor running. Both answer tookMs, how long the editor took to go or to come back.',
      'restart answers with the version that came back, and hidden, whether it came back with no window. Since it waits for the editor to return, it also says under settingsDropped which keys its save dropped. An open answers as soon as the process exists, and the save happens during the import minutes later. editor_status carries that reading once the editor has connected. Nothing else will say a key went until something depends on one.',
      "restart answers lspListening and dapListening once the editor's servers are up. When either came back without its port, serversSaid gives the lines the editor's log panel has about its servers. That is the one place Godot says why a port would not bind. When it was the debug adapter, the editor that came back binds it again, and debugAdapterRebound says whether that took.",
      "rebind ends the debug adapter's sessions and answers rebound, with lspListening and dapListening. Its serversSaid holds the lines that rebind made the panel print.",
      "A restart that a server's end interrupted shows as restartInterrupted in editor_status. The open that finishes it says so under finishesRestart. An editor a server opened is started again by the server as it was started, once the old one has gone. It waits 90 seconds for that, or GDHARNESS_EDITOR_RESTART_TIMEOUT_MS. One opened by hand restarts itself and comes back with a window, so one with no window is refused unless hidden: false accepts one.",
      'open starts an ordinary visible editor on the desktop in use, shown on Windows without being activated. hidden: true opens it out of sight and headless, with its servers as usual. On Windows it sits on a desktop of its own, where the games it plays open too.',
      "selection answers the current scene's scenePath, the selected nodes with nodePath from its root and type, and the files selected in the FileSystem dock. select replaces the node selection, and an empty list clears it. scenes lists the tabs with current and unsaved, a scene never saved having an empty scenePath. close_scene closes the current tab unless scenePath names another, and leaves the current one in front. script answers scriptPath, line, column (from 1), lineText, selectedText, unsaved and openScripts, with an empty scriptPath when the script editor shows none. open_script answers the same. message shows a toast in the editor's corner and takes no focus. main_screen switches between the views named along the top of the editor.",
      "A game a visible editor plays opens as a window on the desktop in use. open refuses while an editor of the project is already running and has not reached this server, and names its pid. It refuses when the editor it would start could never reach this server. That is a folder that is neither the project this server serves nor a git worktree of it, or one without the gdharness editor addon installed and enabled. It is also a project whose editor a restart is already bringing back, or one whose editor addon on disk is another release's.",
    ].join('\n\n'),
    parameters: {
      projectPath: {
        ...PROJECT_PATH,
        ops: [
          'open',
          'selection',
          'select',
          'scenes',
          'open_scene',
          'close_scene',
          'script',
          'open_script',
          'message',
          'main_screen',
        ],
      },
      scenePath: { ...SCENE_PATH, ops: ['select', 'open_scene', 'close_scene'] },
      nodePaths: {
        type: 'array',
        items: { type: 'string' },
        ops: ['select'],
        description: 'From the scene root, which is ".".',
      },
      discardUnsaved: {
        type: 'boolean',
        ops: ['close_scene'],
        description: 'Close a scene with unsaved changes and lose them. Default false.',
      },
      scriptPath: { ...SCRIPT_PATH, ops: ['open_script'] },
      line: { type: 'integer', minimum: 1, ops: ['open_script'], description: 'Counted from 1.' },
      column: { type: 'integer', minimum: 1, ops: ['open_script'], description: 'With line. Default 1.' },
      message: { type: 'string', ops: ['message'], description: 'Text to show.' },
      severity: {
        type: 'string',
        enum: ['info', 'warning', 'error'],
        ops: ['message'],
        description: 'Default info.',
      },
      screen: {
        type: 'string',
        enum: ['2D', '3D', 'Script', 'Game', 'AssetLib'],
        ops: ['main_screen'],
        description: 'View to switch to.',
      },
      hidden: {
        type: 'boolean',
        ops: ['open', 'restart'],
        description: `Out of sight. Default false, on restart as it was. Quits after ${String(IDLE_CLOSE_MINUTES)} idle minutes. ${IDLE_CLOSE_SETTING} changes that, 0 disables.`,
      },
      draws: {
        type: 'boolean',
        ops: ['open', 'restart'],
        description:
          'Renderer for editor_capture when hidden, on Windows. Default false, on restart as it was.',
      },
      silent: {
        type: 'boolean',
        ops: ['open', 'restart'],
        description: 'No sound. Default true, on restart as it was.',
      },
    },
    requires: [],
    operations: {
      open: {
        effect: 'additive',
        summary: 'answers before it connects',
        requires: ['projectPath'],
      },
      restart: {
        effect: 'destructive',
        summary: 'restart and wait, applying a gdharness upgrade',
        requires: [],
      },
      close: {
        effect: 'destructive',
        summary: 'quit and wait',
        requires: [],
      },
      rebind: {
        effect: 'destructive',
        summary: "end the connected editor's debug sessions and restart its debug adapter",
        requires: [],
      },
      selection: {
        effect: 'read',
        summary: 'selected nodes and files',
        requires: ['projectPath'],
      },
      select: {
        effect: 'additive',
        summary: 'select nodes, opening scenePath first if given',
        requires: ['projectPath', 'nodePaths'],
      },
      scenes: {
        effect: 'read',
        summary: 'open scene tabs',
        requires: ['projectPath'],
      },
      open_scene: {
        effect: 'additive',
        summary: 'open a scene, or switch to its tab',
        requires: ['projectPath', 'scenePath'],
      },
      close_scene: {
        effect: 'destructive',
        summary: "close a scene's tab",
        requires: ['projectPath'],
      },
      script: {
        effect: 'read',
        summary: 'the script shown and the cursor',
        requires: ['projectPath'],
      },
      open_script: {
        effect: 'additive',
        summary: 'show a script, at a line',
        requires: ['projectPath', 'scriptPath'],
      },
      message: {
        effect: 'additive',
        summary: 'show a short message in the editor',
        requires: ['projectPath', 'message'],
      },
      main_screen: {
        effect: 'additive',
        summary: 'switch the main screen',
        requires: ['projectPath', 'screen'],
      },
    },
    defaultOperation: 'open',
  },
  {
    name: 'editor_run',
    title: 'Run the game',
    description:
      'Runs the project or a scene. Output is in editor_output. A scene that prints an answer and quits is start, then wait. start says under runtime whether runtime_* can reach the game. A start ends the run of its project and user:// folder, and goes beside any other. start and check first import what changed on disk since its import. Without the addon, start adds the runtime to the running game, writing no project file.',
    parameters: {
      projectPath: {
        ...PROJECT_PATH,
        ops: ['start', 'check', 'save_damage', 'stop', 'wait', 'profile', 'explore'],
        description: 'Absolute path. stop, wait, profile: optional, picks the run.',
      },
      scene: {
        type: 'string',
        ops: ['start', 'check', 'save_damage', 'explore'],
        description:
          "Instead of the main scene, or for check and start a SceneTree or MainLoop .gd. Put other scripts on a scene's root.",
      },
      suites: {
        type: ['string', 'array'],
        items: { type: 'string' },
        ops: ['start'],
        description:
          "gdUnit4 suite file, directory or list to play instead of a scene. Needs gdUnit4 and this release's tests addon in the project.",
      },
      args: {
        type: 'array',
        items: { type: 'string' },
        ops: ['start', 'check', 'save_damage'],
        description: 'Game arguments, such as ["--level=2"].',
      },
      engineArgs: {
        type: 'array',
        items: { type: 'string' },
        ops: ['start', 'check'],
        description:
          'Such as ["--max-fps", "60"]. --fixed-fps lets a headless game run faster than the clock.',
      },
      headless: {
        type: 'boolean',
        ops: ['start'],
        description: 'true runs with no window, false forces one. Default a window if there is a display.',
      },
      visible: {
        type: 'boolean',
        ops: ['start'],
        description: `Show the window on your desktop. By default on Windows it goes on a desktop of its own, with --disable-vsync and --max-fps ${String(HIDDEN_WINDOW_FPS)}. On Linux and macOS the window shows either way.`,
      },
      silent: {
        type: 'boolean',
        ops: ['start'],
        description:
          'Default true: this server starts a windowed game muted. false lets a connected editor play it (it plays headless only if main_run_args hold --headless). args, engineArgs, env, savesIn, godot or executable make this server start it either way. debug_* cannot reach an executable.',
      },
      executable: {
        type: 'string',
        ops: ['start'],
        description: 'An exported build to run, in the project or absolute. No scene or profile.',
      },
      godot: {
        type: 'string',
        ops: ['start', 'check'],
        description: 'Absolute path to another Godot.',
      },
      savesIn: {
        type: 'string',
        ops: ['start', 'check'],
        description:
          "Absolute directory for user://, whose path runtime.userDir answers. macOS ignores it, so the run writes the player's own saves.",
      },
      env: {
        type: 'object',
        ops: ['start', 'check', 'save_damage'],
        description: 'String map.',
      },
      network: {
        type: 'object',
        ops: ['start'],
        description:
          'Relay to a host game on this PC, adding delay and loss. args or env name its port as {relayPort}.',
        properties: {
          hostPort: { type: 'integer', minimum: 1, maximum: 65535, description: "The host game's port." },
          delayMs: { type: 'integer', minimum: 0, maximum: 60000, description: 'Each way. Default 0.' },
          loss: { type: 'number', minimum: 0, maximum: 1, description: 'Share lost each way. Default 0.' },
          protocol: {
            type: 'string',
            enum: ['udp', 'tcp'],
            description: 'udp (ENet, default) or tcp (WebSocket).',
          },
        },
        required: ['hostPort'],
      },
      runtimeWaitMs: {
        type: 'integer',
        minimum: 0,
        ops: ['start'],
        description:
          "Wait for runtime to announce and a free engine slot (at least 60 s, no upper limit). Default 1.5x the scene's slowest of last 5 boots, 5000-60000. 0: no wait.",
      },
      frames: {
        type: 'integer',
        minimum: 1,
        ops: ['check', 'save_damage', 'explore'],
        description:
          'check, save_damage: default 3, none for a .gd. explore: physics frames each game plays, default 1800.',
      },
      seed: {
        type: 'integer',
        ops: ['explore'],
        description: 'Same seed and build send the same input. Default 1.',
      },
      runs: {
        type: 'integer',
        minimum: 1,
        maximum: 20,
        ops: ['explore'],
        description: 'Games to play, on seed, seed+1 and up. Default 1.',
      },
      shrinkRuns: {
        type: 'integer',
        minimum: 0,
        maximum: 200,
        ops: ['explore'],
        description: 'Reruns to cut the steps to a fault down, per fault. Default 20; 0 keeps them all.',
      },
      shrinkMs: {
        type: 'integer',
        minimum: 1,
        ops: ['explore'],
        description: 'Time to start those reruns in, per fault. Default 45000.',
      },
      timeoutMs: {
        type: 'integer',
        minimum: 1,
        ops: ['check', 'save_damage', 'wait', 'explore'],
        description:
          'check, save_damage: per boot and slot wait, default 60000. wait: 600000. explore: hang limit per game, default 120000.',
      },
      file: {
        type: 'string',
        ops: ['save_damage'],
        description: 'Such as user://save.dat.',
      },
      older: {
        type: 'string',
        ops: ['save_damage'],
        description: "An old version's save to try too, absolute or user://.",
      },
      stopOnError: {
        type: 'boolean',
        ops: ['start'],
        description: 'Stop at the first script error. Default false.',
      },
      profile: {
        type: 'boolean',
        ops: ['start'],
        description: 'Profile from the start, for op profile. Needs a debug engine.',
      },
      engineCalls: {
        type: 'boolean',
        ops: ['start'],
        description: 'With profile: time engine calls too. Crashes a threaded game.',
      },
      callersOf: {
        type: 'string',
        ops: ['profile'],
        description: 'Also answer where scripts name this function (name or Class.name).',
      },
      mark: {
        type: 'boolean',
        ops: ['profile'],
        description: 'Mark these totals for a later since "mark".',
      },
      since: {
        type: 'string',
        enum: ['mark'],
        ops: ['profile'],
        description: 'Only what ran after the mark.',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        ops: ['profile'],
        description: 'Most self time first. Default 30.',
      },
      andChildren: {
        type: 'boolean',
        ops: ['stop'],
        description: 'Also end its own child processes.',
      },
      graceful: {
        type: 'boolean',
        ops: ['start', 'stop'],
        description: 'Ask to close first. Default true. false ends it at once.',
      },
      pid: {
        type: 'integer',
        minimum: 1,
        ops: ['stop', 'wait', 'profile'],
        description:
          "This server's game, by pid. stop also takes an unkept game of this project, as editor_status lists under runtimes.",
      },
    },
    requires: [],
    operations: {
      start: {
        effect: 'additive',
        summary: 'run until it quits or is stopped',
        requires: ['projectPath'],
      },
      stop: {
        effect: 'destructive',
        summary: 'end it and answer errors and warnings',
        requires: [],
      },
      check: {
        effect: 'additive',
        summary: 'boot headless for a few frames and report whether it booted clean',
        requires: ['projectPath'],
      },
      save_damage: {
        effect: 'additive',
        summary: 'boot on damaged copies of a save',
        requires: ['projectPath', 'file'],
      },
      wait: {
        effect: 'read',
        summary: 'until it ends, stops in the debugger or crashes, then answers like editor_output',
        requires: [],
      },
      explore: {
        effect: 'additive',
        summary: 'random input in headless games, saving what breaks',
        requires: ['projectPath'],
      },
      profile: {
        effect: 'read',
        summary: 'time per GDScript function',
        requires: [],
      },
    },
    answer: [
      "start answers through, gdharness for a game this server started itself and editor for one the editor plays. scene is the scene the game started in, the project's main scene when none was given. runtime says whether the game is listening and on which port. When it is not, mayYetAnnounce says whether that is final. false is a runtime that is not coming, and true a game still on its way up, which editor_status will see and runtimeWaitMs waits longer for.",
      "start ends a game whose engine could not create a renderer on the hidden desktop, with mayYetAnnounce false and a note naming the failure. runtime carries addonIsStale and staleNote when the game announced on a runtime addon other than this server's. No runtime_* call is then sent to it, and staleNote says what brings it into step. refreshedClasses names the class_name declarations on disk that the engine's class cache was missing, added before the game started. transcript is the file both the run's streams are written to, so a watch on it can be armed off the start.",
      'A call about a run names it by pid, or by projectPath when one run of that folder goes, and is refused while several go. This server starts the game itself unless a connected editor plays it, as silent says. Its debugger is then the keeper holding it, and the debug_* tools answer for it all the same. args put after the separator, so a flag the engine reads goes to the game instead, and argsNote says so.',
      "The editor plays a game headless only when the project's editor/run/main_run_args holds --headless. So this server starts a headless run of a project whose editor plays with a window. A game that restarts itself with OS.set_restart_on_exit stays one run. editor_output and editor_status follow the process it restarted into, and name those before it under restartedFrom.",
      `${IMPORTED_FIRST} An exported build carries its own imports and is not asked. A silent windowed run has --audio-driver Dummy in its arguments.`,
      'A windowed run this server starts on the hidden desktop has no display to wait on, so it is given --disable-vsync and --max-fps ' +
        String(HIDDEN_WINDOW_FPS) +
        ". engineArgs, the project's editor/run/main_run_args or its application/run/max_fps can cap its frames instead. A game that turns vsync on as it runs slows to two frames a second again. A headless run with --fixed-fps runs faster than the clock, and its start says so under framesNote. --accessibility always has the game build the tree runtime_inspect accessibility reads.",
      "--write-movie takes an absolute path outside the project ending in .avi or .png, and a run with headless: false. Its directory must exist, with nothing it would write already there. It records at the project's editor/movie_writer/fps unless --fixed-fps says otherwise. Its frames take the project's viewport size, or its display/window/size/window_width_override and window_height_override when the stretch mode is not viewport. --resolution sizes the window and not the movie. A check given --verbose answers with everything printed rather than only errors and warnings.",
      "network is for two games on this PC: start the host, then the client with a savesIn of its own, since a start ends the run of its project and user:// folder. The client connects to 127.0.0.1 on the port written where {relayPort} stands. The relay listens on 127.0.0.1 only and goes when the client's run or this server ends. start, editor_output, wait and stop answer network: relayPort, listening, and toHost and toClient, each counting passed, held (still waiting) and dropped. Over tcp nothing is dropped: a loss holds a chunk back a resend's time, at least 200ms, counted under resent, and refusedByHost counts connections the host's port refused. A toHost that passes with nothing toClient means the host is not answering. WebRTC and Steam are not relayed.",
      'savesIn need not exist. The engine makes Godot/app_userdata/<project> under it, and runtime.userDir names the directory user:// is. On macOS the engine ignores it, and savesNote says so.',
      "stop answers endedPid, for a run the editor plays the pid its game announced under, read at the stop. A pid can be reused, so it can equal the previous game's. exitedBeforeStop is true when the run was already over when the stop came, so nothing was ended. exitCode is then the one it ended with, when anything collected it.",
      'stop answers stopped false in two cases. With the pid under notSignalled, the pid no longer answered as the process the run was started as, so nothing was signalled. The note names the property it failed on. With the pid under stillGoing, what was told to end was still running ten seconds later.',
      [
        'endedThrough says how the stop ended a run that was going:',
        '',
        '- close: the game was asked to close and exited, so exitCode is its own.',
        '- keeper: the process that started the game ended it through the handle it holds.',
        '- signal: its pid was signalled once shown to still be the run.',
        '- editor: the editor playing it was asked.',
      ].join('\n'),
      'A start that ends the run before it says how under endedPreviousRunThrough, with the same values. One that refused to signal that run names the property it failed on under previousRunLeftBecause. notClosedBecause (previousRunNotClosedBecause on a start) says why a graceful close did not end the game. It has no runtime listening, refuses the close, does not answer it within ten seconds, as a game held at a breakpoint does not, or does not exit within ten seconds after. GDHARNESS_CLOSE_WAIT_MS sets another ten seconds for both.',
      "andChildren ends processes announced as games of this project, or this project's engine run with --path on it, and identifiedBy says which. Any other process under the run is left and named under childrenLeft. childrenUnknown is true when nothing could be listed. A pid is ended only when it announced itself for this project, and the operating system describes it as this project's engine run. That is --path on the project and no editor flag, started before it announced.",
      "check and start run a .gd scene with --script, until it quits or, for check, timeoutMs or the frames given. check answers hung for a run killed at timeoutMs. errors and warnings count what it printed, which comes back under entries with repeats folded together. printed holds the ordinary lines the run printed, the newest 50 kept, and printedLinesNotShown counts those left out. arguments is the engine command line the check ran, and durationMs runs from that engine's start to the check's answer. A check keeps no run for editor_output to read afterwards, so editor_run start then editor_output reads everything.",
      "check calls an engine crash an error whatever it prints after. The crash handler's report is the entry, and the engine version and the native and GDScript backtraces are its detail. So a crashed run is never booted or clean. A crash that printed no report is an error entry, read off its exit code or signal.",
      "save_damage boots headless once per case, each on a fresh copy of the user:// folder, so the player's own saves are only read. cases has intact, the save as it is, then truncated (the first half), empty, flipped (up to eight bytes inverted) and older when given. outcome is hung (killed at timeoutMs), crashed (a non-zero exit or a signal), errors (it printed some, under entries) or started. Read a case against intact. A save read later than the first frames needs more frames.",
      'start and check wait first for a scan the open editor is running, and for the class cache it writes just after, since a game booted in between resolves no global class. waitedForEditorScanMs and scanNote say how long, and when a scan ran past thirty seconds. They are left out when no scan was waited for.',
      "explore plays each game headless, with a user:// of its own, clicking buttons on screen, pressing the game's actions and common keys, and clicking anywhere. It looks for a script or engine error, a crash, a hang and a tree left paused through 600 frames. found has each distinct fault once, with the seed, the times it happened and the file under res://playtests holding the steps that led there, which gdharness playtest reruns. quitEarly counts games that quit cleanly before their frames were up, which is no fault. It needs the runtime addon.",
      "profile answers a row per function with its script and the function (Class.name when the script declares a class_name). Each row has the line its body's first statement is on, and for a lambda the named function it is written in (within). It has calls, and self and total milliseconds. A property's get and set blocks are named Class.@name_getter and Class.@name_setter, and their rows carry property.",
      "profile adds functionsCounted, scriptMs (the self time of them all) and coveredMs. The functions of gdharness's own runtime are not among them. Their self time is runtimeAddonMs, over runtimeAddonFunctions functions.",
      "complete is true when the engine's own totals arrived, which it sends only when the profiler is switched off. The runtime addon does that as a game quits, so a scene that does its work in _ready and quits is covered whole. Otherwise the answer is the frames summed so far and the note says what that misses.",
      "frames counts the frames of the profile that arrived. The engine's totals also hold the work after the last of them, so once complete a function run every frame can show a call more than frames. firstFrame and lastFrame are the game's own numbers, counted from 0, in a run this server started. A firstFrame above 0 is frames run before the profiler came on, and a gap between the two is frames that never arrived.",
      "Self time leaves out calls to other script functions. With engineCalls: true it also leaves out calls through an engine method, such as callv, emit_signal or any Node method, which are the caller's engineMs, absent when 0. Calls to built-in types and utility functions such as print stay in self time. selfIncludesSuper marks a row that also counts a super call, which the overridden function's row counts again. overheadMs marks a row with at least half its selfMs spent on the profiler's own timing, with perCallOverheadUs measured each run.",
      'The times are wall time summed over every thread, so scriptMs can exceed coveredMs. Compare two profiles taken under the same load. A game the editor plays that was not started with profile: true says it was profiled from the moment it was asked. A run this server started without profile: true is refused, since its debugger is fixed as it starts.',
      'engineCalls crashes the game or corrupts strings when any script runs off the main thread. That is through WorkerThreadPool, a Thread, a node processing on a sub-thread or threaded loading. On Linux and macOS it does so too when a script frees an object through an untyped call. profile alone is safe.',
      "callersOf lists under callers each place, forty at most, with its script, line and the named function it is written in (within). called says whether the function is called there or passed on as a Callable. Each place has the profile's calls, self and total milliseconds for the function it is in. A function called through a string, and a parameter, local or class variable of the same name, are not listed. A property's blocks are asked about by their profile name or by the property's, and each place then says whether it writes the property (access write) or reads it (access read).",
      'A profile with mark answers marked: true, and one with since answers since: "mark" and markSetMsAgo. The mark is kept beside the run\'s profile, so a server that replaces this one reads it too. Setting it again moves it, and since counts from the mark before it moves. lessThanAtMark counts the functions left out for reading less than at the mark.',
    ].join('\n\n'),
    defaultOperation: 'start',
  },
  {
    name: 'editor_output',
    title: 'Game and editor output',
    description:
      'Reads game or editor output, each entry with a severity. run also answers counts and clean (no error reported). clean is absent when the console was lost, or when a game the editor played left no runtime report (errorsUnread true). A quit run answers until the next starts.',
    answer:
      "For a run the editor plays the reports come from the game itself, through the runtime addon. A played game without the runtime addon answers with its prints alone, with errorsUnread true and no clean. A run ended by a signal has no exit code, and exitSignal names the signal. endedBy says whether gdharness ended the run. A transcript that has stopped growing is a run between prints rather than a run that is over. startedAt is when the run began and elapsedMs how long it has been going. For a run that is over, endedAt is when it ended and elapsedMs how long it ran. Both are left out when nobody saw the end. running is asked of the operating system whenever there is a process to ask about. For an editor-played run that never announced, running is the editor's answer, which can lag.\n\n" +
      "An entry with lines under its headline has them as detail. When one of them names a project script, script, line and function say where. That is the at: line when it names one, otherwise the innermost frame of the backtrace that does. A push_error or push_warning has the engine's own push_error as its at: line, so its script and line are the game's call that raised it. Each entry's source says where it was read. transcript is a line of the run's transcript file, which holds both its streams and is how every run with one is read. stdout or stderr is a line of that stream of a run with no transcript. An example is an editor-played run picked up after a reconnect whose first server left no note. debugger is what the editor's debug adapter reported and the game never printed, such as the script error a game stopped on. A printerr line is info: it prints to stderr, and the engine reports no error for it.\n\n" +
      'op editor answers counts with no clean, since an editor neither passes nor fails. It answers the entries in the order they were printed. Beside them, repeated gives each message shape several lines share. Each shape has how many, what varied in each slot of it and how many different values stood there. It also has the first occurrence, and the ordinary lines above the group. It covers the whole session from the editor\'s first line, because an editor gdharness opened is asked for a log file as it starts. An editor somebody opened by hand has no console here and is refused. With no editor connected, connected is false. editorRunning says whether the editor whose console it is still runs. editorNote says whether this server closed it, or it went without a close, as a crash does. The next editor gdharness opens on the project starts a new console. With none connected and none ever opened here on the project, there is no console, and the refusal says so. Op editor leaves out the "Path to node is invalid" error Godot prints when gdharness loads a scene holding a ViewportTexture. The same error from a project\'s own script stays.',
    parameters: {
      projectPath: {
        type: 'string',
        description: 'Refused unless a run or the editor here is of it.',
      },
      pid: { ...RUNNING_PID, ops: ['run'] },
      severity: {
        type: 'string',
        enum: ['error', 'warning', 'info'],
        description: 'Lowest severity. Default info: all.',
      },
      sinceLastCall: {
        ops: ['run'],
        type: 'boolean',
        description: 'Only entries not yet answered at this severity. Default false.',
      },
      cpu: {
        ops: ['run'],
        type: 'boolean',
        description: 'Also cpuSeconds, the processor time used. Costs a subprocess.',
      },
      contains: {
        type: 'string',
        description: 'Only entries with this text, searched in everything printed.',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        description: 'Newest kept. Identical entries merge, counted in times. Default 200.',
      },
      before: {
        ops: ['editor'],
        type: 'integer',
        minimum: 0,
        description: 'Lines above a repeated group. Default 3.',
      },
    },
    operations: {
      run: {
        effect: 'read',
        summary: "the editor_run game's output",
        requires: [],
      },
      editor: {
        effect: 'read',
        summary: "the editor's own, from its first line",
        requires: [],
      },
    },
    defaultOperation: 'run',
    requires: [],
  },
  {
    name: 'editor_status',
    title: 'Editor status',
    effect: 'read',
    description:
      'Says whether the editor addon is connected, which Godot answers, whether it is playing, and which games with the runtime addon are reachable on this machine. connected false with mayYetConnect true can mean not reached yet.',
    answer: [
      'When connected is false, mayYetConnect false is an editor that is not there, and true one that may yet dial in. editorCannotConnect is a project without the gdharness editor addon installed or enabled, and its remedies say how to fix that. restartInterrupted means an earlier server quit the editor and never relaunched it, and editor_launch open finishes it. restartUnderway is a restart in progress, so open no other editor.',
      'closedHere says this server closed the editor, and quitUnused that a hidden editor quit after its idle minutes. Each comes with the scenes the next call reopens. awaitingLaunchedEditor names the pid of an editor this server opened that has not connected yet. editorsNotYetConnected names any other editor of the project running and not yet connected.',
      'greeting is an editor that has connected and not yet said who it is, and other calls wait up to ten seconds for it. settingsDropped appears once when the editor this server opened took a key out of project.godot as it saved. identifying is an engine that loaded the editor addon still being told apart from the editor. turnedAway is the last one-job run, such as an import or an export, that was not taken as the editor.',
      "serverVersion is this server's gdharness version, and server names its pid. projectIs, when present, is the version of the project's addons, which differs from this server's (project_info says which to move). configIs is the version the project's MCP config starts.",
      "runtimeConnected counts the games of this server's project on this release's runtime addon. runtimes lists every game on the machine, with ofThisProject saying which are this project's, since another project's game is reached only by naming its projectPath. Each has userDir, the directory its user:// is. A game held at a breakpoint is listed as unreachable. A game the editor played names the editor under editorPid, and so does whatever that game started.",
      'Each game names the runtime addon it loaded under addonVersion, null when it cannot say. addonIsStale is true when that code is not what this server ships. staleNote says what brings it into step: the gdharness upgrade command for the project, a restart for the game, or a reconnect for this server. A second checkout, such as a git worktree, has addons of its own. A runtime_* call to a stale game is refused with the staleNote.',
      'A game speaking a protocol this server does not is listed under unreadable, with which half is older. No tool reaches it until the halves match.',
      'play.play counts the plays the editor has started since it opened, whoever started them, and play.editorPid is the editor. Two reads with different pairs are two plays even when both say playing. game.run names the run editor_output and editor_run stop answer for, with its pid and its project. adopted is true when this server took it over from another server.',
      'game.run stays named after the run ends, beside processActive false, and is null when there is no run. With several runs going it is null and game.runs lists each, with its pid, which the calls about a run take. startedAt and endedAt say when it began and ended. heldAt says whether the run is held, as editor_output says it.',
      'editor.lspListening and editor.dapListening say whether anything accepts connections on lspPort and dapPort, once an editor has connected. A false comes with serversNote. editor_launch rebind binds the debug adapter again, and editor_launch restart the language server.',
      'editor.scan says whether the editor is scanning or importing, and how long ago its last scan finished (finishedMsAgo). It is null when the editor did not answer. editor.openScenes lists the scenes open in its tabs, and editor.editedScene the one it shows. editor.unsavedScenes lists those with changes not on disk, an empty entry being a scene never saved. All three come with scan.',
      "addonIsStale of the editor is judged by the editor addons' code, not their version. So an editor whose code an upgrade left alone is not stale, and addonNote says so. A stale editor is refused every call but a quit, with staleNote. startedByAnEditor is an editor started by Godot's own restart or the project manager, without the arguments a server gives, and startedByAnEditorNote says what that costs. openedByAServer says a gdharness server started it, and hidden that it has no window.",
      "port is the editor bridge's port, with portWanted and portNote when it is not the one configured. bridgeHandover is this server waiting a few seconds to take the port from the server it replaces. bridgeAvailable says the bridge is listening, and startupError why it is not, with retryingBridge while it tries again.",
    ].join('\n\n'),
    parameters: {},
    requires: [],
  },
  {
    name: 'editor_rescan',
    title: 'Rescan the project',
    effect: 'additive',
    changes: 'Writes under `.godot` and adds `.uid` files. Changes no script or scene.',
    description:
      'Makes the editor scan for files written outside it. Call it again when another tool names a class_name under unseenByEditor. editor_launch restart does it too. Needs the editor connected. A scan rewrites the class list in .godot, writes missing .uid files, and reloads scripts naming a class it brings in.',
    answer: [
      'waitedMs is the whole call. waitedForEditorScanMs is the part spent waiting out a scan or an import already running, given only then. waitedForEditorAnswerMs is given when an idle editor took a second or more to say so, and is how long that took. Such an editor is busy on the thread that answers with an earlier request rather than scanning. So the time is added to timeoutMs rather than taken from it, and the note says so.',
      'stillWorking is true when a scan was still running at the end of the wait. The scan the call started is looked at once even when the wait has run out. So stillWorking is never said of a scan nothing looked at. A hidden editor imports on the thread that answers. So a large addon install can leave the rescan itself unanswered, and when the wait runs out first the answer is stillWorking.',
      'reloadScript: reloadProblem says why a script was not reloaded. A list is answered under reloads, one entry per script with its own ok and reloadProblem.',
      "uidsReread names each file whose .uid names a UID the editor does not hold for it. Such a file is read again before scanning, since the editor's walk passes over a file whose .uid alone changed. uidsDuplicatedOnDisk names files on disk naming one UID between them, which reading again cannot settle. project_import refresh_classes does not touch what the editor holds. A script or shader written outside the editor has no .uid sidecar until something imports it, and the scan writes one beside it.",
      'Every script naming a brought-in class is reloaded, since what the editor compiled from it without the class stays compiled that way otherwise. One that would not reload is named under dependentsNotReloaded, and the call is not ok. Nor is it ok when the script named in reloadScript was not reloaded. A script can fail to compile against scripts the editor holds behind their files. Those are reloaded first, named under reloadedFirst, and the script is tried again.',
      'The classes the editor could not see before a scan are noted in the project. The next editor_rescan of the same editor, from any server, names them under broughtIn and reloads what names them.',
      'If the scan drops classes from the class cache, cacheLost names them and cacheRestored names what was rebuilt. The note says to restart an editor that lost classes before scanning again. A class the editor still holds for a script that was renamed or deleted is left out of the rebuilt cache. cacheDropped names it, and every scan until the editor restarts ends in that rebuild.',
    ].join('\n\n'),
    parameters: {
      projectPath: PROJECT_PATH,
      timeoutMs: {
        type: 'integer',
        minimum: 1,
        description: 'Default 30000.',
      },
      reloadScript: {
        type: ['string', 'array'],
        items: { type: 'string' },
        description:
          'Script or list to recompile after the scan, in order. A @tool script or one that does not compile is skipped. One with unsaved edits in a script tab is recompiled from the file. The tab keeps its edits, and saving it overwrites the file.',
      },
      listMembers: {
        type: 'boolean',
        description: 'With reloadScript: answer full member lists. Default false.',
      },
    },
    requires: ['projectPath'],
  },
  {
    name: 'editor_capture',
    title: "Capture the editor's view of a scene",
    effect: 'read',
    description:
      "Pictures a scene in the editor's 2D or 3D view, with what @tool scripts draw, which runtime_capture cannot show, or a 3D scene or model from chosen angles. Needs a visible editor, or a hidden one with draws: true.",
    answer:
      "angles answers one sheet of the saved file, each cell labelled, orthographic, the whole scene or frame fitted, lit by its own lights or a neutral one. width and height then size a cell, 512 square by default. baseline answers MATCHES, DIFFERS with each changed area in pixels and the picture that marks them, or NOT COMPARED for another size. A view's picture depends on the editor's zoom and scroll, so an angles sheet compares more reliably. The picture, with its size in pixels and which view drew it. When width or height scaled the picture, it also gives the size the view drew at. A scene with unsaved changes in the editor is captured as the editor holds it and says so. Other calls to the editor wait for the capture. The view is the editor's own, at its zoom and scroll for that scene, and in 3D with its grid and gizmos.",
    parameters: {
      projectPath: PROJECT_PATH,
      scenePath: SCENE_PATH,
      view: {
        type: 'string',
        enum: ['2d', '3d'],
        description: 'Default 3d for a Node3D root, else 2d.',
      },
      angles: {
        type: 'array',
        items: { type: 'string', enum: ['front', 'back', 'left', 'right', 'top', 'bottom', 'corner'] },
        description: "3D, instead of the view, named as the editor's views.",
      },
      frame: {
        type: 'string',
        description: 'With angles, fit this node, a path below the root.',
      },
      width: {
        type: 'integer',
        minimum: 1,
        description: 'Height follows unless given.',
      },
      height: {
        type: 'integer',
        minimum: 1,
        description: 'Width follows unless given.',
      },
      outputPath: {
        type: 'string',
        description: 'Also save a PNG to this new file: absolute, outside the project.',
      },
      inline: {
        type: 'boolean',
        description:
          'Return the picture. Default true, as a JPEG when smaller than the PNG and nothing is transparent. false needs outputPath or baseline.',
      },
      ...PICTURE_CHECK,
    },
    requires: ['projectPath', 'scenePath'],
  },
  {
    name: 'editor_classes',
    title: 'Engine classes',
    openWorld: true,
    description: `Looks up engine and project classes. Check an API before coding against it. info reads engine classes only, script_info structure reads project ones. ${CLASSES_REBUILT}`,
    answer:
      "The project's classes are read from the scripts on disk, so one written a moment ago is there before any scan. query and inheritance answer them under project_classes, project_children and project_descendants, each with its path, what it extends and whether it is abstract. filtered_count, direct_children_count and all_descendants_count count the engine classes in the lists beside them. instantiableOnly leaves out an engine class that cannot be instantiated and a project class that is @abstract or built on one that cannot be, and keeps a class extending an @abstract one. info gives each property of a class that can be made its default, the value a new one holds. includeInherited gives one entry per ancestor, nearest first, with the names of what it declares, and member reads any inherited member in full, looked for on the class and every ancestor. The whole of Control is about a hundred thousand characters. page answers the manual of the project's Godot version as plain text, from docs.godotengine.org, and keeps what it read. With words it lists pages whose title, path or headings have them all. A long page comes in parts, and headings says which part holds each.",
    parameters: {
      projectPath: PROJECT_PATH,
      filter: { type: 'string', ops: ['query'], description: 'Substring of the name.' },
      category: {
        type: 'string',
        ops: ['query'],
        enum: [
          'node',
          'node2d',
          'node3d',
          'control',
          'resource',
          'physics',
          'physics2d',
          'physics3d',
          'audio',
          'visual',
          'animation',
          'ui',
        ],
        description: 'One family.',
      },
      instantiableOnly: {
        type: 'boolean',
        ops: ['query'],
        description: 'No abstract classes. Default false.',
      },
      className: {
        type: 'string',
        ops: ['info', 'inheritance'],
        description: 'Class.',
      },
      includeInherited: {
        type: 'boolean',
        ops: ['info'],
        description: 'Also list inherited members, under inherited.',
      },
      member: {
        type: 'string',
        ops: ['info'],
        description: 'With signature and declaring class. Cheaper than the whole class.',
      },
      words: {
        type: 'string',
        ops: ['page'],
        description: 'Find a page by these.',
      },
      page: {
        type: 'string',
        ops: ['page'],
        description: 'Read one, such as tutorials/2d/2d_movement.',
      },
      part: {
        type: 'integer',
        ops: ['page'],
        minimum: 1,
        description: 'Of a long one. Default 1.',
      },
    },
    requires: ['projectPath'],
    operations: {
      query: {
        effect: 'read',
        summary: 'classes by filter or category',
        requires: [],
      },
      info: {
        effect: 'read',
        summary: "one class's members, or one member",
        requires: ['className'],
      },
      inheritance: {
        effect: 'read',
        summary: 'ancestors and descendants',
        requires: ['className'],
      },
      page: {
        effect: 'read',
        summary: 'the official manual',
        requires: [],
      },
    },
    defaultOperation: 'query',
  },
];
