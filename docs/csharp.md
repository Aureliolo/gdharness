# Work on a C# Godot game with an AI agent

gdharness reads, writes, checks and renames in C# scripts. You need the .NET build of Godot.
Checking and running also need the .NET SDK and the project's `.csproj`.

## What it can do

- `script_info` with `structure` lists a class, its base, signals, fields, properties with
  `[Export]`, methods, constants and enums, with line numbers. It needs no engine and no SDK.
- `script_edit` creates and changes `.cs` files.
- `scene_node` attaches a C# script to a node.
- `script_diagnostics` builds with `dotnet build` and returns each error and warning with its
  file, line, column and code.
- A C# exception in a running game names the script and the line.
- `project_search` searches `.cs` files.

## Lookups and renames

`script_info` answers symbols, completion, hover, definition and references on a `.cs` file.
`script_edit rename` renames in C# with a preview, and updates the scene and resource text that
names it. No editor is needed. These ask Microsoft's C# language server, which you install once. It
needs .NET 10 and is still a prerelease:

```sh
dotnet tool install --global roslyn-language-server --prerelease
```

The first call takes some seconds. `GDHARNESS_CSHARP_LSP` names a server installed elsewhere.

## An example

```text
script_diagnostics {"projectPath": "/games/arena", "scriptPath": "Broken.cs"}
```

```json
{
  "scriptPath": "Broken.cs",
  "clean": false,
  "errors": 1,
  "warnings": 1,
  "diagnostics": [
    {
      "severity": "error",
      "code": "CS0103",
      "line": 8,
      "column": 18,
      "message": "The name 'missing' does not exist in the current context"
    },
    {
      "severity": "warning",
      "code": "CS0219",
      "line": 7,
      "column": 13,
      "message": "The variable 'unused' is assigned but its value is never used"
    }
  ],
  "checkedBy": "dotnet build"
}
```

`dotnet build` restores the project's packages from its own feeds, so it can reach the network.

## What it does not do

- A rename leaves names that Godot generates from your code as they are.
- Renaming a class that names its file also needs `newScriptPath`.
- A name declared in two classes of one file, neither of which names the file, is refused.
- `script_info` does not follow inherited members of a C# class.
- A failed gdUnit4 case names its line for GDScript suites only.

[Install it](install.md), then ask your agent to check the scripts.
