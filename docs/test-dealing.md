# Dealing and reuse

How a run shares suites between engines, what `--changed-only` leaves out, and how another tool
starts the runner. [Test runs](test-runs.md) is the overview.

## How suites are dealt to engines

A unit is what a run deals out: a whole suite, or a case or rows of a suite it splits. A lane is one
of the engines a run keeps going at once, up to `--engines`. A share is the units a lane's engine is
handed at one time. A gate is a script that runs the suites before a push or a merge.

What each case took is kept in `.godot/gdharness/suite-times.json`. A git worktree uses the main
checkout's copy. With `--times`, the times go to the file it names, and the run deals by that file
too. A suite's times are written as it closes, so a run killed part way keeps those of every suite that
closed. A gate that keeps a record of its own runs names it, so hand runs and benches
never change how the gate deals:

```json
{
  "res://tests/a_test.gd": {
    "seconds": 12.4,
    "cases": { "test_x": 5.1, "test_y": 7.0 },
    "rows": { "test_y": [3.4, 3.6] }
  }
}
```

`seconds` is the suite run whole, with its `before` and `after`. `cases` holds each function, with
the rows of a parameterised one added together. `rows` holds what each row of a parameterised case
took, from row 0.
A run that closes the suite replaces it.

### Missing and stale times

A case never timed is taken to cost the median of the cases that have been, or 0.02 s when nothing
has. Each run that writes the file drops a suite the project no longer has, deleted or renamed. It
also drops a case its suite no longer declares and takes its seconds off the suite's. A run that
printed only some rows of a case, because it was dealt them or cut short, keeps the old times of
the rest.

### Splitting a suite

A suite is dealt out case by case when it has more than one case and costs more than 10 seconds. It
must also cost more than an engine's even share of the run. That share is the cost of every suite
over the engines there is room for. An engine holding part of such a suite skips the rest. The run
names each suite it dealt out that way.

A suite within its share is balanced by the rest.

### Splitting a parameterised case

A parameterised case that costs more than that share by itself, with at least two rows timed, is
dealt out row by row. That holds in a suite of any number of cases. Each engine holding some of its
rows runs only those. The one holding the last row also runs any row the times do not know. A row
added since they were taken still runs once. A row removed since is dropped once an engine has
closed the suite and shown how many rows the case has now, so no engine starts for it.

The run names each case it dealt out that way. It fails when a row that any engine found ran in
none of them or in more than one.

### Keeping a suite whole

A suite declaring `const GDHARNESS_TOGETHER: bool = true` is never dealt out by case or by row. It
goes to one engine whole. Use it when its cases share work kept in the suite, such as a memoised
setup. Every engine holding part of it would do that work again.

The declaration counts from the suite or any script it extends, and the nearest one decides. A
suite can say `false` over a base saying `true`. A run over several engines names each such suite
it kept whole past that cost.

### How many engines start

Units are dealt slowest first, each to the engine with the least so far. Each engine then runs its
suites cheapest first, so its slowest suite does not run while the other engines are starting. A
run starts no more engines than the smallest of these:

- `--engines`.
- The machine's processors, or `--cores`.
- What it takes to keep each engine busy for as long as the slowest unit or an engine start,
  whichever is longer.
  A start counts 5 seconds, or more once the last runs showed slower ones. One more is added for
  each unit with a case never timed.

The median is only a guess at what an untimed case costs. It guesses worst for a suite just split
out of a slow one, and for every suite on a project's first run. A run held below `--engines` by
processors says so on its first line.

### Handing out shares

