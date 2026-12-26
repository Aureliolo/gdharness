# Failed runs

What fails a run, what a failed run prints, and when an engine is ended. [Test runs](test-runs.md)
is the overview.

## What fails a run

- A case that failed, or that failed and then passed on a retry.
- An engine error (`ERROR:`, `SCRIPT ERROR:` or `USER ERROR:`) that the suite did not declare,
  except [before a driver switch](#errors-before-a-driver-switch).
- An error a suite declares that it did not print.
- A suite that never started, never finished, or finished without running every case it declares.
- A case that ran without being planned, or a suite the engine ran without being handed it.
- A suite that reports a failure while all its cases passed, which is a failing `before` or `after`.
- A run that wrote no JUnit report or ran no case, or a script gdUnit4 could not load.
- A script under the folders searched for suites that declares `test_` functions but extends
  nothing that reaches `GdUnitTestSuite`. gdUnit4 runs none of its cases and says nothing, so the
  run names the script beside the suites it did run.

### Engine failures

- Objects, resources, memory pages or a server's RIDs still held as the engine exits
  ([leaks at exit](#leaks-at-exit)).
- An exit code other than 0, named by its meaning ([exit codes](#exit-codes)).
- A crash report from the engine's crash handler, whatever code the engine exited with.
- Orphan nodes ([orphan nodes](#orphan-nodes)).
- An engine that printed nothing at all.
- An engine ended for its silence, its deadline or its `--memory-budget`, or because an autoload
  did not start.
- An engine whose banner names another version than `--godot-version` asks for.
- A gdUnit4 that no longer works the way the runner relies on
  ([gdUnit4 checks](#gdunit4-checks)).

### Errors before a driver switch

The errors before Godot's warning that it is switching to another rendering driver are left out.
The display server is made before any of the project's scripts run. Those errors are the engine
trying a driver the machine lacks, as a windowed engine does on a machine without a Vulkan surface.

### Leaks at exit

A RID made through a server and never freed shows only as `1 RID of type "CanvasItem" was leaked.`,
with no object counted beside it.

Godot never frees a script that exports an array or dictionary typed with its own class. An example
is `@export var parts: Array[Item]` in the script declaring `Item`. A run that loads one always
ends this way, and the verdict names each such script in the project. Typed with a class it extends
instead, as `Array[Resource]`, it is freed.

### Leaks on engines before 4.8

Below 4.8 the engine's shutdown can stop part way through its scripts, when releasing one frees the
next. That is godot#117991, fixed in 4.8 by godot#120976. The engine then reports as held
everything it never reached. On those engines the runner keeps every script loaded from a file
alive until that walk is over, so the walk finishes. It prints a line as the walk starts and
another as it ends.

A run whose walk still stopped part way lists what the engine reported under "not counted against
the run" instead of failing on it. What a test leaks itself, a script it holds included, is still
reported and still fails the run.

### Exit codes

A code is named as a Windows status such as `0xC0000005 (STATUS_ACCESS_VIOLATION)`, or as one of
gdUnit4's, such as 101 for orphan nodes. gdUnit4 exits with 100 when a case failed, and that code
is left out beside the case's own line. An engine that died on a Windows exception status also says
how much memory was free as it ended.

### Orphan nodes

Orphan nodes are named by the case that left them, or by the suite's `before()` or `after()`. The
verdict gives each node's class, its name when it has one, and its script, eight to a line and the
rest counted.

gdUnit4 names them only where a case calls `collect_orphan_node_details()`. So the runner notes the
orphans as each case and suite starts, and names what is new when gdUnit4 counts some.

gdUnit4 counts both hooks' orphans as the suite ends. Those already there as its first case began
are `before()`'s. In a suite whose cases never began, the two are named together. Nodes that were
gone
again before the runner could name them are given as the suite and gdUnit4's count. The suite fails
with them, and 101 is left out beside the line.

### gdUnit4 checks

The runner replaces gdUnit4's test session with a faster one and turns gdUnit4's reports off. If
the installed gdUnit4 no longer works the way the runner relies on, the run fails and names
gdUnit4's version. A file in an engine's reports folder fails it too, since it means gdUnit4 no
longer reads the runner's mark.

## What a failed run prints

Each failing case is named with the message gdUnit4's JUnit report holds for it. The lines printed
beside it are each unexpected error and the line after it, and the run's summary. When an engine
was cut short and none of that explains it, its last 60 lines are printed.

The engine's whole output stays in `.godot/gdharness/test-runs/<start>-<pid>/engine-<n>/engine.log`,
which the output names. The file opens with the engine's verdict, so it says why even for an engine
that printed nothing.

On Windows every engine runs in a job named `gdharness-engine-<pid>`, which holds the engine and
everything it starts, so a reader can open it by name and total their processor time. Beside each
`engine.log` is a `lane.json`, `{"lane": 0, "pid": 1234}`, written before the engine runs. It names
the lane the engine ran in, counting from 0, and the engine's own pid, which the job is named after.
An engine handed a further share has the same file in each share's folder, and logs copied to the
main checkout take it with them.

A project that is a worktree of another checkout has the logs of a failed run copied to the same
place under the main checkout. The output names the copy and then the worktree's own. A gate
running in a worktree of the commit removes the worktree once the run ends.

### Before the verdict

A run over several engines says what each took beside what it was dealt. That tells an uneven deal
from a slow suite. A run of several suites names its five slowest. The last lines count the
problems and name the run's directory.

A run that passes leaves no logs, unless `--keep-slower-than` kept the logs of its slow cases. A
failed run keeps its logs until five later runs have failed, however many slow runs follow. The
run that tries to reproduce a crash then does not remove the log that explains it. `--print-output`
prints every engine's output before the verdict, whether the run passed or not.

## Silence and memory

An engine that prints nothing for 300 seconds is ended, and the case it was in is named.
`--silence` changes the 300.

A case may stay silent for four times its last time, when that is longer than the limit. At the
default limit, that is a case whose last time was over 75 seconds. For a row of a parameterised
case it is the row's time. A suite's hooks, and the stretch between its cases, get four times the
time the suite spent outside its cases.

The limit follows what the engine is running, not the slowest suite dealt to it. A long suite does
not let a suite beside it hang for as long.

### Deadlines

Silence never ends an engine that keeps printing, such as a case warning every frame. `--deadline`
ends any engine that has run that many seconds and names the case it was in. An engine whose
autoload did not start is ended as soon as it says so, since nothing a suite reports without it
means anything.

### A busy machine

While other work keeps a quarter of the machine or more busy, both limits count the engine's own
processor time rather than the clock. An engine slowed by a crowded machine is then not ended as if
it had hung. A hung engine can still use processor, drawing frames, so the clock bounds both counts
however busy the machine is. The deadline ends an engine at eight times its limit on the clock. A
silent engine is ended once the silence floor has passed on the clock, or eight times what its
case's record allows when that is longer. Its ending says how it was counted.

### Running out of memory

An engine that runs out of memory fails, and the run fails with it. No engine is run again. The run
says an engine ran out of memory.

Running out shows as the allocator's null, an image decode failing, godot-sandbox failing to
allocate a sandbox, or Windows' `STATUS_NO_MEMORY` or `STATUS_COMMITMENT_LIMIT`.
