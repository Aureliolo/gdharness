import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Harness } from './harnesses.js';
import {
  IDLE_CLOSE_MINUTES,
  IDLE_CLOSE_SETTING,
  IDLE_STOP_MINUTES,
  IDLE_STOP_SETTING,
} from './idle-close.js';
import { PITFALLS } from './pitfalls.js';
import {
  BIND_ADDRESS_SETTING,
  PORT_SETTING,
  QUIET_SCENES_SETTING,
  RUNTIME_AUTOLOAD,
  SCRIPT_RUNS_SETTING,
} from './setup.js';
import { projectPathSentence, TOOL_SPECS, theGamePicked } from './tool-definitions.js';
import { renderToolsMarkdown } from './tool-reference.js';

export const SKILL_NAME = 'gdharness';

export const SHARED_SKILLS = join('.agents', 'skills');

const SKILL_DESCRIPTION =
  'Drive a Godot 4 project through the gdharness MCP server: build scenes, levels and scripts in the ' +
  'open Godot editor, run the game, read what is on screen and set breakpoints. Use whenever ' +
  'the question is what the engine or the running game actually does, rather than what the source ' +
  'says it should do.';

function skillMarkdown(version: string): string {
  return `---
name: ${SKILL_NAME}
description: ${JSON.stringify(SKILL_DESCRIPTION)}
license: MIT
metadata:
  version: "${version}"
---

# gdharness

With it you build scenes, levels and scripts in the open Godot editor, then playtest the game, take
screenshots and debug it. It is an MCP server and four Godot addons, which answer about the editor that is open, the game
that is running, and the project on disk. ${TOOL_SPECS.length} tools, each named for its area and
what it works on, such as \`scene_node\`.

\`references/tools.md\` is every tool, op and argument, and what each answer's fields mean.
\`GDHARNESS_TOOLS\` in the server's environment narrows the tool list: family names, or \`lean\` for
\`tool_help\` and \`tool_call\`, which run every tool by name.
\`GDHARNESS_READ_ONLY=1\` there refuses every op that changes something, and
\`GDHARNESS_PROTECT\` names project folders it does not write to. Neither is a sandbox.

## Start here

- ${projectPathSentence()}. Those answer about the editor or game this server is connected to.
  There is no ambient project.
- \`runtime_*\` calls pick a game by \`projectPath\`, or by \`pid\` when several run from one
  project, as a bench and its workers do. \`debug_*\` calls go to the game this server started or
  the editor is playing. \`debug_breakpoint\` also holds breakpoints when no game runs.
  ${theGamePicked()}
- An argument a tool does not declare is refused rather than ignored.
- \`editor_status\` says whether an editor is connected and whether its addon matches the server.
  \`addonIsStale\` means the editor is running different addon code from what the server ships
  (an older \`addonVersion\` on the same code is not stale), and \`staleNote\` says which half is behind: an editor that
  needs restarting, a project that needs the upgrade command, or a server that needs reconnecting
  in your harness. A stale editor is asked nothing but to quit, and every other call to it is
  refused with the same note. After an upgrade, reconnect the MCP server first and restart the
  editor after it. A game's runtime addon is judged the same way, under each entry in
  \`runtimes\`, and a \`runtime_*\` call to a stale game is refused with its note.
- Start the game with \`editor_run start\`, never by spawning an engine. Whether this server starts
  it or the editor plays it, the \`debug_*\` tools reach its debugger. Its answer
  says under \`runtime\` whether the game can be talked to yet. When it cannot, \`mayYetAnnounce\`
  false is a runtime that is not coming and true is a game still on its way up.
- A project without the addon still gets \`runtime_*\` from \`editor_run start\`: the server adds its
  runtime to the running game, no file of the project changes, and \`runtime.withoutAddon\` in the
  answer says what still needs the addon.
- Read \`editor_output\` after every run. Its entries carry the engine's errors and warnings with
  their backtraces, and its \`clean\` verdict judges the run. For a run the editor plays, the errors
  come from the game through the runtime addon, so a played game without the addon answers
  \`errorsUnread\` and no \`clean\`. For a long run it also names a transcript file: read that for
  output and this answer for state. Never decide a run has ended because its transcript stopped
  growing, a process list or a timeout. From outside, a bench between prints looks the same as a
  dead one.
- \`endedBy\` says whether gdharness ended a run. \`running\` comes from the operating system when
  the run has a pid: every run this server started itself, and every editor-played run whose game
  announced its runtime. An editor-played game with no runtime addon has no pid, so \`running\` is
  the editor's answer and can lag by seconds. \`editor_status\` does not list such a game under
  \`runtimes\`.
- When every tool says the project is fine and something is still wrong, read the editor's own
  console with \`editor_output op: "editor"\`. It runs from the editor's first line, with repeats
  grouped under \`repeated\`. It exists only for an editor gdharness opened, and one opened by hand
  is refused. The line before a burst of parse errors often names the plugin behind it.
- \`gdharness setup --merge\` makes git merge scenes, resources and \`project.godot\` by node and
  property. Run it when branches or worktrees edit the same scenes.
- One server, one editor. A second project needs a second harness session with its own server.
  Never open a second editor on a project that already has one. A git worktree of the project is
  the exception: editor_launch open naming it works from this server, one editor at a time.

## Measuring a running game

| Ask | Tool |
| --- | --- |
| What a screen says | \`runtime_inspect text\`, which reads what is drawn and leaves out what is hidden. Read \`omitted\`: a long list above a dialog pushes it past the limit, and what comes back then is the top of the screen rather than the screen |
| Find a control by the word on it | \`runtime_inspect find\` with \`says\`, rather than listing a screen and reading each one |
| What a control is showing | \`runtime_inspect find\` with \`property\` as well. The value comes back with each match in the same frame. A separate read a frame later can meet a rebuilt panel and answer "Node not found" |
| Why a character stands still, holds a T-pose or its mesh does not follow | \`runtime_inspect animation\` on its AnimationPlayer or AnimationTree |
| Add or remove a node, set a shader parameter or theme override, paint a TileMapLayer cell, travel or enable an AnimationTree | \`runtime_invoke\` \`run\`, \`call\` and \`set\`, whose answer text gives a line for each |
| Where a control is, and whether it is visible | \`runtime_inspect\` \`find\`, \`rect\` |
| What a property reads right now, on a node whose path you already hold | \`runtime_inspect\` \`property\`, \`runtime_invoke\` |
| What a property on an object a node holds reads | the same two, with colons: \`_game:clock:speed\` |
| Which control holds the focus, or anything only a method answers | the same path with a step written as a call, \`get_viewport():gui_get_focus_owner\`, which calls a method that only reads and walks into what it returned. An engine method takes literal arguments in the brackets, \`get_theme_constant("separation")\` |
| Press a button | \`runtime_input click\` with \`says\` and the words on it, which finds it and presses it in the same frame and says what was under the pointer. A \`find\` and then a click by the path it answered is two calls over a generated path, and a panel that rebuilds between them frees the button first. \`nodePath\` narrows where \`says\` looks, and several matches are refused with an \`index\` for each |
| Press the next thing after a click that changed screen | \`runtime_wait until\` with \`says\` and a word the new screen shows (no \`nodePath\` needed: without one the whole game is searched), then the click. A click sent straight after a screen change lands on a control the new screen is about to free, answers \`landed: true\`, and does nothing. Do not wait a frame count instead. The right count differs between a cold start and a warm one |
| Fill in a field | \`runtime_input click\` on it, then \`runtime_input text\` with \`replace\`. A submitted field has to be clicked again |
| Click a 3D node | \`runtime_input click\` on the Node3D, which aims at what it draws |
| Pick something out of a dropdown | \`runtime_input choose\` on it, by what the item says, rather than a click and keys: the menu opens as a window of its own that an injected key never reaches, so Enter closes it with nothing chosen |
| Answer a dialog | \`runtime_input click\` on its button, or \`runtime_input key\` with \`keycode\` \`Escape\` to dismiss it: an \`AcceptDialog\` reads that key itself and never asks the InputMap, so \`ui_cancel\` leaves it standing |
| Show a bug again | \`runtime_input record\` with a new \`file\`, play or send the input, \`save_recording\`, then \`replay\` in a fresh run from the same state. From the first frame, pass \`env\` \`{"GDHARNESS_RECORD": file}\` to \`editor_run start\`, and \`GDHARNESS_REPLAY\` next time |
| Find what breaks the game | \`editor_run explore\` with \`seed\` and \`runs\`: random input in headless games, each distinct crash, error, hang or stuck pause once, saved as a play test cut down to the inputs that still cause it |
| Test that play still works | \`runtime_input sequence\` with \`steps\` of input, frames and \`expect\`. Keep them as \`name.play.json\` (\`{"steps": [...]}\`) and \`gdharness playtest\` reruns them, exit 1 on a failure |
| Press a bound key | \`runtime_input action\` with the action's name, or \`runtime_input key\` with \`keycode\`, a whole press unless you hold it |
| Drag, stir, paint or draw a line | \`runtime_input mouse_drag\` from \`x\`, \`y\` to \`toX\`, \`toY\` over \`frames\`, with \`via\` for the points between: one call sends a motion a frame, as a hand does, where a press, a few motions and a release as separate calls is a stroke a game sees as a handful of jumps |
| Where a 3D node is on screen | \`runtime_inspect\` \`rect\`, rather than unprojecting by hand |
| Wait for whichever of several screens comes next | \`runtime_wait until\` with \`says\` naming each, separated by \`|\`: \`"*won*|*lost*|*turn 3*"\` is met by the first of them to appear |
| Ask the game a question its own code answers | \`runtime_invoke call\` on the method that answers it, reached through what a node holds (\`_league:round:rival:best_reply\`), with object arguments given as paths to what the game holds and a list of paths for a list: the game's own rules answer, in the running game, before anything is committed |
| Look at something fast one frame at a time | \`runtime_invoke freeze\`, then \`runtime_invoke step\` with \`frames\` or \`seconds\`, reading the game between steps, and \`resume\` at the end. \`runtime_input\` sent while frozen is held, and steps send it in order. For slow motion, \`runtime_invoke set\` \`time_scale\` on \`Engine\` |
| Find out why it stutters | \`runtime_inspect metrics\` with \`seconds\` or \`frames\`: the spread of frame times and what changed on the slowest frames. Check \`max_fps\` and \`vsync\` before calling a game slow. To play while it records, give a small \`timeoutMs\` and collect with \`runtime_invoke result\` |
| Run what the game or an addon offers, such as save and restore state | \`runtime_invoke commands\`, then \`command\`. A game offers one with \`if gdh: gdh.call(&"add_command", name, description, method)\`, \`gdh\` being \`get_node_or_null(^"/root/GdharnessRuntime")\` |
| Wait for something in a running game | \`runtime_wait\`, never a sleep. Use \`until\` with \`says\` for a panel that rebuilds its own labels. The words have to be shown: a button that exists hidden through an animation does not satisfy it until it appears, unless \`includeHidden\` says otherwise |
| See a tween or an animation partway | \`runtime_wait watch\` with \`nodePath\` and \`property\` ("position:x"), then the call or click that starts it, then \`runtime_wait recorded\` with the watch: every change, each with its frame and game time. Send the watch before the click. One sent after it can miss a short animation |
| What every label on a screen says | \`runtime_inspect tree\` with \`properties\` naming \`text\`, which reads it off every node that has one. \`includeProperties\` returns every stored property of every node, tens of thousands of characters for one row |
| Whether this engine has a method or property, and what it takes | \`editor_classes info\` with \`member\`, which answers that one member and which class declares it rather than the whole class |
| How to use a feature, as the manual explains it | \`editor_classes page\` with \`words\`, then with \`page\` |
| Wait for a run to finish | \`editor_run wait\`, never a sleep or a shell loop on the pid: it answers as \`editor_output\` does, once the run is over |
| Find which GDScript makes a run slow | \`editor_run start\` with \`profile\` set, then \`editor_run profile\`: the engine's own script profiler, per function with calls and self and total milliseconds, by self time, never \`Time.get_ticks_usec()\` laps edited into the game. A scene that does its work in \`_ready\` and quits is covered whole when the runtime autoload is registered, and a game the editor is already playing is profiled from the moment it is asked. For one action, a press or a commit, set \`mark\` on a profile before it and pass \`since: "mark"\` after it, which answers only what the action added. \`callersOf\` names where the project's scripts call one function, each place with its function's numbers, since the engine records no callers |
| End a bench and the workers it opened | \`editor_run stop\` with \`andChildren\`, never a process listing by scene name: it ends every process under the run's, to any depth, that is a game of the project, announced as one or the project's engine run with \`--path\` on it, names them under \`endedChildren\` with what identified each, and leaves and names any other |
| End a game of the project that no server is holding | \`editor_run stop\` with its \`pid\` from \`editor_status\` \`runtimes\`, never a process kill by hand: it is ended only when it announced itself for the project and its command line is the project's engine run |
| See whether a game survives a damaged or old save | \`editor_run save_damage\` with \`file\`, the save as the game names it, and \`older\` for one an older version wrote: it boots on copies, never the player's saves |
| Test netcode under delay and packet loss | \`editor_run start\` the host, then the client with a \`savesIn\` of its own, \`network\` \`{hostPort, delayMs, loss}\` and \`{relayPort}\` in \`args\` where it reads the port: the answers count what the relay passed, held and dropped |
| Play a game without touching the player's saves | \`editor_run start\` with \`savesIn\`, a directory for this run's \`user://\`: the editor plays with its own environment, so a run given one is started by the server, and the answer says under \`savesNote\` when the platform ignores it |
| A picture, for a person who asked to see one | \`runtime_capture\` |
| Judge how something moves | \`runtime_capture clip\`: sheets of timed frames, which show what a still misses. With \`onNextCall\` it starts on the input you send next |
| What a scene's @tool scripts draw in the editor | \`editor_capture\`, the editor's own 2D or 3D view of the scene. No game runs their editor branch |
| A 3D scene or model from several sides | \`editor_capture\` with \`angles\`, one labelled sheet, no game needed |
| Has the screen changed | \`runtime_capture\` or \`editor_capture\` with \`baseline\`, a saved PNG: it answers the changed areas and marks them. \`createMissing\` saves the first one |

These need the runtime autoload, which \`gdharness setup\` registers. In this file \`gdharness\` stands for
\`npx -y gdharness@${version}\`, or \`bunx --bun gdharness@${version}\`. \`runtime_capture\` needs a
window and refuses headless rather than handing back the last frame anything drew. On Windows a
windowed run this server starts is on a desktop of its own, where it draws and can be captured but
never shows or takes the keyboard or the pointer.

The autoload reads these settings and no others. \`${BIND_ADDRESS_SETTING}\` is \`127.0.0.1\`.
Keep it there. The runtime takes unauthenticated \`run_code\`, \`call_method\`, \`set_property\` and input, and
Godot's \`listen()\` defaults to every interface. \`${PORT_SETTING}\` is 0, so the operating system
picks a port and the game announces it. Fix it only for a client that cannot read the announcement.

A headless game answers. A \`godot -s\` script run does not by default, because it has no game in it.
Set \`${SCRIPT_RUNS_SETTING}\` to true in \`project.godot\` to serve one. Read the setting rather
than assume the default.

A scene that is not the game, such as a bench, is run as a scene and is served like the game unless
the project lists its folder in \`${QUIET_SCENES_SETTING}\`, a \`PackedStringArray\` of \`res://\`
prefixes, empty by default. A run started on a scene under one of them neither serves nor
announces, nor do the engines it starts, unless it was started to be profiled from its start.

The autoload names \`res://${RUNTIME_AUTOLOAD.path}\`, the loader \`gdharness setup\` writes, which
brings the runtime up only in a debug build that has the addon. A release export leaves out the
entry, the loader and the runtime, editor, test and auto_reload addons. A debug export keeps them. The
loader is committed with \`project.godot\`, and \`gdharness doctor\` says when it differs from the
one gdharness ships.

## At a breakpoint

\`debug_state variables\` reads what is in scope. \`debug_control step_over\` and \`step_into\`
move. A game the editor plays cannot be paused or stepped out of, because Godot's debug adapter
implements neither. Hold it with a breakpoint. A game this server started takes
\`debug_control pause\` and \`step_out\`.

To read what caused a script error, start with \`editor_run start stopOnError: true\`. The game
stops at the first one, \`debug_state\` reads it there and \`debug_control continue\` goes on.

A held game draws nothing and answers no \`runtime_*\` call. The server says so at once when it
knows, naming why the game is held and \`debug_control continue\` as what lets it go, and
\`editor_output\` and \`editor_status\` carry the same under \`heldAt\`. A breakpoint set with
\`debug_breakpoint\` holds for every start until \`debug_breakpoint remove\`, across a reconnect,
so take it off when the question it was for is answered.

## Objects a game keeps

\`debug_objects snapshot\` before an action, then \`debug_objects diff\` with its id as \`before\`,
names each class whose count moved. Both snapshots must come from the same run. It reads a game
this server started, not one the editor plays.

## Editing

\`scene_tree\` reads what a scene holds, rather than what the \`.tscn\` text implies, and
\`resource_edit read\` reads a resource. Writes go through \`scene_create\`, \`scene_node\`,
\`scene_signal\`, \`scene_animation\` and every \`resource_edit\` op that changes a resource. All of them use
the editor when one serves the project, so the files keep their formatting, and a headless engine
otherwise. The headless engine runs the scene's scripts, so the answer puts back what they
changed. It refuses a file where it cannot, such as a scene whose script does not compile. For
those, open the editor (\`editor_launch\` with \`hidden: true\`) and ask again.

"What I have selected" and "show me that line" are the open editor's. \`editor_launch selection\`,
\`select\`, \`scenes\`, \`open_scene\` and \`close_scene\` work its selection and scene tabs, and
\`script\` and \`open_script\` say where the cursor stands and put it on a line. \`message\` shows a
toast and \`main_screen\` switches to 2D, 3D, Script, Game or AssetLib. None raises the window.
\`project_settings\` \`get\` and \`set\` with \`scope: editor\` work the user's Editor Settings, which every
project of theirs shares, so tell them what you changed. The editor's gdharness panel at the bottom
shows the connection and the last calls, and copies a report without local paths.

For a common effect, camera, light, sky or anchor layout, \`scene_node add\` takes \`preset\`, such
as \`fire_2d\`, and \`set\` takes it on a node already there. \`resource_edit create\` takes one for a
material or shader, and \`scene_animation add_track\` for a fade or a pulse. \`properties\` win over
it, and the answer names what was set, so the next call can change one.

For more than one edit to a scene, use \`scene_node batch\`. It builds a node tree or sets a value on
every node of a type in one call, writes all the edits or none, and \`preview: true\` writes nothing.

A hidden editor is headless and draws nothing, so \`editor_capture\` refuses it. On Windows
\`editor_launch\` with \`hidden: true\` and \`draws: true\` opens one with a renderer on its own desktop.

A hidden editor quits after ${String(IDLE_CLOSE_MINUTES)} minutes with no call that uses it, and the next call
that needs it opens it again. Set \`${IDLE_CLOSE_SETTING}\` in \`project.godot\` to change the
minutes, or to 0 to keep it open. A game that is headless or on the hidden desktop is stopped after
${String(IDLE_STOP_MINUTES)} minutes with no \`editor_*\`, \`runtime_*\` or \`debug_*\` call, together with
the games of the project it had started, and \`${IDLE_STOP_SETTING}\` changes that the same way.

\`script_info\` comes from the editor's own language server, and so does
\`script_diagnostics\` when this project's editor is open. Without it a headless engine compiles the
scripts and reports their errors, with lines but no columns and no warnings.
\`script_diagnostics\` with \`content\` checks a script or shader before it is written, and
\`script_edit fix_warnings\` prefixes unused locals and parameters with \`_\`.

On a C# script, \`script_info structure\`, \`script_edit create\` and \`modify\` work on the text of
the file, and \`script_diagnostics\` runs \`dotnet build\`, so it needs the .NET SDK and the project's
\`.csproj\`. Attaching a \`.cs\` script to a node needs the .NET build of Godot, and the project built.
\`script_info symbols\`, \`completion\`, \`hover\`, \`definition\` and \`references\`, and \`script_edit rename\`, ask
Microsoft's C# language server, which needs no editor. Install it once with
\`dotnet tool install --global roslyn-language-server --prerelease\`.

\`project_info\`, \`project_dependencies\`, \`project_settings\`, \`project_import\`,
\`project_export\`, \`project_test\`, \`script_edit\`, \`script_info structure\` and
\`editor_classes\` need nothing open: they run a short headless engine and are gone before the
answer is printed, except \`editor_classes page\`, which reads the manual and starts none. The exception is \`script_edit rename\` of a method, variable, signal or other
member, which asks the editor's language server which uses are that class's. A setting absent
from \`project.godot\` comes back from \`project_settings get\` with the engine's default.

To try an Android build on a phone, export the .apk with \`project_export run\`, then
\`project_export deploy\`, and \`device_log\` reads the app's log again after you have played.

To rename a class or a member across the project, use \`script_edit rename\` rather than a text
replacement. It changes the uses the engine resolves, doc links and what scenes record, and lists
every occurrence it did not change:

- \`leftAlone\`: a string holding the whole name, such as a \`find_children\` type, since nothing
  compiles it, and files under a \`.gdignore\` directory.
- \`leftAloneInProse\`: comments, doc lines, strings and text files, by line.
- \`leftAloneOtherSymbols\`: a local or another class's member of the same name, by line.

A common name's lines go to the file \`leftAloneDetail\` names. Pass \`preview\` first on a large
rename. If the answer has \`ok: false\` beside \`written: true\`, the files were changed and a
script did not compile afterwards.

Use \`resource_edit delete\` rather than removing a file: it names every file that still refers to it
and deletes nothing unless \`force\`. \`resource_edit copy\` gives a copy uids of its own.
\`resource_edit replace\` previews a text replacement across the project and makes it with
\`write: true\`. \`project_search\` without \`query\` lists the files under \`path\`,
\`project_info\` with \`findProjects\` lists the projects in a folder, and
\`project_settings create_project\` starts a new one.

For placeholder art, \`project_import search_assets\` finds CC0 textures, skies and models at Poly
Haven and ambientCG, and \`fetch_asset\` writes one into a new folder with its source and licence.

\`resource_edit history\` lists what each writing call changed, and with \`id\` shows how the files
differ now. \`resource_edit restore\` puts them back, and refuses a file changed since unless
\`overwrite\` is true. With an editor open, its undo (Ctrl+Z, Cmd+Z on macOS) takes a call back too.

To move or rename a scene, a resource, an image or a directory, use \`resource_edit move\` rather
than moving the file: it takes the \`.import\` and \`.uid\` along, rewrites every path naming what
moved in scenes, resources, scripts and \`project.godot\`, and brings an open editor up to it so the
editor does not save the old paths back. It needs no editor. A scene saved as \`.scn\` or a
resource saved as \`.res\` cannot be rewritten and is listed under \`leftAlone\`. It still finds
a moved file by its UID. To move a script with its class, use \`script_edit rename\` with
\`newScriptPath\`.

A file already moved outside gdharness, by Git or an IDE, leaves paths that name nothing:
\`resource_edit repair\` shows the ones it can prove and writes them with \`write: true\`.
\`project_dependencies unused\` lists candidates for deletion and \`map\` what scripts use and
connect to what.

Editing a file while a game is running does not change the running game. \`auto_reload\` is an
editor plugin and reloads into the editor's own process. The game is a separate process holding
its own copy. So a long run is not a reason to stop editing, and the new code arrives on the next
\`editor_run start\`.

A wall of "Could not find type" on the project's own classes means the editor is not holding
them. \`editor_rescan\` asks it to scan and names any class it still cannot resolve under
\`unseenByEditor\`: the editor's own scan skips a file a headless engine has already imported, so
the declaration and the cache can both be right while the editor stays blind to it. For a class
under \`unseenByEditor\`, run \`editor_rescan\` again, which needs no change to the declaring
script. \`editor_launch restart\` also fixes it.

With no editor open, every headless engine resolves class names only from that cache file. A
project never opened, as a fresh clone is, has no such file. So before a headless engine starts,
the cache is rebuilt from the declarations on disk whenever it lacks one, and
\`classesRebuiltFirst\` names those classes. A class the rebuild cannot list, such as a script
extending itself, is named under \`typesMissingFromTheClassCache\` by \`script_diagnostics\`, and
health and validation say so beside the failure.

The scan writes \`.godot/global_script_class_cache.cfg\` from the list the editor is holding, so
a class it cannot resolve would go out of that file with it. The answer names that loss under
\`cacheLost\` and rebuilds the cache from the declarations on disk, naming what came back under
\`cacheRestored\`, so no fresh engine, CI run or clone inherits the short file. That is the same
class \`unseenByEditor\` names, and the loss is not a reason to refuse the scan. An editor that lost
classes this way still holds the short list and writes it again on every scan. Restart it with
\`editor_launch restart\` before the next \`editor_rescan\`.

The editor also scans on its own, when files change under it, and it rewrites that file just after
the scan ends. Every engine this server starts on the project (a run, a boot check, a test run, a
headless operation) waits until a scan in progress and the write after it are done, and says how
long under \`waitedForEditorScanMs\`. A \`scanNote\` means a scan was still going after thirty
seconds and the engine started anyway: a "Could not find type" from that engine is the scan, not
the script. Run \`editor_rescan\`, then the same call again.

A diagnostic about a member, such as \`Static function "x()" not found in base "Y"\`, is read from
disk on every ask. If one disagrees with a run, believe the run and say so.

## Refusals

An unknown op, an undeclared argument or a missing required one is refused with the valid set
spelled out.

The running server decides what a tool takes, not the schema in your context. A conversation that
began before gdharness was upgraded, and was resumed since, can go on holding the tool definitions
it first loaded, even from a fresh search, while the server behind them is newer. When an answer
names an op or an argument the schema you hold does not show, make the call as the answer says: the
server accepts it or refuses it with what it does take.

A tool that cannot answer says which state it is in and what changes it, rather than answering
emptily: no game running, a game with no debugger behind it, a game running rather than stopped, a
control outside a headless viewport. Read the refusal instead of retrying the call.

Every answer is read back from the engine after the change rather than echoed from the request, and
whatever the engine said on stderr comes back under \`engine_messages\`. A headless engine runs the
project's autoloads after the operation has answered, and what it reports from then until it exits
comes back separately, under \`engine_messages_after_answer\`: none of it changes the answer. A
check or write of a script waits for the autoloads to start, so the scripts naming them compile, and
what they report while starting comes back under \`engine_messages_before_operation\`.

## More

- \`references/tools.md\`: every tool, generated from the server.
- \`references/pitfalls.md\`: common mistakes in Godot 4 scripts and scenes.
- <https://aureliolo.github.io/gdharness>: what an install writes, and what talks to what.
`;
}

