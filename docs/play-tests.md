# Play tests and input recordings for a Godot game

An agent can play a list of steps in your running game and say whether each one held. The same
list, saved as a file, is a play test you can run again after every change.

## Play a list of steps

A step is an input, a number of frames or seconds to wait, an expectation or a capture. `watch`
names values to report when a step changes them.

```text
runtime_input {"op": "sequence",
  "watch": [{"nodePath": "/root/Main", "property": "jumps"}],
  "steps": [
    {"expect": {"says": "Ready"}},
    {"input": "action", "action": "ui_accept", "holdFrames": 3},
    {"frames": 5},
    {"expect": {"nodePath": "/root/Main", "property": "jumps", "value": 1}},
    {"frames": 1}]}
```

The answer says what each step did and saw:

```json
{
  "type": "sequence",
  "passed": true,
  "not_run": 0,
  "steps": [
    { "step": 1, "did": "expect the words \"Ready\"", "ok": true },
    {
      "step": 2,
      "did": "input action",
      "ok": true,
      "changed": { "/root/Main:jumps": [0, 1] }
    },
    { "step": 3, "did": "frames 5", "ok": true },
    { "step": 4, "did": "expect /root/Main:jumps == 1", "ok": true, "seen": 1 },
    { "step": 5, "did": "frames 1", "ok": true }
  ]
}
```

## Run it again

Save the list as `jump.play.json` in the project. Then run every saved play test:

```sh
gdharness playtest
```

Each file gets a headless game of its own. The command exits 1 when a step fails, or when the game
errors, crashes, hangs or ends early. A failure reads like this:

```text
step 4, expect /root/Main:jumps == 2: saw 1
```

`frames` counts physics frames of the running game, and the command starts it at a fixed 60 per
second. A `capture` step takes no picture in a headless game.

## Freeze the clock

To look at one moment, freeze the game, step it by an exact number of frames, and let it run on.

```text
runtime_invoke {"op": "freeze"}
runtime_invoke {"op": "step", "frames": 10}
runtime_invoke {"op": "resume"}
```

`step` also takes game time. Input sent while frozen goes in with the next step, in order,
and what a step has no frames for waits for the one after. Nodes and timers
set to run while paused still run.

## Record a bug and replay it

```text
runtime_input {"op": "record", "file": "/tmp/bug.jsonl", "seed": 7}
runtime_input {"op": "save_recording"}
```

The recording keeps every input the game got, from an agent or from you, with its frame.

```json
{
  "type": "recording_saved",
  "file": "/tmp/bug.jsonl",
  "events": 9,
  "frames": 58,
  "seconds": 0.427,
  "seed": 7
}
```

In a fresh run, `{"op": "replay", "file": "/tmp/bug.jsonl"}` sends the same input on the same
frames. A replay repeats the input, not the game. Random numbers from your own
`RandomNumberGenerator`, threads, the network, the clock and saved files can still differ.

## Let it play at random

```text
editor_run {"op": "explore", "projectPath": "/games/arena",
  "seed": 5, "runs": 2, "frames": 600}
```

It plays headless games of its own, clicks buttons, presses actions and keys, and reports script
errors, crashes, hangs and a game left paused. Each fault is listed once, with a play test that
leads to it:

```json
{"seed": 5, "runs": 2, "frames": 600, "found": [{
  "fault": "Invalid access to property or key 'missing' on a base object of type
            'Dictionary'. at res://main.gd:15",
  "seed": 5, "file": ".../playtests/explore-5.play.json", "steps": 4, "times": 2}]}
```

The steps are cut at the fault. Then the run is repeated with inputs taken out, and the file keeps
the shortest list seen to end in the same fault. A fault that does not come back keeps every step.

Every argument is in the [tool reference](tools.md). For unit tests, see [test runs](test-runs.md).
