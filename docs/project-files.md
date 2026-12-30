# The project's files

Renames and moves, fetched assets, the class cache, the project's warnings and names, and
what boots and walks leave alone.
[How it works](architecture.md) lists the other pages.

## Renames and moves

### Renaming a class

`script_edit rename` reads the project's files itself, through its own GDScript tokenizer in
`src/gdscript-regions.ts`. For every occurrence of a name, the tokenizer tells code from a string, a
comment, a `##` doc comment or a node path. The other `src/gdscript-*.ts` modules read
declarations, occurrences, call sites and functions on top of it.

A class is renamed from that alone. A bare identifier in code can name only a global class. The
exceptions are a script that declares something of its own by that name and a word that follows a
dot. Both are left for a person.

### Renaming a member

A member needs the analyser, since which `say` is meant in `thing.say()` depends on the type of
`thing`. So its uses come from the editor's language server. The server first takes the references
of the topmost declaration. Then it asks `textDocument/definition` at every other occurrence in
code.

The second pass is needed because Godot 4.7 answers for the overridden method when asked at an
override's declaration. A call inside the overriding class, or on a value typed as it, is in neither
answer. A definition answer with more than one place means the analyser cannot type the value. That
occurrence is left.

### After a rename

Every change is written or none is. Afterwards an open editor is told to read each changed file
again, including a moved script's old path. That is what makes it drop the old class. A scan alone
picks up a class that has appeared and keeps one that has gone.

With no editor, the class cache is rebuilt, and the UID table too when a script moved. Then the
changed scripts are compiled in a fresh engine.

### Moving a file

`resource_edit move` (`src/file-move.ts`) rewrites paths the same way for any file or directory. The
file's `.import` and `.uid` move beside it. Like the rename, it reads and writes the files itself. A
scene or resource saved as `.scn` or `.res` cannot be rewritten and is refused.

### Copying, deleting and replacing

`resource_edit copy`, `delete`, `replace` and `write_text` (`src/server/project-files.ts`)
read and write the files themselves, then settle as a move does. A copy is planned as a move, so
what the copied files say of each other points at the copies. It takes no `.uid`, so the engine
gives it its own, and it drops a copied `class_name`.

A delete asks the engine what refers to each file that goes, with those files left out as
referrers. A `.scn` or `.res` naming one counts too.

### Repairing a move made elsewhere

`resource_edit repair` (`src/server/project-reports.ts`) takes the references to files that
are not there, and the ones a uid finds elsewhere. A uid proves where the file went. Failing that,
one file of the same name does. Two files of that name prove nothing, so both are listed. The
proven moves are then rewritten as `resource_edit move` rewrites them, without moving a file.

The same pass over the project answers `unused` and `map`. `unused` is what nothing reaches from
`project.godot`, the config and data files, addons, tests and editor scripts. A path built in code
cannot be followed, so it answers candidates.

### Telling the editor about a move

An editor serving the project is then told what moved, as its own FileSystem dock tells itself.
Cached resources take over their new paths. Open tabs are renamed and read again. The settings the
move rewrote in `project.godot` are taken from the file, as they are after a rename that moves an
autoload's script. Each of those holds an old path the editor would otherwise save back.

The editor keeps a tab's path twice, on the scene's root and in its own list of scenes. A script can
set only the first. Reading the tab again renews the second. With no editor, an import pass rebuilds
the UID table and the class cache. Then the changed scripts are compiled.

## Fetched assets

