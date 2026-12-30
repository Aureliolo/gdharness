# Running games

Playing and spawning a game, the keeper, whose run a note is, and reading a running game.
[How it works](architecture.md) lists the other pages.

## Running the game

`editor_run start` runs the game in one of two ways. By default the server starts it, because a
windowed run is silent and the editor cannot play a game silently. Its [keeper](#the-keeper) is then
its debugger. A connected editor plays it when you pass `silent: false`, or when
`editor/run/main_run_args` holds `--headless`. The server connects the debug adapter first, so the
game's first lines are not lost. `debug_*` and `editor_output` answer for both.

### A project without the addon

`editor_run start` reaches a game in a project gdharness was never set up in, and changes no file
or setting of it, `.godot` aside. Once the game is up, the server adds its own copy of the runtime to
the running game over the engine's live editing. The autoloads, the main loop, the current scene and
the exit code stay as they are. The answer says so under `runtime.withoutAddon`. An addon in the
project wins over the server's copy.

The addon is still needed for these:

- an exported build, and a game the editor plays
- a game that restarts itself, whose successor has no debugger
- `gdharness playtest` and test suites
- what has to be there before the main scene's first frames: a profile of the startup, a game that
  quits at once, and `add_command` called from a `_ready`
- a game with no scene file instanced exactly once in its tree, which the runtime cannot be added to

The editor writes a `.import` beside an asset and a `.uid` beside a script as it imports. So where an
import would add such a file, the start imports nothing and says so under `importNote`. The game then
loads none of what was not imported. `project_import` imports it, and so does opening the project
in the editor once.

### What makes a run spawned

Some arguments have the server start the game even then, because the editor cannot be given them.

- `args`, the game's own flags ([Game arguments](#game-arguments)).
- `engineArgs`, flags for the engine.
- `savesIn`, a directory for this run's `user://`. Godot takes no flag for it, so it goes in the
  environment. Once the game ends and its shader cache is kept, the folder's copy is removed.
- `env`, variables for this run alone.
- `godot`, another engine, or `executable`, an exported build.

A debug export of a project with the runtime addon answers `runtime_*` when started with
`executable`. It holds the addon it was exported with, so export it again after an upgrade. A release
export holds no addon and cannot be read, and `runtimeWaitMs` 0 skips the wait for it.
An `executable` runs with its own folder as its working folder, so relative paths start there.

A headless run is started by the server too, unless `editor/run/main_run_args` holds `--headless`.

A game the editor plays inherits the editor's environment. A session cannot restart the editor to
change one variable.

### A spawned run's environment

The run's environment is this server's, with `user://` moved when a directory was named. The
caller's variables go over that.

`GDHARNESS_RUNTIME_DIR` is set last. Where `XDG_RUNTIME_DIR` is unset, the addon derives where it
announces from the temporary directory. So a run given its own temporary directory would otherwise
announce where nothing looks. Names beginning with `GDHARNESS_` are refused for the same reason.

### A network between two games

`network` on `editor_run start` tests netcode on one PC with delay and loss, with no administrator
rights and no setting outside the server. Start the host, then the client with a `savesIn` of its
own, since a start ends the run of its project and `user://` folder:

```json
{
  "op": "start",
  "projectPath": "/games/arena",
  "savesIn": "/tmp/arena-client",
  "args": ["--port={relayPort}"],
  "network": { "hostPort": 7000, "delayMs": 80, "loss": 0.05 }
}
```

The server opens a relay on 127.0.0.1 that forwards to `hostPort` there, and writes its port where
`{relayPort}` stands in `args` or `env`. The client connects to that port on 127.0.0.1. `delayMs` is
added each way, and `loss` is the share lost each way. `protocol` is `udp` for ENet, or `tcp` for
WebSocket. A stream cannot lose bytes, so over `tcp` a loss holds a chunk and all behind it back by
a resend, 200ms and a round trip. WebRTC and Steam are not relayed.

The answers of `start`, `editor_output`, `wait` and `stop` carry `network`, with `toHost` and
`toClient` counting what the relay `passed`, still has `held` and `dropped`. The relay goes when the
client's run ends, or the server does.

### How long a start waits

A start waits for the game to announce its runtime. The usual budget is five seconds, and
`runtimeWaitMs` sets another. Whenever a game is tied to its run, the server notes how long the
announcement took. The note goes into the project's `.godot/gdharness-boot.json`, inside the wait or
at the first status call after it.

The next start with no `runtimeWaitMs` waits half as long again as that boot. It never waits less
than the usual budget or more than a minute. A boot of more than five minutes is never used, because
that is a run doing its work before its first frame.

### Errors from a played game

The adapter relays what the game prints, not what it reports. A `push_error` in a played game goes
to the editor's own stderr and to its Errors tab. The adapter forwards neither.

So the runtime addon catches the report where it is made. A `Logger` in the game writes every error
and warning the engine reports to `runtime-<pid>.log`, beside the game's announcement. It is
registered only for a game carrying the editor's mark. It writes the lines the engine itself prints,
with the `at:` line and the backtrace.

The server reads that file by offset into the played run's transcript, and the transcript into the
log. So a reported error is an entry with its severity, as in a spawned run. The report outlives its
game by an hour, since the last errors are read after the game has gone. The announcement does not.

### Which report is the run's

The report is found by the game the run is tied to. A worker the game starts that loads the runtime
inherits the editor's mark and announces too. Where several games of the project have announced, the
process tree decides. The run's game is the one with no other of them between it and the editor.

A played run with no report found answers `errorsUnread` and no `clean`. A count of what the adapter
relayed says nothing about what the game raised.

### Prints and errors in order

Two streams read side by side lose their order. The prints arrive over the adapter as they come. The
errors arrive whenever the report is read. So the report carries the prints too, from the line
announcing the runtime (`[gdharness] runtime listening on ...`). The logger writes prints into the
report from that line on.

The server takes the adapter's lines up to that line and the report after it. It drops the adapter's
copies, so the console after that line is in the engine's own order.

### When the console switches to the report

The server switches at the first of these moments.

- The adapter delivers the line.
- There is no adapter to wait for, as in a run picked up after a reconnect.
- Two seconds have passed since the line reached the report.

After a reconnect, the previous server had copied the report into the transcript byte for byte. The
new one reads on from where that copy ends. A timer reads the report into the transcript four times
a second while the run is held. So an error with no print after it reaches a watched transcript
without anybody asking.

### A spawned game

The server starts the game itself whenever the editor does not play it, with or without an editor
open. Its debugger is its keeper, described
under [The keeper as debugger](#the-keeper-as-debugger). Its console, stderr included, is read from
a file rather than over the adapter. So nothing more is needed, and the game writes no report.

### Editing while a game runs

Editing a file while a game runs does not change that game. `auto_reload` is an editor plugin. It
polls the open scene and the scripts on that scene's node tree. It reloads them with
`CACHE_MODE_REPLACE` in the editor's own process. The game is a separate process with its own copy.

So a long bench is no reason to stop editing. The new code arrives on the next
`editor_run start`. A script attached to nothing on the open scene, such as a helper on no node, is
watched by nothing.

## The keeper

### The run outlives the server

A spawned run belongs to the operating system, not to the server. A harness restarts its MCP server
whenever it likes. Claude Code does it by killing the server's process tree along parent pids. A
detached child is still a child to that walk.

So the server starts `build/keeper.js` as a launcher. The launcher starts a keeper and exits as soon
as it has the game's pid. The keeper is the game's parent and nobody's child here, so the walk has
nothing to follow. The editor `editor_launch` opens goes through the same launcher, and its keeper only
records how it exited.

Ending a keeper leaves its engine running. `editor_run stop` ends a game and `editor_launch close` an
editor. A hidden editor also quits by itself after ten minutes with no call.

### The transcript and the note

Both of the game's streams go to a transcript under the runtime directory. Beside it, a note names
the process and the file. There is one note per project, because every server on the machine shares
the directory. The note names the process of the server that started the run, which decides who
may take the run over (see [Two servers on one project](connections.md#two-servers-on-one-project)).

On Linux and macOS the game writes the transcript file itself. A pipe with no reader fills and then
blocks the writer, so a game writing into a pipe nobody reads would hang.

### The transcript on Windows

On Windows the game writes into a pipe, and the keeper copies it into the transcript. The engine
flushes after every line there, and a flush to a file costs the game several milliseconds a line. A
flush to a pipe waits only until the keeper has read the line. A keeper that dies closes the pipe:
the game runs on, and its later output is lost. A keeper that is alive and not reading holds the
game at its next line.

So the keeper's repeated write, a profiled run's totals, waits out a reader of its file on a timer.
Two writes wait with the thread asleep, each only while another server reads its file. The run note
waits a second at most, at the start, at a restart and at the exit. A profiled run's last totals
wait up to six seconds as the game exits. The keeper writes them only after it has copied all the
game's output, so no game waits on them.

### No console windows

Every process the server, its scripts and its tests start goes through `src/spawn.ts`, which sets
`windowsHide`. A process with no console gives each console program it starts a console window of
its own on the desktop in use. A server under a harness can lack a console. A gate run detached
always does.

The exception is a game, whose window is the point of running it. The keeper starts it detached, so
it gets no console either. Godot's own `OS.create_process` and `OS.execute` open no console unless
asked, and the shipped scripts never ask.

### Crash dumps on Windows

On Windows an engine starts without `SEM_NOGPFAULTERRORBOX` in its error mode. So Windows Error
Reporting runs when it crashes and writes a dump where the machine keeps them. Node and Bun both set
that bit in themselves as they start. A child inherits its parent's mode. With the bit set, an
engine dying of an access violation leaves no dump and no Application Error event.

Under Bun, the server, the keeper and `gdharness test` clear the bit in themselves as they start.
Node cannot call Windows itself. So under Node, the keeper and `gdharness test` start their engines
through the desktop helper, which sets the mode first. Either way `SEM_FAILCRITICALERRORS` and
`SEM_NOOPENFILEERRORBOX` stay set. A missing drive or file then opens no box nobody will answer.

### Dumps from headless operations

The headless operations a server runs itself start the engine as the server's child. Under Node that
child still inherits the bit. A project that wants dumps from those runs gdharness under Bun. A
regression reads each engine's mode from outside it, under both runtimes.

### Engines that die as they start

Godot 4.7.2 on Windows can die with 0xC06D007F in its constructor, in a race of its input library's
hook. gdharness starts such an engine again, up to three starts, when it printed nothing, or only its
banner and, in a window, its display driver's lines. This covers only the engines gdharness starts
itself that have this race, such as the official 4.7.2 build. A game's
exported build and an engine started some other way are unchanged.

`editor_run start` starts a kept game again only when it dies inside the wait it already makes for the
runtime. A start that dies after the call has answered is not started again, and its run note and
`editor_output` say how it ended.

An editor opened by `editor_launch` is started again only by a call that waits for it, and only when
it died inside that wait. The open itself returns at once and never starts it again. The keeper notes
the editor's exit status beside its console, and every refusal that says the editor went names that
status and what it printed.

### Writing the note

The keeper writes the note once the game is up, and the exit into it when the game ends. It is the
one process that can wait on the game. The server that started the run and any server that picks it
up both read the exit from there.

After its first write the keeper writes only where no later run's note is. A run is told by its
transcript.

Every note, and a profiled run's profile, is written to a file of its own and renamed over the old
one. Other processes read it while it is written. A note rewritten in place is empty between the
truncate and the write.

Windows refuses a rename over a file another process has open. So the write retries for up to a
second. A write that still fails is reported to the caller rather than thrown, since a throw inside
the keeper ends the keeper.

### What a picked-up run answers

A process still there is reported as running, with everything printed while nobody was reading. One
that is gone is answered with its output and the code the keeper wrote. When the keeper went first
and nothing wrote a code, the answer is `endedUnwatched`. A guessed zero would read as a run that
finished its work.

### Stopping a run

`editor_run stop` asks the keeper to end the run. It reads the exit the keeper writes and takes the
note away. The keeper listens on a named pipe, or on a socket in a directory only its user can
enter. Its address is in the note, so a server that picked the run up asks the same way.

The keeper ends the game through the process handle it holds. For a game on the hidden desktop it
uses the handle the Windows helper holds. A handle cannot reach a later process given the same pid.

### Ending by pid

Ending by pid needs proof that the pid is still the run. On Windows that proof is a PowerShell query
and `tasklist`, and on a loaded machine neither may start in time. The pid and that proof remain for
a keeper that does not answer. Whatever the keeper says, the stop waits on the process itself before
it calls the run ended.

### A game that restarts itself

A game that restarts itself with `OS.set_restart_on_exit` is still the same run. Once the game exits,
its keeper looks for an engine started again in the last two seconds of the game's life. On Windows
it looks among the processes that still name the game as their parent.

On POSIX the engine starts the successor in a session of its own, and init adopts it. So there the
keeper looks for the engine writing into the run's transcript. The successor inherited that file,
and it belongs to this run alone.

### Telling a restart from a worker

From outside, a worker the game started in its last moments looks the same. So once the game's tree
has gone, the runtime addon writes a note saying whether a restart is set. It writes it into a
directory the keeper names in the game's environment. Where it says none, nothing is looked for. A
game without the addon is judged by the listing alone.

### Following the successor

The keeper writes `endingAt` into the note while it looks. A server waits that out rather than
settling the run as ended. When the keeper finds the successor, it writes it into the note in the
game's place, with `restartedFrom`. It then follows the successor, ends it on a stop, and records
its end as the run's. A successor that ends before the keeper's listing sees it is not followed.

On Windows the exit code is read through a handle a PowerShell opened as it listed the process.
POSIX tells only a process's parent its exit code. So there the run ends with `exitNotTold`. A stop
that closes the game like a player can set off the restart itself. The stop then ends the successor
too.

### Children of a run

Otherwise one run is one process. What the game started for itself is not signalled, and the answer
says so. A stop with `andChildren` also ends every process under the run's, to any depth, that is a
game of the project. So does the stop of a game left unused, since nobody is there to ask for it.
They are listed before the run ends, because ending it makes them nobody's children on POSIX.

A game of the project is one announced as such. It is also one whose command line is the project's
engine run with `--path` on the project. Some projects keep the runtime out of their benches, so
that thirty-one workers do not each bind a port. Those workers never announce.

The engine is the executable of the run's own process, or of one between the child and it. A worker
starts with the game's own executable. An editor is refused whatever its path says.

### Why to any depth

The process the run holds is not always the game. The Windows console build is a wrapper that starts
the engine as its child. So the game announces a pid the handle does not have. A worker it opens is
then the handle's grandchild.

The run's own game is told from a worker by the same tree. It is the announced process under the
handle with no announced process between the two. Where nothing announced, it is the project's
engine under the handle with no such engine between.

The same reading serves a runtime call and a processor-time reading when nothing else has tied the
run to its game. A process under the run that is neither is left and named, since what it is cannot
be told from here.

### Who ended a run

A run that has ended also says who ended it. `endedBy` names the call when that was this server, or
is null when it was not. Without it, a bench that stopped on its
own and a bench this server stopped look the same.

Watching a log stop growing tells nothing on a run that prints only at the end.

## Whose run a note is

Reading a note also claims the right to end what it names. The runtime directory is one per user,
not one per project. So three checks guard a note.

### Whose run it is

A server picks up a note only when it can show the run is its own. The run must be in the project it
was told to serve, or in the project the editor on the bridge has open. A server that can name
neither answers that nothing of _its_ is running. It says what is there and why it has no claim on
it.

So a regression suite, whose servers start with no project and no editor, never adopts another
project's bench.

### Which run it is

Every start, spawned or played, records which run the project's servers started last. A successor
picks up only the note of that run. A stop takes its run's note away, and a played run leaves none.
So the newest note left can be one the predecessor had long moved past, such as one from a git
worktree of the project.

### Which process it is

A pid is handed out again as soon as it is free. So before anything is signalled, the process must
answer as the run the server holds. That is the run it started or picked up from the note. Its
engine, its project and its start time, no later than the run's, must all match.

The server reads the command line where the platform gives it and the executable where it does not.
When the platform will not say, the answer is no. A process the platform will not describe is never
signalled.

The flags are read as the engine reads its own, up to the `--` after which the game's begin. So a
game given `-e` is not taken for an editor. The process is held against what the server holds, not
against the note, because the note can be gone while the run goes on.

### What a stop answers

A stop that signalled nothing answers `stopped: false` and names the pid under `notSignalled`. A
caller reads `stopped`, not the warning beside it. For the same reason, a game told to end that is
still running when the stop's wait is over answers `stopped: false`, with the pid under `stillGoing`.

A game no note names may be left by a server before a reconnect, or started some other way.
`editor_run stop` ends it by its `pid` only when two things hold. It announced itself for this
project. Its whole command line is this project's engine run, started before the announcement was
written.

## Spawned runs

### Runs a caller waits on

`project_test` and `editor_run check` stay ordinary children on pipes. Their answer is the point,
and it belongs to the call that asked. Outliving the server would leave an engine nobody reads and
nobody will end.

`editor_run check` always spawns. It runs headless for a few frames, then quits. It answers with the
boot verdict and every error and warning printed.

### Game arguments

`args` hands the game its own flags, behind the `--` where the engine stops reading. The game reads
them back with `OS.get_cmdline_user_args()`. A run carrying any is spawned rather than played by the
editor.

That is the engine's limit. The editor builds the game's command line from
`editor/run/main_run_args`, and reads that setting only when it opens the project. So a value
written later does not reach a played game.

### The keeper as debugger

The editor's debugger cannot hold a spawned run, so the run's keeper is its debugger. The game starts
with `--remote-debug` pointed at the keeper, which speaks the engine's own debugger protocol
(`src/game-debugger.ts`, over `src/debugger-link.ts` for the connection, and
`src/debug-stepping.ts`, `src/debug-evaluation.ts` and `src/debug-snapshot.ts` for what it
asks). `debug_*` asks the keeper over its pipe. The keeper hosts it, not the
server, because the game dials once, as it starts. The keeper is the one process that lives as long
as the game.

Every breakpoint the server holds is handed to the game as it starts. One set while it runs reaches
it at once. This debugger can also pause a running game, which the editor's adapter cannot. The
engine takes the pause between lines of script as well as between frames. So a game spinning in a
script loop on its first frame can be broken into and asked where it is.

### Pauses land in the game's own code

A pause can land between frames, or in the runtime addon, whose `_process` runs first in every frame
as an autoload's does. Either way it is stepped on to the next line of the game's own script. Nobody
pausing a game means to read gdharness's code. Errors do not stop such a game
(`--ignore-error-breaks`) unless `editor_run start` took `stopOnError: true`. That leaves the
flag off, and the debugger sets it for the length of an `evaluate`, so an expression that fails
does not stop the game a second time.

A profiled run's profiler reads the same connection (`profile-capture.ts`). A mark (`editor_run
profile` with `mark`) is the profile's totals at that moment. It is written beside the run's note,
not held in the server. So a server that replaces this one counts `since: "mark"` from the same
place.

## Recording input and replaying it

`runtime_input record` saves each input event the game gets, sent by a tool or by a player, with the
frame it arrived on, into a new `file`, until `save_recording` or the game ends. `replay` sends the
events again on the same frames, counted from its own start, so put the game in the state the
recording began in first. To cover a game from its first frame, pass `editor_run start`
`env {"GDHARNESS_RECORD": file}`, then `{"GDHARNESS_REPLAY": file}` in a fresh run.
`GDHARNESS_SEED` beside it, or `seed` on `record`, seeds Godot's global generator, and the replay
seeds it the same.

A replay repeats the input, not the game. These can differ between the two runs:

- random numbers from a `RandomNumberGenerator` of the game's own, or after `randomize()`
- threads, the network, the clock and files under `user://`
- anything that moves by `delta` or physics, since a frame takes no set time. Starting both runs with
  `engineArgs ["--fixed-fps", "60"]` gives every frame the same delta.
- what `runtime_invoke set` and `call`, `runtime_input choose` and the scrolling of a click did,
  since none of them is input

## Saved play tests

`runtime_input sequence` runs a list of steps against the running game and says whether it
passed. The same list in a file named `*.play.json` is a play test that
`gdharness playtest` reruns:

```json
{
  "scene": "res://main.tscn",
  "seed": 7,
  "watch": [{ "nodePath": "/root/Main", "property": "jumps" }],
  "steps": [
    { "expect": { "says": "Ready" } },
    { "input": "action", "action": "ui_accept", "holdFrames": 3 },
    { "frames": 5 },
    { "expect": { "nodePath": "/root/Main", "property": "jumps", "value": 1 } },
    { "capture": "after_jump.png" }
  ]
}
```

A step is one of these:

- `input`, naming an op of `runtime_input`, with that op's arguments. `replay` with a
  `file` plays a recording, found beside the test file.
- `frames` or `seconds`, which lets the game run that long.
- `expect`, a `nodePath`, `property` and `value`, or `says`, the text a control on screen
  shows. `timeoutMs` waits for it to come true.
- `capture`, a new `.png`. A headless game draws nothing, so the step is noted and skipped.

The answer lists each step with what it did, what it saw when it failed, and which watched
values it changed. The first step that fails ends the run.

`gdharness playtest [project] [file ...]` runs the files named, or every `*.play.json` in the
project. Each gets a headless game of its own at a fixed 60 frames a second, started from
`scene` (the main scene without one) with `seed`. It exits 1 when a step fails, or the game
errors, crashes, hangs or ends before its last step. It needs the runtime addon. A game already
running is the one `runtime_input sequence` plays, so `scene` and `seed` count only for
`gdharness playtest`.

### Random playtest

`editor_run explore` plays the game with random input and keeps what breaks it:

```json
{ "op": "explore", "projectPath": "/path/to/game", "seed": 1, "runs": 5 }
```

Each game is headless, starts from the main scene (or `scene`) with a `user://` of its own, and
plays `frames` physics frames (1800). It clicks buttons on screen, presses the game's input
actions and common keys, and clicks anywhere. It reports a script or engine error, a crash, a
hang (`timeoutMs`) and a scene tree left paused through 600 frames.

The answer lists each distinct fault once, with its seed and a file under `res://playtests`
holding the steps that led there. `gdharness playtest` reruns that file. The same seed on the
same build sends the same input.

Each new fault is then rerun with inputs taken out, halves first and then smaller pieces. The time
of an input taken out stays as a wait, and the file holds the shortest list seen to end in the same
fault. `leftOut` counts the inputs gone. The reruns stop at `shrinkRuns` (20) or `shrinkMs`
(45000) per fault, and `atLimit` says that they did. A fault that the first rerun does not bring
back is answered with `repeats: false`, and its file keeps every step. `shrinkRuns: 0` skips this.

## Reading a running game

### Commands a game offers

A game or an addon offers the agent an action of its own, such as saving and restoring state, with
one call. Without the addon the node is absent while `_ready` runs and the call is skipped, as in a
release export.

```gdscript
func _ready() -> void:
    var gdh: Node = get_node_or_null(^"/root/GdharnessRuntime")
    if gdh:
        gdh.call(&"add_command", "save_state", "Saves the run", save_state)


func save_state(slot: int) -> String:
    return "saved to %d" % slot
```

`runtime_invoke commands` lists each with its description and the arguments the method declares.
`runtime_invoke command` runs one and answers its result. A command fails by calling
`push_error` or by raising a script error, and the call answers that error.

### Debugger messages

`debug_state messages` lists what a game this server started sent with
`EngineDebugger.send_message` under a prefix of its own.

### Reading the console

`editor_output` answers with entries rather than lines. Each `ERROR:`, `SCRIPT ERROR:` and `WARNING:`
headline comes with its `at:` line and backtrace. The answer adds the counts and a `clean` verdict.
It filters by severity, by text, and to what has arrived since the last call. A screenshot cannot do
this job, because a non-empty PNG says nothing about whether the game came up clean.

The engine's own stdin debugger is never enabled. It breaks into a prompt on the first script error
and never returns without a terminal.

### The accessibility tree

`runtime_inspect accessibility` is the one call that starts a process from inside the game. The
engine builds the tree a screen reader reads only when something asks for it. It gives a script no
way to read the tree back. Nothing on gdharness's desktop asks. A UI Automation client on the user's
desktop cannot reach a window on that desktop either.

So the runtime starts the system's own PowerShell as its child, which lands on whatever desktop the
game is on. The client's first question makes the engine build the tree. The game waits for it a
frame at a time, since the client's questions are answered on the game's main thread. A blocking
wait would hold both.

### When the engine builds the tree

The engine builds the tree only with `--accessibility always`, which `engineArgs` takes, or with the
project's setting at Always Active. The game cannot see the flag, because the engine consumes it. So
the refusal judges by a window with nothing in it. UI Automation is Windows' own. On Linux and macOS
the call says so.
