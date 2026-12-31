# What connects to what

The protocols and ports between the server, the editor and the running game, and the servers' log.
[How it works](architecture.md) lists the other pages.

## What talks to what

```text
            stdio
  agent  <--------->  gdharness server
                            |
                            +- 6505  -->  gdharness_editor   websocket, in
                            +- 6005  -->  language server    tcp, out, per editor
                            +- 6006  -->  debug adapter      tcp, out, per editor
                            +- auto  -->  gdharness_runtime  tcp, port in a file
                            `- spawn -->  godot --headless   one engine per call
```

`gdharness_editor`, the language server and the debug adapter all live inside the Godot editor you
have open. `gdharness_runtime` lives inside the running game. The spawned engine opens nothing and
exits when the call is answered.

The agent's side is MCP over stdio. The client's first message decides the revision. One opening with
`server/discover` is served 2026-07-28, with an envelope on every request. One opening with
`initialize`, as Cursor and Codex do, is served the 2025 revision it asks for. The tools, resources
and prompts are the same in both.

## What leaves the machine

The connections above stay on this machine. These reach outside it.

- The server asks the npm registry for a newer release, as it starts and every ten minutes while in
  use. [Updating](install.md#updating) says how to stop it.
- `editor_classes page` reads the official manual from `docs.godotengine.org` over https, when
  asked. A redirect is refused. What it read is kept for a week in gdharness's cache folder, and
  longer while the site cannot be reached.
- `project_import search_assets` and `fetch_asset` ask Poly Haven and ambientCG and download from
  the addresses they give, when asked. Every address and every redirect has to be https.
- `project_export deploy` and `device_log` talk to an Android device through `adb`, over USB or
  the network, whichever the device is connected by.
- `script_diagnostics` on a `.cs` script runs `dotnet build`, which restores packages from the
  feeds the project names.

### What the server offers beside the tools

- The `godot://` resources, with their paths completed from the project.
- Guides under `godot://guide/`: the skill, the tool reference and common Godot pitfalls.
- What the editor and the game answer now: `godot://editor/status`, `godot://editor/output` and
  `godot://game/tree`.
- Seven prompts, written as the tool calls they make: run and check, diagnose, run tests, start a
  scene, triage an error, review a scene and check motion.
- A few lines of instructions a client puts in front of its agent.

Each tool tells a client whether it reads, adds or can destroy, worked out from its ops. A client
decides from that whether to ask before a call.

Results carry no `structuredContent`. When a result has that field, Claude Code hands the model that
field alone. Every answer here that leads with prose or carries a notice would lose them.

### Progress on long calls

A call whose request carries a progress token gets a progress notification at least every twenty
seconds until it answers. That holds for every tool. Claude Code ends a call that has said nothing
for thirty minutes. A test run and a folder of diagnostics say how far they have got. Any other call
says it is still going and how long it has taken.

## The servers' own log

A client can end a server mid-call and start another without saying why. So every server appends
JSON lines to `servers.log` in the runtime directory, one file for all of the user's servers.
`editor_status` names the file under `server.lifecycleLog`. Each line carries the time, the server's
pid, its parent's pid and its version. The events are these.

- `started`: the command line, working directory, project, and the `.mcp.json` beside it, if any.
- `replaced`: a server started while a live server of its project held the announcement. It names
  that `predecessor`.
- `parent`: the parent's command line, which names the client. It is read five seconds in, so a
  server that lives a moment (a test suite starts hundreds) costs no process listing.
- `client`: the name and version the client gave, written again whenever they change.
- `stoodDown`: a newer server of the project took the editor bridge. It names the `successor` and
  the calls in flight. The server goes on serving its client.
- `ended`: the `cause`, and the calls in flight with how long each had run.

### Why a server ended

| `cause`                                   | Meaning                           |
| ----------------------------------------- | --------------------------------- |
| `stdin:end`                               | The client closed its end         |
| A signal's name                           | That signal ended it              |
| `uncaughtException`, `unhandledRejection` | A throw, with the stack           |
| `exit:` and the code                      | The process exited with that code |

