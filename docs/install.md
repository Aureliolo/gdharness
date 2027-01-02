# Install

## Requirements

| What         | Version                                                    |
| ------------ | ---------------------------------------------------------- |
| Godot        | 4.7.0 or newer                                             |
| Node, or Bun | Node 22 or newer for `npx`, or Bun 1.4 or newer for `bunx` |

You need one of the two runtimes. `npx` ships with Node and `bunx` with Bun. The server runs under
either.

`setup` looks for Godot on your PATH and in the usual install folders. On Windows and Linux that
includes Downloads and the Desktop, also a folder you unpacked there.
If it finds none, set `GODOT_PATH` to the program's full path and run `setup` again. In PowerShell
that is `$env:GODOT_PATH = "C:\path\to\godot.exe"`, on macOS or Linux
`export GODOT_PATH=/path/to/godot`. `setup` writes the path into the config it generates. Without it,
`upgrade` and the other commands use the engine the project's own config names. In a git worktree
with no config of its own, they use the one the main checkout's config names.

## Hand it to your agent

```text hand this to an agent
Install gdharness in this Godot project by following
https://aureliolo.github.io/gdharness/agent.md. Set it up for the agent you are.
Then tell me what is left for me to do.
```

The agent reads [agent.md](agent.md) and runs the one command below. It answers the questions the
command asks from what it finds in the project, then comes back with what it chose and why.

## Or one command yourself

```bash from the project directory
npx -y gdharness@{{version}} setup
```

It finds the harnesses you have and asks before writing their config.

### Name your harness

{{picker}}

### What the command does

That installs the addons, enables the editor plugins and registers the runtime autoload. It also
rebuilds the class list, writes the gdharness skill and registers the server with your harnesses.

`npx` installs no `gdharness` command. Where this page says `gdharness` on its own, it stands for
`npx -y gdharness@{{version}}`, or `bunx --bun gdharness@{{version}}`.

Then restart your agent in the project folder, and approve gdharness if it asks. Open the project in
Godot. Ask your agent: "Run the game and tell me what is on the screen." On Windows the game runs
out of sight, so ask for a visible run to watch it.

## It asks

Run at a terminal with no harness named, it asks about each one it finds. It writes nothing you
did not answer for:

```text
Cursor is installed. Set it up for this project? [Y/n]
VS Code is set up here. Add gdharness to it? [Y/n]
Windsurf is on this machine and has no project-level config.
Write ~/.codeium/windsurf/mcp_config.json? That affects every project. [y/N]
```

Name harnesses by flag and it asks nothing. That is how a script or an agent runs it. With no
terminal and no flags, it writes the harnesses this project already uses and names the rest.

```bash
# exactly these two, no questions
npx -y gdharness@{{version}} setup --cursor --vscode

# yes, write the machine-wide one
npx -y gdharness@{{version}} setup --windsurf

# no questions, and nothing outside the project
npx -y gdharness@{{version}} setup --yes

# the addons only, no configuration at all
npx -y gdharness@{{version}} setup --no-connect
```

## What it writes, and where

To see it first, `--dry-run` prints what `setup` would install and add to each config, and writes
nothing:

```bash
npx -y gdharness@{{version}} setup --dry-run --qwen
```

No harness config outside the project is written without a flag or a typed yes. {{home-count}} of the
{{harness-count}} have no project-level config at all. For those, a yes writes the machine-wide
file, because they read no other.

Codex reads `.codex/config.toml` once you trust the project. `setup --codex` also removes
gdharness's own old entry from `~/.codex/config.toml`.

A call can run for ten minutes, longer than some harnesses wait. For Codex CLI, Mistral Vibe,
Goose, Hermes, Amazon Q Developer CLI and nanobot, a new entry sets the harness's tool timeout to
ten minutes. `setup` keeps a value you set.

```text
Claude Code, Copilot CLI, Qoder, Command Code: written /home/you/game/.mcp.json
skill: written /home/you/game/.agents/skills/gdharness
skill: written /home/you/game/.claude/skills/gdharness
```

