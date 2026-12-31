# Headless engine calls

The calls that start one engine each: operations, reads and writes with no editor.
[How it works](architecture.md) lists the other pages.

## Headless operations

One engine per call: `godot --headless --log-file <temp> --path <project> --script <operations.gd>
<operation> @file:<params.json> <answer.json>`. Arguments are camelCase in the tool call and
snake_case in the file the engine reads. The answer is the JSON object the script writes to the
answer file. The engine's warnings and errors, and the script's own `[ERROR]` lines, come back under
`engine_messages`.

### Why the answer is a file

The project's autoloads run after the operation and print to the same stdout. An autoload printing a
dictionary in `_process` could replace an answer read as the last JSON line. With a file, a run that
wrote no answer has failed, whatever its exit code.

A run that wrote one and then exited badly still answers, as when an autoload quits with a code.
`engine_after_answer` then says how it ended, because the write it reports has happened.

### Messages after the answer

Godot starts the project's autoloads in every script run and has no switch to leave them out. So an
operation always runs them once it has answered. The script prints `[gdharness] answered` on stderr
when the answer is written.

What the engine reports after that line comes back under `engine_messages_after_answer`, with a note
saying whose it is. Mixed into `engine_messages`, a failing autoload's errors would ride on every
settings read and look like the read failing.

### Operations that wait for the autoloads

Some operations compile the project's scripts. They are `check_scripts`, `create_script`,
`modify_script`, `run_editor_tool`, and the scene, resource and animation reads, which load the
scripts a file names. They run on the first frame instead of in `_init`, after the autoloads have
entered the tree. Before then the engine does not know an autoload's name. So every script naming one
would fail to compile with "Identifier not found".

Such an operation prints `[gdharness] waiting for the autoloads` in `_init` and `[gdharness] begun`
when it starts. What the engine reports between those lines comes back under
`engine_messages_before_operation`. An engine that ends before the second line never ran the
operation, and the answer says so.

### Errors in the operations script

An error raised inside the operations script itself refuses the answer. The engine hands the
faulting function's caller a default value and exits 0. So the answer would lack whatever that
function would have given.

### The engine's own log

`--log-file` keeps that engine out of the project's `user://logs/`. Godot renames `godot.log` when a
process starts. So on a project with file logging on, a boot would rotate a running bench's log out
from under it. The bench would keep writing at its old offset. That leaves a zero-filled gap after
the operation's few hundred bytes.

These runs answer one question and exit. So their log goes beside the parameters instead.

### Which engines keep their logs

The same holds for every short-lived engine gdharness starts to answer something. These are the
operations and `project_export`, which reads its own output off the process and reports it.

A game and an editor are the point rather than a means. They write where the project keeps its logs.
A run's log is the run's. `project_test` is neither. Its whole `user://` moves to a directory of its
own, so a suite that saves a game cannot write into the saves somebody plays.

### A stale class reference cache

An import and an export start the engine as the editor. Godot crashes as such a run exits when the
editor's class reference cache is stale. The cache, `editor_doc_cache-<major>.<minor>.res` in the
editor's cache folder, is keyed on the exact build. Two patch releases of one minor version, such as
4.7.1 and 4.7.2, each leave the other a stale cache.

The thread that reads the cache hands the rebuild to the main thread as a deferred call. The editor
frees the class reference as it is torn down. The deferred call runs after that. By then the run
has done its work and written a fresh cache. So the next run is clean.

### Retrying after that crash

When an import or an export ends badly after a cache in that folder was written during the run,
gdharness runs it once more. It says why under `docCacheNote`. Windows reports the crash as an
access violation, 0xC0000005. A runtime that keeps only the low byte of an exit code, as Bun does,
reports it as 5.

On macOS the engine's crash handler prints the signal, and the process then exits 0. So a run whose
output holds that report counts as ending badly too.

## Reading settings

`project_settings get` reads like a look at a config file and is not. It starts an engine, so a
setting nobody wrote into `project.godot` still answers with the default the engine registers.

### The disk or the editor

The engine it starts reads the file. An open editor holds a different reading, including changes
nobody has saved. `project_settings get` takes `from` to choose between them.

- `disk` is the default and the only reading a CI job can use. It needs no editor, and any
  machine reproduces it.
- `editor` costs no engine start and answers what the editor holds.

Asking for `editor` with no editor connected is refused rather than answered from the file. An answer
that silently changed its source cannot be told from the one the caller asked for. Both readings run
their values through the same serialiser. So a `Vector2` is spelled the same either way, and the two
can be compared. Only reads take the argument, since a write goes to the file either way.

## Reading scenes and resources

`scene_tree` and `resource_edit read` offer no such choice, because the editor reads them from the
file as well. They go through `scene_file_reads.gd` and `resource_reads.gd`. The editor's tools call
them, and an operation runs them when no editor serves the project. Only the editor's answer says
whether it holds unsaved changes to the scene. The headless answer carries `readBy` instead.

### A scene is read, not instantiated

A scene is read off its `SceneState`, with each instanced scene laid where it is instanced. It is not
instantiated. Instantiating outside the editor runs every node script's member initialisers and
`_init`. So a read would run the game's code on every node.

The read matches entries to nodes as instantiating does. An entry may set values on a node its source
scene has since renamed or moved. That entry is found by the node's `unique_id`, among the nodes
owned by the nearest instance above it. The node keeps its new name.