A run over more than one engine hands the suites out a share at a time, whether or not every slot is
free as it begins, so no engine ends while another holds a suite it has not started. The times kept
only order the suites and size the shares, and may overstate some, so no engine is dealt a fixed
part
of them. Where another run or tool holds some slots (a gate's export, say), the run also says how
many
were free.

Each slot it holds starts an engine on a share. An engine starts in each other slot as that slot
comes free. An engine that finishes its share while shares remain runs the next in the same
process, so a share after the first pays no engine start. A lane whose engine crashed or was ended
takes its next share in an engine started for it. When the engine crashed or was ended for printing
nothing, the suites of its share it never started go back to the deal and run in another engine,
once
each. The suite it was in stays a failure. A share ended by running out of memory or by the run's
time
limit is not dealt again.

Each share is judged on the lines the engine printed for it, with its own cases, failures,
timeouts and deadline. A share in an engine that ran out of memory fails and is not run
again. What the engine reports as leaked at exit is attributed to the share it ran last.

The run and the engine pass shares through the folder named by `--shares-in` (see
[Starting the runner yourself](#starting-the-runner-yourself)). A share in an engine already
started has no start time of its own, so its `startSeconds` is null and the start figures below
read only the engines that started.

### How big a share is

The windowed suites go out first. A windowed share is the slowest units that fit in six engine
starts' work, or in an even split of the windowed work left over the windowed engines the run may
have at once when that is less. So a small windowed set still reaches every windowed engine. The
split never goes under two starts' work, since a windowed engine has its own start to pay. A suite
longer than its share is a share of its own.

An engine start is read from the run's own engines: the seconds each took before its first suite,
which the run prints as "Before their first suite the engines spent". Until two engines have
shown it, a start counts what the project's last runs remembered, or 5 seconds when none is. The
middle reading of theirs and that count is taken (the lower of two middle ones), so one start, fast
or slow, never sets it alone.

A run whose engines showed a start keeps the lower middle of those starts in
`.godot/gdharness/engine-start.json`, beside the times. The file holds the last five such runs. The
next run counts engines by the lower middle of the five, so a few quick suites stay in one engine
when each start costs more than they do, and one run with a very slow start does not put a longer
run into one engine. A remembered start under 5 seconds counts 5. A run that started no engine
leaves the file as it was.

A headless share holds at least two engine starts' work while the run's first share held that
much, so small suites are dealt together and no share runs longer than the first. Each time the
run replaces an engine it says why, as in "engine 3 replaced: it is older than 300 s and ran its
last
share at 1.6 times its best pace". The other reason it gives is the fault the engine ended with.

An engine older than 300 seconds is replaced only once it has slowed, since some projects' cases run
at the same pace however long the engine lives. The pace of a share is the seconds its suites took
over the seconds the times expect for them. The engine is replaced when its last share ran at 1.3
times its best earlier pace or more. Shares expected to take under 10 seconds, or holding a suite
with
no recorded time, do not count, and the last counted share stands for them. With fewer than two
counted shares, an old engine is replaced as soon as it is old.

The shares shrink as the work runs out. A slot freed partway through takes on part of what is
left, rather than a part fixed when the run began. Once everything is handed out, the run stops
waiting for slots.

In a run with both timed and untimed suites, no share holds both, since a suite with no time may
be slow. Untimed suites share with each other, at most half of those left divided by the engines,
so their shares shrink to one suite each. For windowed suites the engines are the windowed ones the
run may have at once.

## Leaving out what passed

`--changed-only` leaves out every suite that passed last time on inputs that are all unchanged. It
runs the rest. A gate can pass it, because a suite is left out only when the files it ran on are
the same to the byte. A file whose size and times on disk are unchanged is taken at the digest kept
in `.godot/gdharness/input-digests.json`, so only a changed file is read again. Every script is
still compiled together in an engine of its own. A script that no longer compiles fails the run
even when every suite is left out.

That engine is left out too when nothing changed since the scripts last compiled together cleanly.
That means the suites and every class the cache lists, with all they reach, the same to the byte. A
run with nothing to run then takes no engine slot and waits for none.

When such a run records a pass for a suite that depends on every file, it names the read that did
it, as `--whole-tree` does: the script, the line, the argument and how many of the suites recorded
in this run it reached. At most five reads are named, the one behind most suites first. The result
file holds the same lines as `wholeTreeReads`.

A suite that passed runs again next time when one of its inputs changed while it ran. The run ends
by naming each such file, the script line that reads its folder, and how many of the suites that
passed it cost. At most five are named, and the result file holds them as `changedWhileRunning`.
What gdharness writes in `.godot` is no input, even to a suite that reads the whole folder.

### Recording a pass

A suite is recorded as passed only when its engine raised nothing outside any suite and none of
its inputs changed while it ran. The suites that passed are kept with their inputs in
`.godot/gdharness/suite-passed-2.json`, beside the times. The number is the file's format. The
worktrees
of a repository share the file, and a run on an older release then writes to a file of its own.

A suite dealt over several engines is recorded share by share, as each engine ends. A share is
the cases, or the rows of a case, one engine ran. The next `--changed-only` run runs only the
shares not yet recorded, so a run cut before its last engine ends still counts what passed. Once
the shares cover every case, the suite is recorded as passed whole. A share whose own inputs
changed is forgotten.

A suite that is still running keeps its finished cases and rows too, so a run killed part way
through a long suite runs only what is left of it. The engine writes down what it has loaded about
every two seconds, and only cases that ended before such a record are kept. Once a case of the suite
fails, raises an error or leaves orphans, nothing of it is kept. It is never recorded as passed
whole
while it runs, since its `after()` is still to come. These cases wait in
`.godot/gdharness/suite-halfway.json` until the next `--changed-only` run takes them over.

A run of chosen cases, such as `suite.gd:test_one`, records no pass for the suite, since the rest
of its cases did not run. A failing case still removes the pass its suite had. A run that cannot
write that file fails, because the file would go on keeping a suite that failed as passed.

### A suite's inputs

A suite's inputs are what its engine recorded for it as the run went:

- its own script
- what the autoloads loaded
- every path a loader was asked for while the suite ran
- every project script the engine compiled then without asking a loader

From those files the inputs are followed further:

- the scripts each one preloads or names
- what each one loads by a literal or constant path
- the paths a scene or resource names
- each resource's `.import` and `.uid` files
- the whole of any addon reached

A constant may be inherited, belong to another class (`Main.MUSIC`), or be built from literals and
constants joined with `+`.

### Loads the cache answers

The engine answers a load of a resource it holds from its cache without asking any loader. gdUnit4
loads every suite of an engine, with all they preload, before the first one runs. So a load the
cache answers is never recorded.

A suite loading by a path worked out at run time therefore has more inputs. They are the project
files the cache held as it began, other than the engine's suites. With a literal or constant prefix
(`SOUNDS + take + ".ogg"`), only the files under that prefix count.

The cache holds a resource only while something refers to it. What an earlier suite loaded and let
go is not among a later suite's inputs, because loading it again asks a loader.

### Files read at run time

A file read, listed or asked about (`ResourceLoader.exists`) by a literal or constant path is an
input. One missing then counts as changed when it appears.

A path joined at run time onto a folder the script names makes every file under that folder an
input. Examples are `FOLDER.path_join(name)`, `FOLDER + name` and `"res://data/%s.json" % name`. One
read by any other path computed at run time, or a `uid://` preload, makes every file in the project
an input. A `user://` path is never one.

A check or listing by any other computed path reads no file's content. Examples are
`FileAccess.file_exists`, `ResourceLoader.exists` and `DirAccess.get_files_at`. Such a call makes
the
names of every file and folder in the project one input. It changes only when a file or folder
comes, goes or is renamed.

### Paths held in names

A path can come through a name. A local set once and never again holds what it was set to. A
parameter holds what every call that can reach its function passes it, or its default. The trail is
followed through any number of functions.

A function that calls itself with its folder parameter and a name joined under it walks that folder.
Everything under the folder the other calls pass is then an input. A loop over such a function's
list
reads those files too, where the function only fills the list with paths and returns it. A path a
function of the same script returns is read from what it returns.

### Calls that reach a function

A call can reach a function from the function's own script, its bases and the scripts extending
it. From any script, it can come through a class, an autoload, a preloaded script, or a variable
typed as one of those. A call through an untyped variable or an expression could be to any
object, unless it passes an argument count the function cannot take.

A function also named without a call could be passed anything. That covers one handed on as a
`Callable`, called by name through `call()`, or named as a scene's method. So could a name a lambda
in the function takes, or a `match` binds again.

### Inputs of every suite

Every suite also has these inputs:

- `project.godot`
- the gdharness version and runner
- the engine executable's path past every link, size and modification time
- what each file named with `--reach-also` holds, wherever it lies
- all of gdUnit4, an addon the runner loads

So checkouts reaching one engine install through junctions of their own, with the records copied
between them, keep each other's passes. That holds at any depth, with the `--reach-also` files
inside them or outside.

## Starting the runner yourself

`gdharness test --runner` prints the path of the shipped runner, `listed.gd`, for a tool that starts
an engine on it directly. It is started with `-s <path>` from outside the project. It takes
gdUnit4's own options, then these after `--`:

- `--suites-in FILE`: the suites to run, one `res://` path a line, in order.
- `--skipping-in FILE`: the cases to leave out, one `res://a_test.gd:test_x` a line, each for that
  suite alone (inherited cases included). Any other line is passed to gdUnit4's `-i` as it is.
- `--html-report-off` and `--junit-report-off`: no HTML report, and no JUnit report.
- `--compile-together`: compile the suites together before running them, with every script they
  reach, so every one of those that does not compile is named. The run's compile check compiles the
  game's other classes, in an engine of its own.
- `--expected-out FILE`: write each suite's `GDHARNESS_EXPECTED_ERRORS` and
  `GDHARNESS_EXPECTED_WARNINGS` there, as JSON under `errors` and `warnings`.
- `--shares-in DIR`: take more shares after the first. As each share ends the runner prints
  `gdharness share ended <n> exit <code>` and waits for `DIR/next-<n+1>.txt`. The file holds the
  arguments for the next share, one a line, as they follow `--` here, or `stop` to exit with the
  code of the share that ended.

### Inherited cases

The runner files every case under the suite it was found in. gdUnit4 alone files a case under the
script declaring it. Its reports then leave out every case a suite inherits. An inherited
parameterised case also runs as a suite of the base's own, outside the suite that inherits it.