A server killed without warning writes no `ended` line. On Windows every kill is that, since
`TerminateProcess` runs no handler. So a `started` line with no `ended` line after it means
something killed that server. Past a megabyte the file moves aside to `servers.log.1`. That replaces
any older `servers.log.1`.

## Connections

| Connection          | Transport                                     | Port               | Override                                      | Needs                                          |
| ------------------- | --------------------------------------------- | ------------------ | --------------------------------------------- | ---------------------------------------------- |
| Editor bridge       | WebSocket, editor connects to the server      | 6505, or any free  | `GDHARNESS_BRIDGE_PORT`                       | Editor open, addon enabled                     |
| Language server     | TCP, server connects to the editor            | 6005, or any free  | `GDHARNESS_LSP_PORT`, Godot's `--lsp-port`    | Editor open                                    |
| Debug adapter       | TCP, server connects to the editor            | 6006, or any free  | `GDHARNESS_DAP_PORT`, Godot's `--dap-port`    | Editor open                                    |
| Editor debugger     | TCP, the game connects to the editor          | assigned by the OS | none: Godot has no option for it              | A game the editor is playing                   |
| Keeper debugger     | TCP loopback, the game connects to its keeper | assigned by the OS | none                                          | A game this server started                     |
| Runtime             | TCP loopback, server connects to the game     | assigned by the OS | `GDHARNESS_RUNTIME_DIR` for the announce file | Game running, autoload registered, debug build |
| Headless operations | Process, one per call                         | none               | `GODOT_PATH` for the binary                   | Nothing                                        |

The runtime and the editor bridge require a key on local connections, and keep it in a file. The
game's key is in its announce file, and the server or a script of your own sends it to the game.
The bridge's key, which a script of your own may also send, is in
`.godot/gdharness-bridge.json` inside the project. A server with no project keeps it in
`.cache/gdharness/editor-bridge-<port>.json` in your home folder, and the editor addon reads it
there. The addon does not send the bridge's key: it sends an HMAC proof of it for the port it dials,
and runs no call until the server has proved the same key. The bridge also takes no connection with
an `Origin` header. Outside Windows only your user can read these files, and on Windows their folders
decide.

One connection gets in without the key: an editor whose addon is from another release, so that
`editor_launch` can restart or close it. It is asked nothing else, nothing it writes is passed on as
text, and an editor with the key takes its place.

### Godot's three editor ports are per machine

Godot keeps the language server, debug adapter and debugger ports in its editor settings. Those are
one file for every editor on the machine. So two editors open at once want the same three numbers.
The second binds none of them. Every script and debug tool in its session is then answered by the
first editor, about a different project.

### Ports for an editor gdharness opens

`editor_launch` opens an editor with the two options Godot takes, `--lsp-port` and `--dap-port`.
It keeps 6005 and 6006 when they are free and takes any free port when they are not. It passes the
same two in the environment, which tells the addon a server opened it. `editor_status` reports where
the connected editor says it serves. The server follows that rather than the default.

Godot takes no option for the debugger. So the addon asks the operating system for a port before
every play. `editor_run` answers with the port it got.

### Which project a language server serves

The language server says which project it serves, so a port's holder is checked rather than assumed.
Godot answers an `initialize` whose root is not its own project by telling the client to change to
its project, ahead of the answer. The script tools then refuse and name both projects.

### No port is written into the settings

The editor settings are shared, so gdharness writes no port into them. The engine consumes the two
options and hands neither back. So an editor that restarts itself comes up without them. A port
written into the settings would become the number every editor of that version reads. The next
editor opened by hand would collide with the one it was moved away from.

So `editor_launch restart` starts such an editor again with the same arguments. An editor opened by
hand uses the ports its own settings name and comes back on them by itself. That one still gets
Godot's own restart.

### The one setting the addon writes

Godot's debug adapter clears every breakpoint in the script editor when a session sends
`initialize`. That covers open and closed scripts alike, unless
`network/debug_adapter/sync_breakpoints` is on. It is off by default. A server opens a session for
its first breakpoint or stack read. So without the setting, its first debug call takes the user's
breakpoints away.