`project_import search_assets` and `fetch_asset` use the APIs of
[Poly Haven](https://github.com/Poly-Haven/Public-API/blob/master/ToS.md) and
[ambientCG](https://docs.ambientcg.com/api/), whose assets are CC0. Nothing is asked of either
until one of these is called, and a request carries the name `gdharness` and what was asked for.

A download is https only and at most 256 MiB, packed or unpacked. It goes into a folder that did
not exist. Only image, sound, model and text files are kept, and an archive naming a path outside
its folder is refused whole. `SOURCE.txt` beside the files names the source and licence.

## What a call changed

Every call that writes the project's files is kept as one change: each file it added, changed or
removed, as it was and as it became (`src/history.ts`). Calls that overlap on one project are kept
as one change. `resource_edit history` lists the changes and compares one with the files now.
`resource_edit restore` puts its files back. It writes nothing when a file changed after the call,
unless `overwrite` is true. A restore is a change of its own.

Reading every file around every call costs seconds in a large project, so a call does not
(`src/recording.ts`). Read before the call are the files and folders its arguments name,
`project.godot`, `export_presets.cfg` and the audio bus layout. A rename, a move and a replacement
read each other file they rewrite as they come to it. A watch on the project names every other
file written during the call. Such a file is listed with `earlierContent: not kept`, and a restore
leaves it as it is. When the watch loses events, the change says `othersMayBeMissing`.

Git is the history of a project. This covers what git does not hold: a project without git, a file
it ignores or does not track, and the uncommitted work a call wrote over.

The copies are in `history` under gdharness's cache folder, never in the project. A project keeps
200 MB of them for 14 days, and its newest change whatever its size. A file over 8 MB is named
under `tooLargeToKeep` and not copied. A `.uid` or `.import` file written by the engine, with its
own file unchanged, is left out.

With an editor serving the project, each change is also a step in its undo history, named for the
call. Ctrl+Z writes the files back and Ctrl+Shift+Z puts them again, or Cmd+Z and Cmd+Shift+Z on
macOS. The step is in the editor's
global history, since reloading a scene clears the scene's own. It leaves the files alone, with a
warning, when one of them changed since or has unsaved edits open.

## The class cache

### What the editor has not seen

`project_import refresh_classes` is the one headless call that also asks the editor which classes it
holds. It asks when an editor is connected and open on the same project. Rewriting the cache does
not reach the list a running editor already loaded. So a class it cannot resolve stays unresolvable,
and the rebuild still answers `added: []`.

Any such class comes back under `unseenByEditor`. `classesUnchecked` says so when the editor would
not answer, because a check that goes quiet on failure reads like a clean project. `editor_rescan`
reports the same two after its scan.

A class the editor holds compiled from an older text of its file comes back under
`heldBehindInEditor`. `heldBehindUnchecked` says why when the editor would not say.

### What a scan writes

The scan also writes `.godot/global_script_class_cache.cfg` from the list the editor holds. So that
file follows the editor rather than the project. A class the editor cannot resolve drops out of the
file. The next fresh engine, CI run or clone then starts from the narrower list.

Reading the file after a scan says nothing the editor has not already said. That is why
`unseenByEditor` is the whole answer.

### Engines wait for a scan

The write lands a frame after the editor stops reporting the scan, measured on 4.7.2. An engine
reads the file as it boots. So an engine started during the scan, or in that frame, resolves no
global class at all.

Every engine the server starts on a project therefore first asks an open editor with the addon's
`scan_status`. That covers a run, a boot check, a test run, a headless operation and the import
pass. The engine waits out a scan or import in progress. Then it waits until the cache is newer than
the scan's end, or for two seconds past it. It reports how long under `waitedForEditorScanMs`.

### Rebuilds and slow scans

A class cache rebuild waits before it reads the cache it compares against. So it compares the list
the editor writes. A scan still going after thirty seconds is an import of large assets, not a
script scan. The engine then starts anyway, with a `scanNote`. An editor that does not answer is not
waited for.

### No saves during a scan

Nothing the addon does saves a file while the editor scans or imports. A scan's thread ends by
writing the editor's file list to `.godot`. It walks the list as it writes. Every save in the editor
updates an entry of that list from the main thread and frees what the entry held. A save at that
moment has written garbage decoded as text and dropped the connection.

So the addon answers `busy` to every call except the few that only read or wait. Those are
`scan_status`, the rescan, the reimport, the play status and stop, and the profile read. While a
game start waits on a scan, the bridge asks again every tenth of a second. If the wait runs out, it
answers that nothing was run.

### Turned-away calls

A turned-away call did nothing. So asking again never runs it twice, and one given up on never runs
later. The scan a write asks for starts at the end of the frame, after every save the write makes.
`scan_status` reports it as `pending` until then.

### Classes lost between rebuilds

The editor writes the class cache on every save as well. So an editor holding a shorter list than
the files drops the same classes from it between rebuilds. Each rebuild puts them back.

Every rebuild the server runs writes what it left into `.godot/gdharness-classes.json`. That covers
`refresh_classes`, a test run and a rebuild after a scan. A class in that list that the cache lacks
when the next rebuild begins is named under `lostSinceLastRebuild`. The same note names the editor's
pid as one whose scan or save writes the cache short.

On that editor the rescan loads nothing. So `script_diagnostics` and `refresh_classes` send the
caller to `editor_launch restart` instead, from whichever server is running by then. A restarted
editor has a new pid and is offered the rescan again.

### The language server's own cache

Neither a rescan nor a rebuild reaches the language server. It keeps a cache of its own that nothing
on the editor side invalidates. Godot answers about a file the client has opened from the copy the
client handed it. It holds that parse. That parse holds the parses of everything the file depends on.

Keeping documents open would freeze every dependency at its text when an open file first pulled it
in. A `class_name` script edited outside the editor would keep its old members. A filesystem scan
could not touch it. Asking again re-parses only the file asked about, while the other open documents
keep pinning the stale copy.

### Each ask closes its document

Each ask gives its document back as soon as the answer arrives. A file the client does not own is
read from disk. The engine declines to keep that parse past the request, "since we can't invalidate
the cache properly". Holding documents open would opt into exactly the cache it refuses to keep.

## The project's warnings and names

### Warning levels

Every headless operation starts an engine with `--path <project>` and runs a script from
gdharness's own package ([Headless operations](headless.md#headless-operations)). The engine
compiles that script under the project's GDScript warning levels, although the file is not in the
project.
`debug/gdscript/warnings/directory_rules` cannot exempt it, because its rules match only paths under
`res://`.

A project could turn `unsafe_call_argument` or `return_value_discarded` up to error. Then gdharness
would stop compiling, and every headless operation would fail at once. So the shipped GDScript is
written to survive every warning this engine has at error level. Nothing untyped goes to a typed
parameter, and nothing returned is dropped.

The engine suite, `test/engine-gdscript.ts`, asks the engine for its own list of warnings rather
than keeping one. It
turns all of them up and empties `directory_rules`, so the addons are held to it too. It then runs
an operation from outside the project, the way the server does.

### Names in the shipped scripts

The project's names reach into the shipped scripts too. Godot resolves a type as a global class,
then an autoload, before the script's own constants and inner classes. Take a project with
`class_name Log`, or an autoload called `Log`. There a module's `var logger: Log` names the project's
`Log`, not the logger it preloads. The script then refuses to compile at any warning level.

An inner class of the same name is refused outright as hiding the global one. So every name a
shipped script declares in a class's casing starts with `Gdh`. That covers a preloaded module, an
inner class and an enum.

The engine suite declares a class and an autoload for each such name, without the prefix. It
compiles and runs the shipped scripts beside them. It also refuses a declared name in a class's
casing that lacks the prefix.

### Settings under the warnings prefix

Not everything under `debug/gdscript/warnings/` is a warning level. On 4.7.2 there are 52 settings
there, and 49 take a level. `enable` and `renamed_in_godot_4_hint` are booleans. `directory_rules`
is a dictionary of path to level.

A loop that writes 2 to each setting under the prefix writes a level over a boolean. Nothing looks
wrong afterwards, because a boolean reads 2 as true.

So the levels are picked out by the type the engine registers. A list of the three exceptions would
go stale. `project_settings get` takes a `prefix` and answers with the type of each. Make that call
before deciding what a family holds.

## What a headless boot leaves alone

Apart from its own log, a headless boot leaves the project alone. A `--script` run performs no
filesystem scan and no import, so it writes nothing under `.godot`. A project that has only ever
been scripted still has an empty one. A settled project's class cache, uid cache and extension list
come through a boot untouched. That was measured across a settings read, a health walk, a class
query and a validation.

So a read-only call beside a running game leaves the game alone. `project_import refresh_classes`
writes the class cache there because that is what it was asked to do.

### `refresh_uids`

`project_import refresh_uids` is the exception. It runs `--import`, the engine's own pass over the
project, rather than `--script`. That pass is the only thing that mints a `.uid`.
So it scans, writes under `.godot`, and writes a `.uid` beside each script and shader that had none.

The pass writes no file that already exists. It leaves every scene byte for byte as it was. A
headless resave would rebuild the header from what the engine could see. It would drop `load_steps`
and the scene's own `uid=`. That would delete the very references the op exists to keep resolvable.

With `resources: true` it also gives each `.tscn` and `.tres` that has no UID one, through
`ResourceSaver.set_uid`, which does not load the resource.

## What a project walk skips

Every walk over a project directory stops at the same four things. That holds whether the engine
walks or the server reads the directory itself.

- A name starting with a dot.
- The project data folder, which is `godot` where `project.godot` turns the hidden folder off.
- A directory holding a `.gdignore`.
- A directory holding a `project.godot` of its own.

A link is followed, but gdharness's own readers enter none that leads out of the project. The
server's walks go through `walkProject`, which names each folder it left out.

That is what the engine steps over. So nothing under one is imported. What is in there is not a
resource, a dependency, a global class or a search result.

A vendored engine, an export directory and somebody else's project kept for reference are the usual
reasons to have one. Answering about their files would name things the engine will never load.
