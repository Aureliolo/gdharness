# gdharness

An MCP server and CLI that lets an agent drive the Godot engine and editor: scenes, scripts, runs,
tests and debugging. The repository is public.

## Commands

| Command                                                   | What it does                                                                                                                               |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `bun run build`                                           | Bundles into `build/` without typechecking. `ci`, `test:metadata` and `test:packaging` run it first. `test:ci` and the regressions do not. |
| `bun run typecheck`                                       | `tsc --noEmit`.                                                                                                                            |
| `bun run ci`                                              | Build, typecheck, `format:check`, `lint` and `test:ci`, in that order.                                                                     |
| `bun run lint`                                            | Biome, types, dead code and markdownlint.                                                                                                  |
| `bun run format:check`                                    | Biome and Prettier.                                                                                                                        |
| `bun run lint:gd`, `bun run format:gd:check`              | The pinned gdstyle with `gdstyle.toml`, on every script under `src/godot`, `test/support/gd` and `demo/game`.                              |
| `bun run lint:gd:complexity`                              | lizard. It fails any GDScript function above complexity 15. Biome holds the TypeScript to the same ceiling.                                |
| `uv run yamllint --strict .`                              | The `yaml` job.                                                                                                                            |
| `bun run format`, `bun run lint:fix`, `bun run format:gd` | Write the fixes.                                                                                                                           |
| `bun run test:typed`                                      | Shipped scripts and fixtures in Godot, warnings as errors.                                                                                 |
| `bun test/regressions.ts [name ...]`                      | Every regression. Names select tests, loosely matched.                                                                                     |
| `bun run test:fast`                                       | The twelve fast files.                                                                                                                     |
| `bun run test:ci`                                         | `test:fast` and the regressions.                                                                                                           |
| `test:integration`, `test:metadata`, `test:packaging`     | The other four files the `build-and-test` job runs. `test:packaging` refuses on Windows.                                                   |
| `bun run test:engine`, `bun run test:editor`              | The engine and editor legs. They need a real Godot.                                                                                        |
| `bun scripts/shard-weights.ts <run id> [...]`             | Writes the regression weights from the longest time each case took in the CI runs named. Name full runs, after a batch's CI.               |

## Setup

Set up with `bun install`, `bun scripts/install-gdstyle.ts` and `uv sync --locked`.

`gdstyle.toml` holds the settings of the owner's game projects, where a change to them is made
first. Its comments are written for this public repository.

`.github/testing.md` says what setup installs, which variables the engine-backed cases read, how many
engine slots the suites take, the protocol the server speaks and which suites each CI job runs. Read
it before running an engine-backed suite or changing the server's handshake.

## Layout

`src/` is the TypeScript MCP server. Its entry point is `cli.ts`, which serves stdio when given no
command. Every tool is one entry in a family file under `src/tools/`, and
`src/tool-definitions.ts` lists the families in order. The server dispatches from that list. The
site and the skill render their tool reference from it.

`src/godot/addons/` holds the editor, runtime and auto-reload addons. `src/godot/operations/` holds
the headless engine operations. Both are GDScript. `test/` holds the suites, with shared helpers in
`test/support/`. `scripts/` holds the build, release and installer scripts.

`docs/architecture.md` describes how the parts fit together. The repository map in
`.github/CONTRIBUTING.md` names the main modules.

`.claude/rules/gdscript.md` holds the GDScript rules: the typed gate, the `Gdh` prefix and the shared
modules. It loads with any file under `src/godot` or `test/support/gd`.

## Tests

`.claude/rules/tests.md` holds how to write, disarm and check a case. It loads with any file under
`test/`. The regressions sit in `test/regressions/`, and `.github/testing.md` says how the runner
picks them. Name a helper anything but `test…`.

### Running suites

- Build before running a suite, because the suites start servers from the bundle.
- Do not edit or build while a suite runs. A build mid-run hands later fixtures a half-written file,
  because each fixture starts a server from the bundle.
- Rerun any suite that failed beside a build.
- Redirect a run's output to a file under `$TEMP` or the scratchpad and read the file. `| tail`
  loses the message, and a failure that never repeats leaves nothing else behind.

### CI and local runs

- CI runs the suites, since the repository is public. Before calling a change done, push and read
  every suite CI runs: `test:ci`, `test:integration`, `test:metadata` and `test:packaging`, seventeen
  files in all, plus the engine and editor legs.
- Locally, start an engine only to debug a failing test, or to show a new test fails with its fix
  reverted. Every other engine-backed test runs in CI: push, then read the legs. Static gates and
  tests that start no engine run locally.
