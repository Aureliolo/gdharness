# Engine slots

How `gdharness test` and every other tool on the machine share a limit on the engines running at
once. [Test runs](test-runs.md) is the overview.

The slots are files in one directory, shared by every tool on the machine that starts an engine,
for every project. Several games' test runs, a benchmark and a build running at once then start
no more engines between them than there are slots.

A slot is held by an operating system lock on its file, for as long as the engine runs. The process
that lives as long as the engine holds it. That is the server or command that started it, or for a
game the server started, its [keeper](running-games.md#the-keeper), which outlives the server. The
system frees the lock when that process ends, however it ends. Nothing is written to a slot file and
nothing is read from one.

The MCP server's own engines take them too. Each export, `project_test` run and `editor_run check`
waits for a slot before its engine starts. So does a game started with `editor_run start`, whether
the server starts it or the editor plays it. The game keeps the slot for as long as it runs.

A short step takes none. Every headless operation is one, with no exception. An import is one too:
every `project_import` op and its status reads, the import another call starts first, and the class
cache rebuild an import or an operation runs first. So are the engine that writes the script docs
cache before a hidden editor starts, and the script check behind a `project_test` answer. A test
run's own engines, and the import passes it hands to its suites, still take a slot. Inside an
engine's slot (`GODOT_ENGINE_HELD`) a short step runs on that slot as any engine does.

These engines of one project run one at a time across the machine, since each writes the project's
`.godot`. Each takes the project's lock, `<directory>/projects/<key>.held`, an operating system lock
as a slot's is, and waits while another process holds it. The key is the first 16 hex digits of the
SHA-256 of the project's resolved path, lower-cased on Windows. An engine for another project does
not wait. A tool call waiting for the lock is told as for a slot, below.

Across projects these engines share a small pool of their own, so many projects running short steps
at once cannot crowd the machine. Its places are `<directory>/slotless/<n>.held`, taken as slots
are, after the project's lock. Its count is the file `<directory>/slotless/count` when it holds a
whole number above 0, and otherwise a quarter of the default slot count, at least one. A wait for a
place is told as a slot wait is.

## Games and their slots

A game outlives the server that started it, so its lock is handed on. It goes to the keeper holding
the game, or to the game the editor plays once it announces. It is free once that process has gone.
A played game that has not announced by the end of the start's wait gives its slot back, since
nothing would see it end. An editor, and a game played from it by hand, take none.

## Waiting for a slot

Slots go to takes in the order they began. A take that gets no slot at once joins the line and
looks again about once a second. It keeps a slot only when more slots are free than there are
waiting takes older than it, so two free slots go to the two oldest at once. A take that has just
arrived stands behind every waiting one. So does a test run taking the slots free as it begins.

A wait for a slot is announced. A tool call that asked for progress hears it at once and every 20
seconds after. A call that waited a second or more in all is answered with an `engine_slot_wait`
block. It holds `waitedMs` and a note saying that every slot was in use when it first waited.

`editor_run start` waits for a slot for its `runtimeWaitMs` or a minute, whichever is longer. When
every slot stays in use that long, it starts nothing and answers so, since a client may show no
progress. Its wait for the game to announce counts from the slot.

Every other tool call waits at most 3 minutes, counted over all the call's waits together: each
slot, project lock and short-step place. `project_test` and `editor_run check` wait at most as long
as their `timeoutMs` instead. Past the limit the call starts no further engine and answers what it
waited for, for how long, and whether an earlier engine of the call had run. The engine's own limit
still counts from its start, and an engine already running is never cut by this. The commands wait
without limit, since they print what they wait for.

`gdharness test` and `gdharness spread` print a line once the wait passes 2 seconds, and again
every 20 seconds while it lasts. It is one line however many of its engines are waiting. Every
other command prints it to standard error. The line names the directory and the count.

## The directory and the count

They are the same for every tool on the machine. The directory is the first of these that applies:

1. `GODOT_ENGINE_SLOTS`, when it is set and not empty.
2. `$XDG_CACHE_HOME/gdharness/slots`, when `XDG_CACHE_HOME` is set and not empty, on any platform.
3. `%LOCALAPPDATA%\gdharness\slots` on Windows.
4. `~/.cache/gdharness/slots` everywhere else.

The count is the file `<directory>/count` when it holds a whole number above 0. Without one it is
`GODOT_ENGINE_SLOT_COUNT` when that is set, a whole number above 0. Otherwise it is half the
processors the machine offers, rounded down, and at least one. A command's `--slots` and
`--slot-count` come before the variable and the processors, and the file before all of them. The
file is read at each take, the variable once per process.

`--engines` is how many engines one run would like, and is not the slot count.

### Recording the waits

Two optional variables record the times, for a gate that leaves a slot wait out of its clock limit.
`GDHARNESS_SLOT_WAITS` names a file. While a process waits for a slot, and once more when the wait
ends, it appends one line `<began> <now>` in epoch seconds with three decimals, at most once a
second while it waits. The lines of one wait overlap, so a reader takes their union. When a slot is
free at once, nothing is written. `GDHARNESS_SLOT_HOLDS` names a file. As this process gives a slot
back, including a hand-over to a game's keeper, it appends `<took> <released>` in the same form.
Unset or empty writes nothing, and a failed write is ignored.

## Taking a slot from another program

A program that wants to count against the same slots locks the same files, the same way. The slots
are `<directory>/<n>.held` for `n` from 0 below the count. When more are free than there are
waiting takes older than yours, as below, try each in turn and keep the first you lock without
waiting. Hold it, open, for as long as your engine runs. Otherwise look again about a second later.

Open the file for reading and writing, creating it when it is missing, and write nothing to it.
The lock each system takes, and so the one to take, is:

| System  | The lock                                                           |
| ------- | ------------------------------------------------------------------ |
| Windows | `LockFileEx`, exclusive and failing at once, from byte 0, length 1 |
| Linux   | `fcntl` record lock (`F_OFD_SETLK`), exclusive, the whole file     |
| macOS   | `flock`, exclusive and failing at once, the whole file             |

On Linux a `flock` does not exclude an `fcntl` lock, so the program must use `fcntl`. Python's
`fcntl.lockf` takes a record lock over the whole file that excludes it. In Python:

```python
import os
import sys


def try_lock(path):
    """Locks the slot file. Returns the descriptor holding the lock, or None
    when another process holds it. Close the descriptor to free the slot."""
    descriptor = os.open(path, os.O_RDWR | os.O_CREAT)
    try:
        if sys.platform == "win32":
            import msvcrt

            msvcrt.locking(descriptor, msvcrt.LK_NBLCK, 1)
        elif sys.platform == "darwin":
            import fcntl

            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        else:
            import fcntl

            fcntl.lockf(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        os.close(descriptor)
        return None
    return descriptor
```

The regression suite runs this snippet against gdharness's lock on every system CI uses, in both
directions.

The line is the folder `<directory>/line`, one ticket file for each waiting take. The slots under
`slotless` have a line of their own, `<directory>/slotless/line`.

- A take that gets no slot at once makes `line/<time>-<pid>-<n>.held`. `time` is when the take
  began, in nanoseconds since the epoch, padded to 20 digits. `n` tells the takes of one process
  apart. Tickets are ordered by `time`, then `pid`, then `n`, each as a number.
- It locks the ticket as it would a slot, with `try_lock`, trying again at its next look if that
  fails. At each look it sets the ticket's modification time to now, as `os.utime(path)` does.
- It removes the ticket when it takes a slot or stops waiting.
- A ticket counts while it is locked and was modified under 30 seconds ago. Whoever finds one
  unlocked and older than that removes it. A younger one is left, since its maker may not have
  locked it yet.

A program that runs on a slot lent to it, as below, does not join the line. One that keeps no
ticket can still take slots, but must count the others' tickets as older than its take.

Read the count as described above, at every take. A program started inside an engine's slot that
runs one engine on it, instead of taking a second slot, reads `GODOT_ENGINE_HELD` as the next
section says.

## A slot lent to a child

gdharness starts every engine it holds a slot for with `GODOT_ENGINE_HELD` set to that slot's file
path. A taker started under it runs one engine on that slot rather than take a second one, while
some process still holds a lock on that file. A variable left behind by an engine that has ended
names nothing. Any further take of that taker takes a slot of its own.

## Holders that are not the engine

A slot is held by the process that lives as long as the engine, which need not be the engine
itself. It is the keeper of a game, or a server waiting on an engine it started. A server that
hands a game to a keeper lets go of its lock and the keeper takes it over within 10 seconds. A game
an editor plays is held by the server until the game announces, and then until the game ends.
