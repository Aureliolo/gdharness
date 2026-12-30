# Testing gdharness locally

## Setup

Set up with `bun install`, `bun scripts/install-gdstyle.ts` and `uv sync --locked`. The second puts
the pinned gdstyle in `tools` under gdharness's cache folder, beside the engine slots, where the
GDScript gates look for it. The third puts the pinned yamllint and lizard in `.venv`, which `uv run`
takes before any on `PATH`.

## Engines and fixtures

Build before running a suite, because the suites start servers from the bundle. Engine-backed cases
need `GODOT_PATH` and the gdUnit fixture `GDUNIT4_PATH`, and the GUT ones `GUT_PATH`. Without them
those cases skip and say so.
The engine legs set `GDHARNESS_REQUIRE_GODOT=1`, which turns those skips into failures. Windowed
regressions skip unless `GDHARNESS_ALLOW_WINDOWS` is set.

The suites take four engine slots, and fewer where the machine has fewer processors.
`GDHARNESS_TEST_ENGINES`, set to a whole number above 0 when a suite starts, caps that count. Unset
or set to anything else, it sets no cap. The machine's `GODOT_ENGINE_SLOT_COUNT` does not cap the
suites. A fixture that needs a set number of engines at once sets its own count, which the cap
does not change.

`bun scripts/install-godot.ts`, `bun scripts/install-gdunit4.ts` and `bun scripts/install-gut.ts`
fetch the pinned versions into the same cache folder and print where they landed. CI keeps them in
the runner's temporary folder.
The engine installer pins two releases, the newest Godot gdharness supports and the oldest.
`GDHARNESS_GODOT_LINE=oldest` installs the oldest. Unset, it installs the newest.
Anywhere else a temporary folder is swept, taking the engine from every session whose `GODOT_PATH`
names it.

## Protocol

The server speaks the 2026-07-28 protocol and the older ones that open with `initialize`.
`ServerProcess` opens with `server/discover` and puts the envelope on every request.
`test/smoke.ts` connects the SDK's client at 2026-07-28 and at each older revision, and calls a tool
in each.

## The regressions

The regressions sit in `test/regressions/`, one file for each area, with the fixtures several areas
share in `test/support/regression/`. `test/regressions.ts` is the runner. It runs every exported
`test…` function of the area files, files by name and cases in the order a file declares them. A
case that is not exported never runs, and `testEveryFixtureIsCalled` fails on it. Name a helper
anything but `test…`.

## The engine suite

`test/engine-gdscript.ts` is the runner. Its cases sit in `test/engine/`, one file for each area,
with what they share in `test/support/engine/`. A case runs once it is in the runner's `CASES` table.

## What CI runs where

- The engine legs run the newest pinned Godot on every platform, and the oldest on Windows.
- A pull request runs the engine legs on Linux and Windows only. macOS runs on the release pull
  request and on `main` after a merge, so a macOS-only fault shows up there.
- `build-and-test` leaves the regressions and `test:integration` to the engine legs, which run them
  with Godot, unless the legs are skipped.
- A change of only the version in `package.json`, `server.json`, `README.md` and the
  plugin's `plugin.json` and `hooks.json`, as a release makes, runs none of the engine legs,
  regressions or `test:integration` where `main`'s own run passed on the commit before it. That
  holds for the release pull request and for `main` after its merge. Where that run has not passed,
  the pull request runs macOS and every regression, and `main` runs them all.