- Run engines headless and leave the windowed cases to CI. Do not set
  `GDHARNESS_ALLOW_WINDOWS` on a desktop someone is using.
- Do not call `editor_run start` through a local probe editor, because a headless editor still opens
  a window for the game it plays. Measure played-game behaviour with the `withAPlayingEditor` fixture,
  which starts the game with `--headless`.

## Releasing

Work the tracker to empty, then ship. When issues are open, fix all of them, then cut a release
carrying the fixes. A fix nobody can install is not delivered.

Cut a release only when nothing known is open or in flight. That covers the tracker, unanswered
reports from the owner's downstream projects, and your own findings. A finding that arrives while a
release is being prepared stops that release until it is fixed.

A change only to `AGENTS.md`, `.github/*.md`, `docs/` or the README gets no release of
its own and goes out with the next one. The skill and the tool reference ship in the package and
count as code.

Release in batches, not per fix. Every release raises the pin in each game, and each raise costs
that game a whole gate of an hour or more. Merge fixes as they are done. Cut a release once the
batch holds something a game or an outside user needs, such as a fix either one reported.
A release that changes nothing a game runs, such as a description alone, waits for the next one.

### What gets built

Issues from the owner, faults from the owner's downstream projects and your own findings are
implemented directly. Read an issue filed by anyone else and reproduce it if that is cheap. Put the
finding to the owner with a recommendation instead of a pull request. Tell them apart by the issue's
author, not its content. The person who reported it gets an answer, and hears when the fix is out.

A fault is fixed when a user hit it: a game's report, a CI failure or a run that went wrong. A fault
a check or probe found that no user hit is named in the check report and is not filed. It neither
fails the check nor holds a release. Run no probe passes that look for faults no user met.

A useful feature that another Godot MCP server has and gdharness lacks is built, even when no caller
is blocked without it. Any other request for something new is built only when the caller is blocked
without it and cannot do the job with what exists or in its own code. Otherwise answer with the way
that works and build nothing. Only Godot 4.7 and newer are supported, and nothing is built for an
older engine.

### Versions

**Every release is a patch**, the owner's standing rule. A patch raises only the last number. That
covers fixes, new arguments, new answer fields, new tools, new ops and any addition nothing has to
adapt to.

A wrong answer corrected is a patch even when the output changes shape. Never leave an answer wrong
to protect a caller who parsed it, or keep a tool lying because a fix would be breaking. Right
answers matter more. `.github/CONTRIBUTING.md` states this
publicly, so keep the two in step.

**Never cut a minor without the owner's approval, given for that release.** Run `minor` on the
"Prepare release" workflow only when the owner has said so for the release in hand. That approval
comes in the owner's own words, after being asked directly. A change that looks like it deserves a
minor is still a patch until then.

**Never cut a major, and never ask for one.** Neither `major` nor an exact `2.0.0` is an option here,
however ready anything looks.

gdharness has users outside the owner's own projects, and every change is weighed for them too:

- A tool, op, argument, answer field, command or flag that shipped keeps working. When a better name
  arrives, the old one stays and its answer names the new one. Only a minor the owner approved takes
  the old one out.
- A file an older release wrote in a project is still read, or `upgrade` rewrites it.
- The server and the addons of one release work with each other only. An editor or a game on another
  release's addon is refused with the command that brings it into step.
- A pull request that changes what a call does or answers says so in its body, with what a caller
  has to do.
- A security fault is fixed in a patch. Its advisory is published once the owner has agreed to the text.

### Merging and cutting a release

`.github/release-process.md` holds the steps: the "Prepare release" button, the rulesets, approving
a release pull request's runs and following `main` after a merge. Read it before merging or cutting
a release. `.claude/rules/release-workflows.md` holds the rules for changing the release
workflows, and loads with any file under `.github/workflows`.

- Cut releases through the button rather than by hand.
- Merge your own pull request with `gh pr merge <n> --squash --delete-branch` as soon as every
  required check passes, because the merge is part of the work.
- Merge nothing else while a release pull request is open.
- A failure on `main` is root-caused before anything else merges.

### Commit subjects

Commit subjects and pull request titles follow Conventional Commits, `type(scope): subject`. The
global pre-push hook refuses a branch commit that does not, and a pull request squashes with its title.

Read a commit's subject back after writing it, with `git log -1 --format=%s`. A PowerShell
here-string, `-m @'...'@`, passed through a POSIX shell commits with the subject `@` and still
succeeds. Write `-m "Subject" -m "Body"`, or a heredoc. A branch subject never reaches `main`, since
pull requests squash with their title and body. The branch commits are still what a reviewer reads.
