# The parts and their answers

What gdharness is made of, how a call that fails answers, and how gdharness's own tests are checked.
A command written here as `gdharness` stands for `npx -y gdharness@{{version}}`.
[How it works](architecture.md) lists the other pages.

## What gdharness is made of

One npm package. It is the MCP server by default, and the CLI when given a command.

```text
gdharness
|-- cli.ts                setup, upgrade, uninstall, doctor, runtime, classes,
|   |                     test, spread, lsp, editor
|   |-- cli/              one module per command, its arguments and engine
|   |-- harnesses.ts      every harness: its file, its shape, its skills dir
|   |-- harness-entry.ts  the server entry a config is given
|   |-- harness-detection.ts  where each config is, which harnesses are here
|   |-- harness-connect.ts    writing the entry and taking it out
|   |-- harness-recorded.ts   what a project's configs already name
|   |-- harness-notes.ts  what setup and upgrade say about them
|   |-- checkouts.ts      a project's main checkout and worktrees
|   |-- config-formats.ts TOML by table, YAML through a comment-keeping parser
|   |-- skill.ts          the skill, and which directories get a copy
|   |-- setup.ts          the addons, the editor plugins, the autoload
|   |-- prompt.ts         the questions, and the silence when nobody can answer
|   |-- spread-run.ts     spread: a bench over several engines
|   |-- lsp-bridge.ts     lsp: stdio passed to the open editor's language server
|   |-- editor-open.ts    editor open: one editor, however many ask
|   `-- suite-run.ts      test: a game's suites over engines, judged line by line
|       |-- suite-options.ts     its command line
|       |-- suite-selection.ts   the suites and cases that line names
|       |-- suite-deal.ts        how they are dealt to engines and said
|       |-- suite-shares.ts      handing engines a share at a time
|       |-- suite-engine.ts      one engine started, fed and judged
|       |-- suite-launch.ts      how an engine is launched, and its logs
|       |-- suite-import.ts      the import before a run
|       |-- suite-compile.ts     compiling every script together
|       |-- suite-passes.ts      what passed, kept for --changed-only
|       |-- suite-report.ts      what a run prints and writes as its result
|       |-- suite-times.ts       what suites and engine starts took
|       |-- suite-units.ts       a run cut into units, with their cost
|       |-- suite-engine-plans.ts which engine runs what
|       |-- suite-share-queue.ts the units left, cut into shares
|       |-- project-scripts.ts   the project's scripts read for their suites
|       |-- project-settings.ts  project.godot settings a run reads
|       |-- run-read.ts          an engine's output read line by line
|       |-- run-printed.ts       what was read: suites, cases and errors
|       |-- suite-judge.ts       an engine's run judged case by case
|       |-- suite-halfway.ts     what a cut run finished, and may be kept
|       |-- suite-rows.ts        the rows of one case dealt over engines
|       |-- declared-errors.ts   declared errors matched to those printed
|       |-- engine-end.ts        how an engine ended: exit codes and crashes
|       |-- suite-cuts.ts        what each suite printed, counted as it grows
|       |-- suite-inputs.ts      what a suite's engine loaded, for --changed-only
|       |-- suite-reached.ts     the record a suite's engine wrote of what it loaded
|       |-- suite-input-names.ts an input as a path, a folder or every file
|       |-- suite-walk.ts        a project's files walked and digested
|       |-- suite-script-reads.ts what one script preloads, loads and reads
|       |-- suite-held-paths.ts  the paths a script's argument can hold
|       |-- suite-script-names.ts what a name in a script stands for
|       |-- suite-gd-text.ts     GDScript text: arguments, bodies, constants
|       |-- file-digests.ts      digests of unchanged files, kept between runs
|       |-- suite-kept.ts        the shares of a suite that passed
|       |-- engine-slots.ts      the slots every tool starting an engine shares
|       |-- slot-line.ts         the waiting takes, served in the order they began
|       `-- os-lock.ts           the operating system lock a slot is
|
`-- server.ts             the MCP server: one call in, one answer out
    |-- server/*.ts       one module per job
    |-- tool-definitions  every tool in the order clients are told them
    |-- tools/*.ts        every tool, op and argument, one module per family
    |-- tool-args.ts      reading arguments of each type
    |
    |-- godot-bridge.ts   websocket, 6505, the editor addon connects in
    |   |-- bridge-listener.ts  opening and closing the port
    |   |-- bridge-messages.ts  what each side sends
    |   |-- bridge-status.ts    what is known of the editor
    |   |-- bridge-errors.ts    how a call can fail
    |   `-- editor-busy.ts      waiting for a busy editor
    |-- lsp_client.ts     tcp, 6005, diagnostics and symbols
    |-- lsp-tools.ts      the lsp_* calls, with lsp-answers.ts and lsp-errors.ts
    |-- dap-client.ts     tcp, 6006, breakpoints, stepping, the console
    |-- runtime-client.ts tcp, the running game, found by runtime-announcements.ts
    `-- headless.ts       one short engine per call, nothing open needed

addons, installed into your project
|-- gdharness_editor      the bridge: scenes, resources, running the game
|-- gdharness_runtime     an autoload: the running game answers through it
|-- auto_reload           reloads the open scene when a file changes
`-- gdharness_tests       waits, tween steps and input events, GdhShare, GdhBench,
                          and the scene that profiles suites
```

The CLI half never loads the MCP SDK. The server half never reads the harness table. They share only
the engine locator and the project parsers. So `setup` starts in well under a second on a machine
that has never run the server.

Every tool is declared once, the families make one table, and the server dispatches from it. So
every tool the server answers is one the documentation lists and a fixture drives. The reference on
this site is rendered from the same table.

### Test runs

A CI job runs a project's gdUnit4 or GUT suites with `gdharness test`. [Test runs](test-runs.md) describes
it, and [Engine slots](engine-slots.md) the slots it shares with other tools. Each of its engines
starts the shipped runner, `godot/tests/listed.gd`, from outside the project. The scripts it
preloads sit beside it. `project_test` starts the same runner.

Both judge the engine's output with `suite-judge.ts`, from one file holding both streams in order.
They look in the same directories and judge engine errors against the same declarations. So a suite
`project_test` passes is one `gdharness test` passes.

`editor_run start` given `suites` plays the tests addon's `suites.tscn` instead, so the profiler sees
the suites. The scene loads the same runner from where the server ships it and calls its `started`
(`suites-scene.ts`). It loads it at run time because the addon must compile in a project without
gdUnit4.

### Spread benches

`gdharness spread` plays a bench scene over several engines, each holding one of the same slots.
[Spread benches](spread.md) describes it. Both commands start and watch their engines through
`engine-launch.ts`.

The bench asks the tests addon's GdhShare for its outcomes. In a worker, GdhShare plays every Nth run
and writes the outcomes with `store_var`. In the one engine started after the workers, it reads them
back. So the bench folds the same values in the same order as it does alone.

### The LSP bridge

`gdharness lsp` connects a harness that speaks LSP over stdio to the GDScript language server of the
project's open editor. It passes the bytes through unparsed (`lsp-bridge.ts`).

It never starts an editor. A new editor would take the port from the open one, which does not try
again. Every answer would then come from a process nobody can see.

### Opening the editor from the command line

`gdharness editor open` opens the project's editor the way `editor_launch open` does
(`editor-open.ts`). Both take a lock file in the project's `.godot` folder and look for a running
editor inside it, so two opens at once make one editor. An editor already running is left as it is.

`--until PID` ties the editor to that process. A holder process outside every process tree waits for
it to end. It then writes a request into `.godot/gdharness-editor-quits/<editor pid>`, which the
addon checks once a second before saving and quitting. Godot cannot watch the process itself, since
`OS.is_process_running` answers false for any process it did not start. The tie is a word after `--`
on the editor's command line, so a restart carries it.

### Which editor the bridge reaches

The editor addon writes the ports each editor process serves to
`.godot/gdharness-editors/<pid>.json`. It removes the file as the editor closes.

The bridge tries `--port` or `GDHARNESS_LSP_PORT` when given. Otherwise it tries each live editor's
port, newest first, then Godot's 6005. A port can belong to another project's editor, so the bridge
checks that it serves this project before passing anything through.

A record counts only while the process under its pid started before the record was written. Records
whose process has gone are deleted. A gate's `--import` loads the addon too and writes a record. Its
command line marks it as a one-off job, so it is passed over.

## When a call fails

A failed call is a refusal or a defect, and the answer says which.

A **refusal** is a failure the tool anticipated. Examples are an argument outside the valid set, a
node not in the scene, or an editor that is not connected. It names what would have worked instead.
Most refusals are written in `server.ts` and `server/`.

A **defect** is any other throw, caught at the tool boundary in `server/answers.ts` or at the
bottom of `cli.ts`. Its answer says first that this is a gdharness defect. Without that, an agent
reads an exception message as something it did wrong. The answer carries the version, the runtime, the
platform and a short signature that is the same for one bug on two machines.

### Retrying a defect

The first time, the answer asks for one retry. When the same signature comes back, it says a retry
will not help. It asks the reader to ask the machine's owner before reporting it for them.

### Reporting a defect

Nothing is sent automatically. The agent asks the machine's owner first, because the report names
their project's files. The link opens the issue form with the report filled in.

A defect asks to be reported even when the fault was really the project's or the environment's.
Then a refusal that should have named the fix is missing, and every later caller meets the same
failure. The message and the form both ask for such a report.

Every 250th answer also asks the caller which tool was missing. Only a caller that
just worked around a missing tool knows of it. It asks for the same yes before anything is filed.

## The third kind of failure

The costliest failure is a well-formed, confident answer that means something other than what the
reader takes it to mean. Examples:

- diagnostics about code that had just compiled and run,
- `No game is running` about a bench still printing,
- hidden labels read back as visible.

### Every answer shows its own ambiguity

No tool here may say something true in shape and false in meaning without a field in the same
answer that shows it.

- `endedUnwatched` says nobody collected a run's exit code, so a missing code cannot read as zero.
- `hidden` says a filter took matches out, so none and four-all-hidden are different answers.
- `omitted` says the cap dropped entries.
- A list that cannot be stepped into says how long it is. It does not claim to lack the property.

When two states a caller must tell apart arrive as one answer, the caller stops trusting the tool.
That cost is higher than the cost of a missing feature.

### A fix leaves sentences behind

A fix is finished when the answers are still unambiguous afterwards, not when the code is right. A
fix makes new states and hands them to sentences that were already there. A server that learned to
claim only its own runs made "No game is running" ambiguous. It meant _nothing is running_ or
_something I have no claim on is running_. Read the sentences a change leaves behind.

## How gdharness's own tests are checked

An assertion that an answer is not one particular complaint agrees with almost everything. A crash,
a timeout, an empty string and every other refusal satisfy it. So it stays green through the bug it
was meant to hold. A test of a call that should be accepted asserts what the call reaches instead.
That is the runtime that is not running, the console buffer answering with itself, or the engine run
failing under the operation asked for.

### Disarming a fixture

A fixture is checked by disarming the line it guards. Break the code on purpose and say beforehand
which tests should notice. Then run them and compare. A prediction that misses names a fixture
that is not watching what its name says.

`bun test/regressions.ts` runs every regression even after a failure and lists the failures at the
end. So one disarm shows every test that noticed. Arguments select tests by name, loosely matched, to
run one on its own while writing it. The cases live in `test/regressions/`, one file for each area,
and the runner takes every exported `test…` function in them, files by name and cases in the order
a file declares them.