`SceneState` does not give scripts the ids, so they are read from the text of a `.tscn`. A binary
scene's entries are matched by path alone.

### Editable instances and stored properties

`SceneState` does not give scripts its list of editable instances either. That list is read off the
scene's `_bundled` dictionary, from the scene being read and the scenes it inherits only. Those share
its root. A scene instanced below lists the instances its own root keeps values for.

The stored properties come from a bare node of each engine class with the file's values set on it.
What a node lists depends on its values. Some setters also set others.

### Resources inside a file

A resource kept inside a file is found among what the file holds. Its path looks like
`res://hero.tscn::Animation_jump`, the path a property holding one is answered with. The engine loads
such a path only while the file is cached, and a read loads it uncached. The server takes the id off
before the project boundary judges the path, which is a file's.

### Animation reads

`scene_animation read` and `read_states` share `animation_reads.gd` the same way. The editor hands it
the node from the scene it opens. With no editor, the operation builds a bare `AnimationPlayer` or
`AnimationTree` from the properties `scene_file_reads.gd` reads for that node, with its script left
off. So the libraries and the tree root are the ones the file stores, and no script of the scene runs.

## Headless writes

A read with no editor uses the reading code above. A scene or resource write runs the editor
addon's code instead. With no editor, `editor_tools.gd` runs the editor addon's own `scene_*.gd`
tools, `animation_tools.gd`, `animation_states.gd`, `animation_blends.gd`,
`resource_tools.gd` or `theme_tools.gd` in a
headless engine. They are preloaded from beside the operations in the package. So a write passes the
checks the editor's does and answers in its shape, with `writtenBy` (or `readBy`) added.

### Undoing what scripts did

A write cannot avoid instancing the scene the way a read does. Outside the editor, instancing runs
every script. The editor gives a script that is not a tool a placeholder. So `scene_settling.gd` and
`headless_check.gd` put back what such scripts did.

On opening, each node with such a script is compared with what the file stores for it. A difference
goes back to the file's value. Where the file does not set it, it goes back to what the node would
load with. That value is read from the files of the scenes it is instanced from. On writing, a node
the tool changed through such a script has every other property put back to what it held before.

### Nodes without such a script

A node with no such script is left alone. A script runs on its own node as the scene loads. Anything
else a pack changes, the editor's pack changes too. An example is a Control gaining its grow
directions from the setter of `anchors_preset`.

### Embedded resources and rounds

After the save, the embedded resources that carry a script are compared with the file's text before
the write. So is the main resource of a resource file. They are put back the same way.

Putting one property back can run a setter that changes another already put back. So a scene is
packed and put back again until nothing differs, for up to four rounds. A resource file gets one.
What still differs then is refused, with the file restored. So is a scene whose script did not
compile, which the engine instances without it.

### Lines that do not count against a write

A line that only restates a property's default does not count against a write. The engine reports no
default for an export initialised by a constructor call, such as `PackedStringArray()`. So every save
writes one, the editor's too. That default is read from the declaration in the script instead.

Nor does a line the saver writes another way. A file written by hand may set a default outright,
which the saver leaves out. It may spell a value as `3` where the saver writes `3.0`. So the texts
before and after are compared as the values they read as. A missing line reads as the default.

### UIDs in a headless save

A headless save also writes back the uid the file had, and the uid on each external resource it
names. An engine with no editor's file system drops them, since only that tells the saver a path's
uid. A reference gets the uid the uid cache holds for its path and no other.

- A uid the cache does not know warns on every load. Each engine start adds the uid of every file
  to the cache, so that happens only for a file made and referred to inside one engine run.
- A uid the cache gives another file loads that file. That happens for the original of a scene
  copied whole.

A file left to be named by path for the first reason is listed under `namedByPath`, with
`project_import refresh_uids`. That import pass gives the cache its uid. A suite run and the server
run the same import pass. Each hands in how the engine is started. Each headless call is an
engine of its own. So the list gathered in a static on `scene_file.gd` holds that call's saves alone.

### Library files and open editors

An animation library kept in a file of its own is saved beside the scene. It is refused when it, or
a resource it embeds, carries a script that is not a tool. Nothing compares that file with its text.

An editor of the project that is running but has not reached this server holds its own copy of
anything it has open. Saving that copy would put back what the engine wrote. So a write waits for it
to connect instead.

### Export presets

`project_export add_preset` writes `export_presets.cfg` from an operation in `export_presets.gd`. It
writes the keys the editor's Export dialog writes for a new preset. The exporter fills every platform
option the file leaves out with its default.

An open editor is the one reader this misses. Godot reads the file when the editor starts, and again
only when an export platform comes or goes. So the editor does not list the new preset. The next save
of its Export dialog writes its own list over the file.

The answer says so when an editor is connected. An export through `project_export run` starts an
engine of its own, which reads the file.

### Android devices

`project_export deploy` and `device_log` run no engine. They call `adb`, looked for under
`ANDROID_HOME`, `ANDROID_SDK_ROOT`, `PATH` and the standard SDK folder. The package name is the
preset's `package/unique_name`. Only lines logged by that app's user id are read, which takes a
device whose `logcat` has `--uid`. The first call starts adb's own server, which keeps running.
Neither has run on a real phone.

### Export templates

Whether templates are installed is read per platform, from the files in the engine version's
templates directory. That directory holds whichever platforms were installed into it.
