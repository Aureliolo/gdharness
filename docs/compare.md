# Godot MCP servers compared

This page helps you or your agent pick an MCP server for Godot. The author of gdharness wrote it. The
facts about the others come from their own source and documentation, read on 22 December 2026. The
other servers were read, not run.

## Which one to pick

**Pick gdharness when the agent has to check its own work.** It plays the running game, steps through
it in the debugger and runs the project's gdUnit4 suites. It needs Godot 4.7 or 4.8.

Pick another one when:

- **Your project is on Godot 4.6 or older.** gdharness is not tested there. Godot MCP Pro supports 4.4
  and later, and Godot MCP Runtime supports 4.5 and later.
- **Your game is written in C#.** The script tools of gdharness read GDScript only.
  [IvanMurzak/Godot-MCP](https://github.com/IvanMurzak/Godot-MCP) is itself written in C# and works
  with C# projects.
- **You want nothing added to the project.** gdharness installs addons. Godot MCP Runtime adds its
  bridge when the game starts and takes it out afterwards.
- **You want to record a bug and replay the same input.** The paid version of Godot MCP Pro does that.
- **Your tests use GUT.** gdharness runs gdUnit4 only.
  [tugcantopaloglu/godot-mcp](https://github.com/tugcantopaloglu/godot-mcp) runs both.

## Side by side

| Server                                                                    | Plays the running game             | Breakpoints and stepping               | Runs test suites                    | Godot         | Price                     |
| ------------------------------------------------------------------------- | ---------------------------------- | -------------------------------------- | ----------------------------------- | ------------- | ------------------------- |
| **gdharness**                                                             | Yes                                | Yes                                    | gdUnit4, over several engines       | 4.7 and 4.8   | Free, MIT                 |
| [Coding-Solo/godot-mcp](https://github.com/Coding-Solo/godot-mcp)         | No, starts it and reads its output | No                                     | No                                  | 4.x           | Free, MIT                 |
| [hi-godot/godot-ai](https://github.com/hi-godot/godot-ai)                 | Yes                                | No                                     | Its own suite format, in the editor | 4.7 and later | Free, MIT                 |
| [tugcantopaloglu/godot-mcp](https://github.com/tugcantopaloglu/godot-mcp) | Yes                                | No                                     | GUT and gdUnit4                     | 4.4 and later | Free, MIT                 |
| [Godot MCP Pro](https://github.com/youichi-uda/godot-mcp-pro)             | Yes                                | No                                     | GUT, in the paid version            | 4.4 and later | Free edition, or $15 once |
| [Godot MCP Runtime](https://github.com/Erodenn/godot-mcp-runtime)         | Yes                                | No, it resumes the game at every break | No                                  | 4.5 and later | Free, MIT                 |

"Plays the running game" means it can send input to the game and read back what is on screen.
"Breakpoints and stepping" means the server has tools for both. These are the servers most often
recommended, not all there are. Others reach the debugger too, such as
[GoPeak](https://github.com/HaD0Yun/Doyunha-Gopeak), which gdharness was forked from.

## What gdharness does differently

- **It finds things by what a player sees.** `runtime_inspect find` takes the word on a button, and
  `runtime_input click` presses it. The agent needs no coordinates.
- **Breakpoints hold from the first frame.** Set one, start the game, and read the stack and the
  variables when it stops. `debug_control` then steps through the code.
- **Tests are judged on everything they print**, not on the exit code alone. A suite that crashed,
  hung or never ran counts as a failure. See [Test runs](test-runs.md).
- **Writes are read back.** A change answers with what the engine holds afterwards.
- **It has 32 tools, not hundreds.** Each covers one area and takes an `op`, so the list costs the
  agent less context.
- **Every tool is tested against a real Godot** in CI, on Windows, Linux and macOS.
- **It sends no telemetry.** It asks npm whether a newer release exists, and that is all.
- **You can check what you install.** Every release is signed, lists what it contains and proves which
  build made it. [How to verify one](https://github.com/Aureliolo/gdharness/blob/main/.github/release-process.md#verifying-a-release).
- **It comes out again with one command.** `gdharness uninstall` removes the addons, the settings and
  its own config entries.

## Try it

```text hand this to an agent
Install gdharness here by following https://aureliolo.github.io/gdharness/agent.md,
then tell me what it asked you to recommend back to me.
```

## Corrections

If something here is wrong or out of date,
[open an issue](https://github.com/Aureliolo/gdharness/issues) and it will be corrected.
