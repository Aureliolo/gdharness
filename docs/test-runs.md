# Test runs

`gdharness test` runs a project's gdUnit4 suites over several engines and judges everything they
print. Each engine waits for one
of the machine's engine slots and is ended when it goes silent. It is judged on every line it prints
as well as on its exit code.

An agent runs suites with the `project_test` tool instead. It starts the same runner and judges the
output the same way, in one engine, or in two when the suites named mix windowed and headless ones.
It runs GUT suites too, which
`gdharness test` does not. [Tools](tools.html) has its arguments. From a terminal, `gdharness test`
with no arguments runs every suite under `tests/` and `test/`.

It needs gdUnit4 6.0 or later under `addons/gdUnit4`. It uses the Godot that `GODOT_PATH`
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
