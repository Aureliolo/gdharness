# Play, test and debug a Godot game with an AI agent

An AI agent can write GDScript. On its own it cannot see your game run. So it reads the code,
makes a guess and tells you the bug is fixed. An MCP server closes that gap by giving the agent
tools that start the game, press its buttons, stop it in the debugger and run its tests.

This page goes through one full loop on a tiny project with
[gdharness](https://github.com/Aureliolo/gdharness). The bug is planted on purpose. A small MCP
client script made the calls, so that the output is exact, and an agent makes the same ones. The
answers are real and trimmed. They come from gdharness 1.4.56, Godot 4.8 and gdUnit4 6.2.3, with
the game running headless.

## Set up

You need Godot 4.7 or newer and Node 22 or newer. For the tests you also need the
[gdUnit4](https://github.com/godot-gdunit-labs/gdUnit4) addon in `addons/gdUnit4`. Then run this
in your project folder:

```bash
npx -y gdharness@{{version}} setup
```

It installs the addons and asks which MCP client to connect, such as Codex, Cursor or Claude Code.
Restart the client afterwards, approve gdharness if it asks, and open the project in Godot.

## The game

A shop. You have 12 coins and a potion costs 4, so you should be able to buy three.

```gdscript
class_name Shop
extends RefCounted

var coins: int = 12
var potions: int = 0
var price: int = 4


func buy() -> bool:
    if coins > price:
        coins -= price
        potions += 1
        return true
    return false
```

The main scene has two labels and a button that calls `buy()`.

## Play it

The agent starts the game. In the examples, `P` stands for the project's full path.

```jsonc
editor_run      { "op": "start", "projectPath": P, "headless": true }
runtime_inspect { "op": "find", "projectPath": P, "says": "Buy" }
```

The second call finds the button by the word on it:

```json
{ "name": "Buy", "type": "Button", "path": "/root/Main/Box/Buy" }
```

Then it clicks three times and reads the screen:

```jsonc
runtime_input   { "op": "click", "projectPath": P, "says": "Buy" }   // three times
runtime_inspect { "op": "text", "projectPath": P, "nodePath": "/root/Main" }
```

```json
"lines": ["Coins: 4", "Potions: 2", "Buy potion (4)"]
```

There is the bug. All three clicks answered `"pressed_signal": true`, so the button works. The
third purchase did not happen.

## Stop it in the debugger

The agent sets a breakpoint on the `if` line and clicks again.

```jsonc
debug_breakpoint {
  "op": "set", "projectPath": P,
  "scriptPath": "shop.gd", "line": 10
}
runtime_input    { "op": "click", "projectPath": P, "says": "Buy" }
```

The click cannot finish, because the game is now stopped. The server says so instead of hanging:

```json
"pending": true,
"heldAt": {
  "reason": "breakpoint",
  "description": "held by its debugger at res://shop.gd:10 in buy (Breakpoint)"
}
```

Now it can look around:

```jsonc
debug_state { "op": "variables" }
debug_state { "op": "evaluate", "expression": "coins > price" }
```

The first answer lists the members of `Shop`: `coins` is 4 and `price` is 4. The second is short:

```json
"expression": "coins > price",
"value": "false",
"type": "bool"
```

Four coins should buy a potion that costs four. The test should be `>=`.

```jsonc
debug_control    { "op": "continue" }
debug_breakpoint {
  "op": "remove", "projectPath": P,
  "scriptPath": "shop.gd", "line": 10
}
editor_run       { "op": "stop", "projectPath": P }
```

## Write the test, then fix

This suite has two cases. The second one covers the bug.

```gdscript
extends GdUnitTestSuite


func test_buys_a_potion() -> void:
    var shop := Shop.new()
    assert_bool(shop.buy()).is_true()
    assert_int(shop.coins).is_equal(8)


func test_spends_the_last_coins() -> void:
    var shop := Shop.new()
    shop.coins = 4
    assert_bool(shop.buy()).is_true()
    assert_int(shop.coins).is_equal(0)
    assert_int(shop.potions).is_equal(1)
```

Run it before the fix, so you know it can fail:

```jsonc
project_test { "projectPath": P }
```

```json
"passed": false,
"tests": 2,
"failures": 1,
"failed": [{ "suite": "shop_test", "name": "test_spends_the_last_coins" }]
```

The full answer also gives each failed assertion with its line.

The agent changes `>` to `>=` with its own file editing tool, because gdharness's script tool adds
members and renames them but does not rewrite a line. Then it checks that the script compiles,
plays the game again and reruns the suite:

```jsonc
script_diagnostics { "projectPath": P, "scriptPath": "shop.gd" }
```

```json
"clean": true, "errors": 0, "warnings": 0, "checkedBy": "engine"
```

After three clicks the screen now reads:

```json
"lines": ["Coins: 0", "Potions: 3", "Buy potion (4)"]
```

And `project_test` answers:

```json
"passed": true, "tests": 2, "failures": 0
```

## What it does not do

- It is not tested below Godot 4.7.
- Its C# renames and symbol lookups need Microsoft's C# language server, installed once with
  `dotnet tool install --global roslyn-language-server --prerelease`.
- It gives no pictures of a headless game. Screenshots need a window.
- `setup` adds addons to your project. A release export leaves out the part that runs inside the game.
- It does not decide whether your game is fun. You still have to play it.

## Try it on a bug you have

Pick something small that you can only see by playing. Ask your agent to reproduce it in the
running game before it changes any code, and to show you what the screen said before and after.
That one habit is worth keeping with any tool.

[Install](install.md) has every step of the setup, [Tools](tools.md) lists every tool, and
[Compare](compare.md) sets it beside other servers, feature by feature.
