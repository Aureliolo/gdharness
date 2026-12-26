# Suites

What counts as a suite, and what one can declare and use. [Test runs](test-runs.md) is the overview.

## Which suites run

A suite is a script under one of the test directories whose chain of `extends` reaches
`GdUnitTestSuite`. The chain may name a class, a `res://` path or a path relative to the script.
The suite also declares a function starting `test_`, or inherits one from a script of the project.
Those functions are the cases it is expected to run, which is how a case that never ran is noticed.

A case, a row or a whole suite skipped with `do_skip` never ran either, though gdUnit4 prints it
passed and exits 0. The run fails and lists each skip with its `skip_reason`, and a suite skipped
whole is listed case by case. `project_test` answers them under `casesSkipped`. `gdharness test`
counts only the cases that ran. No option allows a skip. Both tools take each reason from the JUnit
report gdUnit4 wrote, as it wrote it. A run that wrote no report is failed for that, and lists no
skip.

A project keeps folders out of every search by listing them in `gdharness/tests/not_searched`, a
`PackedStringArray` of `res://` paths in `project.godot`. Benches written as suites and run by hand
go there. A suite in such a folder still runs when it is named, or a folder at or inside the listed
one is. `project_test` reads the same setting.

```ini
[gdharness]

tests/not_searched=PackedStringArray("res://test/bench")
```

## Preparing the game before any suite

Something every suite needs in place before the first one runs goes in a gdUnit4 session hook. It
might be a root node of the game's own, or a pace the game's clock runs at. The runner leaves the
project's hooks on. Each engine calls the hook's `startup` once before its first suite and its
`shutdown` once after its last.

A hook extends `GdUnitTestSessionHook` and is registered in gdUnit4's settings dialog. The dialog
keeps it under `gdunit4/hooks/session_hooks` in `project.godot`:

```gdscript
class_name GameRootHook
extends GdUnitTestSessionHook


func _init() -> void:
    super("Game root", "Adds the game's root before the first suite.")


func startup(_session: GdUnitTestSession) -> GdUnitResult:
    var tree := Engine.get_main_loop() as SceneTree
    tree.root.add_child(preload("res://game/root.tscn").instantiate())
    return GdUnitResult.success()


func shutdown(_session: GdUnitTestSession) -> GdUnitResult:
    return GdUnitResult.success()
```

A hook that answers with `GdUnitResult.error` fails the run, because gdUnit4 prints that answer as
an engine error that no suite declared.

## Waits, tweens and input in a suite

The tests addon, `addons/gdharness_tests`, which `gdharness setup` installs, has three classes for
the things a suite waits on or presses.

### `GdhWait`

- `GdhWait.until(tree, done)` asks `done` once a frame and awaits until it answers true. It answers
  false after 30 seconds (or the bound it is given), so something that never ends fails the case by
  name.
- `GdhWait.still(tree)` awaits three frames in a row with no tween running.
- `GdhWait.frames(tree, n)` awaits n frames.

### `GdhTweens`

- `GdhTweens.step(tree, seconds)` moves every running tween on by that much, as frames would.
- `GdhTweens.past(tree, seconds)` steps one frame further, for a case about what an animation
  leaves when it is over. A step ending exactly where the last tweener ends leaves the callback
  after it unrun.

A wait on a timer of an animation's length races the animation. The engine counts a tween's time in
frame deltas, so on a machine running other engines the timer ends with the tween still going.
Asking once a frame, or stepping the tween, holds however slowly the frames come.

### `GdhEvent`

`GdhEvent` builds events, each pressed unless told otherwise. Hand one to
`Input.parse_input_event`, or to a control's own `_gui_input`. The events are `click(at)`,
`release(at)`, `wheel(at, up)`, `motion(at, moved, held)`, `key(KEY_SPACE)`, `pad(JOY_BUTTON_A)`,
`axis(JOY_AXIS_LEFT_X, value)` and `action("jump")`.

`GdhEvent.press_and_release(event)` hands a press to `Input`, then the same event let go, and
flushes both. A press never let go stays held for every later suite in the same engine.

## What suites cost, by function

`gdharness test` runs suites as a script. The engine's script profiler only sees a scene, so it
cannot say where a tier's time goes.

`editor_run start` with `suites` plays them in the tests addon's suites scene through the same
runner. It takes the same paths as `project_test`. Then `editor_run profile` names what each
function cost:

```text
editor_run start    suites ["tests/house"], headless true, profile true
editor_output       until running is false
editor_run profile
```

The run quits with gdUnit4's exit code. A suite that needs a window needs `headless: false` here
too.

### Game code

For game code rather than suites, a scene can step its work one call a frame with
`GdhBench.each_frame(tree, most, step)`. It stops early when `step` answers false. It answers
`steps` and `ms_each`, the step's own time on average.

The profiler names only so many functions a frame, so work played inside one frame comes back
mostly unnamed. One step a frame names them all.

## Errors and warnings a suite expects

A suite that prints an engine error on purpose declares it, with its exact text, in a constant:

```gdscript
const GDHARNESS_EXPECTED_ERRORS: Dictionary = {
    "before": ["the save folder is missing"],
    "test_rejects_a_bad_file": ["Could not parse broken.json"],
}
```

The keys are case functions, or `before` and `after` for the suite's own hooks. The text is what
follows `ERROR:` and its space on the line. Each text listed accepts one such line, so a case
printing it twice lists it twice. A parameterised case declares what one row prints.

A declared text the case does not print fails the run too, since the case no longer reaches what it
was written to test.

There is no way to accept errors across a whole run. gdUnit4's own `report/godot/script_error`
setting decides only which errors fail a case. An error a case meant to raise with `assert_error` is
declared like any other.

