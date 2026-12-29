# gdharness

[![CI](https://github.com/Aureliolo/gdharness/actions/workflows/ci.yml/badge.svg)](https://github.com/Aureliolo/gdharness/actions/workflows/ci.yml)
[![Scorecard](https://api.scorecard.dev/projects/github.com/Aureliolo/gdharness/badge)](https://scorecard.dev/viewer/?uri=github.com/Aureliolo/gdharness)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/14619/badge)](https://www.bestpractices.dev/projects/14619)
[![OpenSSF Baseline](https://www.bestpractices.dev/projects/14619/baseline)](https://www.bestpractices.dev/projects/14619)
[![SLSA Build 3](https://img.shields.io/badge/SLSA-Build%20L3-2f6f4e?style=flat)](.github/release-process.md#slsa)
[![SBOM](https://img.shields.io/badge/SBOM-SPDX-2f6f4e?style=flat)](.github/release-process.md#what-a-release-carries)
[![Signed releases](https://img.shields.io/badge/releases-Sigstore%20signed-2f6f4e?style=flat)](.github/release-process.md#verifying-a-release)
[![npm](https://img.shields.io/npm/v/gdharness?logo=npm&logoColor=white&label=npm&color=cb3837)](https://www.npmjs.com/package/gdharness)
[![Release](https://img.shields.io/github/v/release/Aureliolo/gdharness?display_name=tag&sort=semver)](https://github.com/Aureliolo/gdharness/releases)
[![gdharness on Glama](https://glama.ai/mcp/servers/Aureliolo/gdharness/badges/score.svg)](https://glama.ai/mcp/servers/Aureliolo/gdharness)
[![MCP server](https://badge.mcpx.dev?type=server 'MCP Server')](https://modelcontextprotocol.io/introduction)
[![MCP 2026-07-28](https://img.shields.io/badge/MCP-2026--07--28-2f6f4e?style=flat)](https://modelcontextprotocol.io/specification/2026-07-28)
[![Made for Godot 4.7 to 4.8](https://img.shields.io/badge/Made%20for-Godot%204.7%E2%80%934.8-478CBF?style=flat&logo=godot%20engine&logoColor=white)](https://godotengine.org)
[![Node](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2FAureliolo%2Fgdharness%2Fmain%2Fpackage.json&query=%24.engines.node&label=node&color=5fa04e&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Bun](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2FAureliolo%2Fgdharness%2Fmain%2Fpackage.json&query=%24.engines.bun&label=bun&color=f9f1e1&logo=bun&logoColor=black)](https://bun.sh/)
[![Licence](https://img.shields.io/github/license/Aureliolo/gdharness)](LICENSE)

gdharness is a Godot MCP server for AI coding agents such as Claude Code, Codex and Cursor. It lets
the agent play your Godot 4 game, test it and debug it, so it can check its own work.

An agent cannot see a running game. It reads your scripts and guesses at the rest: whether the
button is on screen, whether the panel updated, whether that error mattered.

With gdharness and its four Godot addons, the agent can:

- **Play the game.** Find a button by the word on it, click it, press keys, wait for something to
  happen, take a picture or a short clip, and read what the screen says now.
- **Debug it.** Set breakpoints, step through code, read the variables in scope, and get every error
  with its file, line and backtrace.
- **Test it.** Run the project's gdUnit4 suites over several engines at once and get back every case
  that failed.
- **Build it.** Edit scenes, scripts, resources, animations and project settings, in the open editor
  or with no editor at all. Check that the project boots, with no window, and export a playable
  build.

[See an agent find and fix a bug](https://aureliolo.github.io/gdharness/walkthrough.html), or
[how it compares with other Godot MCP servers](https://aureliolo.github.io/gdharness/compare.html).

## Install

You need Godot 4.7 or 4.8, and Node 22 or newer. C# needs the .NET build of Godot and
the .NET SDK. In your project folder, run the line for your agent:

```bash
npx -y gdharness@1.4.74 setup --claude-code
npx -y gdharness@1.4.74 setup --cursor
npx -y gdharness@1.4.74 setup --codex
```

[Every other harness has a line of its own](https://aureliolo.github.io/gdharness). Then:

1. Restart your agent in the project folder. Approve gdharness, or trust the project, if it asks.
2. Open the project in Godot.
3. Ask your agent: "Run the game and tell me what is on the screen." On Windows the game runs out of
   sight, so ask for a visible run to watch it.

If `setup` cannot find Godot, set `GODOT_PATH` to the program's full path and run it again. In
PowerShell that is `$env:GODOT_PATH = "C:\path\to\godot.exe"`, on macOS or Linux
`export GODOT_PATH=/path/to/godot`.

Or hand it to your agent:

```text
Install gdharness in this Godot project by following
https://aureliolo.github.io/gdharness/agent.md. Set it up for the agent you are.
Then tell me what is left for me to do.
```

## What it can reach on your machine

- **Setup is one command, and so is taking it out.** `setup` writes no harness config outside
  the project without a flag or your yes. It keeps a cache folder of its own.
  `npx -y gdharness@1.4.74 uninstall` removes the addons, the settings and its own config entries.
- **It has the rights of your account.** The agent can change the project's files, start Godot and
  run your game's code. No tool runs a shell command, but code run in Godot can do what you can. Keep
  the project in git, as with any coding agent, and keep your agent's config, such as `.mcp.json`,
  out of it, since it holds this PC's paths.
- **You can hold it back.** Tools that only read are marked read-only. Allow those, and have your
  agent ask before the rest.
- **It listens on your own machine only,** unless you set another address, and the part inside the
  game stays off in a release build.
- **It sends no telemetry** and needs no account or key. It asks npm whether a newer release exists,
  and that is all.
- **You can check what you install.** Every release is signed and says how it was built.
  [How to verify one](.github/release-process.md#verifying-a-release).

## The loop it exists for

```jsonc
editor_run      { "op": "start", "projectPath": "C:/games/shop" }
runtime_inspect { "op": "find", "says": "Buy" }              // the button, by the word on it
runtime_input   { "op": "click", "nodePath": "/root/Shop/Ledger/BuyButton" }
runtime_inspect { "op": "text", "nodePath": "/root/Shop/Ledger" }   // what the panel says now
editor_output   { "projectPath": "C:/games/shop" }           // errors and warnings, with backtraces
```

The game runs under a debugger, so you can set a breakpoint and read the variables in scope when it
stops.

Writes answer with what the engine holds afterwards, never an echo of the request. A tool that
cannot answer says which state it is in and what would change it.

## At a glance

|           |                                                                                                        |
| --------- | ------------------------------------------------------------------------------------------------------ |
| Needs     | Godot 4.7 or 4.8, Node 22 or newer. Runs under Bun 1.4 too.                                            |
| Surface   | 32 tools named `domain_verb`, 10 `godot://` resources and 7 prompts                                    |
| Reaches   | The editor that is open, a game it is playing, and the project on disk                                 |
| Harnesses | 35, written inside the project wherever the harness has a project config                               |
| Skill     | Written to `.agents/skills`, with a copy for Claude Code, Kiro and Cline                               |
| Install   | npm, or a Sigstore-signed archive with an SBOM, SLSA Build Level 3                                     |
| Proven    | Every tool driven in CI against Godot 4.8 on Windows, Linux and macOS, and 4.7 on Windows              |
| Status    | One maintainer, since September 2026. [Every 1.x release is a patch](.github/CONTRIBUTING.md#versions) |
| Help      | [Discussions](https://github.com/Aureliolo/gdharness/discussions), or open an issue                    |

Godot before 4.7 is not tested, and neither is a release newer than 4.8.

## Documentation

[aureliolo.github.io/gdharness](https://aureliolo.github.io/gdharness): installing it, how the
parts connect, and every tool, op and argument.

[SECURITY.md](.github/SECURITY.md) is how to report a security fault.
[CONTRIBUTING.md](.github/CONTRIBUTING.md) is what a change has to clear.

## Project

Fork of [GoPeak](https://github.com/HaD0Yun/Doyunha-Gopeak) v2.3.9, September 2026, MIT. The
original MCP server is [godot-mcp](https://github.com/Coding-Solo/godot-mcp) by
[Solomon Elias](https://github.com/Coding-Solo), and GoPeak is by
[HaD0Yun](https://github.com/HaD0Yun).

Not affiliated with the Godot Foundation.
