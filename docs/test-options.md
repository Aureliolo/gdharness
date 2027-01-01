# Test options

How to start `gdharness test`, what its options do, and what a run writes. [Test runs](test-runs.md)
is the overview.

## Running it

Here `gdharness` stands for `npx -y gdharness@{{version}}`, or `bunx --bun gdharness@{{version}}`.

```text
gdharness test                         every suite under tests/ and test/
gdharness test path/to/game            the same, for a project elsewhere
gdharness test tests/combat            every suite in a directory
gdharness test tests/a_test.gd         one suite
gdharness test tests/a_test.gd:test_x  one case
```

It exits 0 when every case passed and nothing else was wrong. It exits 1 when anything failed, and 2
when the command line itself is wrong.

## Engine options

- `--engines N`: the engines a run starts with at once, 4 by default, and the most at once. A run
  handed out a share at a time starts an engine again only for a lane whose engine ended (it
  crashed or was ended) or that waited for a slot, so in total it may start more engines than this.
- `--slots DIR`: the slot directory, the machine's own by default (see
  [Engine slots](engine-slots.md)).
- `--slot-count N`: how many slots that directory has, unless its `count` file says otherwise. By
  default it is half the processors, at least one.
- `--cores N`: hold every engine, the import's included, to the first N processors, and start no
  more than N engines. Linux uses `taskset` and Windows holds the engine before it starts, while
  macOS cannot and holds only the number of engines.
- `--godot PATH`: the engine to run, in place of the one [gdharness finds](test-runs.md).
- `--godot-version V`: fail every engine, the import's included, whose banner names another
  version. `4.7.2` holds for `4.7.2.stable.official`, and `4.7` for every patch of it.

## Time limits

- `--silence S`: the shortest silence that ends an engine, in seconds, 300 by default.
- `--deadline S`: the most seconds one engine may run, printing or not, the import's included. No
  limit by default.
- `--memory-budget GB`: the most private memory one engine may hold, in gigabytes as a decimal
  such as `8` or `1.5`. An engine sampled past it is ended at once, and the run fails with a fault
  naming the engine, the memory it held, the budget and the suite it was running. Its unfinished
  share is reported as for any ended engine. Without it no engine is ended for memory.

Every run names the heaviest engine, such as `Peak memory: 2.10 GB (engine 2, in
res://tests/world_test.gd).` Memory is private memory, the figure Task Manager calls commit,
sampled about twice a second. On Windows it counts the engine and the processes below it. On Linux
it is the engine's own `RssAnon` plus `VmSwap`, and on macOS its resident size. A reading that
fails is left out, and a run with none prints no line.

## Suite options

- `--tests DIR`: where to look for suites, `tests` and `test` by default. May be given more than
  once.
