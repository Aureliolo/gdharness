# Documentation

Source of <https://aureliolo.github.io/gdharness>. `bun run docs` renders it into `site/`, which is
gitignored. The generator is `scripts/build-docs.ts` with its modules in
`scripts/docs/`, and the theme is in `theme/`.

## Pages

| File                     | Page                                                                   |
| ------------------------ | ---------------------------------------------------------------------- |
| `install.md`             | Install, verify, configure, update                                     |
| `walkthrough.md`         | One bug found by playing, stopped in the debugger, tested and fixed    |
| `architecture.md`        | How it works: the entry to the seven pages below                       |
| `what-install-writes.md` | What an install writes, what setup decides, and every harness          |
| `parts.md`               | The CLI, the server and addons, failed calls and test checks           |
| `connections.md`         | Ports, protocols, the server log and which tools use which             |
| `project-files.md`       | Renames, the class cache, warnings and project walks                   |
| `running-games.md`       | Played and spawned runs, the keeper and reading a game                 |
| `headless.md`            | Headless operations, and reads and writes with no editor               |
| `values-and-scenes.md`   | Values over JSON and scene writes                                      |
| `test-runs.md`           | `gdharness test`, and which of the next five pages holds what          |
| `test-options.md`        | Its command, options and result file                                   |
| `test-suites.md`         | Which suites run, and what a suite can declare and use                 |
| `test-dealing.md`        | How suites are shared between engines, and `--changed-only`            |
| `test-failures.md`       | What fails a run, and what a failed run prints                         |
| `engine-slots.md`        | The limit on engines that every tool on the machine shares             |
| `spread.md`              | `gdharness spread`, a bench over several engines gathered back whole   |
| `play-tests.md`          | Saved play tests, the game clock, input replay and random play         |
| `multiplayer-testing.md` | A host and a client on one PC with delay and loss                      |
| `csharp.md`              | What works in a C# project and what does not                           |
| `assets.md`              | Fetching CC0 textures, skies and models                                |
| `game-ci.md`             | `gdharness ci`, a workflow for your game                               |
| `compare.md`             | How it compares with the other Godot MCP servers                       |
| `agent.md`               | The install written for an agent. Markdown only, not in the navigation |

The front page and the tool reference have no file here. Both are rendered at build time, the
first by `renderHome` and the second from the tools `src/tool-definitions.ts` lists.

## What the build publishes

Every page is published as HTML and as its markdown. `llms.txt` indexes the markdown, and
`llms-full.txt` is all of it in one file. `sitemap.xml` lists the pages with the date each source
last changed. After a deploy, `scripts/indexnow.ts` sends IndexNow the pages a push changed.
A page in `docs/` that the generator does
not list fails the build.

Cutting a release is in [.github/release-process.md](../.github/release-process.md).