The addon turns the setting on as it loads. The adapter picks it up without a restart. The addon
reports it in its greeting. `editor_status` and `debug_breakpoint` say `breakpointsAtRisk` about an
editor whose addon did not turn it on.

With it on, an opening session is told the editor's breakpoints instead. `debug_breakpoint` sends a
file's whole list as the union of what it holds and what the editor has. So setting a line never
clears the ones set by hand.

### Two projects at once

Two projects, two harness sessions, two servers and two editors therefore work at once. A server
`setup` wrote answers about its own project's game, not whichever game it finds announced. So
`runtime_*` needs no `projectPath` on a machine running two. One server still serves one editor,
because the bridge carries a single connection. A start naming another project than the editor's
runs a game of its own in this server and never asks the editor to play, stop, scan or wait.

One server holds every run it started, in start order. A run's place is its project folder and the
folder its `user://` is moved to, which is the project's own when `savesIn` names none. A start
ends the run of its own place and goes beside the runs of other places, each with its own engine
slot and its own run note. A call about a run names it with `pid`. With one run going the call
needs none, and with several going it is refused with each run's pid, project and scene.

### Two servers on one project

A server answers for the games it started, the game the editor plays through it, and the games of a
server that has died whose project folder is the same, so a client that restarts its server keeps
its game. It never stops, restarts, waits on or reads the game of another live server. A call that names
such a game, or would need it, is refused with the project folder whose server holds it. A start
that would replace the note of a game another live server runs in the same place is refused too. A
worktree's editor is opened from the served project's server, which announces itself in the worktree,
holds one editor at a time, and forgets its worktrees when it is replaced.

Their games still announce the same project, so a game the editor plays says which editor. The
editor addon puts its process id into its own environment as it loads. Every game it plays inherits
that. The runtime announces it as `editor_pid`.

A game some other server started announces none. So a start waiting for its game's runtime passes
over a stranger's announcement, however fresh. `editor_status` lists `editorPid` under each runtime
so a caller can tell them apart too.

### The bridge port

The editor bridge has no fixed number. A server set up by `setup` knows which project it serves. It
takes 6505 when that is free and any free port when it is not. It writes where it landed to
`.godot/gdharness-bridge.json` inside that project. The editor addon reads that file every few
seconds, so it follows whichever server announced last.

A server that sees a newer live server named in the project's announcement stands down within ten
seconds. It gives the bridge up and stops announcing, but it keeps running and serves its own client.
Calls in flight finish with their real answers, and calls that need no editor work as before. A call
that needs the connected editor gets the usual no-editor refusal, which names the holder's pid.
Reconnecting the server takes the bridge back. Games this server spawned are served as on any server.
When the announcement names a process that has gone or is withdrawn, the stood-down server takes the
bridge and announces itself again at its next check. Only the end of its client's stdin ends it.

An announcement naming a process that has gone is ignored. A server with no project to announce in
holds out for its configured port instead. That is any server whose config was written by hand. It
asks for the port every two seconds. `editor_status` says it is waiting and why.

### Reconnects and start order

Two projects open at once each get a bridge. After a harness reconnect, the replaced server keeps
running and still answers its own client. The replacement takes the port from it when it lets go,
and the editor moves to the replacement by itself.

The editor keeps asking from its end too, so the order the two start in does not matter. A socket
pointed at a port nothing listens on waits thirty seconds in its connect before it gives up. That
outlasts a harness reconnect. So an editor opened ahead of its server reaches the bridge once the
server is there.

### The editor's console log

An editor gdharness opens writes its console to `.godot/gdharness-editor.log`. What an editor prints
goes to a console no plugin can reach. An editor in self-contained mode writes no log of its own
either. Without this file, hundreds of parse errors at startup go unseen by every tool.

`editor_launch` asks the engine for the log file as it starts. `editor_output op: "editor"` reads it.
The engine replaces that file when it opens it. So one file holds one editor session from its first
line.

### Which editor a log belongs to