{{mcp-json-count}} harnesses read the same `.mcp.json`. `setup` writes it once and names all of
them on one line. The skill goes to `.agents/skills/`, which {{shared-skill-count}} of them read.
Each of the {{own-skill-count}} that do not gets a copy in its own directory. `--no-skill` leaves it
out.

[What an install writes](what-install-writes.md) has every harness, its file and what `setup` decides.

## Claude Desktop, as one file

Each release carries `gdharness-{{version}}.mcpb`. Open it in Claude Desktop, which asks for the
folder holding `project.godot` and for the Godot program. It serves that one project. The addons
still go into the project with `setup --no-connect`. Use the bundle or `setup --claude-desktop`,
not both.

## Claude Code, as a plugin

This repository is a Claude Code marketplace:

```bash
claude plugin marketplace add Aureliolo/gdharness
claude plugin install gdharness@gdharness --scope project
```

The plugin starts the server for the folder Claude Code is open in, and compiles each `.gd` file
Claude edits, so an error comes back right after the edit. It runs `npx`, finds Godot as the server
does, and needs the addons from `setup --no-connect`. Use the plugin or `setup --claude-code`, not
both.

## The config entry

Every harness gets the same entry. This is one to write by hand. `setup` writes the full path of
the runner where it can, and a Bun install runs `bun x --bun`, as
[the runner in the entry](what-install-writes.md#the-runner-in-the-entry) explains:

```json the server, as most harnesses spell it
{
  "mcpServers": {
    "gdharness": {
      "command": "npx",
      "args": ["-y", "gdharness@{{version}}"],
      "env": {
        "GODOT_PATH": "/path/to/godot",
        "GDHARNESS_PROJECT": "/path/to/project"
      }
    }
  }
}
```

The version is pinned rather than `latest`, because the server and the addons it installed have to
match. With `latest` they drift apart. The `editor_status` tool reports that as `addonIsStale`.

`GDHARNESS_PROJECT` is which project this server was set up for. The server writes the editor
bridge's port into that project, so the editor finds the server on any port. That lets two projects
be open at once, as [what connects to what](connections.md#connections) explains. Without it, as
in a config written by hand, the server waits for its configured port, 6505 unless
`GDHARNESS_BRIDGE_PORT` names another.

No tool call takes its project from the environment. A call that needs one names it in
`projectPath`. A `godot://` resource read has no arguments, so it reads `GDHARNESS_PROJECT`, then the
connected editor's project, then the last `projectPath` a call named.

### Listing fewer tools

The server lists all 32 tools. A client that caps the number of tools, or a model with a small
context, can be given fewer through `GDHARNESS_TOOLS` in the server's `env`:

- `lean` lists two tools. `tool_help` lists and describes every tool, and `tool_call` runs one by
  name. The whole list is then about 400 tokens instead of about 18,000. A harness that approves
  calls by tool name sees only `tool_call`.
- Family names with commas between, such as `scene,editor`, list those families. The families are
  `project`, `scene`, `script-and-resource`, `editor`, `runtime` and `debug`.

A call to a tool that is not listed is refused with the setting that lists it. A server started by
hand also takes `gdharness --tools lean`. In a config, use the variable, because `upgrade` rewrites
`args`.

### Read-only mode and protected folders

Two settings in the server's `env` hold back what it writes:

- `GDHARNESS_READ_ONLY=1` refuses every op that changes something, by the effect each op is tagged
  with in the tool reference. Ops that only read work. Running the game or calling a method in it
  counts as a change: `editor_run start` and `check`, `runtime_invoke` `set` and `call`,
  `runtime_input`, `debug_control`, `debug_state evaluate`, `project_test` and `editor_launch`
  are all refused. Reading a game that someone else runs works, and so do captures, which write only
  outside the project. A path there reads properties but calls no method of the game's own, and the
  editor dock's **Pause agent** holds back the same. A read may still refresh Godot's own cache under
  `.godot/`, and may start Godot headless, which runs the project's autoloads. Checking a C# script
  builds the project with `dotnet`, which runs the project's own build steps. So read-only mode does
  not make an untrusted project safe.
- `GDHARNESS_PROTECT="addons,assets/source"` names folders of the project that the server does not
  write to. A scene or resource write, a move, a rename, a reference repair or an export that would
  touch a file in one is refused before anything is written. An import pass writes beside every file
  it imports, so none runs while a file in a protected folder is behind or a script there has no uid:
  that refuses a reimport, an export, a test run and an editor launch or rescan until the folder is
  imported.

This guards against an agent's slip and is no sandbox, since code run in Godot, a running game or an
open editor can write whatever you can. A server started by hand also takes `--read-only` and
`--protect LIST`. In a config, use the variables, because `upgrade` rewrites `args`.

An existing config keeps everything already in it, including other servers. One that does not
parse is refused rather than replaced.

## Committing what it installed

The four addons land in `addons/`. Commit them like any other Godot addon, so everybody on the team
runs the same version.

Two of them, `gdharness_editor` and `auto_reload`, are also named in `project.godot`'s
`editor_plugins/enabled`, which almost every project commits.

A clone with the plugin entries and no addons still opens.
The editor prints `Addon ... failed to load. No directory found` once per missing addon and leaves
`project.godot` alone.

Commit the `.uid` file beside each script too. Without it, each clone's editor generates its own
uid.

The harness configs, such as `.mcp.json` or `.codex/config.toml`, hold this machine's paths, so keep
them out of git, but commit the skill in `.agents/skills` and its copies, which holds none.

### If your project ignores the addons

Package-manager add-ons like [godam](https://github.com/nilsiker/godam) and
[GLAM](https://github.com/henriquelalves/glam) expect `addons/` to be in `.gitignore`. Then keep the
version somewhere committed and install from it instead. Each addon records its own at
`addons/<name>/.gdharness-version`, which is what `gdharness doctor` reads.

### The loader in a clone

A clone or CI runner without `addons/` boots cleanly. The runtime entry names
`res://gdharness/loader.gd`, which does nothing until the addon is there. Commit the loader with
`project.godot`, as [the runtime autoload](#the-runtime-autoload) explains.

To check, `gdharness doctor` asks git which of the files your autoloads name are in the index,
since those are what a clone gets. A file nobody added is a problem that fails `setup` and `doctor`,
except the loader `setup` wrote, which `setup` only asks you to commit.
A file your `.gitignore` matches is named on a line of its own and is not a problem. Ignoring it
says your own install step puts it there before `setup` runs. Outside a repository, or with no git
on the machine, it says nothing rather than guessing.

## Check it works

| Call                                      | Expected                                                   |
| ----------------------------------------- | ---------------------------------------------------------- |
| `editor_status`, nothing open             | Reports no editor. Does not fail.                          |
| `editor_status`, editor open              | `connected` true, `addonVersion` equal to `serverVersion`. |
| `project_info`                            | The project name and main scene.                           |
| `editor_run` start, `editor_output`, stop | The game starts, its console comes back, it stops.         |

`gdharness doctor` checks the install, names each problem, and exits 1 if there is one.

## Silent windowed runs

A windowed game this server starts makes no sound. It is started with `--audio-driver Dummy`, as is
an editor `editor_launch` opens. On Windows it also goes on a desktop of its own, out of sight.
Headless runs and test runs are silent already. `silent: false` on `editor_run` start or on
`editor_launch` asks for sound.

The editor takes no engine flags for a game it plays. So the server starts a silent windowed run
itself and holds it in its own debugger. The `debug_*` tools answer for that run as for one the
editor plays. With `silent: false` the editor plays it, with sound.

## The pointer on the game's desktop

On the game's own desktop, Windows refuses to say where the pointer is. It answers only for the
desktop in use.

Injected pointer input still reaches the controls under it, their hover and tooltips, and the
game's input handlers. `get_mouse_position()` on the root window reads a meaningless position, as do
the positions derived from it. The engine asks Windows and does not check the refusal. For a game
on that desktop, the pointer answers from `runtime_input` say so under `pointer_note`.

## The window station

The game's desktop is in the logon session's non-interactive window station. There a game's
`ClipCursor` and `SetCursorPos` cannot move the pointer in use. The station has no compositor, so
`DwmIsCompositionEnabled` answers false.

A layered window (`WS_EX_LAYERED`, as a click-through overlay makes) takes
`SetLayeredWindowAttributes` once. After the window has been hidden and shown again, the call fails
with `ERROR_GEN_FAILURE` (31). A game that makes its window layered can tell it is on that desktop
by that answer, or by `GDHARNESS_DESKTOP`. Then it can leave the window plain. `GDHARNESS_DESKTOP`
names the desktop to every process started on it.

## Settings

Every setting is an environment variable. Put it in the server's `env` in your harness's config, or
in the environment a command runs in. Waits are whole milliseconds above 0.

| Variable                              | Default                                                  | What it does                                                           |
| ------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------- |
| `GDHARNESS_PROJECT`                   | set by setup                                             | The project this server serves.                                        |
| `GDHARNESS_TOOLS`                     | every tool                                               | `lean` or family names, to [list fewer tools](#listing-fewer-tools).   |
| `GDHARNESS_READ_ONLY`                 | off                                                      | `1` [refuses every change](#read-only-mode-and-protected-folders).     |
| `GDHARNESS_PROTECT`                   | none                                                     | Project folders the server does not write to, comma separated.         |
| `GDHARNESS_SUITE_FILES_ONLY`          | off                                                      | `1` makes `project_test` take [suite files only](#named-suites-only).  |
| `GDHARNESS_DEBUG`                     | off                                                      | `1` writes [debug lines](#debug-output) to stderr.                     |
| `GDHARNESS_NO_UPDATE_CHECK`           | off                                                      | `1` stops the check for a newer release.                               |
| `GDHARNESS_REGISTRY`                  | npm's registry                                           | Where that check asks, https only.                                     |
| `GDHARNESS_BRIDGE_PORT`               | 6505, or any free one                                    | The port the editor connects to.                                       |
| `GDHARNESS_BRIDGE_HOST`               | `127.0.0.1`                                              | The address the server listens on for the editor.                      |
| `GDHARNESS_LSP_PORT`                  | 6005                                                     | The editor's language server port.                                     |
| `GDHARNESS_DAP_PORT`                  | 6006                                                     | The editor's debug adapter port.                                       |
| `GDHARNESS_CSHARP_LSP`                | `PATH`, then `~/.dotnet/tools`                           | The [C# language server](#c-lookups-and-renames).                      |
| `GDHARNESS_RUNTIME_DIR`               | `$XDG_RUNTIME_DIR/gdharness`, else in the temp directory | Where a running game announces itself.                                 |
| `GDHARNESS_EDITOR_RESTART_TIMEOUT_MS` | 90000                                                    | Each half of an editor restart.                                        |
| `GDHARNESS_LSP_INITIALIZE_TIMEOUT_MS` | 180000                                                   | A language server's first answer.                                      |
| `GDHARNESS_ANSWER_WAIT_MS`            | 30000                                                    | The editor's answer to one request.                                    |
| `GDHARNESS_HEARTBEAT_MS`              | 20000                                                    | How long a call goes without a progress notification.                  |
| `GDHARNESS_SCAN_WAIT_MS`              | 30000                                                    | A start waiting for the editor to finish scanning.                     |
| `GDHARNESS_STOP_WAIT_MS`              | 10000                                                    | A stop waiting for what it ended to be gone.                           |
| `GDHARNESS_CLOSE_WAIT_MS`             | 10000                                                    | A game closing as a player closes it.                                  |
| `GDHARNESS_GREETING_WAIT_MS`          | 10000                                                    | A newly connected editor saying who it is.                             |
| `GDHARNESS_RUNTIME_TIMEOUT_MS`        | 10000                                                    | A running game's answer to a call with no `timeoutMs`.                 |
| `GDHARNESS_ACTIVITY_MS`               | 30000                                                    | How often the editor is told a long call still uses it.                |
| `GDHARNESS_IDLE_PACK_MS`              | 300000                                                   | How long an ended run's log goes unread before it is compressed.       |
| `GDHARNESS_CALL_SLOT_WAIT_MS`         | 180000                                                   | A call's wait for [an engine slot](engine-slots.md).                   |
| `GDHARNESS_HELPER_ANSWER_MS`          | 30000                                                    | The Windows desktop helper's answer.                                   |
| `GDHARNESS_ORPHANED_AFTER_MS`         | 600000                                                   | How long a run outlives the server that started it.                    |
| `GDHARNESS_LOG_LIMIT_BYTES`           | 134217728                                                | The most a run may print before it is ended. It can only be lowered.   |
| `GDHARNESS_SLOT_WAITS`                | unset                                                    | A file to [record slot waits](engine-slots.md#recording-the-waits) in. |
| `GDHARNESS_SLOT_HOLDS`                | unset                                                    | A file to record slot holds in.                                        |

For a game, in `editor_run`'s `env`: `GDHARNESS_RECORD` and `GDHARNESS_REPLAY` name a file to
record input to or replay it from, and `GDHARNESS_SEED` seeds the global random generator. All are
unset by default.

gdharness sets these for the processes it starts, so leave them alone: `GDHARNESS_DESKTOP` (which
[a game may read](#the-window-station)), `GDHARNESS_EDITOR_PID`, `GDHARNESS_EXIT_NOTES`,
`GDHARNESS_GUT_CASES`, `GDHARNESS_OPENED_BY_A_SERVER`, `GDHARNESS_PLAYTEST`,
`GDHARNESS_PROFILE_FROM_START`, `GDHARNESS_RUN_PROJECT` and `GDHARNESS_USER_DIR`.

## Waits you can set

`editor_launch restart` waits ninety seconds for the old editor to close and ninety more for the new
one to connect. A project whose import takes longer sets `GDHARNESS_EDITOR_RESTART_TIMEOUT_MS` in
the server's environment.

The editor's language server reads every script in the project before it answers the first request
after the editor starts. The server waits three minutes for that. A project whose language server
reads for longer sets `GDHARNESS_LSP_INITIALIZE_TIMEOUT_MS`. The same wait covers the C# language
server loading a project.

## C# lookups and renames

`script_info`'s symbols, completion, hover, definition and references, and `script_edit rename`, ask
Microsoft's C# language server about a `.cs` file. It is a .NET tool and needs the .NET 10 runtime
or newer. gdharness does not install it:

```bash
dotnet tool install --global roslyn-language-server --prerelease
```

The server is found on `PATH` or in `~/.dotnet/tools`, and `GDHARNESS_CSHARP_LSP` names one
installed elsewhere. It needs the project's `.csproj` and no editor.

### Shorter waits

Five shorter waits can be set the same way, in milliseconds:

- `GDHARNESS_ANSWER_WAIT_MS` (30 seconds): how long a call waits for the editor to answer one
  request.
- `GDHARNESS_HEARTBEAT_MS` (20 seconds): how long a call whose client asks for progress goes
  without a notification saying it is still going.
- `GDHARNESS_SCAN_WAIT_MS` (30 seconds): how long a start waits for the editor to finish scanning.
  After it, the start goes ahead and says so. A call the editor turns away while busy waits this
  long after the editor last moved on, and at most ten times as long. A client that asks for
  progress hears what the editor is doing.
- `GDHARNESS_STOP_WAIT_MS` (10 seconds): how long a stop waits for what it ended to be gone. After
  it, the stop answers that it is still running.
- `GDHARNESS_GREETING_WAIT_MS` (10 seconds): how long a restart waits for a newly connected editor
  to say who it is.

## Named suites only

`GDHARNESS_SUITE_FILES_ONLY=1` makes `project_test` refuse a directory, its default included. The
refusal names the suite files under it. Your agent then runs only the files it names. Use it when
whole runs happen somewhere else, such as a gate or CI.

## Debug output

`GDHARNESS_DEBUG=1` writes the server's debug lines to stderr, where your harness's MCP log keeps
them. It also runs headless engines with `--debug-godot`.

## Updating

While it is in use, the server asks the npm registry for a newer release every ten minutes in the
background. It also asks once when it starts. When there is one, it tells your agent. Each check is
one request to one host and carries nothing about you or the project.

`GDHARNESS_NO_UPDATE_CHECK=1` in the server's environment stops the check.
`GDHARNESS_REGISTRY=https://your.mirror` asks somewhere else instead, https only.

```bash
npx -y gdharness@<new> upgrade
```

`upgrade` asks nothing. It reinstalls the addons at the new version and re-pins every config that
already names gdharness. It touches no config that does not.

## After the upgrade

The old version keeps answering until you do two more things, in this order:

1. Reconnect the MCP server so the harness re-spawns it. In Claude Code, run `/mcp` and reconnect,
   with no need to restart the harness.
2. When the `upgrade` output asks for it, restart an open editor with `editor_launch restart`.
   It takes about seven seconds.

An editor gdharness opened comes back visible, on Windows without taking the focus. Given
`hidden: true`, the restart brings it back out of sight. A headless editor you started
by hand cannot be restarted this way. Start it again by hand.

The `editor_status` tool confirms with `addonIsStale` false. `addonVersion` stays at the older
number when the upgrade left the editor code unchanged. Staleness is decided by the code the editor
loaded, not by the version number on it.

## Worktrees

An upgrade of the main checkout does not reach the untracked `addons/` of a git worktree. `upgrade`
names each worktree whose addons are on another version, with the command to run there. It does not
upgrade them itself.

## The rest of the CLI

| Command              | What it does                                                                              |
| -------------------- | ----------------------------------------------------------------------------------------- |
| `setup`              | Addons in, editor plugins on, class list rebuilt                                          |
| `setup --no-connect` | The same, and no harness configuration written                                            |
| `setup --merge`      | The same, and the [merge driver](#merging-scenes-in-git) for scenes and settings          |
| `upgrade`            | Reinstalls the addons and re-pins configs at this version                                 |
| `uninstall`          | Removes the addons, plugin entries, autoload, skill, configs and merge driver             |
| `doctor`             | Checks the install and names each problem. Exits 1 if there is one                        |
| `doctor --report`    | The same for a bug report, without the project and home paths                             |
| `hook`               | The plugin's check of an edited `.gd` file. Reads a Claude Code event                     |
| `classes`            | Rebuilds the class cache from disk                                                        |
| `check`              | Compiles every script. Exits 1 if one does not compile                                    |
| `ci`                 | Writes a GitHub Actions workflow. See [CI for your game](#ci-for-your-game)               |
| `runtime on` / `off` | Registers the runtime autoload, or takes it out again                                     |
| `harnesses`          | Every harness, its flag and the file it reads                                             |
| `editor open`        | Opens the editor as `editor_launch open` does, unless one runs                            |
| `test`               | Runs the gdUnit4 suites. See [Test runs](test-runs.md)                                    |
| `spread`             | Plays a bench over several engines. See [Spread benches](spread.md)                       |
| `lsp`                | Connects an LSP harness to the open editor. See [The LSP bridge](parts.md#the-lsp-bridge) |

`editor open --until PID` opens an editor that saves and quits once that process has gone. A session
passes its own pid, so its editor ends with it.

Each of these except `harnesses` takes the project directory as its argument. It defaults to the one
you are in. The directory must hold a `project.godot`. An unknown flag stops the command before it
does anything. `gdharness help` lists each command's flags.

### Merging scenes in git

```bash
npx -y gdharness@{{version}} setup --merge
```

This gives git a merge driver for `.tscn`, `.tres` and `project.godot`. It merges nodes,
properties, connections and resources instead of lines. Two branches that each add a node to one
scene merge by themselves. Resource ids that clash are renumbered.

One property changed two ways is an ordinary git conflict on that property, between `<<<<<<< ours`
and `>>>>>>> theirs`. So is a node that one branch removed and the other still needs. A file the
driver cannot read with certainty gets git's own text merge.

`setup --merge` adds three lines to `.gitattributes`, for you to commit, and one driver to the
repository's git config. The driver runs the gdharness that set it up and downloads nothing. A clone
without it merges as git always has. `upgrade` points the driver at the new version, and
`uninstall` takes both out.

### CI for your game

```bash
npx -y gdharness@{{version}} ci
```

It writes `.github/workflows/gdharness.yml` at the root of the repository. On each pull request, and
on each push to `main` or `master`, the workflow installs the Godot release you ran this with and
this gdharness, imports the project and compiles every script. Where the project has gdUnit4 or GUT
and suites under `tests/` or `test/`, it runs them too. It reads the repository only and needs no
secret. Commit the addons your scripts and tests use. A file already there is kept unless you add
`--overwrite`, which also picks up newer versions and new suites.

### Addon versions

`setup` copies each addon whole and writes the version beside it. That lets `doctor` tell an old
copy from the shipped one. An editor that was already open keeps serving the addon it loaded at
startup until it is restarted.

## Uninstalling

```bash
npx -y gdharness@{{version}} uninstall
```

It removes the addons, the editor plugin entries, the runtime autoload and the skill. It also
removes gdharness's own entry from every config it can parse. Other servers' entries stay. A file
left with nothing in it is deleted, as is an `.agents/skills` directory setup created. A harness's
own directory stays, even when empty.

gdharness keeps a cache folder, which `uninstall` leaves. It is `%LOCALAPPDATA%\gdharness` on
Windows and `~/.cache/gdharness` on macOS and Linux, or `$XDG_CACHE_HOME/gdharness` where that is
set. Its `history` folder holds the copies `resource_edit restore` reads.

`uninstall` also leaves what gdharness wrote to the system's temporary folder, `%TEMP%` on Windows.
The `gdharness` folder there holds run logs and `servers.log`. Where `XDG_RUNTIME_DIR` is set, that
folder is under it instead. On Windows `gdharness-desktop-<code>.exe`,
`gdharness-processes-<code>.exe` and `gdharness-processes-<code>.dll` sit in the temporary folder
too. All of them are safe to delete once
no gdharness server, game or editor is running.

A machine-wide config may be serving another project, so it is named rather than edited:

```text
Windsurf: left alone. Its config is machine-wide and may serve
another project. Pass --windsurf to remove it.
```

Writes to `project.godot` go through the engine, so the file is written the way the editor writes
it. A comment you added by hand is dropped. The file gets Godot's own header back, as on any save of
the project settings.

## The runtime autoload

`setup` registers it, because without it the `runtime_*` tools have nothing to talk to. Each
project gets its own copy of the addon and its own entry. `--no-runtime` leaves it out.

```bash
npx -y gdharness@{{version}} runtime on
npx -y gdharness@{{version}} runtime off
```

### The loader

The entry names `res://gdharness/loader.gd`, a loader `setup` writes outside `addons/` so that it
is committed with `project.godot`. The loader brings the runtime up as a child of its own node,
only in a debug build that has the addon. Anywhere else it does nothing. A release export leaves it
out, as [Exports](#exports) says. The runtime itself also refuses to serve outside a debug build.

The runtime comes up before the main scene's `_ready`, so a scene that does its work there can be
reached while it does. `gdharness doctor` says when the loader differs from the one this gdharness
ships. Then `setup` and `upgrade` write it again.

### Entries that name something else

An entry naming the addon's own script fails in a build without `addons/`, so `setup`, `upgrade`
and `runtime on` point it at the loader.

An entry naming a loader of your own is left where you put it. Each of those commands says so and
says how to use the shipped one instead. Take your entry out of `[autoload]`, delete your loader
and run `gdharness runtime on`.

### Script runs

Autoloads come up for `godot -s` too, which is how a test tier and most batch tools are run. The
runtime refuses to serve those as well, since a script run has no game in it to answer about. Set
`gdharness/runtime/serve_script_runs` to true in `project.godot` to drive a `-s` script on purpose.

The loader's node, `/root/GdharnessRuntime`, exists in every engine, script runs included. Its
presence does not mean gdharness can reach the game. A test that
needs to know asks `get_node("/root/GdharnessRuntime").serving()`. It is true only while the
runtime under it is listening.

### Exports

A release export leaves gdharness out while the editor addon is enabled. The autoload entry is
taken out of the exported settings. The `gdharness/` folder and the runtime, editor, test and
`auto_reload` addons are not exported, so no player's build carries them and
`/root/GdharnessRuntime` is not there. Game code that ships reaches it only by path, as with
`get_node_or_null`, and cannot use the test helpers' classes, such as `GdhWait`.

A debug export keeps all of it, with the runtime addon's version markers, and leaves
`project.godot` as it was. The loader's own top-level
folder, `gdharness/`, goes into a debug export. A check that refuses unexpected top-level folders in
a debug pack has to allow that one.

### Scenes that are not the game

A scene that is not the game, such as a bench, is served like the game unless you list its folder
in `gdharness/runtime/quiet_scenes_under`, for example `PackedStringArray("res://tests/")`. A run
started on a scene there neither serves nor announces, and nor do the engines it starts. A run
profiled from its start is served anyway.

## Where it is published

- [npm](https://www.npmjs.com/package/gdharness), which every command on this page installs from.
- [GitHub releases](https://github.com/Aureliolo/gdharness/releases), with the signed archive, the
  Claude Desktop file and the addons as a zip.
- The [official MCP Registry](https://registry.modelcontextprotocol.io/?q=gdharness), as
  `io.github.Aureliolo/gdharness`.
- [Glama](https://glama.ai/mcp/servers/Aureliolo/gdharness), with every tool and its rating.

## Installing from the signed archive

For a pinned or offline install, and for anything that verifies its own supply chain. The archive
on the release is the same bytes npm serves, so either source verifies against the same
attestation.

```bash download and verify
VERSION={{version}}
gh release download "v${VERSION}" --repo Aureliolo/gdharness
sha256sum -c "gdharness-${VERSION}.tgz.sha256"
gh attestation verify "gdharness-${VERSION}.tgz" --repo Aureliolo/gdharness \
  --bundle "gdharness-${VERSION}.intoto.jsonl" \
  --signer-workflow Aureliolo/gdharness/.github/workflows/release-build.yml \
  --source-ref "refs/tags/v${VERSION}" \
  --deny-self-hosted-runners
```

Without `gh`, with `cosign` instead:

```bash verify with cosign
IDENTITY="https://github.com/Aureliolo/gdharness"
IDENTITY="$IDENTITY/.github/workflows/release-build.yml@refs/tags/v${VERSION}"

cosign verify-blob-attestation "gdharness-${VERSION}.tgz" \
  --bundle "gdharness-${VERSION}.intoto.jsonl" \
  --new-bundle-format \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity "$IDENTITY"
```

With neither, hash the file and look the digest up in a browser at
[github.com/Aureliolo/gdharness/attestations](https://github.com/Aureliolo/gdharness/attestations).
That needs nothing installed. It trusts GitHub over TLS rather than verifying a signature, so it is
weaker than either command above.

macOS: `shasum -a 256 -c`. PowerShell: `Get-FileHash gdharness-$VERSION.tgz -Algorithm SHA256`.

If a check fails, do not install the archive. Otherwise unpack and run it from where it landed:

```bash
mkdir -p .tools/gdharness
tar -xzf "gdharness-${VERSION}.tgz" -C .tools/gdharness --strip-components=1
node .tools/gdharness/build/cli.js setup /path/to/project
```
