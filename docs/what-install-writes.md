# What an install writes

What an install puts where, what `setup` decides to write, and what an upgrade reaches.
A command written here as `gdharness` stands for `npx -y gdharness@{{version}}`.
[How it works](architecture.md) lists the other pages.

## What an install puts where

```text
your-project/
|-- addons/gdharness_editor/   the bridge: scenes, resources, running the game
|-- addons/gdharness_runtime/  an autoload: the running game answers here
|-- addons/auto_reload/        reloads what changed on disk
|-- addons/gdharness_tests/    GdhShare, GdhBench and the suites scene
|-- gdharness/loader.gd        brings the runtime up in a debug build
|-- project.godot              two plugin entries and one autoload
|-- .mcp.json                  Claude Code, Copilot CLI, Qoder, Command Code
|-- .cursor/mcp.json           Cursor, and one file per other harness
|-- .codex/config.toml         Codex, once you trust the project
|-- .agents/skills/gdharness/  the skill, read by all but three harnesses
`-- .claude/skills/gdharness/  a copy for each of the three that do not

~/                             touched only when you say so
`-- .codeium/windsurf/         Windsurf, and the others with no project config
```

Every config gets the same entry. It runs `gdharness@{{version}}` through the runner that installed
it, with `GODOT_PATH` set to the engine found at setup and `GDHARNESS_PROJECT` to the project.
[The config entry](install.md#the-config-entry) shows it and says why the version is pinned.

### The runner in the entry

The entry names its runner by path where `setup` can find it, not as `npx` or `bunx`. A harness
spawns what the config names through PATH, and a runner's name is not always on PATH. A Bun
installed under a project ships `bun` without `bunx`, so an entry saying `bunx` starts nothing.

A Bun entry carries `--bun`. The published bundles start with `#!/usr/bin/env node`, because npx is
Node. A runner honours that line. Without the flag, a Bun entry runs the server under whatever Node
the machine has.

### What an upgrade reaches, and when

An upgrade writes new files to disk. Each part loads them at its own moment.

| Part                       | Loaded                         | So a fix lands                   |
| -------------------------- | ------------------------------ | -------------------------------- |
| `addons/gdharness_runtime` | by the game, at every launch   | on the next `editor_run`         |
| `addons/gdharness_editor`  | by the editor, at startup      | after `editor_launch restart`    |
| the MCP server             | by the harness, when it spawns | only when the harness reconnects |

So the halves of one project can run different releases. An upgrade writes the addons under a
running editor and game. A server cannot replace itself, because nothing inside it can ask the
harness for a restart. The server and the addons of one release work only with each other, so a
half running other code is refused.

### A stale editor addon

The install writes a digest of each addon's code as `.gdharness-digest`, beside its
`.gdharness-version`. The editor addon is stale when the digest of the code it loaded differs from
the code this server ships. An upgrade that leaves that code alone does not make the editor stale.
An editor whose greeting lacks a field this release sends is also another release's.

The bridge sends such an editor only the quit that `editor_launch close` and `editor_launch restart`
need. Every other editor-routed call is refused with the remedy:

- `editor_launch restart` when the project holds this server's addons.
- `gdharness upgrade` first when it does not.
- A reconnect when the editor is the newer half.

### Which release is running

`editor_status` answers throughout, with `addonIsStale` and `staleNote`. Its `projectIs` catches a
project upgraded while the server kept running. Read the running version from `serverVersion`, not
from the pin. The pin names the next server. The process answering is whatever the harness spawned
at its last reconnect.

### A stale runtime addon

A game reports the runtime addon it loaded, from the same two markers in `addons/gdharness_runtime`.
`editor_status` judges each entry under `runtimes` the same way, with `addonVersion`, `addonIsStale`
and `staleNote`. A `runtime_*` call to a stale game is refused with the note and not sent.

The check uses the digest, not the protocol number. A second checkout of a project, such as a git
worktree, has its own `addons/`. It can run an older runtime with an unchanged protocol number. The
note names the fix from what the game's own project holds:

- `gdharness upgrade` there when its addon is not this server's either.
- A restart of the game when it is.
- A reconnect when the game is the newer half.

A runtime of another protocol is not listed as reachable. The protocol changes whenever the wire
does. Such a game is named as unreadable, with the half that is behind.

## How setup decides what to write

{{flow}}

`setup` installs into the directory it is given, or the one you are in. The third way out is for a
pipe, a CI job or an agent, where nobody can answer a question. There it writes what the project has
already committed to and asks nothing.

What `setup` writes outside the project, and when, is in
[the install guide](install.md#what-it-writes-and-where).

Detection asks two questions of each harness. Is this project already configured for it? Is the
harness on this machine at all? The second reads the harness's own directory under home and never
writes there.

## Every harness

All but two are written for you, whatever the format.

| Format | How it is written                                  | What survives                                          |
| ------ | -------------------------------------------------- | ------------------------------------------------------ |
| JSON   | Merged                                             | Every other server and key in the file                 |
| TOML   | The gdharness table appended, or replaced in place | Every other byte: TOML tables are position-independent |
| YAML   | Through a parser that round-trips comments         | Their servers and the comments about them              |

The two exceptions are nanobot and Autohand. Their config file is documented. The key they hold
servers under is not. An invented key writes a file that parses, loads and does nothing. Those two
print the block instead.

{{harnesses}}

## Where the skill goes

`.agents/skills/<name>/SKILL.md` is the cross-tool convention. It is why there is one skill rather
than an integration per harness.

| Where it goes          | Which harnesses                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------- |
| Reads `.agents/skills` | {{shared-skill-count}} of the {{harness-count}}, Codex among them, which looks nowhere else |
| Needs its own copy     | Claude Code `.claude/skills`, Kiro `.kiro/skills`, Cline `.cline/skills`                    |

A harness that reads the shared directory still gets its own copy when this project already keeps
skills there. That is where its author will look.