Beside it, `.godot/gdharness-editor.json` records which editor the log belongs to. A log from
yesterday's editor is still on disk today. Once no editor is connected, the log is read as the named
editor's, with whether it still runs. So an editor that closed or crashed can still be asked what it
printed last. An editor somebody opened by hand has no log and is refused saying so.

## Which tools use which

| Tools                                                                                                                                                                     | Route                                                                                                                                  | Needs running                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `editor_rescan`, `editor_capture`, `editor_launch` but `open` and `rebind`, `project_settings` with `scope: "editor"`                                                     | Editor bridge                                                                                                                          | The editor, addon enabled                       |
| `scene_tree`, `scene_animation read` and `read_states`, `resource_edit read`                                                                                              | Editor bridge when an editor serves the project, otherwise headless operations                                                         | Nothing                                         |
| `scene_create`, `scene_node`, `scene_signal`, `scene_animation` but its reads, `resource_edit`'s other resource ops                                                       | Editor bridge when an editor serves the project, otherwise the editor addon's own tool in headless operations                          | Nothing                                         |
| `script_diagnostics`                                                                                                                                                      | Language server when this project's editor is open, otherwise headless operations, which report errors without columns and no warnings | Nothing                                         |
| `script_info` except `structure`, `script_edit rename` of a member                                                                                                        | Language server                                                                                                                        | The editor                                      |
| `debug_*`, and the console `editor_output` returns                                                                                                                        | Debug adapter for a game the editor plays, the keeper for one the server started                                                       | A game started with `editor_run`                |
| `runtime_*`                                                                                                                                                               | Runtime                                                                                                                                | A game with the runtime autoload                |
| `project_*`, `editor_classes`, `script_info structure`, `script_edit` otherwise, `resource_edit move`, `copy`, `delete`, `replace`, `write_text`, `history` and `restore` | Headless operations                                                                                                                    | Nothing                                         |
| `editor_run`                                                                                                                                                              | A game the server starts, or the editor bridge when a connected editor plays it (`silent: false`, or a `--headless` project)           | Nothing, though the editor changes what it does |
| `editor_classes page`                                                                                                                                                     | `docs.godotengine.org` or the kept copy, and no engine                                                                                 | A network the first time                        |
| `editor_status`                                                                                                                                                           | All of them, to report what answers                                                                                                    | Nothing                                         |

A `.cs` script takes none of those script routes. The server reads and changes it itself,
`script_diagnostics` builds the project with `dotnet build`, and the other `script_info` ops and
`script_edit rename` ask Microsoft's C# language server over stdio. The server starts that one on
the first such call and stops it as it exits.

## Finding a running game

The runtime addon binds loopback on a port the OS assigns. It writes a file named by its process id
with the port and the project path. The server reads that directory, which is
`$GDHARNESS_RUNTIME_DIR`, else `$XDG_RUNTIME_DIR/gdharness`, else the temporary directory.

Two games can run at once. `projectPath` picks between them, and `editor_status` lists what it can
reach.

### Sweeping stale announcements

A file whose process is gone is swept on the way past. So is a file whose pid is held by a process
that began after the file was written. A game boots before it announces, so its start precedes its
file. A process that started later took the pid after the game had gone.

The start time is asked of the operating system once per file, after the file is a minute old. It is
asked again once a minute after a confirmation. `editor_run stop` removes the file of the game it
ended, once the process has gone. So the common case never reaches that judgement.

### Writing the announcement

A file that will not parse, under a pid a live process holds, is left for the next look. The addon
writes the file whole under a `.tmp` name and moves it into place. Every server on the machine
shares the directory. A sweep could otherwise take a file between the game's open and its write.

### Script runs stay quiet

A `godot -s` run, and a scene the project lists as quiet, neither serve nor announce.
[Script runs](install.md#script-runs) and
[Scenes that are not the game](install.md#scenes-that-are-not-the-game) have the settings. Without
this, a test tier of sixteen engines would announce itself under the project's path, and a client
would get whichever answered first. The variable that has a profiled run serve is taken out of the
environment as it is read, so the workers a profiled bench starts stay quiet.