- `--import`: import the project in an engine of its own before the suites. Without it, a project
  is still imported first [when it is out of date](#when-a-run-imports-first).
- `--order reversed` or `--order SEED`: the suites in reverse order of path or shuffled by a number,
  in one engine. It finds suites that depend on the order they run in. Suites needing a window run
  in a windowed engine of their own, first, and the others in a headless one after it. The order
  holds within each engine.
- `--order named`: the suites you name, in the order you name them within their engine. Suites
  needing a window run first, in an engine of their own. To replay a case that fails only after
  others, name the `suites` list of an engine from the result file. Then halve it until one suite
  before the failing one is left.

## Reuse options

- `--changed-only`: leave out the suites that passed on exactly the files their engine loaded, all
  of them unchanged. Every script is still compiled together, unless they compiled together
  cleanly on the same files last time.
- `--reach-also PATH`: a file or folder every suite depends on, for `--changed-only`. May be given
  more than once. A suite reading data from a folder that holds a `.gdignore` or a `project.godot`
  of its own names that folder here, because the engine leaves such a folder out and so does the
  reuse check.
- `--whole-tree`: run nothing, and print each script that makes suites depend on every file, as
  `path:line: argument`. Each line says how many suites reach it from their code and the autoloads.
  A `--changed-only` run also follows what each suite reached as it ran.
- `--times FILE`: deal the suites by the times in `FILE` and record what they took into it, in
  place of `.godot/gdharness/suite-times.json`. A missing file deals as no times would.

## Output options

- `--print-output`: print everything each engine printed before the verdict, as for a benchmark
  written as a suite and run by hand.
- `--verbose`: start every engine with Godot's `--verbose` to name a leak at exit, where the engine
  otherwise prints only two counts. The verdict counts the objects left alive by class and names
  the resources still in use, the project's own before its addons'.
- `--engine-arg ARG`: hand every engine of the run one entry of the flags `project_test`'s
  `engineArgs` takes, repeated for each entry. A flag and its value are two entries, so
  `--engine-arg --fixed-fps --engine-arg 60 --engine-arg --time-scale --engine-arg 20` runs every
  frame at 1/60 s of game time, twenty times faster. A fixed step makes the speed apply the same on
  every run, since headless frames are otherwise timed by the wall clock. A flag `project_test`
  refuses is refused here before any engine starts, in this option's words. That includes `--quiet`,
  which silences the lines the verdict is read from, and `--write-movie`. A pass kept for
  `--changed-only` counts only for the same flags. Under `--fixed-fps` a headless engine's game
  time runs ahead of the clock, so the run says that gdUnit4's timeouts and every game-time wait
  run out early.
- `--keep-slower-than SECONDS`: keep the log of each engine that ran a case slower than `SECONDS`,
  a plain decimal above 0 such as `10`, `2.5` or `.5`, in a passing run too. The time is gdUnit4's
  own, from the JUnit report. The run names each such case with its time, the engine,
  the engine's slot, the engine process's priority and the kept log, and the result holds the same
  as `slowCases`. A passing run keeps only the logs of those engines, and its directory holds a
  `slow-run` file. A later run removes a slow run's directory once five newer slow runs have kept
  one, and a failed run's once five newer runs have failed. Neither kind counts against the other,
  and a directory without the file, as an older release left, counts as a failed run. A line with
  no time, such as an older gdUnit4 prints, never counts as slow.
- `--result FILE`: write the run's result to `FILE` as JSON, for a gate that acts on more than the
  exit code. [The result file](#the-result-file) lists what it holds.
- `--runner`: print the path of the shipped runner and exit.

## When a run imports first

Without `--import`, a project is still imported first when a suite would run against what it no
longer holds. That is when one of these holds:

- It has no class cache.
- It holds a `.gdextension` and no `.godot/extension_list.cfg`. `gdharness setup` leaves it so,
  since it writes the class cache without importing.
- The cache does not list a class a script declares where the script declares it.
- An imported file's import is behind it, as after the file changed. `project_import status` names
  the same files.

## The pipeline cache

Each engine gets a `user://` of its own, so a game's saves stay apart from the player's. Godot keeps
its shader cache there, in `user://shader_cache`, and the Vulkan driver's pipeline cache in
`user://vulkan/pipelines.*.cache`. The editor's `.editor.cache` file is left out. Each engine starts
with the caches the project's last run left, when the same engine build made them, so a drawing
suite does not build every shader and pipeline again. A headless suite's engine draws nothing, so
it is given no cache and leaves none. The engines of a run seed at the same time,
since each links the kept set's files aside under the cache's lock and seeds from those after. A run's
shader files are hard links to the kept ones, or copies where a link cannot be made, and its
pipeline files are copies. The build
is the engine file's bytes, so a checkout that carries its own copy of the same Godot gets the seed
too. Each release whose record
reads differently keeps a set of its own, so a gate trying a newer release beside builders on an
older one does not undo either. The shader files of every run are kept in gdharness's cache
folder as a union: a run adds each shader file the kept set lacks, and a
file both hold at different sizes is the run's copy. Past 4 GB of shader files, a keep drops the ones
written longest ago. There is one set per project identity: the name
and user folder settings the engine picks `user://` by.
Two checkouts of one game, such as a fresh temporary folder each night, share one cache. A project
whose `project.godot` cannot be read is kept by its path. Each pipeline file is kept by name, and a
file the run's engine wrote replaces the kept one of that name whenever the bytes differ, since an
engine that refuses a seeded file after a driver update writes a smaller valid one. A file the run
was seeded with and its engine left alone leaves the kept one alone. Of two
runs at once, the keep that finishes last wins each pipeline file it wrote, so pipelines only the
earlier run built are built again by the next run. A project whose name or user folder setting
changed, in `project.godot` or `override.cfg`, is a new identity and gets no seed from the old
cache. A cache that no run has seeded from or kept for 30 days is removed. Deleting a project's
folder does not remove it. A game started with `savesIn` gives back its shader and pipeline files once
it ends and they are kept, unless a later start has claimed the folder.

## The result file

Every run writes its result to `.godot/gdharness/last-run.json`, beside the project's suite times.
`--result` writes the same to a file of your choice. A gate that keeps none of a passing step's
output can still read it there. It holds:

- `passed` and `seconds`.
- `problems`: every problem the output lists, one sentence each. An engine's is prefixed with
  `engine N:`.
- `suites`: each suite an engine closed, slowest first. Each has its `path`, gdUnit4's `seconds`
  and `verdict`, and the `engine` that ran it.
- In each suite, `loadSeconds` runs from the end of the suite before it, and `beforeSeconds` is its
  `before()`. Both are null when none of its cases began.
- `engines`: each engine, with the fields below.
- `logs`: the directory every engine's output is kept under.
- `slowCases`: present when `--keep-slower-than` was given and engines ran, empty when no case was
  slow. Each case slower than the limit, slowest first, has the `suite`, the `case` as gdUnit4
  printed it, `seconds`, the `engine` index, its `slot`, its `priority` and its `log`. `slot` is
  the engine slot's number, or null. `priority` is read from the engine's process while it ran: a
  Windows priority class such as `normal`, or the nice value such as `nice 0` on Linux and
  macOS. It is null when the engine ended before it was read. `log` names the kept file itself.
  Take the path from the field and never build it. `seconds` is exact, and the report prints it to
  the millisecond.
- `enginesAsked`.
- `slotsFree`: how many of the slots its lanes take were free as it began. Fewer than the lanes
  means the run said so and some engines started as slots came free.
- `dealing`: the lines the run printed about its deal.
- `wholeTreeReads` and `changedWhileRunning`: present only when a run has them. They say why suites
  that passed run again ([Leaving out what passed](test-dealing.md#leaving-out-what-passed)).

### Each engine

- `index` and `lane`.
- `startedAfter`: the seconds after the command started that it got a slot and began.
- `seconds`, and `dealt`, the seconds the times kept had it at.
- `startSeconds`: its start until gdUnit4 began, null when it never did or when it ran in an engine
  started for an earlier share. `compiledSeconds` is the part spent compiling its suites together,
  and for a share in a reused engine the time that share's suites took to compile.
- `passed` and `windowed`.
- `peakBytes` and `peakSuite`: the most private memory it was sampled holding and the suite it was
  running then. Both are null when its memory was never read.
- `suites`: the suites it was handed.
- `log`: the file its output is kept in.

`log` and `logs` are null once a passing run has removed them, except for the engines of
`slowCases`. A run that failed its import, or had nothing left to run under `--changed-only`,
writes empty `suites` and `engines`.

### Refused runs and unwritten results

A run refused before any engine started, such as one naming a suite that is not there, writes a
failed result with empty `suites` and `engines`. Its refusal is its one problem.

A run that cannot write a result file says which and exits 1, whatever its suites did. The file
would otherwise hold an earlier run's result.

A case's own time, as gdUnit4 prints it, runs from its `before_test()` to its `after_test()`. An
engine's start and a suite's load and `before()` are in the fields above, never in a case's time.
The run's closing lines also say what each engine spent starting.