### Which case an error belongs to

An error counts as the case's that was running when it was printed. One printed after a case's
verdict counts as that case's while another case follows. What a case leaves for a later frame
prints there. Once the last case is done, it counts as `after`'s.

### Warnings

An engine warning printed while a suite runs fails the run the same way. Godot answers some refused
changes with nothing but a warning. A suite that prints one on purpose declares it in
`GDHARNESS_EXPECTED_WARNINGS`, keyed the same way, with the text after `WARNING:` and its space. A
text declared as an error does not accept a warning, or the reverse.

A warning printed outside every suite fails the run as an error there does. It comes from an
autoload, a session hook or the game's own code, and no suite can declare it. A warning the
`--import` engine prints fails the run too.

### Warnings about the machine

A warning outside every suite that the engine's platform layer or a rendering driver raised is about
the machine and is not judged. Its `at:` line names a file under `platform/` or `drivers/`. A
windowed engine on a macOS runner's virtual GPU warns this way that it is switching to ANGLE. So
does an engine falling back to another rendering driver.

### In `project_test`

`project_test` judges a run's errors and warnings by the same declarations. It names what fails the
run under `undeclaredErrors` and `declaredNotPrinted`, a warning marked `warning: true`.

## Suites that need a window

A suite declaring `const GDHARNESS_NEEDS_WINDOW: bool = true` runs in an engine with a window, since
a headless engine delivers no input events. So does one calling gdUnit4's `scene_runner` that
declares nothing, which is a guess. A suite that uses the scene runner only to stand a scene up and
read it declares `const GDHARNESS_NEEDS_WINDOW: bool = false` and runs headless. The declaration
counts from the suite or any script it extends.

Either declaration can name a constant of a class the project declares, such as
`const GDHARNESS_NEEDS_WINDOW: bool = GameFixture.NEEDS_WINDOW`. That constant must itself be `true`
or `false`. A declaration gdharness cannot read refuses the run and names the suite.

A project whose scene runner suites pass headless turns the guess off for every suite. It sets
`gdharness/tests/scene_runner_needs_window=false` in `project.godot`. Then only a suite declaring
`true` gets a window.

### The accessibility tree

Godot builds the accessibility tree only for a screen reader or with `--accessibility always`. A
suite declaring `const GDHARNESS_ACCESSIBILITY: bool = true` gets a window and an engine started
with that flag, in `gdharness test` and `project_test` alike. It is read like the window constant,
from the suite or a script it extends, or from a class constant. A suite declaring it beside
`GDHARNESS_NEEDS_WINDOW` false is refused.

The flag holds for the whole engine, and a suite that never asked for it can print engine errors
under it. So `gdharness test` runs the suites declaring it in windowed engines of their own, apart
from the other windowed suites. `project_test` runs one engine, so every suite in it runs with the
flag.

The engine sends a control `NOTIFICATION_ACCESSIBILITY_UPDATE` only once something has asked for
the tree. On Windows the run asks once through UI Automation, as a screen reader does, before the
first suite starts. A run that could not ask prints why, starting with
`gdharness could not ask for the accessibility tree`.

### The windowed engine

The windowed suites run in windowed engines, which start first, count toward `--engines` and run
nothing else. Elsewhere than Windows there is one, since every window shares one display, where two
windows contend for the focus. On Windows there are up to three, as many as the windowed suites keep
busy, each on a hidden desktop of its own, so its focus, input events and window size are what it
gets alone. They share the one GPU. Three ran a game's 75 pixel-reading suites in 15 minutes against
36 on one, and failed nothing one engine passed. Twelve at once left a game's GPU copies unfinished.
A suite elsewhere than Windows sees the machine's real screen size, scale and keyboard layout, and
runs slower for drawing frames.

### After the windowed engine

Once a windowed engine ends, a headless engine follows it in the same slot without giving the
slot back. It is dealt as though it began then, so a few quick windowed suites never leave a slot
idle. A windowed engine takes further windowed shares of its own kind but no headless one, since its
display flags belong to the windowed suites. With `--engines 1` the run is that one slot, the
windowed engine and then a headless one. On a machine with room for fewer engines than asked for,
the slots run one after the other. The line announcing the run says so.

An ordered run (`--order`) is one engine, or two when it mixes the kinds: a windowed engine for the
suites needing a window and a headless one after it. Each keeps the order of the run within it.

### How the windowed engine runs

The windowed engine runs without `--headless`, at the size `project.godot` gives its viewport. Like
every other test engine, it uses the Dummy audio driver.

On Windows it runs on a desktop of its own, so its window never appears on the desktop in use or
takes its focus. That desktop has no compositor, so a layered window fails there once it has been
shown again. [The window station](install.md#the-window-station) says how a game can tell. The
headless engines run there too, since an engine that fails to start shows a modal alert even with `--headless`.

Elsewhere it uses the display there is. On a CI runner with none, run it under `xvfb-run`.

gdUnit4 minimises its window as the runner starts and after every suite, and a minimised window
draws nothing. So the runner puts the window back before each suite begins.

### Windows in `project_test`

The `project_test` tool reads the suites the same way. A run whose suites all need a window, or all
do not, is one engine, with a window if they need one, started as above. A named set mixing the two
kinds runs as two engines, the windowed suites with a window and the others headless, one after the
other, and the answer is the sum of both with `engines` set to 2. The answer's `windowNote` names
the suites that needed a window. On a machine with no display the run stays headless, and the note
says so.

### macOS runners

On a GitHub macOS runner, Metal under Forward+ often prints `timeout waiting for fence` in a
windowed engine, which fails the run. Mobile, Compatibility and the Vulkan driver do not. A Forward+
project can set `rendering/rendering_device/driver.macos` to `vulkan`.
