# CI for your own Godot game

One command writes a GitHub Actions workflow that checks and tests your game on every pull request.

```text
> gdharness ci game
wrote <root>/.github/workflows/gdharness.yml: Godot 4.8-stable, gdharness {{version}},
a script check and the gdUnit4 suites
Commit it, with every addon the scripts and tests use.
```

## What the workflow does

1. Downloads the Godot release you use, and checks it against the release's checksums.
2. Installs gdharness at the version that wrote the file.
3. Imports the project.
4. Runs `gdharness check`, which compiles every script.
5. Runs `gdharness test` when the project has gdUnit4 or GUT and suites.

It runs on `ubuntu-24.04`, with its actions pinned by commit, read access only and no secret.
An existing file is left alone unless you pass `--overwrite`.

## Check without CI

```sh
gdharness check
```

It compiles every script of the project and exits 1 when one does not.

## What it does not cover

- Suites that need a window: the workflow gives them no display.
- C# builds.

See [test runs](test-runs.md) for what counts as a failed run.