export function skillFiles(version: string): ReadonlyMap<string, string> {
  return new Map([
    ['SKILL.md', skillMarkdown(version)],
    [join('references', 'tools.md'), renderToolsMarkdown()],
    [join('references', 'pitfalls.md'), PITFALLS],
  ]);
}

export function skillDirectories(
  harnesses: readonly Harness[],
  projectPath: string,
  exists: (path: string) => boolean,
): readonly string[] {
  const directories = [join(projectPath, SHARED_SKILLS, SKILL_NAME)];
  for (const harness of harnesses) {
    if (harness.skills === undefined) {
      continue;
    }
    const own = join(projectPath, harness.skills.dir);
    if ((!harness.skills.shared || exists(own)) && !directories.includes(join(own, SKILL_NAME))) {
      directories.push(join(own, SKILL_NAME));
    }
  }
  return directories;
}

export function everySkillDirectory(projectPath: string, harnesses: readonly Harness[]): readonly string[] {
  const directories = new Set([join(projectPath, SHARED_SKILLS, SKILL_NAME)]);
  for (const harness of harnesses) {
    if (harness.skills !== undefined) {
      directories.add(join(projectPath, harness.skills.dir, SKILL_NAME));
    }
  }
  return [...directories];
}

export function removeSkill(directories: readonly string[], projectPath: string): readonly string[] {
  const removed: string[] = [];
  for (const directory of directories) {
    if (existsSync(directory)) {
      rmSync(directory, { recursive: true, force: true });
      pruneEmpty(dirname(directory), projectPath);
      removed.push(directory);
    }
  }
  return removed;
}

function pruneEmpty(directory: string, projectPath: string): void {
  const shared = join(projectPath, '.agents');
  let path = directory;
  while (path !== projectPath && (basename(path) === 'skills' || path === shared)) {
    if (readdirSync(path).length > 0) {
      return;
    }
    rmSync(path, { recursive: true, force: true });
    path = dirname(path);
  }
}

interface SkillWritten {
  readonly path: string;
  readonly replaced: boolean;
}

export function writeSkill(directories: readonly string[], version: string): readonly SkillWritten[] {
  const files = skillFiles(version);
  return directories.map((directory) => {
    const replaced = existsSync(directory);
    rmSync(directory, { recursive: true, force: true });
    for (const [name, contents] of files) {
      const path = join(directory, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents, 'utf8');
    }
    return { path: directory, replaced };
  });
}
