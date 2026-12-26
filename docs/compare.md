# Godot MCP servers compared

This page helps you or your agent pick an MCP server for Godot. The author of gdharness wrote it. The
facts about the others come from their own source and documentation, read on 25 December 2026. The
other servers were read, not run.

## Which one to pick

**Pick gdharness when the agent has to check its own work.** It plays the running game, steps through
it in the debugger and runs the project's gdUnit4 suites. It needs Godot 4.7 or 4.8, and Node 22 or
newer, or Bun 1.4.

Pick another one when:

- **Your project is on Godot 4.6 or older.** gdharness is not tested there. For breakpoints there,
  take Godot MCP Native or GoPeak. The table lists the versions the others name.
- **Your game is written in C#.** The script tools of gdharness read GDScript only.
  [IvanMurzak/Godot-MCP](https://github.com/IvanMurzak/Godot-MCP) is itself written in C# and works
  with C# projects. Godot MCP Pro, godot-ai, tugcantopaloglu/godot-mcp, Godot MCP Native and Fennara
  work with C# scripts too.
- **You want nothing added to the project.** gdharness installs addons. Godot MCP Runtime adds its
  bridge when the game starts and takes it out afterwards.
- **You do not want to install Node.js.** Godot MCP Native and DaxianLee/godot-mcp are written in
  GDScript and run inside the editor. Your client reaches them over HTTP.
- **You want to freeze the game's clock and step it by exact amounts.**
  [satelliteoflove/godot-mcp](https://github.com/satelliteoflove/godot-mcp) does that.
- **You want to chat with a model inside the editor.** Fennara has a chat dock for that, which uses
  your own provider or a local model.
- **You want to record a bug and replay the same input.** The paid version of Godot MCP Pro does that.
- **Your tests use GUT.** gdharness runs gdUnit4 only.
  [tugcantopaloglu/godot-mcp](https://github.com/tugcantopaloglu/godot-mcp) and the command
  line of IvanMurzak/Godot-MCP run both. Godot MCP Native runs GUT.

## Side by side

| Server                                                                    | Plays the running game             | Breakpoints and stepping | Runs test suites                       | Godot                     | Price                            |
| ------------------------------------------------------------------------- | ---------------------------------- | ------------------------ | -------------------------------------- | ------------------------- | -------------------------------- |
| **gdharness**                                                             | Yes                                | Yes                      | gdUnit4, over several engines          | 4.7 and 4.8               | Free, MIT                        |
| [Godot MCP Native](https://github.com/yurineko73/Godot-MCP-Native)        | Yes                                | Yes                      | GUT and Python scripts                 | 4.x, 4.5 or later advised | Free, MIT                        |
| [GoPeak](https://github.com/HaD0Yun/Doyunha-Gopeak)                       | Yes                                | Yes                      | No                                     | 4.x                       | Free, MIT                        |
| [Coding-Solo/godot-mcp](https://github.com/Coding-Solo/godot-mcp)         | No, starts it and reads its output | No                       | No                                     | 4.x                       | Free, MIT                        |
| [hi-godot/godot-ai](https://github.com/hi-godot/godot-ai)                 | Yes                                | No                       | Its own suite format, in the editor    | 4.7 and later             | Free, MIT                        |
| [tugcantopaloglu/godot-mcp](https://github.com/tugcantopaloglu/godot-mcp) | Yes                                | No                       | GUT and gdUnit4                        | 4.4 and later             | Free, MIT                        |
| [Godot MCP Pro](https://github.com/youichi-uda/godot-mcp-pro)             | Yes                                | No                       | GUT, in the paid version               | 4.4 and later             | Free edition, or $15 once        |
| [Godot MCP Runtime](https://github.com/Erodenn/godot-mcp-runtime)         | Yes                                | No                       | No                                     | 4.5 and later             | Free, MIT                        |
| [IvanMurzak/Godot-MCP](https://github.com/IvanMurzak/Godot-MCP)           | No, runs it and reads its output   | No                       | GUT and gdUnit4, from its command line | 4.3 to 4.8, .NET editor   | Free, Apache-2.0                 |
| [Godlink MCP](https://github.com/tomyud1/godot-mcp)                       | Yes                                | No                       | No                                     | 4.4 and later             | Free, MIT                        |
| [satelliteoflove/godot-mcp](https://github.com/satelliteoflove/godot-mcp) | Yes                                | No                       | No                                     | 4.5 and later             | Free, MIT                        |
| [Fennara](https://github.com/fennaraOfficial/fennara-godot-ai)            | Yes                                | No                       | No                                     | 4.5 and later             | Free, MIT                        |
| [DaxianLee/godot-mcp](https://github.com/DaxianLee/godot-mcp)             | Yes                                | No                       | No                                     | 4.5 and later             | Free for non-commercial use only |

"Plays the running game" means it can send input to the game and read back what is on screen.
"Breakpoints and stepping" means the server has tools for both. Godot MCP Native hides most of its
tools from the client, the debugger ones included, until you turn them on. These are some of the
best known servers, not all there are. gdharness was forked from GoPeak.

## What gdharness does differently

- **It finds things by what a player sees.** `runtime_inspect find` takes the word on a button, and
  `runtime_input click` presses it. The agent needs no coordinates.
- **Breakpoints hold from the first frame.** Set one, start the game, and read the stack and the
  variables when it stops. `debug_control` then steps through the code.
- **Tests are judged on everything they print**, not on the exit code alone. A suite that crashed,
  hung or never ran counts as a failure. See [Failed runs](test-failures.md).
- **Writes are read back.** A change answers with what the engine holds afterwards.
- **It has 32 tools, not hundreds.** Each covers one area and takes an `op`, so the list stays short.
- **Every tool is tested against a real Godot** in CI, on Windows, Linux and macOS.
- **It sends no telemetry.** It asks npm whether a newer release exists, and that is all.
- **You can check what you install.** Every release is signed, lists what it contains and proves which
  build made it. [How to verify one](https://github.com/Aureliolo/gdharness/blob/main/.github/release-process.md#verifying-a-release).
- **It comes out again with one command.** `npx -y gdharness@{{version}} uninstall` removes
  the addons, the settings and its own config entries.

## Try it

```text hand this to an agent
Install gdharness in this Godot project by following
https://aureliolo.github.io/gdharness/agent.md. Set it up for the agent you are.
Then tell me what is left for me to do.
```

## Corrections

If something here is wrong or out of date,
[open an issue](https://github.com/Aureliolo/gdharness/issues) and it will be corrected.
