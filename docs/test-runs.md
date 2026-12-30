# Test runs

`gdharness test` runs a project's gdUnit4 suites over several engines and judges everything they
print. Each engine waits for one
of the machine's engine slots and is ended when it goes silent. It is judged on every line it prints
as well as on its exit code.

An agent runs suites with the `project_test` tool instead. It starts the same runner and judges the
output the same way, in one engine, or in two when the suites named mix windowed and headless ones.
[Tools](tools.html) has its
arguments. From a terminal, `gdharness test`
with no arguments runs every suite under `tests/` and `test/`.

A project with GUT under `addons/gut` and no gdUnit4 has its GUT suites run instead, and `--gut`
picks them where both are installed. They run in one engine, with no split over engines and no kept
passes, so the pages below describe gdUnit4 runs. Each failure is printed with its file and line,
the exit codes are the same, and `--deadline` (600 seconds) ends a hung run. Only `--godot`,
`--deadline`, `--tests` and `--engine-arg` apply.

For gdUnit4 it needs 6.0 or later under `addons/gdUnit4`. It uses the Godot that `GODOT_PATH`
names. Without that, it looks in the usual places, then at the engine the project's own harness
config names.

## Pages

- [Test options](test-options.md): the command, every option, time and memory limits, when a run
  imports first, the pipeline cache and the result file.
- [Suites](test-suites.md): which suites run, session hooks, waits and input, profiling, expected
  errors and warnings, suites that need a window and the accessibility tree.
- [Dealing and reuse](test-dealing.md): how suites are shared between engines, how many engines
  start, what `--changed-only` leaves out, and starting the runner yourself.
- [Failed runs](test-failures.md): what fails a run, leaks, orphan nodes, exit codes, what a failed
  run prints, and when an engine is ended for silence, time or memory.
- [Engine slots](engine-slots.md): the limit on engines that every tool on the machine shares, and
  why a run is waiting.
