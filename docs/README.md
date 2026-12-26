# Documentation

Source of <https://aureliolo.github.io/gdharness>. `bun run docs` renders it into `site/`, which is
gitignored. The generator is `scripts/build-docs.ts`, and the theme is in `theme/`.

## Pages

| File              | Page                                                                   |
| ----------------- | ---------------------------------------------------------------------- |
| `install.md`      | Install, verify, configure, update                                     |
| `walkthrough.md`  | One bug found by playing, stopped in the debugger, tested and fixed    |
| `architecture.md` | What an install writes, what connects to what, and every harness       |
| `test-runs.md`    | `gdharness test`, what fails a run, and the engine slots it shares     |
| `spread.md`       | `gdharness spread`, a bench over several engines gathered back whole   |
| `compare.md`      | How it compares with the other Godot MCP servers                       |
| `agent.md`        | The install written for an agent. Markdown only, not in the navigation |

The front page and the tool reference have no file here. Both are rendered at build time, the
first by `renderHome` and the second from the tools `src/tool-definitions.ts` lists.

## What the build publishes

Every page is published as HTML and as its markdown. `llms.txt` indexes the markdown, and
`llms-full.txt` is all of it in one file. `sitemap.xml` lists the pages. A page in `docs/` that the
generator does not list fails the build.

Cutting a release is in [.github/release-process.md](../.github/release-process.md).
