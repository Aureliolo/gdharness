#!/usr/bin/env node

import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { syncSharedGdscript } from '../scripts/sync-shared-gd.js';
import { alive } from '../src/alive.js';
import { readBreakpointNote } from '../src/breakpoint-note.js';
import { GodotDAPClient } from '../src/dap_client.js';
import { withoutLooksElsewhere } from '../src/editor-log.js';
import { staleImports } from '../src/import-freshness.js';
import { NOT_INHERITED, RESOLVED_ELSEWHERE } from '../src/rename.js';
import { readLatestRun } from '../src/run-record.js';
import { frameFunctionsFor, queuedMessagesOf } from '../src/script-profile.js';
import { SERVER_VERSION } from '../src/server-version.js';
import { EDITOR_PLUGINS, installAddons, RUNTIME_AUTOLOAD, writeLoader } from '../src/setup.js';
import { type ChildProcess, spawnHidden, spawnSyncHidden } from '../src/spawn.js';
import { writeWhole } from '../src/whole-file.js';
import { endEnginesUnder } from './support/engines.js';
import { asArray, asNumber, asObject, asString, get, text } from './support/json.js';
import { type JsonRpcMessage, parseTextContent, textOf } from './support/json-rpc.js';
import { pixelPng, solidPng } from './support/png.js';
import { reservePort, ServerProcess } from './support/server.js';
import { sweep } from './support/sweep.js';
import { NO_STACKS, sampleThread } from './support/thread-samples.js';

const CONNECT_TIMEOUT_MS = 120_000;
const TOOL_TIMEOUT_MS = 120_000;
const LSP_READY_TIMEOUT_MS = 90_000;
const GAME_STOP_TIMEOUT_MS = 90_000;
const RUNTIME_BOOT_MS = 30_000;
const SERVER_ACCOUNT_CHARS = 8_000;

function accountOf(server: ServerProcess): string {
  return server.stderr.slice(-SERVER_ACCOUNT_CHARS).trim();
}

function withTheAccountOf(server: ServerProcess, failure: unknown): Error {
  return new Error(
    `${failure instanceof Error ? failure.stack : String(failure)}\n\nThe replacement server's last ${SERVER_ACCOUNT_CHARS} characters:\n${accountOf(server)}`,
  );
}

const SCENE = 'res://fixture.tscn';

const FIXTURE_ACTION = 'fixture_action';
const SPACE_KEYCODE = 32;

const SHARED_DEBUGGER_PORT = 6007;

const MAIN_GD = [
  'extends Node',
  '',
  'signal ticked(at: int)',
  '',
  'var ringer: Ringer = Ringer.new()',
  'var peal: Peal.Kind = Peal.Kind.SHORT',
  'var pealer: Peal = Peal.new()',
  '',
  '## Changed only by the game, so waiting on it is waiting on something real.',
  'var ticks: int = 0',
  '## Changed only from outside, so a case can set it and read it back without racing.',
  'var stash: int = 0',
  '## Set to 42 a second in, which is what there is to wait for.',
  'var answer: int = 0',
  '## Raised by the button, so a click is judged by what the game did rather than by the answer',
  '## the tool gave about itself.',
  'var clicks: int = 0',
  '## The last action and key the tree was handed, which says whether an injected one arrived.',
  'var acted: String = ""',
  'var keyed: int = 0',
  '## Set from _ready through a call, so there is a frame to step into and back out of.',
  'var doubled: int = 0',
  '## A property holding a node rather than a number, which is what a wait for the wrong kind of',
  '## value has to be refused against: comparing one with a string is a hard error in GDScript.',
  'var held: Node = null',
  '',
  '',
  'func _ready() -> void:',
  '\tvar total: int = 2 + 2',
  '\tprint("the game said ", total)',
  '\tdoubled = _twice(total)',
  '',
  '\tvar ticker: Timer = Timer.new()',
  '\tticker.name = "Ticker"',
  '\tticker.wait_time = 0.2',
  '\tticker.autostart = true',
  '\tadd_child(ticker)',
  '\tticker.timeout.connect(_tick)',
  '\theld = ticker',
  '',
  '\tvar late: Timer = Timer.new()',
  '\tlate.name = "Late"',
  '\tlate.wait_time = 1.0',
  '\tlate.one_shot = true',
  '\tlate.autostart = true',
  '\tadd_child(late)',
  '\tlate.timeout.connect(_answer)',
  '',
  '\tvar panel: Control = Control.new()',
  '\tpanel.name = "Panel"',
  '\tpanel.position = Vector2(10, 20)',
  '\tpanel.size = Vector2(320, 240)',
  '\tadd_child(panel)',
  '',
  '\tvar press: Button = Button.new()',
  '\tpress.name = "Press"',
  '\tpress.text = "Go"',
  '\tpress.position = Vector2(2, 2)',
  '\tpress.size = Vector2(40, 20)',
  '\tadd_child(press)',
  '\tpress.pressed.connect(_pressed)',
  '',
  '',
  'func _input(event: InputEvent) -> void:',
  '\tif event is InputEventAction:',
  '\t\tvar action: InputEventAction = event',
  '\t\tacted = action.action',
  '\telif event is InputEventKey:',
  '\t\tvar key: InputEventKey = event',
  '\t\tkeyed = key.keycode',
  '',
  '',
  'func _tick() -> void:',
  '\tticks += 1',
  '\tticked.emit(ticks)',
  '',
  '',
  'func _answer() -> void:',
  '\tanswer = 42',
  '',
  '',
  'func _pressed() -> void:',
  '\tclicks += 1',
  '',
  '',
  'func stow(value: int) -> int:',
  '\tstash = value',
  '\treturn stash',
  '',
  '',
  'func peek() -> int:',
  '\treturn stash',
  '',
  '',
  '## Printed on demand, so a case can put a line in the console after the last time anything read',
  '## it. What the adapter is still holding when the next play starts is the whole question.',
  'func announce() -> void:',
  '\tprint("the first run said its piece")',
  '',
  '',
  'func peek_clicks() -> int:',
  '\treturn clicks',
  '',
  '',
  'func last_action() -> String:',
  '\treturn acted',
  '',
  '',
  'func last_key() -> int:',
  '\treturn keyed',
  '',
  '',
  '## What the game itself was handed, which is whatever followed `--` on its command line.',
  'func given_args() -> PackedStringArray:',
  '\treturn OS.get_cmdline_user_args()',
  '',
  '',
  '## The whole command line, so a case that finds nothing above can say what did arrive.',
  'func given_command_line() -> PackedStringArray:',
  '\treturn OS.get_cmdline_args()',
  '',
  '',
  `func holding() -> bool:`,
  `\treturn Input.is_action_pressed("${FIXTURE_ACTION}")`,
  '',
  '',
  'func _twice(n: int) -> int:',
  '\treturn n * 2',
  '',
  '',
  'func break_on_purpose() -> void:',
  '\tvar nobody: Node = get_node_or_null("NoSuchNode")',
  '\tstash = nobody.get_index()',
  '',
  '',
  'func leave() -> void:',
  '\tget_tree().quit()',
  '',
];

const PEAL_GD = [
  'class_name Peal',
  'extends RefCounted',
  '',
  'enum Kind { SHORT, LONG }',
  '',
  'const ROUNDS: int = 2',
  '',
  '',
  'static func count() -> int:',
  '\treturn ROUNDS',
  '',
  '',
  'func chime() -> int:',
  '\treturn ROUNDS',
  '',
];
const TOWER_GD = [
  'extends Node',
  '',
  '',
  'func kind() -> Peal.Kind:',
  '\treturn Peal.Kind.LONG',
  '',
  '',
  'func rounds() -> int:',
  '\treturn Peal.ROUNDS',
  '',
  '',
  'func counted() -> int:',
  '\treturn Peal.count()',
  '',
];

const BREAK_LINE = MAIN_GD.findIndex((line) => line.includes('print(')) + 1;

interface Editor {
  call: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  refusal: (name: string, args: Record<string, unknown>) => Promise<string>;
  attempt: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{ ok: boolean; text: string; answer: unknown }>;
  play: (args?: Record<string, unknown>) => Promise<unknown>;
  project: string;
  printed: () => string;
  godotPath: string;
  lspPort: number;
  dapPort: number;
  server: ServerProcess;
  serverEnv: Record<string, string>;
}

function godotRuns(candidate: string): boolean {
  const probe = spawnSyncHidden(candidate, ['--version'], { encoding: 'utf8', timeout: 60000 });
  return probe.status === 0;
}

function resolveGodotPath(): string | null {
  const spellings = (name: string): string[] =>
    process.platform === 'win32' ? [name, `${name}.exe`] : [name];

  return (
    [process.env['GODOT_PATH'], process.env['GODOT'], 'godot']
      .filter((name): name is string => Boolean(name))
      .flatMap(spellings)
      .find(godotRuns) ?? null
  );
}

const HOOKS_GD = [
  '@tool',
  'extends EditorPlugin',
  '',
  'const REQUEST: String = "res://.hook/request.json"',
  'const ANSWER: String = "res://.hook/answer.json"',
  '',
  'var _held: Array[Resource] = []',
  'var _trace: Array[Dictionary] = []',
  'var _recording: bool = false',
  'var _card: String = ""',
  'var _base: String = ""',
  'var _plan: Dictionary = {}',
  'var _fired: int = 0',
  'var _was: bool = false',
  'var _due: bool = false',
  'var _polled: Array[String] = []',
  'var _screen_at: int = -1',
  'var _gate: Node = null',
  'var _executor: Node = null',
  '',
  '',
  'func _process(_delta: float) -> void:',
  '\t_watch()',
  '\tif not FileAccess.file_exists(REQUEST):',
  '\t\treturn',
  '\tvar request: Variant = JSON.parse_string(FileAccess.get_file_as_string(REQUEST))',
  '\t# Left for the next frame rather than consumed: one read while it was being written was answered',
  '\t# with nothing done, and the case went on as if its edit had been made.',
  '\tif not request is Dictionary:',
  '\t\treturn',
  '\tvar removed: Error = DirAccess.remove_absolute(ProjectSettings.globalize_path(REQUEST))',
  '\tvar answer: Dictionary = {"removed": removed == OK}',
  '\tvar fields: Dictionary = request',
  '\tanswer.merge(await _answer(fields))',
  '\tanswer["op"] = str(fields.get("op", ""))',
  '\tvar file: FileAccess = FileAccess.open(ANSWER, FileAccess.WRITE)',
  '\tif file != null:',
  '\t\tvar stored: bool = file.store_string(JSON.stringify(answer))',
  '\t\tanswer["stored"] = stored',
  '\t\tfile.close()',
  '',
  '',
  'func _answer(fields: Dictionary) -> Dictionary:',
  '\tvar path: String = str(fields.get("path", ""))',
  '\tmatch str(fields.get("op", "")):',
  '\t\t"hold":',
  '\t\t\t_held.append(load(path))',
  '\t\t\treturn {"cached": ResourceLoader.has_cached(path)}',
  '\t\t"held":',
  '\t\t\treturn {"children": _held_children(path)}',
  '\t\t"play":',
  '\t\t\tEditorInterface.play_main_scene()',
  '\t\t\treturn {"playing": EditorInterface.is_playing_scene()}',
  '\t\t"playing":',
  '\t\t\treturn {"playing": EditorInterface.is_playing_scene()}',
  '\t\t"stop_then_play":',
  '\t\t\tvar tools: Node = EditorInterface.get_base_control().get_tree().root.find_child("PlayTools", true, false)',
  '\t\t\tvar stopped: Variant = tools.call("stop_playing", {}) if tools != null else null',
  '\t\t\tvar before: Dictionary = tools.call("playing_status", {}) if tools != null else {}',
  '\t\t\tEditorInterface.play_main_scene()',
  '\t\t\tvar after: Dictionary = tools.call("playing_status", {}) if tools != null else {}',
  '\t\t\treturn {"playing": EditorInterface.is_playing_scene(), "stopped": stopped != null, "playBefore": before.get("play"), "playAfter": after.get("play")}',
  '\t\t"profile_held":',
  '\t\t\tvar profiler: Node = EditorInterface.get_base_control().get_tree().root.find_child("ProfileTools", true, false)',
  '\t\t\treturn profiler.call("profile_read", {}) if profiler != null else {}',
  '\t\t"active_session":',
  '\t\t\tvar sessions: Node = EditorInterface.get_base_control().get_tree().root.find_child("ProfileTools", true, false)',
  '\t\t\treturn {"session": sessions.call("_active_session") if sessions != null else null}',
  '\t\t"open":',
  '\t\t\tEditorInterface.open_scene_from_path(path)',
  '\t\t"close_all":',
  '\t\t\tfor _tab: int in range(32):',
  '\t\t\t\tif EditorInterface.get_edited_scene_root() == null:',
  '\t\t\t\t\tbreak',
  '\t\t\t\tEditorInterface.close_scene()',
  '\t\t\treturn {"open": Array(EditorInterface.get_open_scenes())}',
  '\t\t"edit":',
  '\t\t\tEditorInterface.open_scene_from_path(path)',
  '\t\t\tvar root: Node = EditorInterface.get_edited_scene_root()',
  '\t\t\tvar added: Node = Node.new()',
  '\t\t\tadded.name = str(fields.get("node", "Edited"))',
  '\t\t\troot.add_child(added)',
  '\t\t\tadded.owner = root',
  '\t\t\tEditorInterface.mark_scene_as_unsaved()',
  '\t\t"tab_open":',
  '\t\t\tvar opened: Resource = load(path)',
  '\t\t\tif opened is Script:',
  '\t\t\t\tEditorInterface.edit_script(opened)',
  '\t\t\treturn _tab(path)',
  '\t\t"tab_text":',
  '\t\t\treturn _tab(path)',
  '\t\t"tab_type":',
  '\t\t\tvar code: CodeEdit = _code_of(path)',
  '\t\t\tif code != null:',
  '\t\t\t\tcode.insert_line_at(0, "# typed in the tab")',
  '\t\t\treturn _tab(path)',
  '\t\t"tab_close":',
  '\t\t\treturn {"closed": EditorInterface.get_script_editor().close_file(path) == OK}',
  '\t\t"save_settings":',
  '\t\t\treturn {"saved": ProjectSettings.save() == OK}',
  '\t\t"save_scenes":',
  '\t\t\tEditorInterface.save_all_scenes()',
  '\t\t\treturn {"saved": true}',
  '\t\t"scan_gate":',
  '\t\t\tvar filesystem: EditorFileSystem = EditorInterface.get_resource_filesystem()',
  '\t\t\tvar scene_file: GDScript = load("res://addons/gdharness_editor/scene_file.gd")',
  '\t\t\tvar plugin: Node = EditorInterface.get_base_control().get_tree().root.find_child("GdharnessBridgeClient", true, false).get_parent()',
  '\t\t\tvar idle: bool = not filesystem.is_scanning() and not filesystem.is_importing()',
  '\t\t\tvar _asked: Variant = scene_file.call("scan_later")',
  '\t\t\tvar due: bool = scene_file.get("scan_due")',
  '\t\t\tvar scanning_while_due: bool = filesystem.is_scanning()',
  '\t\t\tvar turned_away_while_due: bool = plugin.call("turned_away", "add_node")',
  '\t\t\tfilesystem.scan()',
  '\t\t\tvar scanning: bool = filesystem.is_scanning()',
  '\t\t\tvar add_node: bool = plugin.call("turned_away", "add_node")',
  '\t\t\tvar create_resource: bool = plugin.call("turned_away", "create_resource")',
  '\t\t\tvar scan_status: bool = plugin.call("turned_away", "scan_status")',
  '\t\t\tvar playing_status: bool = plugin.call("turned_away", "playing_status")',
  '\t\t\treturn {',
  '\t\t\t\t"idle": idle,',
  '\t\t\t\t"due": due,',
  '\t\t\t\t"scanningWhileDue": scanning_while_due,',
  '\t\t\t\t"turnedAwayWhileDue": turned_away_while_due,',
  '\t\t\t\t"scanning": scanning,',
  '\t\t\t\t"addNode": add_node,',
  '\t\t\t\t"createResource": create_resource,',
  '\t\t\t\t"scanStatus": scan_status,',
  '\t\t\t\t"playingStatus": playing_status,',
  '\t\t\t\t"stillScanning": filesystem.is_scanning(),',
  '\t\t\t}',
  '\t\t"forget":',
  '\t\t\tvar files: EditorFileSystem = EditorInterface.get_resource_filesystem()',
  // A full scan drops a deleted file and keeps its uid, and update_file does nothing during one, so the
  // delete and update_file share a frame with no scan running.
  '\t\t\tvar scene_file: GDScript = load("res://addons/gdharness_editor/scene_file.gd")',
  '\t\t\tif scene_file.call("scan_unfinished", files):',
  '\t\t\t\treturn {"scanning": true}',
  '\t\t\tvar gone_paths: Array = fields.get("paths", [])',
  '\t\t\tfor gone: Variant in gone_paths:',
  '\t\t\t\tDirAccess.remove_absolute(str(gone))',
  '\t\t\t\tfiles.update_file(str(gone))',
  '\t\t\treturn {"forgotten": gone_paths.size()}',
  '\t\t"uid_known":',
  '\t\t\treturn {"known": ResourceUID.has_id(ResourceUID.text_to_id(str(fields.get("uid", ""))))}',
  '\t\t"listed":',
  '\t\t\treturn {"listed": EditorInterface.get_resource_filesystem().get_filesystem_path(path) != null}',
  '\t\t"scan_due":',
  '\t\t\tvar scene_file: GDScript = load("res://addons/gdharness_editor/scene_file.gd")',
  '\t\t\tvar due: bool = scene_file.get("scan_due")',
  '\t\t\treturn {"due": due}',
  '\t\t"task_open":',
  '\t\t\tvar scene_file: GDScript = load("res://addons/gdharness_editor/scene_file.gd")',
  '\t\t\tvar dialog: Node = scene_file.call("_found_progress", EditorInterface.get_base_control().get_tree().root)',
  '\t\t\tif dialog != null:',
  '\t\t\t\tvar task: VBoxContainer = VBoxContainer.new()',
  '\t\t\t\ttask.name = "GdhProbeTask"',
  '\t\t\t\tfor said: String in ["Probing the editor...", "step one"]:',
  '\t\t\t\t\tvar label: Label = Label.new()',
  '\t\t\t\t\tlabel.text = said',
  '\t\t\t\t\ttask.add_child(label)',
  '\t\t\t\tdialog.add_child(task)',
  '\t\t\t\tdialog.set("visible", true)',
  '\t\t\tvar _asked: Variant = scene_file.call("scan_later")',
  '\t\t\tvar plugin: Node = EditorInterface.get_base_control().get_tree().root.find_child("GdharnessBridgeClient", true, false).get_parent()',
  '\t\t\treturn {',
  '\t\t\t\t"found": dialog != null,',
  '\t\t\t\t"inATask": scene_file.call("in_a_task"),',
  '\t\t\t\t"addNode": plugin.call("turned_away", "add_node"),',
  '\t\t\t\t"scanStatus": plugin.call("turned_away", "scan_status"),',
  '\t\t\t\t"busyWith": plugin.call("busy_with"),',
  '\t\t\t}',
  '\t\t"task_state":',
  '\t\t\tvar scene_file: GDScript = load("res://addons/gdharness_editor/scene_file.gd")',
  '\t\t\tvar filesystem: EditorFileSystem = EditorInterface.get_resource_filesystem()',
  '\t\t\tvar due: bool = scene_file.get("scan_due")',
  '\t\t\treturn {"due": due, "scanning": filesystem.is_scanning(), "importing": filesystem.is_importing()}',
  '\t\t"task_close":',
  '\t\t\tvar scene_file: GDScript = load("res://addons/gdharness_editor/scene_file.gd")',
  '\t\t\tvar dialog: Node = scene_file.call("_found_progress", EditorInterface.get_base_control().get_tree().root)',
  '\t\t\tif dialog != null:',
  '\t\t\t\tdialog.set("visible", false)',
  '\t\t\t\tvar task: Node = dialog.get_node_or_null("GdhProbeTask")',
  '\t\t\t\tif task != null:',
  '\t\t\t\t\ttask.free()',
  '\t\t\treturn {"inATask": scene_file.call("in_a_task")}',
  '\t\t"save_from_editor":',
  '\t\t\t_begin(path)',
  '\t\t\tvar given: Dictionary = {"scenePath": path}',
  '\t\t\tvar source: String = str(fields.get("from", "editor"))',
  '\t\t\tif not source.is_empty():',
  '\t\t\t\tgiven["from"] = source',
  '\t\t\tvar scenes: Node = _tool("SceneTools")',
  '\t\t\tvar saved: Variant = await scenes.call("save_scene", given)',
  '\t\t\t_recording = false',
  '\t\t\tvar after: Array = _gate.call("busy_with")',
  '\t\t\tvar fired: bool = _fired > 0',
  '\t\t\t_plan = {}',
  '\t\t\treturn {',
  '\t\t\t\t"answer": saved,',
  '\t\t\t\t"fired": fired,',
  '\t\t\t\t"polled": _polled,',
  '\t\t\t\t"away": _gate.call("turned_away", "add_node"),',
  '\t\t\t\t"busy": after[0],',
  '\t\t\t\t"showing": _executor.call("showing"),',
  '\t\t\t}',
  '\t\t"watch":',
  '\t\t\t_begin(path)',
  '\t\t\treturn {"watching": true}',
  '\t\t"watched":',
  '\t\t\t_recording = false',
  '\t\t\tvar remaining: Array = _gate.call("busy_with")',
  '\t\t\tvar acted: bool = _fired > 0',
  '\t\t\t_plan = {}',
  '\t\t\treturn {',
  '\t\t\t\t"fired": acted,',
  '\t\t\t\t"away": _gate.call("turned_away", "add_node"),',
  '\t\t\t\t"busy": remaining[0],',
  '\t\t\t\t"showing": _executor.call("showing"),',
  '\t\t\t}',
  '\t\t"during":',
  '\t\t\t_plan = {',
  '\t\t\t\t"when": str(fields.get("when", "front")),',
  '\t\t\t\t"act": str(fields.get("act", "open")),',
  '\t\t\t\t"other": str(fields.get("other", "")),',
  '\t\t\t\t"times": int(fields.get("times", 1)),',
  '\t\t\t}',
  '\t\t\t_fired = 0',
  '\t\t\treturn {"armed": true}',
  '\t\t"trace":',
  '\t\t\treturn {"trace": _trace}',
  '\t\t"view_frames":',
  '\t\t\tEditorInterface.set_main_screen_editor("2D")',
  '\t\t\tfor _settle: int in range(5):',
  '\t\t\t\tawait get_tree().process_frame',
  '\t\t\tif not main_screen_changed.is_connected(_on_screen):',
  '\t\t\t\tvar _joined: int = main_screen_changed.connect(_on_screen)',
  '\t\t\t_screen_at = -1',
  '\t\t\tvar started: int = Engine.get_process_frames()',
  '\t\t\tawait _tool("ViewTools").call("_switch_view", "3d")',
  '\t\t\tvar returned: int = Engine.get_process_frames() - started',
  '\t\t\tvar changed: int = _screen_at - started if _screen_at >= 0 else -1',
  '\t\t\tEditorInterface.set_main_screen_editor("2D")',
  '\t\t\treturn {"changedAfter": changed, "returnedAfter": returned}',
  '\t\t"dialogs":',
  '\t\t\tvar shown: Array[String] = []',
  '\t\t\tfor found: Node in EditorInterface.get_base_control().get_tree().root.find_children("*", "AcceptDialog", true, false):',
  '\t\t\t\tvar dialog: AcceptDialog = found as AcceptDialog',
  '\t\t\t\tif dialog != null and dialog.visible:',
  '\t\t\t\t\tshown.append(dialog.dialog_text)',
  '\t\t\t\t\tif bool(fields.get("hide", false)):',
  '\t\t\t\t\t\tdialog.hide()',
  '\t\t\treturn {"dialogs": shown}',
  '\treturn _report(path)',
  '',
  '',
  'func _on_screen(_screen: String) -> void:',
  '\t_screen_at = Engine.get_process_frames()',
  '',
  '',
  'func _tool(named: String) -> Node:',
  '\treturn EditorInterface.get_base_control().get_tree().root.find_child(named, true, false)',
  '',
  '',
  'func _begin(path: String) -> void:',
  '\t_card = path',
  '\t_base = FileAccess.get_file_as_string(path)',
  '\t_trace.clear()',
  '\t_polled.clear()',
  '\t_was = false',
  '\t_due = false',
  '\t_gate = _tool("GdharnessBridgeClient").get_parent()',
  '\t_executor = _tool("GdharnessToolExecutor")',
  '\t_recording = true',
  '',
  '',
  'func _watch() -> void:',
  '\tif not _recording:',
  '\t\treturn',
  '\tvar current: Node = EditorInterface.get_edited_scene_root()',
  '\tvar front: String = current.scene_file_path if current != null else ""',
  '\tvar changed: bool = FileAccess.get_file_as_string(_card) != _base',
  '\tvar busy: Array = _gate.call("busy_with")',
  '\t_trace.append({"front": front, "changed": changed, "away": _gate.call("turned_away", "add_node"), "busy": busy[0]})',
  '\tvar now: bool = front == _card and (changed or str(_plan.get("when", "")) == "front")',
  '\tif _due:',
  '\t\t_due = false',
  '\t\t_fired += 1',
  '\t\t_perform()',
  '\telif now and not _was and _fired < int(_plan.get("times", 0)):',
  '\t\t_due = true',
  '\t_was = now',
  '',
  '',
  'func _perform() -> void:',
  '\tif str(_plan.get("act", "")) == "poll":',
  '\t\tvar busy: Array = _gate.call("busy_with")',
  '\t\t_polled.append(str(busy[0]))',
  '\t\t_auto_reload().call("_check_for_changes")',
  '\t\treturn',
  '\tEditorInterface.open_scene_from_path(str(_plan.get("other", "")))',
  '\tvar root: Node = EditorInterface.get_edited_scene_root()',
  '\tif root.get_node_or_null("Stray") == null:',
  '\t\tvar stray: Node = Node.new()',
  '\t\tstray.name = "Stray"',
  '\t\troot.add_child(stray)',
  '\t\tstray.owner = root',
  '\t\tEditorInterface.mark_scene_as_unsaved()',
  '',
  '',
  'func _auto_reload() -> Node:',
  '\tfor found: Node in EditorInterface.get_base_control().get_tree().root.find_children("*", "EditorPlugin", true, false):',
  '\t\tvar script: Script = found.get_script()',
  '\t\tif script != null and script.resource_path.ends_with("auto_reload/auto_reload.gd"):',
  '\t\t\treturn found',
  '\treturn null',
  '',
  '',
  'func _code_of(path: String) -> CodeEdit:',
  '\tvar scripts: ScriptEditor = EditorInterface.get_script_editor()',
  '\tvar open: Array[Script] = scripts.get_open_scripts()',
  '\tvar editors: Array[ScriptEditorBase] = scripts.get_open_script_editors()',
  '\tfor at: int in range(mini(open.size(), editors.size())):',
  '\t\tvar base: Control = editors[at].get_base_editor()',
  '\t\tif open[at].resource_path == path and base is CodeEdit:',
  '\t\t\treturn base',
  '\treturn null',
  '',
  '',
  'func _tab(path: String) -> Dictionary:',
  '\tvar code: CodeEdit = _code_of(path)',
  '\treturn {',
  '\t\t"tabOpen": code != null,',
  '\t\t"text": code.text if code != null else "",',
  '\t\t"unsaved": path in EditorInterface.get_script_editor().get_unsaved_files(),',
  '\t}',
  '',
  '',
  'func _held_children(path: String) -> Array[String]:',
  '\tvar names: Array[String] = []',
  '\tfor resource: Resource in _held:',
  '\t\tvar scene: PackedScene = resource as PackedScene',
  '\t\tif scene == null or resource.resource_path != path:',
  '\t\t\tcontinue',
  '\t\tvar root: Node = scene.instantiate()',
  '\t\tfor child: Node in root.get_children():',
  '\t\t\tnames.append(str(child.name))',
  '\t\troot.free()',
  '\treturn names',
  '',
  '',
  'func _report(path: String) -> Dictionary:',
  '\tvar children: Array[String] = []',
  '\tfor root: Node in EditorInterface.get_open_scene_roots():',
  '\t\tif root.scene_file_path == path:',
  '\t\t\tfor child: Node in root.get_children():',
  '\t\t\t\tchildren.append(str(child.name))',
  '\tvar current: Node = EditorInterface.get_edited_scene_root()',
  '\treturn {',
  '\t\t"open": EditorInterface.get_open_scenes(),',
  '\t\t"unsaved": EditorInterface.get_unsaved_scenes(),',
  '\t\t"current": current.scene_file_path if current != null else "",',
  '\t\t"children": children,',
  '\t}',
  '',
];

const SHOWN_CARDS = 7;

function shownScenes(): Record<string, string[]> {
  const card = [
    '[gd_scene load_steps=2 format=3]',
    '',
    '[ext_resource type="Script" path="res://shown/card_frame.gd" id="1_frame"]',
    '',
    '[node name="Card" type="VBoxContainer"]',
    'offset_right = 400.0',
    'offset_bottom = 300.0',
    '',
    '[node name="Panel" type="Panel" parent="."]',
    'layout_mode = 2',
    'size_flags_vertical = 3',
    'script = ExtResource("1_frame")',
    '',
  ];
  const files: Record<string, string[]> = {
    'shown/card_frame.gd': [
      '@tool',
      'extends Panel',
      '',
      '@export var shape: PackedVector2Array = PackedVector2Array()',
      '',
      '',
      'func _ready() -> void:',
      '\tvar _joined: int = resized.connect(_lay)',
      '\t_lay()',
      '',
      '',
      'func _lay() -> void:',
      '\tshape = PackedVector2Array([Vector2.ZERO, size])',
      '',
    ],
    'shown/other.tscn': ['[gd_scene format=3]', '', '[node name="Other" type="Node2D"]', ''],
  };
  for (let number = 1; number <= SHOWN_CARDS; number += 1) {
    files[`shown/card_${number}.tscn`] = card;
  }
  return files;
}

const NAMED_CARDS = 7;

function namedCardSize(number: number): { width: number; height: number } {
  return { width: 300 + 20 * number, height: 200 + 10 * number };
}

function namedScenes(): Record<string, string[]> {
  const files: Record<string, string[]> = {};
  for (let number = 1; number <= NAMED_CARDS; number += 1) {
    const { width, height } = namedCardSize(number);
    files[`named/card_${number}.tscn`] = [
      '[gd_scene load_steps=2 format=3]',
      '',
      '[ext_resource type="Script" path="res://shown/card_frame.gd" id="1_frame"]',
      '',
      '[node name="Card" type="VBoxContainer"]',
      `offset_right = ${width}.0`,
      `offset_bottom = ${height}.0`,
      '',
      '[node name="Panel" type="Panel" parent="."]',
      'layout_mode = 2',
      'size_flags_vertical = 3',
      'script = ExtResource("1_frame")',
      '',
    ];
  }
  return files;
}

const SCENE_FILES: Record<string, string[]> = {
  ...shownScenes(),
  ...namedScenes(),
  'layers/base.tscn': [
    '[gd_scene format=3]',
    '',
    '[node name="Base" type="Node2D"]',
    '',
    '[node name="Given" type="Node2D" parent="."]',
    'position = Vector2(7, 7)',
    '',
  ],
  'layers/inherited.tscn': [
    '[gd_scene format=3]',
    '',
    '[ext_resource type="PackedScene" path="res://layers/base.tscn" id="1_base"]',
    '',
    '[node name="Base" instance=ExtResource("1_base")]',
    'position = Vector2(100, 0)',
    '',
  ],
  'layers/part.tscn': [
    '[gd_scene format=3]',
    '',
    '[node name="Part" type="Node2D"]',
    'position = Vector2(5, 5)',
    '',
    '[node name="Inner" type="Node2D" parent="."]',
    '',
  ],
  'layers/host.tscn': [
    '[gd_scene format=3]',
    '',
    '[ext_resource type="PackedScene" path="res://layers/part.tscn" id="1_part"]',
    '',
    '[node name="Host" type="Node"]',
    '',
    '[node name="Part" parent="." instance=ExtResource("1_part")]',
    '',
    '[node name="Panel" type="Node2D" parent="."]',
    '',
    '[node name="Leaf" type="Node2D" parent="Panel"]',
    '',
  ],
  'layers/held.tscn': ['[gd_scene format=3]', '', '[node name="Held" type="Node2D"]', ''],
  'layers/tab.tscn': ['[gd_scene format=3]', '', '[node name="Tab" type="Node2D"]', ''],
  'layers/edited.tscn': ['[gd_scene format=3]', '', '[node name="Edited" type="Node2D"]', ''],
  'layers/pointer.gd': [
    'extends Node',
    '',
    '@export var target: Node',
    '@export var spawns: Dictionary = {}',
    '@export var ids: Array[int] = []',
    '@export var speed: int = 3',
    '',
  ],
  'tiles/map.tscn': [
    '[gd_scene format=3]',
    '',
    '[node name="Map" type="Node2D"]',
    '',
    '[node name="Ground" type="TileMapLayer" parent="."]',
    '',
  ],
  'nav/outline.tres': [
    '[gd_resource type="NavigationPolygon" format=3]',
    '',
    '[resource]',
    'outlines = Array[PackedVector2Array]([PackedVector2Array(0, 0, 300, 0, 300, 300, 0, 300)])',
    'source_geometry_mode = 1',
    'source_geometry_group_name = &"walls"',
    '',
  ],
  'nav/grouped.tscn': [
    '[gd_scene load_steps=3 format=3]',
    '',
    '[ext_resource type="NavigationPolygon" path="res://nav/outline.tres" id="1_p"]',
    '',
    '[sub_resource type="CircleShape2D" id="CircleShape2D_c"]',
    'radius = 30.0',
    '',
    '[node name="Level" type="Node2D"]',
    '',
    '[node name="Region" type="NavigationRegion2D" parent="."]',
    'navigation_polygon = ExtResource("1_p")',
    '',
    '[node name="Pillar" type="StaticBody2D" parent="." groups=["walls"]]',
    'position = Vector2(150, 150)',
    '',
    '[node name="Shape" type="CollisionShape2D" parent="Pillar"]',
    'shape = SubResource("CircleShape2D_c")',
    '',
  ],
  'nav/other.tscn': [
    '[gd_scene load_steps=2 format=3]',
    '',
    '[sub_resource type="RectangleShape2D" id="RectangleShape2D_w"]',
    'size = Vector2(40, 40)',
    '',
    '[node name="Other" type="Node2D"]',
    '',
    '[node name="Wall" type="StaticBody2D" parent="." groups=["walls"]]',
    'position = Vector2(250, 50)',
    '',
    '[node name="Shape" type="CollisionShape2D" parent="Wall"]',
    'shape = SubResource("RectangleShape2D_w")',
    '',
  ],
  'renamed/speaker.gd': [
    'class_name Speaker',
    'extends Node',
    '',
    '',
    'func speak(times: int) -> String:',
    '\treturn "x".repeat(times)',
    '',
    '',
    'func twice() -> void:',
    '\tspeak(2)',
    '\tcall("speak", 1)',
    '',
  ],
  'renamed/shouter.gd': [
    'class_name Shouter',
    'extends Speaker',
    '',
    '',
    'func speak(times: int) -> String:',
    '\treturn super.speak(times * 2)',
    '',
    '',
    'func shout() -> void:',
    '\tspeak(1)',
    '',
  ],
  'renamed/listener.gd': [
    'extends Node',
    '',
    'var heard: Speaker = Speaker.new()',
    '',
    '',
    'class Echo:',
    '\tfunc speak(times: int) -> int:',
    '\t\treturn times',
    '',
    '',
    'func listen(loud: Shouter) -> void:',
    '\theard.speak(1)',
    '\tloud.speak(2)',
    '\tprint(Echo.new().speak(3))',
    '',
  ],
  'renamed/stage.tscn': [
    '[gd_scene load_steps=2 format=3]',
    '',
    '[ext_resource type="Script" path="res://renamed/speaker.gd" id="1_s"]',
    '',
    '[node name="Stage" type="Node"]',
    'script = ExtResource("1_s")',
    '',
  ],
  'watched/watched.gd': ['extends Node', '', 'const LEVEL: int = 1', ''],
  'watched/watched.tscn': [
    '[gd_scene load_steps=2 format=3]',
    '',
    '[ext_resource type="Script" path="res://watched/watched.gd" id="1_w"]',
    '',
    '[node name="Watched" type="Node"]',
    'script = ExtResource("1_w")',
    '',
  ],
  'layers/tool_node.gd': ['@tool', 'extends Node', '', '@export var target: Node', 'var hidden: int = 0', ''],
  'layers/tool_resource.gd': ['@tool', 'extends Resource', '', 'var hidden: int = 0', ''],
  'moves/library.tres': [
    '[gd_resource type="AnimationLibrary" load_steps=2 format=3]',
    '',
    '[sub_resource type="Animation" id="Animation_idle"]',
    'resource_name = "idle"',
    '',
    '[resource]',
    '_data = {',
    '&"idle": SubResource("Animation_idle")',
    '}',
    '',
  ],
  'moves/player.tscn': [
    '[gd_scene load_steps=2 format=3]',
    '',
    '[ext_resource type="AnimationLibrary" path="res://moves/library.tres" id="1_library"]',
    '',
    '[node name="Root" type="Node2D"]',
    '',
    '[node name="Sprite" type="Sprite2D" parent="."]',
    '',
    '[node name="Player" type="AnimationPlayer" parent="."]',
    'libraries = {',
    '&"moves": ExtResource("1_library")',
    '}',
    '',
  ],
};

function createProject(): string {
  // The editor answers with the real path: the temp directory is a symlink on macOS and an 8.3 name
  // on Windows.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'gdharness-editor-')));

  installAddons(dir);
  writeLoader(dir);

  writeFileSync(
    join(dir, 'project.godot'),
    [
      '; Engine configuration file.',
      'config_version=5',
      '',
      '[application]',
      'config/name="GdharnessEditorFixture"',
      'run/main_scene="res://main.tscn"',
      '',
      '[editor]',
      '',
      'run/main_run_args="--headless"',
      '',
      '[debug]',
      'gdscript/warnings/exclude_addons=false',
      'gdscript/warnings/untyped_declaration=2',
      'gdscript/warnings/inferred_declaration=2',
      'gdscript/warnings/unsafe_property_access=2',
      'gdscript/warnings/unsafe_method_access=2',
      'gdscript/warnings/unsafe_cast=2',
      'gdscript/warnings/static_called_on_instance=2',
      '',
      '[editor_plugins]',
      `enabled=PackedStringArray(${[...EDITOR_PLUGINS, 'fixture_hooks'].map((name) => `"res://addons/${name}/plugin.cfg"`).join(', ')})`,
      '',
      '[network]',
      '',
      'limits/debugger/max_queued_messages=3072',
      '',
      '[autoload]',
      '',
      `${RUNTIME_AUTOLOAD.name}="*res://${RUNTIME_AUTOLOAD.path}"`,
      '',
      '[input]',
      '',
      `${FIXTURE_ACTION}={`,
      '"deadzone": 0.2,',
      '"events": []',
      '}',
      '',
    ].join('\n'),
  );

  writeFileSync(
    join(dir, 'sound.gd'),
    [
      'extends Node',
      '',
      'signal rang(times: int)',
      '',
      'var count: int = 0',
      '',
      '',
      'func ring(times: int) -> int:',
      '\tcount += times',
      '\trang.emit(count)',
      '\treturn count',
      '',
    ].join('\n'),
  );

  writeFileSync(
    join(dir, 'broken.gd'),
    ['extends Node', '', '', 'func ring( -> int:', '\tpass', ''].join('\n'),
  );

  writeFileSync(
    join(dir, 'clapper.gd'),
    ['class_name Clapper', 'extends Node', '', '', 'func weight() -> int:', '\treturn 1', ''].join('\n'),
  );

  const crowd = Number(process.env['GDHARNESS_EXTRA_CLASSES'] ?? '0');
  if (crowd > 0) {
    mkdirSync(join(dir, 'crowd'), { recursive: true });
    for (let index = 0; index < crowd; index += 1) {
      writeFileSync(
        join(dir, 'crowd', `filler_${index}.gd`),
        [
          `class_name Filler${index}`,
          'extends Node',
          '',
          '',
          'func value() -> int:',
          `\treturn ${index}`,
          '',
        ].join('\n'),
      );
    }
  }

  writeFileSync(
    join(dir, 'bell.gd'),
    [
      'class_name Bell',
      'extends Node',
      '',
      'var clapper: Clapper = Clapper.new()',
      'var tolls: int = 0',
      '',
      '',
      'func toll() -> int:',
      '\ttolls += clapper.weight()',
      '\treturn tolls',
      '',
    ].join('\n'),
  );

  writeFileSync(
    join(dir, 'ringer.gd'),
    [
      'class_name Ringer',
      'extends Node',
      '',
      'var bell: Bell = Bell.new()',
      '',
      '',
      'func ring_once() -> int:',
      '\treturn bell.toll()',
      '',
    ].join('\n'),
  );

  writeFileSync(join(dir, 'peal.gd'), PEAL_GD.join('\n'));
  writeFileSync(join(dir, 'tower.gd'), TOWER_GD.join('\n'));

  writeFileSync(join(dir, 'main.gd'), MAIN_GD.join('\n'));
  writeFileSync(
    join(dir, 'main.tscn'),
    [
      '[gd_scene load_steps=3 format=3]',
      '',
      '[ext_resource type="Script" path="res://main.gd" id="1_main"]',
      '[ext_resource type="Script" path="res://ringer.gd" id="2_ringer"]',
      '',
      '[node name="Main" type="Node"]',
      'script = ExtResource("1_main")',
      '',
      '[node name="Ringer" type="Node" parent="."]',
      'script = ExtResource("2_ringer")',
      '',
    ].join('\n'),
  );

  mkdirSync(join(dir, 'addons', 'fixture_hooks'), { recursive: true });
  writeFileSync(
    join(dir, 'addons', 'fixture_hooks', 'plugin.cfg'),
    [
      '[plugin]',
      '',
      'name="fixture_hooks"',
      'description=""',
      'author=""',
      'version="1"',
      'script="plugin.gd"',
      '',
    ].join('\n'),
  );
  writeFileSync(join(dir, 'addons', 'fixture_hooks', 'plugin.gd'), HOOKS_GD.join('\n'));
  for (const [name, lines] of Object.entries(SCENE_FILES)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), lines.join('\n'));
  }
  writeFileSync(
    join(dir, 'tiles', 'atlas.png'),
    pixelPng(8, 4, (x) => (x < 4 ? [200, 60, 60, 255] : [0, 0, 0, 0])),
  );
  mkdirSync(join(dir, 'pictures'), { recursive: true });
  writeFileSync(join(dir, 'pictures', 'stave.png'), solidPng(40, 160, 40));

  writeFileSync(
    join(dir, 'states.tscn'),
    [
      '[gd_scene load_steps=2 format=3]',
      '',
      '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]',
      '',
      '[node name="Root" type="Node2D"]',
      '',
      '[node name="Tree" type="AnimationTree" parent="."]',
      'tree_root = SubResource("StateMachine_1")',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(dir, 'moves', 'treed.tscn'),
    [
      '[gd_scene load_steps=3 format=3]',
      '',
      '[ext_resource type="AnimationLibrary" path="res://moves/library.tres" id="1_library"]',
      '',
      '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]',
      '',
      '[node name="Root" type="Node2D"]',
      '',
      '[node name="Body" type="Node2D" parent="."]',
      '',
      '[node name="Player" type="AnimationPlayer" parent="Body"]',
      'libraries = {',
      '&"moves": ExtResource("1_library")',
      '}',
      '',
      '[node name="Tree" type="AnimationTree" parent="."]',
      'tree_root = SubResource("StateMachine_1")',
      'anim_player = NodePath("../Body/Player")',
      '',
    ].join('\n'),
  );

  return dir;
}

async function exited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolve) => {
    child.once('exit', () => {
      resolve();
    });
    setTimeout(resolve, 10_000);
  });
}

// Windows refuses to unlink a directory a process still has open, and the played game closes in
// its own time.
async function removeWhenFree(directory: string): Promise<string | null> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      sweep(directory);
      return null;
    } catch (error) {
      await delay(250);
      if (attempt === 39) {
        return `${directory} is still held: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
  }
  return null;
}

function fileText(project: string, name: string): string {
  return readFileSync(join(project, name), 'utf8');
}

const noStall = async (): Promise<void> => {
  await Promise.resolve();
};
let noteStall = noStall;

async function hook(project: string, request: Record<string, unknown>): Promise<unknown> {
  const directory = join(project, '.hook');
  mkdirSync(directory, { recursive: true });
  const answer = join(directory, 'answer.json');
  rmSync(answer, { force: true });
  // Renamed into place: the editor polls every frame, and a half read on macOS answered with nothing
  // done.
  const pending = join(directory, 'request.json.part');
  writeFileSync(pending, JSON.stringify(request));
  renameSync(pending, join(directory, 'request.json'));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (existsSync(answer)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(answer, 'utf8'));
      } catch {
        await delay(100);
        continue;
      }
      rmSync(answer, { force: true });
      assert.equal(
        get(parsed, 'op'),
        request['op'],
        `the fixture hook did not carry out ${JSON.stringify(request)}: ${JSON.stringify(parsed)}`,
      );
      return parsed;
    }
    await delay(100);
  }
  await noteStall();
  throw new Error(`the fixture hook never answered ${JSON.stringify(request)}`);
}

function nodeBody(scene: string, name: string): string {
  const found = new RegExp(`\\[node name="${name}"[^\\n]*\\n([\\s\\S]*?)(?=\\r?\\n\\[|$)`).exec(scene);
  assert.ok(found, `the scene has no node ${name}:\n${scene}`);
  return (found[1] ?? '').trim();
}

function symbolNames(symbols: unknown[]): string[] {
  return symbols.flatMap((symbol) => [
    asString(get(symbol, 'name'), 'name'),
    ...symbolNames(asArray(get(symbol, 'children') ?? [], 'children')),
  ]);
}

function nodePaths(tree: unknown): string[] {
  const children = asArray(get(tree, 'children'), 'children').flatMap(nodePaths);
  return [asString(get(tree, 'path'), 'path'), ...children].toSorted();
}

async function withEditor(godotPath: string, body: (editor: Editor) => Promise<void>): Promise<void> {
  const project = createProject();
  const home = join(project, 'home');
  mkdirSync(home);
  writeFileSync(join(home, '.gdignore'), '');

  const bridgePort = await reservePort();
  const lspPort = await reservePort();
  const dapPort = await reservePort();

  const own = {
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home,
    XDG_DATA_HOME: home,
    XDG_CACHE_HOME: home,
    // Named here so the server and the game agree on the directory, which Windows can spell two ways.
    GDHARNESS_RUNTIME_DIR: join(home, 'runtime'),
  };

  const serverEnv: Record<string, string> = {
    ...own,
    GDHARNESS_BRIDGE_PORT: String(bridgePort),
    GDHARNESS_LSP_PORT: String(lspPort),
    GDHARNESS_DAP_PORT: String(dapPort),
    GODOT_PATH: godotPath,
    GDHARNESS_DEBUG: '1',
  };
  const server = new ServerProcess({ env: serverEnv });

  const invoke = async (name: string, args: Record<string, unknown>) => {
    const response = await server
      .request('tools/call', { name, arguments: args }, TOOL_TIMEOUT_MS)
      .catch(async (error: unknown) => {
        await noteStall();
        throw error;
      });
    if (
      get(response, 'result', 'isError') === true &&
      (textOf(response) ?? '').includes('did not answer within')
    ) {
      await noteStall();
    }
    return response;
  };

  const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    const response = await invoke(name, args);
    assert.notEqual(get(response, 'result', 'isError'), true, `${name} was refused: ${textOf(response)}`);
    const payload = parseTextContent(response);
    assert.notEqual(payload, null, `${name} answered with no content: ${textOf(response)}`);
    return payload;
  };

  const refusal = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const response = await invoke(name, args);
    assert.equal(get(response, 'result', 'isError'), true, `${name} should have been refused`);
    return textOf(response) ?? '';
  };

  const attempt = async (name: string, args: Record<string, unknown>) => {
    const response = await invoke(name, args);
    const failed = get(response, 'error');
    assert.equal(
      failed,
      undefined,
      `${name} failed in the protocol rather than answering: ${JSON.stringify(failed)}`,
    );
    return {
      ok: get(response, 'result', 'isError') !== true,
      text: textOf(response) ?? '',
      answer: parseTextContent(response),
    };
  };

  const play = async (args: Record<string, unknown> = {}): Promise<unknown> => {
    const run = await call('editor_run', { projectPath: project, runtimeWaitMs: RUNTIME_BOOT_MS, ...args });
    if (get(run, 'runtime', 'listening') !== true) {
      const said = (await attempt('editor_output', {})).text;
      const what =
        get(run, 'runtime', 'mayYetAnnounce') === true
          ? 'had still not announced itself'
          : 'is not coming up at all';
      assert.fail(`the game ${what}: ${JSON.stringify(run)}\n${said}`);
    }
    return run;
  };

  const editor: ChildProcess = spawnHidden(
    godotPath,
    [
      '--editor',
      ...(process.env['GDHARNESS_WINDOWED_EDITOR'] === '1' ? [] : ['--headless']),
      '--path',
      project,
      '--lsp-port',
      String(lspPort),
      '--dap-port',
      String(dapPort),
      'res://main.tscn',
    ],
    {
      env: {
        ...process.env,
        GDHARNESS_BRIDGE_PORT: String(bridgePort),
        GDHARNESS_LSP_PORT: String(lspPort),
        GDHARNESS_DAP_PORT: String(dapPort),
        ...own,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  const engineOutput: string[] = [];
  editor.stdout?.on('data', (chunk: Buffer) => engineOutput.push(chunk.toString()));
  editor.stderr?.on('data', (chunk: Buffer) => engineOutput.push(chunk.toString()));
  const thread = sampleThread(editor.pid);
  let atStall: string | null = null;
  noteStall = async () => {
    atStall ??= await thread.account();
  };

  try {
    await server.initialize('editor-fixture');

    await timedCase('the editor start', async () => {
      await waitForTheBridge({ editor, engineOutput, invoke });
    });

    const printed = (): string => engineOutput.join('');
    await body({
      call,
      refusal,
      attempt,
      play,
      project,
      printed,
      godotPath,
      lspPort,
      dapPort,
      server,
      serverEnv,
    });
    if (process.platform === 'linux' || process.platform === 'win32') {
      const account = await thread.account();
      assert.ok(
        account !== '' && !account.startsWith(NO_STACKS),
        `the editor's main thread was sampled: ${account}`,
      );
    }
  } catch (error) {
    throw await editorFailure(error, { editor, engineOutput, thread, server, atStall });
  } finally {
    noteStall = noStall;
    await thread.stop();
    await invoke('editor_run', { op: 'stop' }).catch(() => undefined);

    editor.kill();
    await exited(editor);
    await server.stop();

    for (const { pid } of await endEnginesUnder(project)) {
      console.log(`ended engine ${pid}, which was still holding the fixture project`);
    }
    const held = await removeWhenFree(project);
    if (held !== null) {
      console.warn(held);
    }
  }
}

async function waitForTheBridge(running: {
  editor: ChildProcess;
  engineOutput: string[];
  invoke: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
}): Promise<void> {
  const { editor, engineOutput, invoke } = running;
  const deadline = Date.now() + CONNECT_TIMEOUT_MS;
  let connected = false;
  while (!connected && Date.now() < deadline) {
    if (editor.exitCode !== null) {
      throw new Error(`the editor exited with ${editor.exitCode}:\n${engineOutput.join('')}`);
    }
    connected = get(parseTextContent(await invoke('editor_status', {})), 'editor', 'connected') === true;
    if (!connected) await delay(250);
  }
  assert.ok(connected, `the editor never reached the bridge:\n${engineOutput.join('')}`);
}

async function editorFailure(
  failure: unknown,
  running: {
    editor: ChildProcess;
    engineOutput: string[];
    thread: ReturnType<typeof sampleThread>;
    server: ServerProcess;
    atStall: string | null;
  },
): Promise<Error> {
  const { editor, engineOutput, thread, server, atStall } = running;
  const said = engineOutput.join('').trim();
  const state =
    editor.exitCode === null && editor.signalCode === null
      ? 'still running'
      : `gone (exit ${editor.exitCode ?? 'none'}, signal ${editor.signalCode ?? 'none'})`;
  const sampled = await thread.account();
  const stalled =
    atStall === null || atStall === ''
      ? ''
      : `\n\nThe editor's main thread up to when it first did not answer:\n${atStall}`;
  return new Error(
    `${failure instanceof Error ? failure.stack : String(failure)}\n\nThe editor this started is ${state}. It said:\n${said}\n\nThe server's last ${SERVER_ACCOUNT_CHARS} characters:\n${accountOf(server)}${stalled}${sampled === '' ? '' : `\n\nThe editor's main thread, sampled every quarter second:\n${sampled}`}`,
    { cause: failure },
  );
}

async function testAWriteBesideAViewportTextureSaysNothingOfItsPath({
  call,
  project,
  printed,
}: Editor): Promise<void> {
  mkdirSync(join(project, 'viewport_texture'), { recursive: true });
  writeFileSync(
    join(project, 'viewport_texture', 'view.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n' +
      '[sub_resource type="ViewportTexture" id="1"]\nresource_local_to_scene = true\nviewport_path = NodePath("Ground")\n\n' +
      '[node name="Root" type="Node2D"]\n\n' +
      '[node name="Ground" type="SubViewport" parent="."]\n\n' +
      '[node name="Picture" type="Sprite2D" parent="."]\ntexture = SubResource("1")\n',
  );
  const scene = { projectPath: project, scenePath: 'res://viewport_texture/view.tscn' };
  await call('editor_rescan', { projectPath: project });
  const before = printed().length;
  await call('scene_node', {
    ...scene,
    op: 'set',
    nodePath: 'Picture',
    properties: { position: { x: 12, y: 34 } },
  });
  await delay(1000);
  assert.deepEqual(
    get(await call('scene_node', { ...scene, op: 'get', nodePath: 'Picture' }), 'properties', 'position'),
    { _type: 'Vector2', x: 12, y: 34 },
    'the write went through',
  );
  assert.match(
    fileText(project, 'viewport_texture/view.tscn'),
    /viewport_path = NodePath\("Ground"\)/,
    'and the texture still names its viewport',
  );
  const said = printed().slice(before);
  assert.doesNotMatch(withoutLooksElsewhere(said), /Path to node is invalid/, said.slice(-3000));
  const theirs = said.replaceAll('res://addons/gdharness_editor/', 'res://game/');
  assert.equal(withoutLooksElsewhere(theirs), theirs, "a game's own load of such a scene is left as printed");
}

// Godot's socket takes 64 KiB a message unless told otherwise and drops a larger answer.
async function testALargeValueCrossesTheEditorsSocket({ call, project }: Editor): Promise<void> {
  mkdirSync(join(project, 'large'), { recursive: true });
  writeFileSync(
    join(project, 'large', 'note.tscn'),
    '[gd_scene format=3]\n\n[node name="Root" type="Node"]\n',
  );
  const scene = { projectPath: project, scenePath: 'res://large/note.tscn' };
  await call('editor_rescan', { projectPath: project });
  const note = 'abcdefgh'.repeat(128 * 1024);
  await call('scene_node', { ...scene, op: 'set', nodePath: '.', properties: { editor_description: note } });
  const read = get(await call('scene_node', { ...scene, op: 'get', nodePath: '.' }), 'properties');
  assert.equal(get(read, 'editor_description'), note, 'the mebibyte comes back whole');
}

async function testABranchIsSavedAsItsOwnScene({ call, refusal, project }: Editor): Promise<void> {
  mkdirSync(join(project, 'branch'), { recursive: true });
  await call('editor_rescan', { projectPath: project });
  await call('resource_edit', {
    projectPath: project,
    resourcePath: 'res://branch/set.tres',
    op: 'create_tileset',
    sources: [{ texture: 'res://tiles/atlas.png', tileSize: { x: 4, y: 4 } }],
  });
  writeFileSync(
    join(project, 'branch', 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n' +
      '[ext_resource type="TileSet" path="res://branch/set.tres" id="1"]\n\n' +
      '[node name="Main" type="Node2D"]\n\n' +
      '[node name="Follow" type="RemoteTransform2D" parent="."]\nremote_path = NodePath("%Tiles")\n\n' +
      '[node name="Branch" type="Node2D" parent="."]\nposition = Vector2(8, 9)\n\n' +
      '[node name="Tiles" type="TileMapLayer" parent="Branch"]\nunique_name_in_owner = true\n' +
      'tile_set = ExtResource("1")\n\n' +
      '[node name="Sprite" type="Sprite2D" parent="Branch"]\n\n' +
      '[connection signal="visibility_changed" from="Follow" to="Branch/Sprite" method="hide"]\n',
  );
  await call('editor_rescan', { projectPath: project });
  const host = { projectPath: project, scenePath: 'res://branch/main.tscn' };
  await call('scene_node', {
    ...host,
    op: 'set_tilemap_cells',
    nodePath: 'Branch/Tiles',
    cells: [
      { coords: { x: 0, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
      { coords: { x: 2, y: 3 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
    ],
  });
  const tilesOf = async (scenePath: string, nodePath: string): Promise<unknown> => {
    const read = await call('scene_node', { projectPath: project, scenePath, op: 'get', nodePath });
    return { count: get(read, 'cellCount'), cells: get(read, 'cells') };
  };
  const cells = await tilesOf(host.scenePath, 'Branch/Tiles');
  assert.equal(get(cells, 'count'), 2, JSON.stringify(cells));
  const idOf = (scene: string): string =>
    / unique_id=(\d+)/.exec(
      scene.split('\n').find((line) => line.startsWith('[node name="Branch"')) ?? '',
    )?.[1] ?? 'none';
  const branchId = idOf(fileText(project, 'branch/main.tscn'));
  assert.match(branchId, /^\d+$/, fileText(project, 'branch/main.tscn'));

  const saved = await call('scene_node', {
    ...host,
    op: 'save_branch',
    nodePath: 'Branch',
    newScenePath: 'res://branch/part.tscn',
  });
  assert.deepEqual(
    get(saved, 'retargeted'),
    [
      {
        scenePath: 'res://branch/main.tscn',
        nodePath: 'Follow',
        property: 'remote_path',
        from: '%Tiles',
        to: '../Branch/Tiles',
      },
    ],
    text(saved),
  );
  const tree = await call('scene_tree', host);
  assert.deepEqual(
    asArray(get(tree, 'tree', 'children'), 'children').map((child) => [
      get(child, 'name'),
      get(child, 'instanceOf'),
    ]),
    [
      ['Follow', undefined],
      ['Branch', 'res://branch/part.tscn'],
    ],
    text(tree),
  );
  const held = fileText(project, 'branch/main.tscn');
  assert.equal(idOf(held), branchId, held);
  assert.equal(nodeBody(held, 'Branch'), 'position = Vector2(8, 9)', held);
  assert.ok(
    held.includes('[connection signal="visibility_changed" from="Follow" to="Branch/Sprite" method="hide"]'),
    held,
  );
  assert.deepEqual(await tilesOf(host.scenePath, 'Branch/Tiles'), cells, 'the instance has the cells');
  assert.deepEqual(await tilesOf('res://branch/part.tscn', 'Tiles'), cells, 'the new scene has the cells');
  assert.ok(!nodeBody(fileText(project, 'branch/part.tscn'), 'Branch').includes('position'));
  assert.match(
    await refusal('scene_node', {
      ...host,
      op: 'save_branch',
      nodePath: 'Branch',
      newScenePath: 'res://branch/again.tscn',
    }),
    /is an instance of res:\/\/branch\/part\.tscn/,
  );
}

async function testSceneNodes({ call, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: SCENE };

  await call('scene_create', { ...scene, rootNodeType: 'Node2D' });
  assert.ok(existsSync(join(project, 'fixture.tscn')), 'scene_create should write the scene file');

  await call('scene_node', { ...scene, op: 'add', nodeType: 'Button', nodeName: 'Press' });
  const worded = await call('scene_node', {
    ...scene,
    op: 'set',
    nodePath: 'Press',
    properties: { text: 'Go' },
  });
  assert.equal(get(worded, 'alsoChanged'), undefined, `a text moves nothing else: ${JSON.stringify(worded)}`);
  const sized = await call('scene_node', {
    ...scene,
    op: 'set',
    nodePath: 'Press',
    properties: { size: { x: 120, y: 40 } },
  });
  assert.deepEqual(
    get(sized, 'alsoChanged'),
    { offset_right: { was: 0, now: 120 }, offset_bottom: { was: 0, now: 40 } },
    `the editor names the offsets a size set: ${JSON.stringify(sized)}`,
  );

  const read = await call('scene_node', { ...scene, op: 'get', nodePath: 'Press' });
  assert.equal(get(read, 'properties', 'text'), 'Go', 'the property should read back off the node');
  assert.equal(get(read, 'note'), undefined, 'a node with something set needs no note');
  assert.match(fileText(project, 'fixture.tscn'), /text = "Go"/, 'and be in the saved scene');

  const bare = await call('scene_node', { ...scene, op: 'get', nodePath: '.' });
  assert.deepEqual(get(bare, 'properties'), {}, JSON.stringify(bare));
  assert.match(
    String(get(bare, 'note')),
    /at its default.*includeDefaults: true lists them/,
    JSON.stringify(bare),
  );
  const whole = await call('scene_node', { ...scene, op: 'get', nodePath: '.', includeDefaults: true });
  assert.ok(get(whole, 'properties', 'position') !== undefined, JSON.stringify(whole));
  assert.equal(get(whole, 'note'), undefined, 'and a read that lists them needs no note');
  await call('scene_node', { ...scene, op: 'add', nodeType: 'CollisionShape2D', nodeName: 'Hit' });
  await call('scene_node', {
    ...scene,
    op: 'set',
    nodePath: 'Hit',
    properties: { shape: { _type: 'CircleShape2D', radius: 8 } },
  });
  const hit = await call('scene_node', { ...scene, op: 'get', nodePath: 'Hit', includeDefaults: true });
  assert.deepEqual(
    get(hit, 'properties', 'shape'),
    { _type: 'CircleShape2D', radius: 8, custom_solver_bias: 0, resource_name: '' },
    JSON.stringify(hit),
  );
  await call('scene_node', { ...scene, op: 'delete', nodePath: 'Hit' });

  await call('scene_node', { ...scene, op: 'add', nodeType: 'Node2D', nodeName: 'Panel' });
  await call('scene_node', { ...scene, op: 'duplicate', nodePath: 'Press', newName: 'Copy' });
  await call('scene_node', { ...scene, op: 'reparent', nodePath: 'Copy', newParentPath: 'Panel' });

  assert.deepEqual(
    nodePaths(get(await call('scene_tree', scene), 'tree')),
    ['.', 'Panel', 'Panel/Copy', 'Press'],
    'the duplicate should be under its new parent',
  );
  assert.match(fileText(project, 'fixture.tscn'), /\[node name="Copy" type="Button" parent="Panel"/);

  const panelId = /^\[node name="Panel" type="Node2D" parent="\." unique_id=(\d+)\]$/m.exec(
    fileText(project, 'fixture.tscn'),
  )?.[1];
  assert.ok(panelId !== undefined, fileText(project, 'fixture.tscn'));
  const retyped = await call('scene_node', {
    ...scene,
    op: 'change_type',
    nodePath: 'Panel',
    nodeType: 'Marker2D',
  });
  assert.equal(get(retyped, 'wasType'), 'Node2D', JSON.stringify(retyped));
  assert.match(
    fileText(project, 'fixture.tscn'),
    new RegExp(String.raw`^\[node name="Panel" type="Marker2D" parent="\." unique_id=${panelId}\]$`, 'm'),
  );
  assert.match(fileText(project, 'fixture.tscn'), /\[node name="Copy" type="Button" parent="Panel"/);
  await call('scene_node', { ...scene, op: 'change_type', nodePath: 'Panel', nodeType: 'Node2D' });
  assert.match(
    fileText(project, 'fixture.tscn'),
    new RegExp(String.raw`^\[node name="Panel" type="Node2D" parent="\." unique_id=${panelId}\]$`, 'm'),
  );

  await call('scene_node', { ...scene, op: 'delete', nodePath: 'Panel/Copy' });
  assert.deepEqual(nodePaths(get(await call('scene_tree', scene), 'tree')), ['.', 'Panel', 'Press']);
  assert.doesNotMatch(fileText(project, 'fixture.tscn'), /name="Copy"/, 'and be gone from the file');

  await call('scene_node', { ...scene, op: 'set', nodePath: 'Panel', properties: { name: 'Shelf' } });
  assert.deepEqual(
    nodePaths(get(await call('scene_tree', scene), 'tree')),
    ['.', 'Press', 'Shelf'],
    'a set of name should rename the node',
  );
  assert.match(fileText(project, 'fixture.tscn'), /\[node name="Shelf" type="Node2D" parent="\."[ \]]/);
  await call('scene_node', { ...scene, op: 'set', nodePath: 'Shelf', properties: { name: 'Panel' } });

  const saved = await call('scene_create', { ...scene, op: 'save' });
  assert.equal(get(saved, 'savedPath'), SCENE, 'a save should answer with where it went');
  const copy = 'res://made/copy.tscn';
  await call('scene_create', { ...scene, op: 'save_as', newPath: copy });
  assert.deepEqual(
    nodePaths(get(await call('scene_tree', { projectPath: project, scenePath: copy }), 'tree')),
    ['.', 'Panel', 'Press'],
    'and a copy should hold the same nodes, in a directory the save made',
  );

  writeFileSync(
    join(project, 'menu.tscn'),
    '[gd_scene format=3]\n\n[node name="Main" type="Control"]\nlayout_mode = 3\nanchors_preset = 0\n\n' +
      '[node name="Menu" type="VBoxContainer" parent="."]\nlayout_mode = 1\nanchors_preset = 8\n' +
      'anchor_left = 0.5\nanchor_top = 0.5\nanchor_right = 0.5\nanchor_bottom = 0.5\n' +
      'offset_left = -150.0\noffset_top = -80.0\noffset_right = 150.0\noffset_bottom = 80.0\n',
  );
  const menu = { projectPath: project, scenePath: 'res://menu.tscn' };
  const row = await call('scene_node', {
    ...menu,
    op: 'add',
    parentNodePath: 'Menu',
    nodeType: 'HBoxContainer',
    nodeName: 'Row',
  });
  assert.deepEqual(
    get(row, 'alsoSaved'),
    [
      { node: 'Menu', property: 'grow_horizontal', saved: 2 },
      { node: 'Menu', property: 'grow_vertical', saved: 2 },
    ],
    `the editor names the grow directions it saved on the menu: ${JSON.stringify(row)}`,
  );
  const again = await call('scene_node', {
    ...menu,
    op: 'add',
    parentNodePath: 'Menu',
    nodeType: 'HBoxContainer',
    nodeName: 'Other',
  });
  assert.equal(
    get(again, 'alsoSaved'),
    undefined,
    `and nothing once the file says them: ${JSON.stringify(again)}`,
  );

  writeFileSync(
    join(project, 'menu_set.tscn'),
    '[gd_scene format=3]\n\n[node name="Main" type="Control"]\nlayout_mode = 3\nanchors_preset = 0\n\n' +
      '[node name="Menu" type="VBoxContainer" parent="."]\nlayout_mode = 1\nanchors_preset = 8\n' +
      'anchor_left = 0.5\nanchor_top = 0.5\nanchor_right = 0.5\nanchor_bottom = 0.5\n' +
      'offset_left = -150.0\noffset_top = -80.0\noffset_right = 150.0\noffset_bottom = 80.0\n',
  );
  const named = await call('scene_node', {
    projectPath: project,
    scenePath: 'res://menu_set.tscn',
    op: 'set',
    nodePath: 'Menu',
    properties: { tooltip_text: 'Settings' },
  });
  assert.deepEqual(
    [get(named, 'alsoSaved'), get(named, 'alsoChanged')],
    [
      [
        { node: 'Menu', property: 'grow_horizontal', saved: 2 },
        { node: 'Menu', property: 'grow_vertical', saved: 2 },
      ],
      undefined,
    ],
    `the lines the named node gained are said: ${JSON.stringify(named)}`,
  );
}

async function testValuesSurviveBeingRead({ call, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: SCENE };
  const points = [
    { _type: 'Vector2', x: 10, y: 20 },
    { _type: 'Vector2', x: 30, y: 40 },
  ];
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Polygon2D', nodeName: 'Shape' });
  await call('scene_node', {
    ...scene,
    op: 'set',
    nodePath: 'Shape',
    properties: { polygon: points, color: { _type: 'Color', r: 0.25, g: 0.5, b: 0.75, a: 1 } },
  });

  const read = await call('scene_node', { ...scene, op: 'get', nodePath: 'Shape' });
  const held = asArray(get(read, 'properties', 'polygon') ?? []);
  assert.equal(held.length, 2, `the points should come back as points: ${text(read)}`);
  assert.equal(asNumber(get(held[0], 'x')), 10, `the first point should be the one written: ${text(read)}`);
  assert.equal(asString(get(held[1], '_type')), 'Vector2', `each one tagged: ${text(read)}`);
  assert.equal(
    asNumber(get(read, 'properties', 'color', 'g')),
    0.5,
    `and a colour should be a colour: ${text(read)}`,
  );

  await call('scene_node', { ...scene, op: 'add', nodeType: 'Polygon2D', nodeName: 'Echo' });
  await call('scene_node', {
    ...scene,
    op: 'set',
    nodePath: 'Echo',
    properties: { polygon: held, color: get(read, 'properties', 'color') },
  });
  const saved = fileText(project, 'fixture.tscn');
  const written = [...saved.matchAll(/polygon = PackedVector2Array\(([^)]*)\)/g)].map((one) => one[1]);
  assert.equal(written.length, 2, `both polygons should be in the scene: ${written.join(' | ')}`);
  assert.equal(written[0], written[1], `and hold the same points: ${written.join(' | ')}`);
  assert.match(String(written[0]), /10, 20, 30, 40/, `which are the ones written: ${written[0]}`);

  await call('scene_node', { ...scene, op: 'delete', nodePath: 'Echo' });
  await call('scene_node', { ...scene, op: 'delete', nodePath: 'Shape' });
}

async function testAValueTheSceneCannotHoldIsRefused({ call, refusal, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: SCENE };
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Polygon2D', nodeName: 'Guarded' });

  const set = (properties: Record<string, unknown>) => ({
    ...scene,
    op: 'set',
    nodePath: 'Guarded',
    properties,
  });

  assert.match(
    await refusal('scene_node', set({ z_index: 'on' })),
    /z_index is int and the value given is String, which cannot become one/,
    'a word where a number goes should be refused rather than stored as 0',
  );
  assert.match(
    await refusal('scene_node', set({ visible: 'nope' })),
    /visible is bool and the value given is String, which cannot become one/,
    'and where a bool goes, rather than stored as true',
  );
  assert.match(
    await refusal('scene_node', set({ position: 'somewhere' })),
    /position is Vector2 and the value given is String, which cannot become one/,
    'and where a vector goes, rather than stored as the origin',
  );
  await call('scene_node', set({ position: { x: 4, y: 5 } }));
  assert.match(
    await refusal('scene_node', set({ position: { x: 1, y: 2, z: 3 } })),
    /position is Vector2 and the value given is Dictionary, which cannot become one\. A Vector2 has no field called "z", so the value is not read as one\. A Vector2 is sent as \{"x": \.\.\., "y": \.\.\.\}\. Setting it/,
    'and a vector carrying a field it has not, rather than stored without it',
  );
  assert.match(
    await refusal('scene_node', set({ color: { r: 1, g: 0, b: 0, alpha: 0.5 } })),
    /A Color has no field called "alpha", so the value is not read as one\. A Color is sent as \{"r": \.\.\., "g": \.\.\., "b": \.\.\., "a": \.\.\.\} or as its html code, "#ff8000"\./,
    'and a colour naming its alpha otherwise, with the key it goes under',
  );
  await call('scene_node', set({ color: '#00ff0080' }));
  const tinted = get(
    await call('scene_node', { ...scene, op: 'get', nodePath: 'Guarded' }),
    'properties',
    'color',
  );
  assert.deepEqual(
    [get(tinted, 'r'), get(tinted, 'g'), get(tinted, 'b'), Math.round(asNumber(get(tinted, 'a')) * 255)],
    [0, 1, 0, 128],
    `and a colour given as its html code is that colour: ${JSON.stringify(tinted)}`,
  );

  assert.match(
    await refusal('scene_node', set({ polygon: [{ x: 1, y: 2 }, { x: 3 }] })),
    /item 1 of the list given is Dictionary, not Vector2\. A Vector2 is sent as \{"x": \.\.\., "y": \.\.\.\}\. Setting it/,
    'an element that is not a point should be refused, naming which one and the shape it takes',
  );
  assert.match(
    await refusal(
      'scene_node',
      set({
        polygon: [
          { x: 1, y: 2 },
          { x: 3, y: 4, z: 5 },
        ],
      }),
    ),
    /item 1 of the list given is Dictionary, not Vector2\. A Vector2 has no field called "z", so the value is not read as one\. A Vector2 is sent as/,
    'and one carrying a field a point has not, naming that field',
  );

  const untouched = fileText(project, 'fixture.tscn');
  assert.doesNotMatch(untouched, /z_index = 0/, `no int was stored for the word: ${untouched}`);
  assert.doesNotMatch(untouched, /polygon = PackedVector2Array\(0, 0/, 'and no zero vectors were');
  assert.match(untouched, /\[node name="Guarded" type="Polygon2D"/, 'while the node itself is there');

  await call(
    'scene_node',
    set({
      z_index: 3,
      polygon: [
        [10, 20],
        [30, 40],
      ],
    }),
  );
  const read = await call('scene_node', { ...scene, op: 'get', nodePath: 'Guarded' });
  assert.equal(
    asNumber(get(read, 'properties', 'z_index')),
    3,
    `the number should be written: ${text(read)}`,
  );
  const held = asArray(get(read, 'properties', 'polygon') ?? []);
  assert.equal(asNumber(get(held[0], 'x')), 10, `and the pairs read back as points: ${text(read)}`);
  assert.equal(asNumber(get(held[1], 'y')), 40, `both of them: ${text(read)}`);

  await call('scene_node', { ...scene, op: 'delete', nodePath: 'Guarded' });
}

async function testAPathWritesOneComponent({ call, refusal, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: SCENE };
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Sprite2D', nodeName: 'Placed' });
  const set = (properties: Record<string, unknown>) => ({
    ...scene,
    op: 'set',
    nodePath: 'Placed',
    properties,
  });

  await call(
    'scene_node',
    set({ position: { x: 10.5, y: -3 }, region_rect: { position: { x: 1, y: 2 }, size: { x: 30, y: 40 } } }),
  );
  const answered = await call(
    'scene_node',
    set({ 'position:x': 4, 'region_rect:size:y': 12, 'modulate:a': 0.5, hframes: 4, 'frame_coords:x': 2 }),
  );
  assert.deepEqual(
    get(answered, 'properties', 'position:x'),
    4,
    `the answer reads the component back under the path given: ${text(answered)}`,
  );
  const read = await call('scene_node', { ...scene, op: 'get', nodePath: 'Placed' });
  assert.deepEqual(
    {
      position: [get(read, 'properties', 'position', 'x'), get(read, 'properties', 'position', 'y')],
      size: [
        get(read, 'properties', 'region_rect', 'size', 'x'),
        get(read, 'properties', 'region_rect', 'size', 'y'),
      ],
      alpha: get(read, 'properties', 'modulate', 'a'),
      red: get(read, 'properties', 'modulate', 'r'),
      frame: get(read, 'properties', 'frame'),
    },
    { position: [4, -3], size: [30, 12], alpha: 0.5, red: 1, frame: 2 },
    `each write changed its component and nothing beside it: ${text(read)}`,
  );
  const saved = fileText(project, 'fixture.tscn');
  assert.match(saved, /position = Vector2\(4, -3\)/, saved);
  assert.match(saved, /region_rect = Rect2\(1, 2, 30, 12\)/, saved);
  assert.match(saved, /modulate = Color\(1, 1, 1, 0\.5\)/, saved);

  assert.match(
    await refusal('scene_node', set({ 'position:z': 1 })),
    /Sprite2D\.position is a Vector2, so it has no z\. It has x, y/,
    'a component the value does not have is refused, naming the ones it has',
  );
  assert.match(
    await refusal('scene_node', set({ 'frame_coords:y': 1.5 })),
    /frame_coords:y holds whole numbers, and 1\.5 would be cut to fit/,
    "an integer vector's axis refuses a fraction",
  );
  assert.match(
    await refusal('scene_node', set({ hframes: 9007199254740994 })),
    /Sprite2D\.hframes holds int: 9007199254740994 is 2\^53 or more, .*\{"_type": "int", "value": "\.\.\."\}/,
    'a whole number a JSON number may not have carried exactly is refused, naming the form that does',
  );
  assert.match(
    await refusal('scene_node', set({ 'hframes:x': 1 })),
    /Sprite2D\.hframes is an int, which a path does not step into/,
    'and a number has no components to step into',
  );
  assert.match(
    await refusal('scene_node', set({ 'nonesuch:x': 1 })),
    /Sprite2D has no property nonesuch\b/,
    'and the property a path starts from is named when it is missing',
  );
  assert.equal(fileText(project, 'fixture.tscn'), saved, 'and none of the refusals changed the file');

  const label = { projectPath: project, resourcePath: 'res://path.tres' };
  await call('resource_edit', { ...label, op: 'create', resourceType: 'LabelSettings' });
  await call('resource_edit', { ...label, op: 'modify', properties: { 'shadow_offset:y': 5 } });
  assert.match(
    fileText(project, 'path.tres'),
    /shadow_offset = Vector2\(1, 5\)/,
    'a resource takes a path the same way, keeping the axis it was not given',
  );

  await call('scene_node', { ...scene, op: 'delete', nodePath: 'Placed' });
}

async function testSceneSignals({ call, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: SCENE };
  const connection = {
    sourceNodePath: 'Press',
    signalName: 'pressed',
    targetNodePath: '.',
    methodName: '_on_pressed',
  };

  const first = await call('scene_signal', { ...scene, op: 'connect', ...connection });
  assert.equal(
    get(first, 'alreadyConnected'),
    undefined,
    `a new connection is not one already there: ${text(first)}`,
  );
  assert.match(
    fileText(project, 'fixture.tscn'),
    /\[connection signal="pressed" from="Press" to="\." method="_on_pressed"\]/,
    'the connection should be in the saved scene',
  );

  const again = await call('scene_signal', { ...scene, op: 'connect', ...connection });
  assert.deepEqual(
    { already: get(again, 'alreadyConnected'), before: get(again, 'flagsBefore') },
    { already: true, before: undefined },
    text(again),
  );
  const deferred = await call('scene_signal', { ...scene, op: 'connect', ...connection, flags: 1 });
  assert.deepEqual(
    {
      already: get(deferred, 'alreadyConnected'),
      before: get(deferred, 'flagsBefore'),
      now: get(deferred, 'flagNames'),
    },
    { already: true, before: ['persist'], now: ['deferred', 'persist'] },
    text(deferred),
  );

  const listed = asArray(get(await call('scene_signal', { ...scene, op: 'list' }), 'connections'));
  assert.equal(listed.length, 1, 'and the tool should see it');
  assert.equal(get(listed[0], 'signalName'), 'pressed');
  assert.equal(get(listed[0], 'targetNodePath'), '.');

  await call('scene_signal', { ...scene, op: 'disconnect', ...connection });
  assert.doesNotMatch(fileText(project, 'fixture.tscn'), /\[connection/, 'and go when disconnected');
  assert.equal(asArray(get(await call('scene_signal', { ...scene, op: 'list' }), 'connections')).length, 0);
}

async function testAScenesInstancedAndPlaced({ call, refusal, project }: Editor): Promise<void> {
  mkdirSync(join(project, 'bits'), { recursive: true });
  writeFileSync(
    join(project, 'bits', 'badge.tscn'),
    [
      '[gd_scene format=3]',
      '',
      '[node name="Badge" type="PanelContainer"]',
      '',
      '[node name="Caption" type="Label" parent="."]',
      'text = "Hello"',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'bits', 'host.tscn'),
    [
      '[gd_scene format=3]',
      '',
      '[node name="Host" type="VBoxContainer"]',
      '',
      '[node name="First" type="Label" parent="."]',
      '',
      '[node name="Second" type="Label" parent="."]',
      '',
    ].join('\n'),
  );
  const host = { projectPath: project, scenePath: 'res://bits/host.tscn' };
  const order = (): string[] =>
    [...fileText(project, 'bits/host.tscn').matchAll(/^\[node name="([^"]+)"/gm)].map(
      (found) => found[1] ?? '',
    );
  try {
    await call('editor_rescan', { projectPath: project });
    const added = await call('scene_node', {
      ...host,
      op: 'add',
      instancePath: 'bits/badge.tscn',
      nodeName: 'Badge',
      index: 1,
      properties: { visible: false },
    });
    assert.deepEqual(
      {
        instanceOf: get(added, 'instanceOf'),
        nodeType: get(added, 'nodeType'),
        index: get(added, 'index'),
      },
      { instanceOf: 'res://bits/badge.tscn', nodeType: 'PanelContainer', index: 1 },
      text(added),
    );
    const saved = fileText(project, 'bits/host.tscn');
    assert.match(
      saved,
      /\[node name="Badge" parent="\."[^\]\n]* instance=ExtResource\("[^"]+"\)\]\nvisible = false/,
      saved,
    );
    assert.match(saved, /\[ext_resource type="PackedScene"[^\]]* path="res:\/\/bits\/badge\.tscn"/, saved);
    assert.doesNotMatch(saved, /name="Caption"/, `the instance's own nodes stay in its file: ${saved}`);
    assert.deepEqual(order(), ['Host', 'First', 'Badge', 'Second'], 'and it went where it was put');

    const moved = await call('scene_node', {
      ...host,
      op: 'reparent',
      nodePath: 'Second',
      newParentPath: '.',
      index: 0,
    });
    assert.equal(get(moved, 'index'), 0, text(moved));
    assert.deepEqual(order(), ['Host', 'Second', 'First', 'Badge'], 'a move among siblings is saved');

    const tree = await call('scene_tree', host);
    const instancing = (node: unknown): Array<[string, unknown]> => [
      [String(get(node, 'path')), get(node, 'instanceOf')],
      ...asArray(get(node, 'children')).flatMap(instancing),
    ];
    assert.deepEqual(
      instancing(get(tree, 'tree')),
      [
        ['.', undefined],
        ['Second', undefined],
        ['First', undefined],
        ['Badge', 'res://bits/badge.tscn'],
        ['Badge/Caption', undefined],
      ],
      text(tree),
    );

    const before = fileText(project, 'bits/host.tscn');
    const badge = { projectPath: project, scenePath: 'res://bits/badge.tscn' };
    for (const [args, reason] of [
      [
        { ...badge, instancePath: 'bits/host.tscn', nodeName: 'Loop' },
        /host\.tscn cannot be instanced into res:\/\/bits\/badge\.tscn: it instances it/,
      ],
      [
        { ...host, instancePath: 'bits/host.tscn', nodeName: 'Self' },
        /cannot be instanced into res:\/\/bits\/host\.tscn: it is that scene/,
      ],
      [
        { ...host, nodeType: 'res://bits/badge.tscn', nodeName: 'Typed' },
        /is a scene: pass it as instancePath to instance it/,
      ],
      [
        { ...host, nodeType: 'Label', instancePath: 'bits/badge.tscn', nodeName: 'Both' },
        /and one of them only/,
      ],
      [
        { ...host, nodeType: 'Label', nodeName: 'Far', index: 9 },
        /index 9 is not a place among the 3 other children of Host: give 0 to 3/,
      ],
    ] as const) {
      assert.match(await refusal('scene_node', { ...args, op: 'add' }), reason);
    }
    assert.equal(fileText(project, 'bits/host.tscn'), before, 'and none of the refusals changed the file');
  } finally {
    rmSync(join(project, 'bits'), { recursive: true, force: true });
    await call('editor_rescan', { projectPath: project });
  }
}

async function testASceneKeepsItsOwnValuesInTheEditor({ call, project }: Editor): Promise<void> {
  mkdirSync(join(project, 'kin'), { recursive: true });
  writeFileSync(
    join(project, 'kin', 'crate.tscn'),
    '[gd_scene format=3]\n\n[node name="Crate" type="Node2D"]\n\n[node name="Look" type="Sprite2D" parent="."]\n',
  );
  writeFileSync(
    join(project, 'kin', 'host.tscn'),
    '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://kin/crate.tscn" id="1_crate"]\n\n' +
      '[node name="Host" type="Node2D"]\n\n[node name="Crate1" parent="." instance=ExtResource("1_crate")]\n',
  );
  writeFileSync(
    join(project, 'kin', 'aside.tscn'),
    '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://kin/crate.tscn" id="1_crate"]\n\n' +
      '[node name="Aside" type="Node2D"]\n\n[node name="Crate9" parent="." instance=ExtResource("1_crate")]\n\n' +
      '[node name="Look" parent="Crate9"]\nscale = Vector2(5, 5)\n\n[editable path="Crate9"]\n',
  );
  const host = { projectPath: project, scenePath: 'res://kin/host.tscn' };
  try {
    await call('editor_rescan', { projectPath: project });
    const made = await call('scene_create', {
      projectPath: project,
      op: 'create',
      inherits: 'kin/crate.tscn',
      scenePath: 'kin/big.tscn',
    });
    assert.deepEqual(
      [get(made, 'inherits'), get(made, 'rootNodeType')],
      ['res://kin/crate.tscn', 'Node2D'],
      text(made),
    );
    assert.match(fileText(project, 'kin/big.tscn'), /\[node name="Crate" instance=ExtResource\("1_base"\)\]/);
    await call('scene_node', {
      projectPath: project,
      scenePath: 'res://kin/big.tscn',
      op: 'set',
      nodePath: 'Look',
      properties: { scale: [2, 2] },
    });
    const big = fileText(project, 'kin/big.tscn');
    assert.match(big, /\[node name="Look" parent="\."[^\]]*\]\nscale = Vector2\(2, 2\)\n/, big);

    await hook(project, { op: 'open', path: host.scenePath });
    const opened = await call('scene_node', {
      ...host,
      op: 'set',
      nodePath: 'Crate1',
      editableChildren: true,
    });
    assert.equal(get(opened, 'editableChildren'), true, text(opened));
    await call('scene_node', { ...host, op: 'set', nodePath: 'Crate1/Look', properties: { scale: [3, 3] } });
    const kept = fileText(project, 'kin/host.tscn');
    assert.match(kept, /\n\[editable path="Crate1"\]\n/, kept);
    assert.match(kept, /\[node name="Look" parent="Crate1"[^\]]*\]\nscale = Vector2\(3, 3\)\n/, kept);
    const read = await call('scene_tree', { ...host, depth: 1 });
    const children: unknown = get(read, 'tree', 'children');
    assert.ok(Array.isArray(children), text(read));
    assert.ok(
      children.some((child) => get(child, 'name') === 'Crate1' && get(child, 'editableChildren') === true),
      `the editor's scene_tree says Crate1 is editable: ${text(read)}`,
    );
    const asked = await call('scene_node', { ...host, op: 'get', nodePath: 'Crate1' });
    assert.equal(get(asked, 'editableChildren'), true, text(asked));

    await hook(project, { op: 'edit', path: 'res://kin/aside.tscn', node: 'ByHand' });
    const renamed = await call('scene_node', {
      projectPath: project,
      scenePath: 'res://kin/crate.tscn',
      op: 'set',
      nodePath: 'Look',
      properties: { name: 'Face' },
    });
    const followed: unknown = get(renamed, 'followed');
    assert.ok(Array.isArray(followed), text(renamed));
    assert.deepEqual(
      followed.map(String).toSorted(),
      ['res://kin/big.tscn', 'res://kin/host.tscn'],
      text(renamed),
    );
    const left: unknown = get(renamed, 'notFollowed');
    assert.ok(Array.isArray(left) && left.length === 1, text(renamed));
    assert.equal(get(left[0], 'scenePath'), 'res://kin/aside.tscn', text(renamed));
    assert.match(text(get(left[0], 'reason')), /^res:\/\/kin\/aside\.tscn has unsaved changes in the editor/);
    assert.match(fileText(project, 'kin/aside.tscn'), /\[node name="Look" parent="Crate9"\]/);
    await call('scene_node', { ...host, op: 'set', nodePath: 'Crate1', properties: { position: [1, 1] } });
    const after = fileText(project, 'kin/host.tscn');
    assert.match(after, /\[node name="Face" parent="Crate1"[^\]]*\]\nscale = Vector2\(3, 3\)\n/, after);
    assert.match(after, /\n\[editable path="Crate1"\]\n/, after);
    await call('scene_create', { projectPath: project, scenePath: 'res://kin/aside.tscn', op: 'save' });

    await call('scene_node', { ...host, op: 'set', nodePath: 'Crate1', editableChildren: false });
    const closed = fileText(project, 'kin/host.tscn');
    assert.doesNotMatch(closed, /\[editable|parent="Crate1"/, `closing them drops what was kept: ${closed}`);

    const marked = await call('scene_node', { ...host, op: 'set', nodePath: 'Crate1', placeholder: true });
    assert.equal(get(marked, 'placeholder'), true, text(marked));
    const held = fileText(project, 'kin/host.tscn');
    assert.match(
      held,
      /\[node name="Crate1" parent="\."[^\]]* instance_placeholder="res:\/\/kin\/crate\.tscn"\]/,
      held,
    );
    const markedRead = await call('scene_node', { ...host, op: 'get', nodePath: 'Crate1' });
    assert.deepEqual(
      [get(markedRead, 'instanceOf'), get(markedRead, 'placeholder')],
      ['res://kin/crate.tscn', true],
      text(markedRead),
    );
    await call('scene_node', { ...host, op: 'set', nodePath: 'Crate1', placeholder: false });
    const unheld = fileText(project, 'kin/host.tscn');
    assert.doesNotMatch(unheld, /instance_placeholder/, unheld);

    writeFileSync(join(project, 'kin', 'box.tscn'), fileText(project, 'kin/crate.tscn'));
    await call('editor_rescan', { projectPath: project });
    writeFileSync(
      join(project, 'kin', 'box.tscn'),
      '[gd_scene format=3 uid="uid://bkincrate1"]\n\n[node name="Crate" type="Node2D"]\n\n[node name="Look" type="Sprite2D" parent="."]\n',
    );
    writeFileSync(
      join(project, 'kin', 'box_copy.tscn'),
      `${fileText(project, 'kin/box.tscn')}\n[node name="Lid" type="Sprite2D" parent="."]\n`,
    );
    await call('editor_rescan', { projectPath: project });
    for (const [base, childNames] of [
      ['kin/box.tscn', ['Look']],
      ['kin/box_copy.tscn', ['Look', 'Lid']],
    ] as const) {
      const scenePath = `kin/from_${base.slice(4)}`;
      await call('scene_create', { projectPath: project, op: 'create', inherits: base, scenePath });
      const tree = get(await call('scene_tree', { projectPath: project, scenePath }), 'tree');
      assert.deepEqual(
        asArray(get(tree, 'children')).map((child) => get(child, 'name')),
        childNames,
        `${scenePath} inherits ${base}: ${fileText(project, scenePath)}`,
      );
    }
  } finally {
    await hook(project, { op: 'open', path: 'res://main.tscn' });
    rmSync(join(project, 'kin'), { recursive: true, force: true });
    await call('editor_rescan', { projectPath: project });
  }
}

// auto_reload rereads a changed file every second, and Windows refuses a write while it is open.
function writeWatched(path: string, contents: string): void {
  assert.ok(writeWhole(path, contents), `${path} was written while the editor watches it`);
}

async function testAReloadedScriptIsNotWrittenBackByTheNextSave({ call, project }: Editor): Promise<void> {
  const script = join(project, 'resaved', 'held.gd');
  const addon = join(project, 'addons', 'gdharness_editor', 'scene_file.gd');
  mkdirSync(join(project, 'resaved'), { recursive: true });
  writeFileSync(script, 'extends Node2D\n\nfunc ring() -> int:\n\treturn 1\n');
  writeFileSync(
    join(project, 'resaved', 'held.tscn'),
    '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://resaved/held.gd" id="1_held"]\n\n' +
      '[node name="Held" type="Node2D"]\nscript = ExtResource("1_held")\n',
  );
  try {
    await call('editor_rescan', { projectPath: project });
    await hook(project, { op: 'open', path: 'res://resaved/held.tscn' });
    const reloaded = await call('editor_rescan', {
      projectPath: project,
      reloadScript: 'res://resaved/held.gd',
    });
    assert.equal(get(reloaded, 'reloadProblem'), undefined, text(reloaded));

    const edited = 'extends Node2D\n\nfunc ring() -> int:\n\treturn 2\n';
    writeWatched(script, edited);
    const addonWritten = statSync(addon).mtimeMs;
    await call('scene_create', { projectPath: project, scenePath: 'res://resaved/held.tscn', op: 'save' });
    assert.equal(
      fileText(project, 'resaved/held.gd'),
      edited,
      'the save kept the edit made outside the editor',
    );
    assert.equal(statSync(addon).mtimeMs, addonWritten, "the save left the addon's own script alone");

    writeWatched(script, 'extends Node2D\n\nfunc ring( -> int:\n\treturn 3\n');
    const broken = await call('editor_rescan', {
      projectPath: project,
      reloadScript: 'res://resaved/held.gd',
    });
    assert.notEqual(get(broken, 'reloadProblem'), undefined, text(broken));
    const mended = 'extends Node2D\n\nfunc ring() -> int:\n\treturn 3\n';
    writeWatched(script, mended);
    await call('scene_create', { projectPath: project, scenePath: 'res://resaved/held.tscn', op: 'save' });
    assert.equal(
      fileText(project, 'resaved/held.gd'),
      mended,
      'the save kept the edit made outside the editor after a failed reload',
    );

    writeFileSync(
      join(project, 'resaved', 'quitting.tscn'),
      '[gd_scene format=3]\n\n[node name="Menu" type="Control"]\n\n[node name="Quit" type="Button" parent="."]\n\n' +
        '[connection signal="pressed" from="Quit" to="." method="_on_quit" binds= [3]]\n',
    );
    await call('editor_rescan', { projectPath: project });
    const relabelled = await call('scene_node', {
      projectPath: project,
      op: 'set',
      scenePath: 'res://resaved/quitting.tscn',
      nodePath: 'Quit',
      properties: { text: 'Quit' },
    });
    assert.equal(typeof get(relabelled, 'unmadeConnections'), 'string', text(relabelled));
    const afterNote = statSync(addon).mtimeMs;
    await call('scene_create', { projectPath: project, scenePath: 'res://resaved/held.tscn', op: 'save' });
    assert.equal(
      statSync(addon).mtimeMs,
      afterNote,
      "the save after a note left the addon's own script alone",
    );
  } finally {
    await hook(project, { op: 'open', path: 'res://main.tscn' });
    rmSync(join(project, 'resaved'), { recursive: true, force: true });
    await call('editor_rescan', { projectPath: project });
  }
}

async function testAShaderParameterIsUnsetInTheEditor({ call, refusal, project }: Editor): Promise<void> {
  mkdirSync(join(project, 'unset'), { recursive: true });
  writeFileSync(
    join(project, 'unset', 'frost.gdshader'),
    'shader_type canvas_item;\n\nuniform vec4 tint : source_color = vec4(0.86, 0.92, 0.98, 1.0);\nuniform float amount = 0.5;\n',
  );
  writeFileSync(
    join(project, 'unset', 'frost.tscn'),
    '[gd_scene format=3]\n\n[ext_resource type="Shader" path="res://unset/frost.gdshader" id="1_shader"]\n\n' +
      '[sub_resource type="ShaderMaterial" id="ShaderMaterial_1"]\nshader = ExtResource("1_shader")\n' +
      'shader_parameter/tint = null\nshader_parameter/amount = 0.25\n\n' +
      '[node name="Frost" type="Sprite2D"]\nmaterial = SubResource("ShaderMaterial_1")\n',
  );
  const scene = { projectPath: project, scenePath: 'res://unset/frost.tscn', op: 'set', nodePath: '.' };
  const parameters = (): string[] =>
    fileText(project, 'unset/frost.tscn')
      .split('\n')
      .filter((line) => line.startsWith('shader_parameter/'));
  try {
    await call('editor_rescan', { projectPath: project });
    const unset = await call('scene_node', {
      ...scene,
      unset: ['material/shader_parameter/tint', 'material/shader_parameter/amount'],
    });
    assert.deepEqual(
      [get(unset, 'writtenBy'), get(unset, 'unset')],
      ['the editor', { 'material/shader_parameter/tint': null, 'material/shader_parameter/amount': null }],
      text(unset),
    );
    assert.deepEqual(parameters(), [], fileText(project, 'unset/frost.tscn'));
    assert.match(
      fileText(project, 'unset/frost.tscn'),
      /\[sub_resource type="ShaderMaterial" id="[^"]+"\]\nshader = ExtResource\(/,
      'the material keeps its shader',
    );
    assert.equal(
      await refusal('scene_node', { ...scene, unset: ['material/shader_parameter/amount'] }),
      'The editor answered scene_node set with an error: res://unset/frost.tscn holds no line for material/shader_parameter/amount, so there is nothing to unset. It sets material/shader.',
    );
  } finally {
    rmSync(join(project, 'unset'), { recursive: true, force: true });
    await call('editor_rescan', { projectPath: project });
  }
}

const INCLUDE_WITH_LIT = 'float lit() { return 1.0; }\n';
const INCLUDE_WITHOUT_LIT = 'float other() { return 1.0; }\n';

async function withAShaderIncludeHeldByTheEditor(
  { call, project }: Editor,
  firstInclude: string,
  body: (read: () => Promise<unknown>, writeInclude: (code: string) => void) => Promise<void>,
): Promise<void> {
  mkdirSync(join(project, 'inc'), { recursive: true });
  const shader = join(project, 'inc', 'a.gdshader');
  const include = join(project, 'inc', 'lib.gdshaderinc');
  writeFileSync(
    shader,
    'shader_type canvas_item;\n#include "res://inc/lib.gdshaderinc"\n\nvoid fragment() {\n\tCOLOR = vec4(lit());\n}\n',
  );
  writeFileSync(include, firstInclude);
  writeFileSync(
    join(project, 'inc', 'holder.tscn'),
    '[gd_scene format=3]\n\n[ext_resource type="Shader" path="res://inc/a.gdshader" id="1_shader"]\n\n' +
      '[sub_resource type="ShaderMaterial" id="ShaderMaterial_1"]\nshader = ExtResource("1_shader")\n\n' +
      '[node name="Holder" type="Sprite2D"]\nmaterial = SubResource("ShaderMaterial_1")\n',
  );
  const read = async (): Promise<unknown> =>
    await call('resource_edit', { projectPath: project, op: 'read', resourcePath: 'res://inc/a.gdshader' });
  try {
    await call('editor_rescan', { projectPath: project });
    await hook(project, { op: 'open', path: 'res://inc/holder.tscn' });
    await body(read, (code) => {
      writeFileSync(include, code);
    });
  } finally {
    rmSync(join(project, 'inc'), { recursive: true, force: true });
    await call('editor_rescan', { projectPath: project });
  }
}

function compileMessagesOf(answer: unknown): string[] {
  return asArray(get(answer, 'compileErrors') ?? []).map((error) => String(get(error, 'message')));
}

async function testAShaderReadSeesAGainedIncludeFunctionInTheEditor(editor: Editor): Promise<void> {
  await withAShaderIncludeHeldByTheEditor(editor, INCLUDE_WITHOUT_LIT, async (read, writeInclude) => {
    const missing = await read();
    assert.deepEqual(
      [get(missing, 'readBy'), get(missing, 'compiles')],
      ['the editor', false],
      text(missing),
    );
    assert.match(compileMessagesOf(missing).join('\n'), /No matching function found for: 'lit'/);
    writeInclude(INCLUDE_WITH_LIT);
    const gained = await read();
    assert.deepEqual([get(gained, 'compiles'), compileMessagesOf(gained)], [true, []], text(gained));
  });
}

async function testAShaderReadSeesALostIncludeFunctionInTheEditor(editor: Editor): Promise<void> {
  await withAShaderIncludeHeldByTheEditor(editor, INCLUDE_WITH_LIT, async (read, writeInclude) => {
    const present = await read();
    assert.deepEqual([get(present, 'compiles'), compileMessagesOf(present)], [true, []], text(present));
    writeInclude(INCLUDE_WITHOUT_LIT);
    const lost = await read();
    assert.equal(get(lost, 'compiles'), false, text(lost));
    assert.match(compileMessagesOf(lost).join('\n'), /No matching function found for: 'lit'/);
  });
}

async function testAMovedNodeKeepsItsPathsInTheEditor({ call, refusal, project }: Editor): Promise<void> {
  mkdirSync(join(project, 'crane'), { recursive: true });
  const track = (path: string): string =>
    `tracks/0/type = "value"\ntracks/0/imported = false\ntracks/0/enabled = true\ntracks/0/path = NodePath("${path}")\n` +
    'tracks/0/interp = 1\ntracks/0/loop_wrap = true\n' +
    'tracks/0/keys = {"times": PackedFloat32Array(0, 1), "transitions": PackedFloat32Array(1, 1), "update": 0, "values": [Vector2(1, 1), Vector2(2, 2)]}\n';
  writeFileSync(
    join(project, 'crane', 'lifts.tres'),
    `[gd_resource type="AnimationLibrary" format=3]\n\n[sub_resource type="Animation" id="Animation_lift"]\nresource_name = "lift"\nlength = 1.0\n${track('Arm:scale')}\n` +
      '[resource]\n_data = {\n&"lift": SubResource("Animation_lift")\n}\n',
  );
  writeFileSync(
    join(project, 'crane', 'crane.tscn'),
    '[gd_scene format=3]\n\n[ext_resource type="AnimationLibrary" path="res://crane/lifts.tres" id="1_lifts"]\n\n' +
      '[node name="Crane" type="Node2D"]\n\n[node name="Arm" type="Sprite2D" parent="."]\n\n' +
      '[node name="Follow" type="RemoteTransform2D" parent="."]\nremote_path = NodePath("../Arm")\n\n' +
      '[node name="Anim" type="AnimationPlayer" parent="."]\nlibraries = {\n&"lifts": ExtResource("1_lifts")\n}\n',
  );
  const crane = { projectPath: project, scenePath: 'res://crane/crane.tscn' };
  const lifted = async (): Promise<unknown> =>
    get(
      await call('scene_animation', {
        ...crane,
        op: 'read',
        playerNodePath: 'Anim',
        animationName: 'lifts/lift',
      }),
      'tracks',
    );
  try {
    await call('editor_rescan', { projectPath: project });
    await hook(project, { op: 'open', path: crane.scenePath });
    const asWritten = await lifted();
    assert.match(JSON.stringify(asWritten), /"Arm"/, JSON.stringify(asWritten));

    const refused = await refusal('scene_node', {
      ...crane,
      op: 'set',
      nodePath: 'Arm',
      properties: { name: 'Boom', scene_file_path: 'res://crane/elsewhere.tscn' },
    });
    assert.match(refused, /Failed to pack res:\/\/crane\/crane\.tscn/, refused);
    assert.deepEqual(await lifted(), asWritten, "the editor's copy of the library is as it was");
    assert.match(fileText(project, 'crane/lifts.tres'), /NodePath\("Arm:scale"\)/);

    const renamed = await call('scene_node', {
      ...crane,
      op: 'set',
      nodePath: 'Arm',
      properties: { name: 'Boom' },
    });
    const retargeted: unknown = get(renamed, 'retargeted');
    assert.ok(Array.isArray(retargeted), text(renamed));
    assert.deepEqual(
      retargeted.map((entry) => `${String(get(entry, 'nodePath'))} ${String(get(entry, 'to'))}`).toSorted(),
      ['Anim Boom:scale', 'Follow ../Boom'],
      text(renamed),
    );
    assert.match(fileText(project, 'crane/lifts.tres'), /NodePath\("Boom:scale"\)/);
    assert.match(fileText(project, 'crane/crane.tscn'), /remote_path = NodePath\("\.\.\/Boom"\)/);
    assert.match(JSON.stringify(await lifted()), /"Boom"/);
  } finally {
    await hook(project, { op: 'open', path: 'res://main.tscn' });
    rmSync(join(project, 'crane'), { recursive: true, force: true });
    await call('editor_rescan', { projectPath: project });
  }
}

async function testASceneIsEditedAsSavedInTheEditor({ call, refusal, project }: Editor): Promise<void> {
  mkdirSync(join(project, 'page'), { recursive: true });
  const moving = (tool: string): string =>
    tool +
    'extends Node2D\n\n\nfunc _ready() -> void:\n\tvar holder := Node2D.new()\n\tholder.name = "Holder"\n\tadd_child(holder)\n' +
    '\tvar facing: Node = get_node("Facing")\n\tremove_child(facing)\n\tholder.add_child(facing)\n';
  const dropping =
    '@tool\nextends Node2D\n\n@export var drop: bool = false:\n\tset(value):\n\t\tdrop = value\n' +
    '\t\tif value and has_node("Facing"):\n\t\t\tget_node("Facing").free()\n';
  const scene = (script: string): string =>
    '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://page/' +
    script +
    '" id="1_s"]\n\n' +
    '[node name="Page" type="Node2D"]\nscript = ExtResource("1_s")\n\n[node name="Facing" type="Node2D" parent="."]\n';
  writeFileSync(join(project, 'page', 'plain.gd'), moving(''));
  writeFileSync(join(project, 'page', 'tooled.gd'), moving('@tool\n'));
  writeFileSync(
    join(project, 'page', 'notified.gd'),
    'extends Node2D\n\n\nfunc _notification(what: int) -> void:\n\tif what != NOTIFICATION_SCENE_INSTANTIATED:\n\t\treturn\n\tvar holder := Node2D.new()\n\tholder.name = "Holder"\n\tadd_child(holder)\n\tvar facing: Node = get_node("Facing")\n\tremove_child(facing)\n\tholder.add_child(facing)\n',
  );
  writeFileSync(join(project, 'page', 'dropper.gd'), dropping);
  for (const name of ['plain', 'tooled', 'notified', 'dropper']) {
    writeFileSync(join(project, 'page', `${name}.tscn`), scene(`${name}.gd`));
  }
  try {
    await call('editor_rescan', { projectPath: project });
    for (const name of ['plain', 'tooled', 'notified']) {
      const page = { projectPath: project, scenePath: `res://page/${name}.tscn` };
      await call('scene_node', {
        ...page,
        op: 'add',
        nodeType: 'Node2D',
        nodeName: 'Eye',
        parentNodePath: 'Facing',
      });
      await call('scene_node', { ...page, op: 'set', nodePath: '.', properties: { position: [3, 4] } });
      await call('scene_node', { ...page, op: 'set', nodePath: '.', properties: { script: null } });
      const saved = fileText(project, `page/${name}.tscn`);
      assert.doesNotMatch(saved, /Holder/, saved);
      assert.match(saved, /\[node name="Facing" type="Node2D" parent="\."/, saved);
      assert.match(saved, /\[node name="Eye" type="Node2D" parent="Facing"/, saved);
    }
    const before = fileText(project, 'page/dropper.tscn');
    const refused = await refusal('scene_node', {
      projectPath: project,
      scenePath: 'res://page/dropper.tscn',
      op: 'set',
      nodePath: '.',
      properties: { drop: true },
    });
    assert.match(
      refused,
      /Nothing was written: .*would hold fewer nodes than .* when it was read.*Missing: Facing/s,
      refused,
    );
    assert.equal(fileText(project, 'page/dropper.tscn'), before, 'and the file is as it was');
  } finally {
    rmSync(join(project, 'page'), { recursive: true, force: true });
    await call('editor_rescan', { projectPath: project });
  }
}

async function testSceneAnimation({ call, refusal, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: SCENE };

  await call('scene_node', { ...scene, op: 'add', nodeType: 'AnimationPlayer', nodeName: 'Anim' });
  await call('scene_animation', {
    ...scene,
    op: 'create',
    playerNodePath: 'Anim',
    animationName: 'fade',
    length: 2,
    loopMode: 'linear',
  });

  const track = await call('scene_animation', {
    ...scene,
    op: 'add_track',
    playerNodePath: 'Anim',
    animationName: 'fade',
    track: {
      type: 'property',
      nodePath: 'Press',
      property: 'modulate:a',
      keyframes: [
        { time: 0, value: 1, transition: 0.5 },
        { time: 2, value: 0 },
      ],
    },
  });
  assert.equal(get(track, 'trackIndex'), 0, 'the first track should be index 0');

  const saved = fileText(project, 'fixture.tscn');
  assert.match(saved, /"transitions": PackedFloat32Array\(0\.5, 1\)/, 'each key keeps its easing');
  const fade = await call('scene_animation', {
    ...scene,
    op: 'read',
    playerNodePath: 'Anim',
    animationName: 'fade',
  });
  assert.deepEqual(
    get(fade, 'tracks', 0, 'keyframes'),
    [
      { time: 0, value: 1, transition: 0.5 },
      { time: 2, value: 0 },
    ],
    'a read names an easing that is not linear, as add_track takes it',
  );
  assert.match(
    await refusal('scene_animation', {
      ...scene,
      op: 'add_track',
      playerNodePath: 'Anim',
      animationName: 'fade',
      track: {
        type: 'method',
        nodePath: '.',
        method: 'queue_redraw',
        keyframes: [{ time: 0.5, transition: 2 }],
      },
    }),
    /keyframes\[0\]\.transition is for property tracks\. A method key is not eased\./,
  );
  assert.match(saved, /\[sub_resource type="Animation"/, 'the animation should be in the scene');
  assert.match(saved, /length = 2\.0/);
  assert.match(saved, /loop_mode = 1/, 'linear is loop mode 1');
  assert.match(saved, /tracks\/0\/path = NodePath\("Press:modulate:a"\)/);
  assert.match(saved, /"times": PackedFloat32Array\(0, 2\)/);
  assert.match(saved, /&"fade": SubResource/, 'and be in the player library under its name');

  const method = await call('scene_animation', {
    ...scene,
    op: 'add_track',
    playerNodePath: 'Anim',
    animationName: 'fade',
    track: {
      type: 'method',
      nodePath: '.',
      method: 'queue_redraw',
      keyframes: [{ time: 1, args: [] }],
    },
  });
  assert.equal(get(method, 'trackIndex'), 1, 'the second track should be index 1');

  const withMethod = fileText(project, 'fixture.tscn');
  assert.match(withMethod, /tracks\/1\/type = "method"/, 'the track type should be in the scene');
  assert.match(withMethod, /"method": &"queue_redraw"/, 'with the method it calls');

  await call('scene_animation', {
    ...scene,
    op: 'add_track',
    playerNodePath: 'Anim',
    animationName: 'fade',
    track: {
      type: 'method',
      nodePath: '.',
      method: 'set_quaternion',
      keyframes: [{ time: 0, args: [{ _type: 'Quaternion', x: 0, y: 0, z: 0, w: 1 }] }],
    },
  });
  assert.match(
    fileText(project, 'fixture.tscn'),
    /Quaternion\(0, 0, 0, 1\)/,
    'a tagged value should reach the scene as the value, not as its dictionary',
  );
}

async function testResources({ call, refusal, project }: Editor): Promise<void> {
  const label = { projectPath: project, resourcePath: 'res://label.tres' };
  await call('resource_edit', { ...label, op: 'create', resourceType: 'LabelSettings' });
  await call('resource_edit', { ...label, op: 'modify', properties: { font_size: 24 } });
  assert.match(fileText(project, 'label.tres'), /font_size = 24/, 'the property should be in the file');

  assert.match(
    await refusal('resource_edit', { ...label, op: 'modify', properties: { font_size: 'big' } }),
    /font_size is int and the value given is String, which cannot become one/,
    'a value the property cannot hold should be refused',
  );
  assert.match(
    await refusal('resource_edit', { ...label, op: 'modify', properties: { nonesuch: 1 } }),
    /has no property nonesuch/,
    'and a property the resource has not should be refused rather than ignored',
  );
  assert.match(
    fileText(project, 'label.tres'),
    /font_size = 24/,
    'and the file should still say what it said before either of them',
  );

  const hull = { projectPath: project, resourcePath: 'res://hull.tres' };
  await call('resource_edit', {
    ...hull,
    op: 'create',
    resourceType: 'ConvexPolygonShape2D',
    properties: {
      points: [
        [0, 0],
        [8, 0],
        [8, 8],
      ],
    },
  });
  assert.match(
    fileText(project, 'hull.tres'),
    /points = PackedVector2Array\(0, 0, 8, 0, 8, 8\)/,
    'the pairs should be saved as the points they name',
  );
  assert.match(
    await refusal('resource_edit', { ...hull, op: 'modify', properties: { points: [[0, 0], 'corner'] } }),
    /item 1 of the list given is String, not Vector2/,
    'and an element that is not a point should be refused, naming which one',
  );

  await call('resource_edit', {
    projectPath: project,
    resourcePath: 'res://look.gdshader',
    op: 'create_shader',
    shaderType: 'canvas_item',
  });
  assert.match(fileText(project, 'look.gdshader'), /^shader_type canvas_item;/, 'the shader type');

  await call('resource_edit', {
    projectPath: project,
    resourcePath: 'res://fx/deep/sky.gdshader',
    op: 'create_shader',
    shaderType: 'sky',
  });
  assert.equal(fileText(project, 'fx/deep/sky.gdshader'), 'shader_type sky;\n\nvoid sky() {\n}\n');
  await call('resource_edit', {
    projectPath: project,
    resourcePath: 'res://data/new/stuff.tres',
    op: 'create',
    resourceType: 'Resource',
  });
  assert.ok(
    existsSync(join(project, 'data', 'new', 'stuff.tres')),
    'a resource goes into a folder made for it',
  );
  await call('scene_create', { projectPath: project, scenePath: 'res://levels/one/start.tscn' });
  assert.ok(existsSync(join(project, 'levels', 'one', 'start.tscn')), 'and so does a scene');

  const missing = await refusal('resource_edit', {
    projectPath: project,
    resourcePath: 'res://absent.tres',
    op: 'set_theme_color',
    controlType: 'Button',
    colorName: 'font_color',
    color: { r: 1, g: 0, b: 0 },
  });
  assert.match(missing, /No Theme at/, 'a theme op should refuse a path with no theme');
  assert.ok(!existsSync(join(project, 'absent.tres')), 'and write nothing there');

  const theme = { projectPath: project, resourcePath: 'res://theme.tres' };
  await call('resource_edit', { ...theme, op: 'create', resourceType: 'Theme' });

  const coloured = await call('resource_edit', {
    ...theme,
    op: 'set_theme_color',
    controlType: 'Button',
    colorName: 'font_color',
    color: { r: 1, g: 0, b: 0 },
  });
  assert.equal(get(coloured, 'color', 'r'), 1, 'the colour should be read back off the saved theme');
  assert.equal(get(coloured, 'color', 'a'), 1, 'with the alpha it was stored with');

  const sized = await call('resource_edit', {
    ...theme,
    op: 'set_theme_font_size',
    controlType: 'Button',
    fontSizeName: 'font_size',
    size: 21,
  });
  assert.equal(get(sized, 'size'), 21, 'and the font size likewise');

  const written = fileText(project, 'theme.tres');
  assert.match(written, /Button\/colors\/font_color = Color\(1, 0, 0, 1\)/);
  assert.match(written, /Button\/font_sizes\/font_size = 21/);

  const read = await call('resource_edit', { ...theme, op: 'read' });
  assert.equal(get(read, 'resourceType'), 'Theme', JSON.stringify(read));
  const held = asObject(get(read, 'properties'), 'properties');
  assert.deepEqual(
    held,
    {
      'Button/colors/font_color': { _type: 'Color', r: 1, g: 0, b: 0, a: 1 },
      'Button/font_sizes/font_size': 21,
    },
    'the two items the ops above set, and nothing still at its default',
  );
  const copy = { projectPath: project, resourcePath: 'res://theme_copy.tres' };
  await call('resource_edit', { ...copy, op: 'create', resourceType: 'Theme' });
  await call('resource_edit', { ...copy, op: 'modify', properties: held });
  assert.deepEqual(get(await call('resource_edit', { ...copy, op: 'read' }), 'properties'), held);
  const everything = get(
    await call('resource_edit', { ...theme, op: 'read', includeDefaults: true }),
    'properties',
  );
  assert.ok(
    'default_base_scale' in asObject(everything, 'properties with defaults') &&
      !('default_base_scale' in held),
    `includeDefaults adds what the file leaves at its default: ${JSON.stringify(everything)}`,
  );
  assert.match(
    await refusal('resource_edit', { ...theme, op: 'read', properties: {} }),
    /resource_edit read does not take properties/,
  );

  const varied = { projectPath: project, resourcePath: 'res://theme_variation.tres' };
  await call('resource_edit', { ...varied, op: 'create', resourceType: 'Theme' });
  await call('resource_edit', {
    ...varied,
    op: 'modify',
    properties: { 'NewType/base_type': 'PanelContainer' },
  });
  assert.match(fileText(project, 'theme_variation.tres'), /^NewType\/base_type = &"PanelContainer"$/m);
  assert.deepEqual(get(await call('resource_edit', { ...varied, op: 'read' }), 'properties'), {
    'NewType/base_type': 'PanelContainer',
  });
}

async function testABuiltInResourceIsReadWithWhatItHolds({ call, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: SCENE };
  writeFileSync(
    join(project, 'tally_made.gd'),
    'extends Resource\n\n@export var count: int = 1\n\n\nfunc _init() -> void:\n\tresource_name = "made by _init"\n',
  );
  writeFileSync(join(project, 'tally_holder.gd'), 'extends Node\n\n@export var tally: Resource\n');
  await call('editor_rescan', { projectPath: project });
  await call('scene_node', {
    ...scene,
    op: 'add',
    nodeType: 'Node',
    nodeName: 'Tallied',
    properties: { script: 'res://tally_holder.gd' },
  });
  const set = await call('scene_node', {
    ...scene,
    op: 'set',
    nodePath: 'Tallied',
    properties: { tally: { _type: 'Resource', script: 'res://tally_made.gd', count: 3 } },
  });
  const read = await call('scene_node', { ...scene, op: 'get', nodePath: 'Tallied' });
  assert.equal(get(set, 'properties', 'tally', 'count'), 3, `the set answers what it built: ${text(set)}`);
  const tally = get(read, 'properties', 'tally');
  assert.ok(
    typeof tally === 'object' && tally !== null,
    `the resource is read: ${text(read)}\n${fileText(project, 'fixture.tscn')}`,
  );
  assert.deepEqual(
    [
      get(tally, '_type'),
      get(tally, 'script', 'path'),
      get(tally, 'count'),
      Object.keys(asObject(tally)).toSorted(),
    ],
    ['Resource', 'res://tally_made.gd', 3, ['_type', 'count', 'script']],
    `the resource is read with what it holds, and no _init ran for its defaults: ${JSON.stringify(tally)}`,
  );
  await call('scene_node', { ...scene, op: 'delete', nodePath: 'Tallied' });
}

async function testAThemeBaseTheEngineRefusesIsRefusedWithItsReasonInTheEditor({
  call,
  refusal,
  project,
}: Editor): Promise<void> {
  const themed = { projectPath: project, resourcePath: 'res://theme_refused.tres' };
  const modify = (properties: Record<string, unknown>) => ({ ...themed, op: 'modify', properties });
  await call('resource_edit', { ...themed, op: 'create', resourceType: 'Theme' });
  const empty = fileText(project, 'theme_refused.tres');
  assert.equal(
    await refusal('resource_edit', modify({ 'NewType/base_type': 'Panel Container' })),
    `The editor answered resource_edit modify with an error: Theme.NewType/base_type was given "Panel Container" and holds "" after it was set: the engine changed or refused the value, so nothing was written. The engine said: Invalid type name: 'Panel Container'.`,
  );
  assert.equal(fileText(project, 'theme_refused.tres'), empty);
  const emptyRefused = (holder: string, property: string, held: string, steps: string): string =>
    `The editor answered ${holder === 'Theme' ? 'resource_edit modify' : 'scene_node set'} with an error: ${holder}.${property} was given "" and holds ${held} after it was set: the engine takes no empty base. ${steps}Nothing was written. The engine said: An empty theme type cannot be the base type of a variation. Use clear_type_variation() instead if you want to unmark 'NewType' as a variation.`;
  assert.equal(
    await refusal('resource_edit', modify({ 'NewType/base_type': '' })),
    emptyRefused('Theme', 'NewType/base_type', '""', 'No base is held, so there is none to take out. '),
  );
  assert.equal(fileText(project, 'theme_refused.tres'), empty);

  await call('resource_edit', modify({ 'NewType/base_type': 'PanelContainer' }));
  const held = fileText(project, 'theme_refused.tres');
  assert.equal(
    await refusal('resource_edit', modify({ 'NewType/base_type': '' })),
    emptyRefused(
      'Theme',
      'NewType/base_type',
      '"PanelContainer"',
      'unset takes a base out, and remove_theme_item without item takes it out with its type. ',
    ),
  );
  assert.equal(fileText(project, 'theme_refused.tres'), held);
  await call('resource_edit', { ...themed, op: 'modify', unset: ['NewType/base_type'] });
  assert.doesNotMatch(fileText(project, 'theme_refused.tres'), /base_type/);
  await call('resource_edit', modify({ 'NewType/base_type': 'PanelContainer' }));
  await call('resource_edit', { ...themed, op: 'remove_theme_item', controlType: 'NewType' });
  assert.doesNotMatch(fileText(project, 'theme_refused.tres'), /base_type/);

  writeFileSync(
    join(project, 'theme_holder.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[sub_resource type="Theme" id="Theme_1"]\nNewType/base_type = &"PanelContainer"\nNewType/constants/margin = 4\n\n[node name="Root" type="Control"]\ntheme = SubResource("Theme_1")\n',
  );
  await call('editor_rescan', { projectPath: project });
  const scene = { projectPath: project, scenePath: 'res://theme_holder.tscn', op: 'set', nodePath: '.' };
  const holding = fileText(project, 'theme_holder.tscn');
  assert.equal(
    await refusal('scene_node', { ...scene, properties: { 'theme/NewType/base_type': '' } }),
    emptyRefused('Control', 'theme/NewType/base_type', '"PanelContainer"', 'unset takes a base out. '),
  );
  assert.equal(fileText(project, 'theme_holder.tscn'), holding);
  await call('scene_node', { ...scene, unset: ['theme/NewType/base_type'] });
  const unset = fileText(project, 'theme_holder.tscn');
  assert.doesNotMatch(unset, /base_type/, unset);
  assert.match(unset, /^NewType\/constants\/margin = 4$/m, unset);
}

async function testResourcesOnNodes({ call, refusal, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: SCENE };

  await call('resource_edit', {
    projectPath: project,
    resourcePath: 'res://dot.tres',
    op: 'create',
    resourceType: 'PlaceholderTexture2D',
    properties: { size: { _type: 'Vector2', x: 8, y: 8 } },
  });

  await call('scene_node', { ...scene, op: 'add', nodeType: 'Sprite2D', nodeName: 'Dot' });
  await call('scene_node', {
    ...scene,
    op: 'set',
    nodePath: 'Dot',
    properties: { texture: 'res://dot.tres' },
  });
  assert.match(fileText(project, 'fixture.tscn'), /dot\.tres/, 'the texture should be on the sprite');

  assert.match(
    await refusal('scene_node', {
      ...scene,
      op: 'set',
      nodePath: 'Dot',
      properties: { texture: 'user://elsewhere.tres' },
    }),
    /res:\/\/ or uid:\/\//,
    'a resource outside the project is refused',
  );

  const tiles = { projectPath: project, resourcePath: 'res://tiles.tres' };
  await call('resource_edit', {
    ...tiles,
    op: 'create_tileset',
    sources: [{ texture: 'res://dot.tres', tileSize: { x: 8, y: 8 } }],
  });
  assert.match(fileText(project, 'tiles.tres'), /TileSetAtlasSource/, 'the atlas should be in the tile set');

  await call('scene_node', { ...scene, op: 'add', nodeType: 'TileMap', nodeName: 'Map' });
  await call('scene_node', {
    ...scene,
    op: 'set',
    nodePath: 'Map',
    properties: { tile_set: 'res://tiles.tres' },
  });
  assert.match(fileText(project, 'fixture.tscn'), /tile_set = ExtResource/, 'and on the tile map');

  const placed = await call('scene_node', {
    ...scene,
    op: 'set_tilemap_cells',
    nodePath: 'Map',
    cells: [
      { coords: { x: 0, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
      { coords: { x: 1, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
    ],
  });
  assert.equal(get(placed, 'placed'), 2, 'both cells should be on the map afterwards');

  assert.match(
    await refusal('scene_node', {
      ...scene,
      op: 'set_tilemap_cells',
      nodePath: 'Map',
      cells: [{ coords: { x: 5, y: 5 }, sourceId: 7, atlasCoords: { x: 0, y: 0 } }],
    }),
    /names source 7, and the TileSet has source 0\. sourceId -1 erases a cell\. Nothing was placed\./,
    'a cell from a source the tile set has not should be refused',
  );

  assert.match(
    await refusal('scene_node', { ...scene, op: 'set', nodePath: 'Map', properties: { nonesuch: 1 } }),
    /has no property nonesuch/,
    'a property the node has not should be refused rather than ignored',
  );
  assert.match(
    await refusal('scene_node', {
      ...scene,
      op: 'set',
      nodePath: 'Map',
      properties: { tile_set: 'res://absent.tres' },
    }),
    /No resource at res:\/\/absent\.tres/,
    'and so should a resource path with nothing at it',
  );

  const states = { projectPath: project, scenePath: 'res://states.tscn' };
  const idleAdded = await call('scene_animation', {
    ...states,
    op: 'add_state',
    animTreePath: 'Tree',
    stateName: 'idle',
    animationName: 'stand',
  });
  const walkAdded = await call('scene_animation', {
    ...states,
    op: 'add_state',
    animTreePath: 'Tree',
    stateName: 'walk',
    animationName: 'step',
  });
  const across = (answer: unknown): number => asNumber(get(answer, 'position', 'x'));
  assert.ok(across(idleAdded) > 0, JSON.stringify(idleAdded));
  assert.ok(
    across(walkAdded) > across(idleAdded),
    `${JSON.stringify(idleAdded)} ${JSON.stringify(walkAdded)}`,
  );
  assert.match(fileText(project, 'states.tscn'), /states\/walk\/position = Vector2\([1-9]/);
  await call('scene_animation', {
    ...states,
    op: 'connect_states',
    animTreePath: 'Tree',
    fromState: 'idle',
    toState: 'walk',
  });

  const written = fileText(project, 'states.tscn');
  assert.match(written, /states\/idle\/node = SubResource/, 'the state should be in the machine');
  assert.match(written, /states\/walk\/node = SubResource/);
  assert.match(written, /transitions = \[/, 'and the transition with it');

  await call('scene_animation', {
    ...states,
    op: 'connect_states',
    animTreePath: 'Tree',
    fromState: 'walk',
    toState: 'idle',
    transitionType: 'at_end',
    advanceCondition: 'stopped',
  });

  const machine = await call('scene_animation', { ...states, op: 'read_states', animTreePath: 'Tree' });
  const named = (name: string) =>
    asArray(get(machine, 'states'), 'states').find((state) => get(state, 'stateName') === name);
  assert.deepEqual(
    named('walk'),
    {
      stateName: 'walk',
      type: 'AnimationNodeAnimation',
      animationName: 'step',
      animationFound: false,
      animationMissing:
        'The AnimationTree has no anim_player, so no state plays anything until scene_node set points anim_player at one.',
    },
    JSON.stringify(machine),
  );
  assert.equal(
    get(named('Start'), 'type'),
    'AnimationNodeStartState',
    "the machine's own states are listed too",
  );
  assert.deepEqual(
    asArray(get(machine, 'transitions'), 'transitions').find((one) => get(one, 'from') === 'idle'),
    { from: 'idle', to: 'walk', transitionType: 'immediate', advanceMode: 'enabled' },
    JSON.stringify(machine),
  );
  assert.deepEqual(
    asArray(get(machine, 'transitions'), 'transitions').find((one) => get(one, 'from') === 'walk'),
    { from: 'walk', to: 'idle', transitionType: 'at_end', advanceMode: 'auto', advanceCondition: 'stopped' },
    JSON.stringify(machine),
  );
  assert.match(
    await refusal('scene_animation', {
      ...states,
      op: 'read_states',
      animTreePath: 'Tree',
      stateMachinePath: 'idle',
    }),
    /The state idle in the root state machine is not a state machine: its type is AnimationNodeAnimation\./,
  );
}

async function testAWriteKeepsWhatTheSceneComesFrom({ call, refusal, project }: Editor): Promise<void> {
  const inherited = { projectPath: project, scenePath: 'res://layers/inherited.tscn' };
  await call('scene_node', { ...inherited, op: 'add', nodeType: 'Node2D', nodeName: 'Added' });
  const child = fileText(project, 'layers/inherited.tscn');
  assert.match(child, /\[node name="Base" [^\]]*instance=ExtResource/, `the scene still inherits: ${child}`);
  assert.doesNotMatch(child, /name="Given"/, `and holds no copy of the node its base gives it: ${child}`);
  assert.match(child, /\[node name="Added" type="Node2D" parent="\."/, `while the add is in it: ${child}`);

  const host = { projectPath: project, scenePath: 'res://layers/host.tscn' };
  await call('scene_node', { ...host, op: 'add', nodeType: 'Node', nodeName: 'Extra' });
  const hosting = fileText(project, 'layers/host.tscn');
  assert.equal(nodeBody(hosting, 'Part'), '', `the instance should carry no overrides: ${hosting}`);
  assert.doesNotMatch(hosting, /\[node name="Part" type=/, `nor be saved as a node of its own: ${hosting}`);

  const before = fileText(project, 'layers/host.tscn');
  const foreign = /Part\/Inner belongs to the scene instanced at Part \(res:\/\/layers\/part\.tscn\)/;
  const inside = { ...host, nodePath: 'Part/Inner' };
  assert.match(
    await refusal('scene_node', { ...inside, op: 'set', properties: { position: { x: 9, y: 9 } } }),
    foreign,
  );
  const made =
    /Part\/Inner is inside the scene instanced at Part \(res:\/\/layers\/part\.tscn\), which creates it again on load\./;
  assert.match(await refusal('scene_node', { ...inside, op: 'delete' }), made);
  assert.match(await refusal('scene_node', { ...inside, op: 'reparent', newParentPath: '.' }), made);
  assert.match(
    await refusal('scene_signal', {
      ...host,
      op: 'connect',
      sourceNodePath: 'Part/Inner',
      signalName: 'ready',
      targetNodePath: '.',
      methodName: 'queue_free',
    }),
    foreign,
  );
  assert.match(
    await refusal('scene_node', { ...inherited, op: 'delete', nodePath: 'Given' }),
    /Given is made by res:\/\/layers\/base\.tscn, a scene res:\/\/layers\/inherited\.tscn inherits/,
  );
  assert.match(
    await refusal('scene_node', { ...host, op: 'reparent', nodePath: 'Panel', newParentPath: 'Panel/Leaf' }),
    /Panel cannot go under Panel\/Leaf, which is itself or inside it/,
  );
  assert.equal(fileText(project, 'layers/host.tscn'), before, 'and no refusal should have touched the file');

  await call('scene_node', {
    ...host,
    op: 'set',
    nodePath: 'Part',
    properties: { position: { x: 1, y: 2 } },
  });
  assert.equal(nodeBody(fileText(project, 'layers/host.tscn'), 'Part'), 'position = Vector2(1, 2)');

  await call('scene_node', { ...host, op: 'reparent', nodePath: 'Part', newParentPath: 'Panel' });
  await call('scene_node', { ...host, op: 'duplicate', nodePath: 'Panel/Part', newName: 'Twin' });
  const moved = fileText(project, 'layers/host.tscn');
  assert.match(moved, /\[node name="Part" parent="Panel"[^\]]*instance=ExtResource/, `moved: ${moved}`);
  assert.match(moved, /\[node name="Twin" parent="Panel"[^\]]*instance=ExtResource/, `copied: ${moved}`);
  assert.doesNotMatch(moved, /name="Inner"/, `and neither carries the instance's own node: ${moved}`);
}

async function testAHeldSceneIsWrittenFromItsFile({ call, project }: Editor): Promise<void> {
  const held = await hook(project, { op: 'hold', path: 'res://layers/held.tscn' });
  assert.equal(get(held, 'cached'), true, `the editor should hold the scene: ${JSON.stringify(held)}`);

  const scene = { projectPath: project, scenePath: 'res://layers/held.tscn' };
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Node2D', nodeName: 'First' });
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Node2D', nodeName: 'Second' });
  const written = fileText(project, 'layers/held.tscn');
  assert.match(written, /name="First"/, `the second write should keep the first: ${written}`);
  assert.match(written, /name="Second"/, `and add its own: ${written}`);
  assert.deepEqual(nodePaths(get(await call('scene_tree', scene), 'tree')), ['.', 'First', 'Second']);

  const holding = await hook(project, { op: 'held', path: 'res://layers/held.tscn' });
  assert.deepEqual(
    get(holding, 'children'),
    ['First', 'Second'],
    `the held copy: ${JSON.stringify(holding)}`,
  );

  writeFileSync(
    join(project, 'layers', 'held.tscn'),
    `${written}\n[node name="Outside" type="Node2D" parent="."]\n`,
  );
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Node2D', nodeName: 'Third' });
  const after = fileText(project, 'layers/held.tscn');
  assert.match(after, /name="Outside"/, `a write should keep what was changed on disk: ${after}`);
  assert.match(after, /name="Third"/, `and add its own: ${after}`);
}

async function testAMoveBringsTheEditorAlong({ call, project }: Editor): Promise<void> {
  const dir = join(project, 'moving');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'hero.tscn'),
    '[gd_scene format=3]\n\n[node name="Hero" type="Node2D"]\n\n[node name="Sprite" type="Sprite2D" parent="."]\n',
  );
  writeFileSync(
    join(dir, 'stage.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="PackedScene" path="res://moving/hero.tscn" id="1_hero"]\n\n[node name="Stage" type="Node2D"]\n\n[node name="Hero" parent="." instance=ExtResource("1_hero")]\n',
  );
  writeFileSync(join(dir, 'mover.gd'), 'extends Node\n');
  await call('editor_rescan', { projectPath: project });
  await call('project_settings', {
    projectPath: project,
    op: 'add_autoload',
    name: 'Mover',
    path: 'res://moving/mover.gd',
  });
  const held = await hook(project, { op: 'hold', path: 'res://moving/hero.tscn' });
  assert.equal(get(held, 'cached'), true, `the editor should hold the scene: ${JSON.stringify(held)}`);
  await hook(project, { op: 'open', path: 'res://moving/hero.tscn' });
  const opened = await hook(project, { op: 'open', path: 'res://moving/stage.tscn' });
  assert.ok(
    asArray(get(opened, 'open')).includes('res://moving/stage.tscn'),
    `both scenes should be open: ${JSON.stringify(opened)}`,
  );

  const moved = await call('resource_edit', {
    op: 'move',
    projectPath: project,
    resourcePath: 'res://moving',
    newPath: 'res://moved',
  });
  assert.equal(get(moved, 'ok'), true, `the move settled: ${JSON.stringify(moved)}`);

  const tabs = await hook(project, { op: 'report', path: 'res://moved/stage.tscn' });
  const open = asArray(get(tabs, 'open')).map(String);
  assert.ok(
    open.includes('res://moved/stage.tscn') && open.includes('res://moved/hero.tscn'),
    `the tabs are named for the new paths: ${JSON.stringify(tabs)}`,
  );
  assert.ok(!open.some((path) => path.startsWith('res://moving/')), JSON.stringify(tabs));
  assert.deepEqual(get(tabs, 'children'), ['Hero'], 'the reloaded stage still instances the hero');
  const holding = await hook(project, { op: 'held', path: 'res://moved/hero.tscn' });
  assert.deepEqual(
    get(holding, 'children'),
    ['Sprite'],
    `the cached scene is held at its new path: ${JSON.stringify(holding)}`,
  );

  const autoload = await call('project_settings', {
    projectPath: project,
    op: 'get',
    setting: 'autoload/Mover',
    from: 'editor',
  });
  assert.equal(get(autoload, 'value'), '*res://moved/mover.gd', JSON.stringify(autoload));
  const saved = await hook(project, { op: 'save_settings' });
  assert.equal(get(saved, 'saved'), true, JSON.stringify(saved));
  assert.match(
    fileText(project, 'project.godot'),
    /^Mover="\*res:\/\/moved\/mover\.gd"$/m,
    'a settings save by the editor keeps the new path',
  );

  await call('scene_node', {
    projectPath: project,
    scenePath: 'res://moved/stage.tscn',
    op: 'add',
    nodeType: 'Node2D',
    nodeName: 'Added',
  });
  assert.match(fileText(project, 'moved/stage.tscn'), /path="res:\/\/moved\/hero\.tscn"/);
  const scenesSaved = await hook(project, { op: 'save_scenes' });
  assert.equal(get(scenesSaved, 'saved'), true, JSON.stringify(scenesSaved));
  assert.ok(!existsSync(dir), 'an editor saving every open tab does not recreate the old directory');
  assert.match(fileText(project, 'moved/stage.tscn'), /path="res:\/\/moved\/hero\.tscn"/);

  assert.deepEqual(
    asArray(get(moved, 'editor', 'retargetedTabs'))
      .map(String)
      .toSorted(),
    ['res://moving/hero.tscn', 'res://moving/stage.tscn'],
    JSON.stringify(get(moved, 'editor')),
  );
  assert.deepEqual(
    get(moved, 'editor', 'reloadedScenes'),
    ['res://moved/hero.tscn', 'res://moved/stage.tscn'],
    `every moved tab is read again, which is what names it for its new path: ${JSON.stringify(moved)}`,
  );
  assert.ok(
    asArray(get(moved, 'editor', 'settingsAdopted')).includes('autoload/Mover'),
    JSON.stringify(get(moved, 'editor')),
  );

  await call('project_settings', { projectPath: project, op: 'remove_autoload', name: 'Mover' });
}

async function testAnEditInTheEditorIsKept({ call, refusal, project }: Editor): Promise<void> {
  const path = 'res://layers/edited.tscn';
  const edited = { projectPath: project, scenePath: path };
  const opened = await hook(project, { op: 'edit', path, node: 'ByHand' });
  assert.deepEqual(get(opened, 'unsaved'), [path], `the edit should be unsaved: ${JSON.stringify(opened)}`);
  const tabsOf = async (): Promise<unknown[]> => {
    const shown = get(await call('editor_status', {}), 'editor');
    const open = asArray(get(shown, 'openScenes'));
    return [open.includes(path), open.includes(''), get(shown, 'editedScene'), get(shown, 'unsavedScenes')];
  };
  assert.deepEqual(
    await tabsOf(),
    [true, false, path, [path]],
    'editor_status names the open, shown and unsaved',
  );

  const before = fileText(project, 'layers/edited.tscn');
  assert.match(
    await refusal('scene_node', { ...edited, op: 'add', nodeType: 'Node', nodeName: 'ByTool' }),
    /res:\/\/layers\/edited\.tscn has unsaved changes in the editor/,
  );
  assert.equal(fileText(project, 'layers/edited.tscn'), before, 'the refusal should leave the file');
  const kept = await hook(project, { op: 'report', path });
  assert.deepEqual(get(kept, 'children'), ['ByHand'], `and the edit in the editor: ${JSON.stringify(kept)}`);

  const saved = await call('scene_create', { ...edited, op: 'save' });
  assert.equal(
    get(saved, 'from'),
    'editor',
    `a save should be of the editor's copy: ${JSON.stringify(saved)}`,
  );
  assert.equal(get(saved, 'unsavedInEditor'), false, 'and leave nothing unsaved');
  assert.match(fileText(project, 'layers/edited.tscn'), /name="ByHand"/, 'so the file holds the edit');

  await call('scene_node', { ...edited, op: 'add', nodeType: 'Node', nodeName: 'ByTool' });
  await hook(project, { op: 'open', path: 'res://layers/tab.tscn' });
  await call('scene_node', { ...edited, op: 'add', nodeType: 'Node', nodeName: 'Behind' });
  const behind = await hook(project, { op: 'report', path });
  assert.deepEqual(
    get(behind, 'children'),
    ['ByHand', 'ByTool', 'Behind'],
    `the tab behind should show the write: ${JSON.stringify(behind)}`,
  );
  assert.equal(get(behind, 'current'), 'res://layers/tab.tscn', 'without being brought to the front');

  await hook(project, { op: 'edit', path, node: 'Late' });
  await hook(project, { op: 'open', path: 'res://layers/tab.tscn' });
  await call('scene_create', { ...edited, op: 'save' });
  assert.match(fileText(project, 'layers/edited.tscn'), /name="Late"/, 'the save should write the edit');
  const after = await hook(project, { op: 'report', path });
  assert.equal(
    get(after, 'current'),
    'res://layers/tab.tscn',
    `the tab in front stays: ${JSON.stringify(after)}`,
  );
  assert.deepEqual(get(after, 'unsaved'), [], 'with nothing left unsaved');
  assert.deepEqual(await tabsOf(), [true, false, 'res://layers/tab.tscn', []], 'and editor_status says so');

  const closed = await hook(project, { op: 'close_all', path: '' });
  assert.deepEqual(
    get(closed, 'open'),
    [''],
    `the editor lists its new tab by no path: ${JSON.stringify(closed)}`,
  );
  const bare = get(await call('editor_status', {}), 'editor');
  assert.deepEqual(
    [get(bare, 'openScenes'), get(bare, 'editedScene'), get(bare, 'unsavedScenes')],
    [[], null, []],
    `and editor_status lists no scene: ${JSON.stringify(bare)}`,
  );

  await hook(project, { op: 'open', path: 'res://main.tscn' });
}

async function testAWriteWaitsForTheEditorsScan({ call, project }: Editor): Promise<void> {
  let gate: unknown = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    gate = await hook(project, { op: 'scan_gate' });
    if (get(gate, 'idle') === true && get(gate, 'scanning') === true && get(gate, 'stillScanning') === true) {
      break;
    }
    await delay(250);
  }
  assert.deepEqual(
    [get(gate, 'idle'), get(gate, 'scanning'), get(gate, 'stillScanning')],
    [true, true, true],
    `the hook should have caught the editor idle and read the gate while its scan ran: ${JSON.stringify(gate)}`,
  );
  assert.deepEqual(
    [get(gate, 'due'), get(gate, 'scanningWhileDue'), get(gate, 'turnedAwayWhileDue')],
    [true, false, false],
    `a scan asked for during a call is due and not started, so the rest of the call can still save: ${JSON.stringify(gate)}`,
  );
  assert.deepEqual(
    [get(gate, 'addNode'), get(gate, 'createResource'), get(gate, 'scanStatus'), get(gate, 'playingStatus')],
    [true, true, false, false],
    `while the scan runs, the calls that save are turned away and the ones that wait on it are not: ${JSON.stringify(gate)}`,
  );

  let after: unknown = null;
  for (let waited = 0; waited < 10_000; waited += 100) {
    after = await hook(project, { op: 'scan_due' });
    if (get(after, 'due') === false) {
      break;
    }
    await delay(100);
  }
  assert.equal(
    get(after, 'due'),
    false,
    `the scan asked for was started once the one running ended: ${JSON.stringify(after)}`,
  );

  const scene = { projectPath: project, scenePath: 'res://scan_gate.tscn' };
  await call('scene_create', { ...scene, rootNodeType: 'Node2D' });
  const added = await call('scene_node', { ...scene, op: 'add', nodeType: 'Sprite2D', nodeName: 'Picture' });
  assert.equal(
    get(added, 'nodePath'),
    'Picture',
    `a write asked for beside a scan is made: ${JSON.stringify(added)}`,
  );
}

async function testAScanWaitsOutAProgressTask({ project }: Editor): Promise<void> {
  const state = async (): Promise<unknown> => await hook(project, { op: 'task_state' });
  let before: unknown = null;
  for (let waited = 0; waited < 30_000; waited += 250) {
    before = await state();
    if (
      [get(before, 'due'), get(before, 'scanning'), get(before, 'importing')].every((one) => one === false)
    ) {
      break;
    }
    await delay(250);
  }
  assert.deepEqual(
    [get(before, 'due'), get(before, 'scanning'), get(before, 'importing')],
    [false, false, false],
    `the editor settled before the task: ${JSON.stringify(before)}`,
  );
  let held: unknown = null;
  try {
    const opened = await hook(project, { op: 'task_open' });
    assert.deepEqual(
      [get(opened, 'found'), get(opened, 'inATask')],
      [true, true],
      `the hook found the dialog and the addon reads it as a task: ${JSON.stringify(opened)}`,
    );
    assert.deepEqual(
      [get(opened, 'addNode'), get(opened, 'scanStatus')],
      [true, false],
      `during the task a call that saves is turned away and a status read is not: ${JSON.stringify(opened)}`,
    );
    assert.deepEqual(
      get(opened, 'busyWith'),
      ['running its task "Probing the editor"', 'Probing the editor...\nstep one'],
      `the busy answer names the task, with a mark holding its step: ${JSON.stringify(opened)}`,
    );
    await delay(1500);
    held = await state();
  } finally {
    const closed = await hook(project, { op: 'task_close' });
    assert.equal(get(closed, 'inATask'), false, `the dialog was put away: ${JSON.stringify(closed)}`);
  }
  assert.deepEqual(
    [get(held, 'due'), get(held, 'scanning'), get(held, 'importing')],
    [true, false, false],
    `the scan waits while the task is open, with nothing else holding it: ${JSON.stringify(held)}`,
  );
  let after: unknown = null;
  for (let waited = 0; waited < 10_000; waited += 100) {
    after = await state();
    if (get(after, 'due') === false) {
      break;
    }
    await delay(100);
  }
  assert.equal(get(after, 'due'), false, `and starts once the task is over: ${JSON.stringify(after)}`);
}

async function testASetIsReadBack({ call, refusal, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: 'res://checks.tscn' };
  const set = (nodePath: string, properties: Record<string, unknown>) => ({
    ...scene,
    op: 'set',
    nodePath,
    properties,
  });
  await call('scene_create', { ...scene, rootNodeType: 'Node2D' });
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Timer', nodeName: 'Clock' });

  assert.match(
    await refusal('scene_node', set('Clock', { wait_time: 0 })),
    /Timer\.wait_time was given 0(\.0)? and holds 1(\.0)? after it was set/,
  );
  await call('scene_node', {
    ...scene,
    op: 'add',
    nodeType: 'ProgressBar',
    nodeName: 'Bar',
    properties: { value: 150, max_value: 200 },
  });
  assert.match(
    nodeBody(fileText(project, 'checks.tscn'), 'Bar'),
    /value = 150\.0/,
    'the value set before its maximum',
  );

  assert.match(
    await refusal('scene_node', { ...scene, op: 'add', nodeType: 'Node', nodeName: 'Clock' }),
    /: The root, \w+, already has a child named Clock\. Clock2 is free there\.$/m,
  );
  assert.match(
    await refusal('scene_node', { ...scene, op: 'add', nodeType: 'Node', nodeName: 'a.b' }),
    /a\.b is not a name a node can have\. Godot would save it as a_b/,
  );
  assert.match(await refusal('scene_node', set('Bar', { name: 'Clock' })), /already has a child named Clock/);
  assert.equal(get(await call('scene_node', set('Bar', { name: 'Gauge' })), 'nodePath'), 'Gauge');

  assert.match(
    await refusal('scene_node', set('.', { Visibility: false })),
    /: Node2D has no property Visibility\. The nearest it has are visibility_layer, visible\.$/,
  );
  await call('scene_node', { ...scene, op: 'add', nodeType: 'AudioStreamPlayer', nodeName: 'Speaker' });
  assert.match(
    await refusal('scene_node', set('Speaker', { playing: true })),
    /AudioStreamPlayer\.playing was given true and holds false/,
  );

  await call('resource_edit', {
    projectPath: project,
    resourcePath: 'res://checks_steel.tres',
    op: 'create',
    resourceType: 'StandardMaterial3D',
  });
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Sprite2D', nodeName: 'Picture' });
  assert.match(
    await refusal('scene_node', set('Picture', { texture: 'res://checks_steel.tres' })),
    /texture holds Texture2D, and the value given is a StandardMaterial3D/,
  );
  assert.match(
    await refusal('scene_node', set('Picture', { texture: { _type: 'Resource', class: 'Texture2D' } })),
    /The Texture2D given has no path/,
  );
  assert.match(
    await refusal(
      'scene_node',
      set('Picture', { texture: { _type: 'Resource', path: 'res://missing.png' } }),
    ),
    /No resource at res:\/\/missing\.png/,
  );
  assert.match(
    await refusal(
      'scene_node',
      set('Picture', { texture: { _type: 'Resource', path: 'user://outside.png' } }),
    ),
    /takes a res:\/\/ or uid:\/\/ path, not user:\/\/outside\.png/,
  );
  await call('scene_node', set('Picture', { texture: null }));

  await call('scene_node', {
    ...scene,
    op: 'add',
    nodeType: 'Node',
    nodeName: 'Pointer',
    properties: { script: 'res://layers/pointer.gd' },
  });
  assert.equal(
    get(await call('scene_node', { ...scene, op: 'get', nodePath: 'Pointer' }), 'properties', 'speed'),
    undefined,
    'an export at its declared default is not a change',
  );
  await call('scene_node', set('Pointer', { target: '../Picture' }));
  assert.match(nodeBody(fileText(project, 'checks.tscn'), 'Pointer'), /target = NodePath\("\.\.\/Picture"\)/);
  assert.deepEqual(
    get(await call('scene_node', { ...scene, op: 'get', nodePath: 'Pointer' }), 'properties', 'target'),
    { _type: 'NodePath', path: '../Picture' },
    'and a node read back is the path to it',
  );
  assert.match(
    await refusal('scene_node', set('Pointer', { target: 'res://checks_steel.tres' })),
    /target holds a node, and takes the path to it/,
  );
  await call('scene_node', set('Pointer', { spawns: { a: { _type: 'Vector2', x: 1, y: 2 } } }));
  assert.match(nodeBody(fileText(project, 'checks.tscn'), 'Pointer'), /"a": Vector2\(1, 2\)/);
  const ordered = await call('scene_node', { ...scene, op: 'get', nodePath: 'Pointer' });
  assert.deepEqual(
    Object.keys(asObject(get(ordered, 'properties'))),
    ['script', 'target', 'spawns'],
    JSON.stringify(ordered),
  );
  const numbered = { _type: 'Dictionary', entries: [[1, 'first']] };
  await call('scene_node', set('Pointer', { spawns: numbered }));
  assert.match(nodeBody(fileText(project, 'checks.tscn'), 'Pointer'), /spawns = \{\r?\n1: "first"/);
  assert.deepEqual(
    get(await call('scene_node', { ...scene, op: 'get', nodePath: 'Pointer' }), 'properties', 'spawns'),
    numbered,
    'and it is read back as it was written',
  );
  assert.match(await refusal('scene_node', set('Pointer', { ids: [1.5, 2] })), /holds whole numbers/);
  await call('scene_node', set('Pointer', { ids: [1, 2] }));
  assert.match(nodeBody(fileText(project, 'checks.tscn'), 'Pointer'), /ids = Array\[int\]\(\[1, 2\]\)/);

  await call('scene_node', {
    ...scene,
    op: 'add',
    nodeType: 'Node',
    nodeName: 'Tooled',
    properties: { script: 'res://layers/tool_node.gd' },
  });
  await call('scene_node', set('Tooled', { target: '../Picture' }));
  assert.match(nodeBody(fileText(project, 'checks.tscn'), 'Tooled'), /target = NodePath\("\.\.\/Picture"\)/);
  const before = fileText(project, 'checks.tscn');
  assert.match(
    await refusal('scene_node', set('Tooled', { hidden: 5 })),
    /Nothing was written: Tooled\.hidden would load from the file as 0/,
  );
  assert.equal(fileText(project, 'checks.tscn'), before, 'and the file was left as it was');

  await call('scene_node', {
    ...scene,
    op: 'add',
    nodeType: 'Node',
    nodeName: 'Broken',
    properties: { script: 'res://broken.gd' },
  });
  assert.match(
    await refusal('scene_node', set('Broken', { count: 1 })),
    /Node has no property count\. Its script, res:\/\/broken\.gd, does not compile/,
  );

  assert.match(
    await refusal('scene_node', set('Picture', { position: [1, 2, 3] })),
    /position is Vector2 and the value given is Array/,
  );
}

async function testSignalsAreTheFilesOwn({ call, refusal, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: 'res://signals.tscn' };
  await call('scene_create', { ...scene, rootNodeType: 'HBoxContainer' });
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Button', nodeName: 'Go' });
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Node', nodeName: 'Sink' });
  const listed = await call('scene_signal', { ...scene, op: 'list' });
  assert.deepEqual(get(listed, 'connections'), [], `nothing is connected yet: ${JSON.stringify(listed)}`);

  const ends = { ...scene, sourceNodePath: 'Go', signalName: 'pressed', targetNodePath: 'Sink' };
  const made = await call('scene_signal', { ...ends, op: 'connect', methodName: 'queue_free' });
  assert.equal(get(made, 'flags'), 2, 'a connection a scene holds is a persistent one');
  assert.equal(get(made, 'methodFound'), true);
  const deferred = await call('scene_signal', { ...ends, op: 'connect', methodName: 'queue_free', flags: 1 });
  assert.equal(get(deferred, 'flags'), 3, 'and connecting it again with new flags gives it those');
  assert.deepEqual(get(deferred, 'flagNames'), ['deferred', 'persist'], JSON.stringify(deferred));
  assert.match(
    fileText(project, 'signals.tscn'),
    /\[connection signal="pressed" from="Go" to="Sink" method="queue_free" flags=3\]/,
  );
  const typo = await call('scene_signal', { ...ends, op: 'connect', methodName: 'queue_frees' });
  assert.equal(get(typo, 'methodFound'), false, 'a method the target lacks is said to be missing');
  const removed = await call('scene_signal', { ...ends, op: 'disconnect', methodName: 'queue_frees' });
  assert.equal(get(removed, 'removed'), true, `a disconnect says it removed one: ${JSON.stringify(removed)}`);

  assert.match(
    await refusal('scene_signal', { ...ends, signalName: 'presed', op: 'connect', methodName: 'queue_free' }),
    /Go has no signal presed\. The nearest it has (?:is|are) pressed\b/,
  );
  const every = await refusal('scene_signal', {
    ...ends,
    signalName: 'qwxz',
    op: 'connect',
    methodName: 'queue_free',
  });
  assert.match(every, /Go has no signal qwxz\. It has /, every);
  const offered = (every.split('. It has ')[1] ?? '').replace(/\.$/, '').split(', ');
  assert.ok(
    ['toggled', 'resized', 'tree_entered'].every((name) => offered.includes(name)),
    `every signal is offered: ${every}`,
  );
  assert.ok(
    offered.indexOf('toggled') < offered.indexOf('resized'),
    `a BaseButton's signals come before a Control's: ${every}`,
  );
  assert.ok(
    offered.indexOf('resized') < offered.indexOf('tree_entered'),
    `and a Control's before a Node's: ${every}`,
  );

  const involving = await call('scene_signal', { ...scene, op: 'list', nodePath: 'Sink' });
  const reaching = asArray(get(involving, 'connections'));
  assert.equal(reaching.length, 1, 'a node is involved in what reaches it');
  assert.deepEqual(
    get(reaching[0], 'flagNames'),
    ['deferred', 'persist'],
    'a list names the flags as a connect does',
  );
  assert.match(
    await refusal('scene_signal', { ...scene, op: 'list', nodePath: 'Nobody' }),
    /Node not found: Nobody/,
  );
  assert.match(
    await refusal('scene_signal', { ...ends, op: 'disconnect', methodName: 'missing' }),
    /has no connection from Go\.pressed to Sink\.missing/,
  );
  assert.match(
    await refusal('scene_signal', { ...ends, op: 'disconnect', targetNodePath: '.', methodName: 'missing' }),
    /has no connection from Go\.pressed to [A-Za-z]\w*\.missing\.$/,
  );
  assert.match(
    await refusal('scene_signal', {
      ...ends,
      op: 'disconnect',
      sourceNodePath: '.',
      signalName: 'resized',
      methodName: 'missing',
    }),
    /has no connection from [A-Za-z]\w*\.resized to Sink\.missing\.$/,
  );
  await call('scene_node', { ...scene, op: 'duplicate', nodePath: 'Go', newName: 'Again' });
  assert.match(
    fileText(project, 'signals.tscn'),
    /\[connection signal="pressed" from="Again" to="Sink" method="queue_free" flags=3\]/,
  );
  await call('scene_signal', {
    ...ends,
    sourceNodePath: 'Again',
    op: 'disconnect',
    methodName: 'queue_free',
  });
  await call('scene_signal', { ...ends, op: 'disconnect', methodName: 'queue_free' });
  assert.doesNotMatch(fileText(project, 'signals.tscn'), /\[connection/, 'and a disconnect removes it');

  assert.match(
    await refusal('scene_signal', { ...ends, op: 'connect', methodName: 'queue_free', flags: 1024 }),
    /flags 1024 holds bits no flag a scene connects with has: they are deferred 1, persist 2, /,
  );
  assert.doesNotMatch(fileText(project, 'signals.tscn'), /\[connection/, 'and the scene is left as it was');
}

async function testAnimationEditsLandWhereKept({ call, refusal, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: 'res://moves/player.tscn', playerNodePath: 'Player' };
  await call('scene_animation', { ...scene, op: 'create', animationName: 'moves/walk' });
  assert.match(
    fileText(project, 'moves/library.tres'),
    /&"walk"/,
    'the library file should hold the new animation',
  );

  const track = (keyframes: unknown[], property = 'position') => ({
    ...scene,
    op: 'add_track',
    animationName: 'moves/idle',
    track: { type: 'property', nodePath: 'Sprite', property, keyframes },
  });
  const added = await call(
    'scene_animation',
    track([
      { time: 0, value: [1, 2] },
      { time: 0.5, value: { x: 3, y: 4 } },
    ]),
  );
  assert.equal(get(added, 'keys'), 2);
  const library = fileText(project, 'moves/library.tres');
  assert.match(library, /NodePath\("Sprite:position"\)/, `the track is in the library file: ${library}`);
  assert.match(library, /Vector2\(1, 2\), Vector2\(3, 4\)/, `each key a Vector2: ${library}`);

  await call('scene_animation', {
    ...scene,
    op: 'add_track',
    animationName: 'moves/idle',
    track: {
      type: 'method',
      nodePath: 'Sprite',
      method: 'set_visible',
      keyframes: [{ time: 0.25, args: [false] }],
    },
  });
  const idle = await call('scene_animation', { ...scene, op: 'read', animationName: 'moves/idle' });
  const tracks = asArray(get(idle, 'tracks'), 'tracks');
  assert.deepEqual(
    tracks,
    [
      {
        type: 'property',
        nodePath: 'Sprite',
        property: 'position',
        update: 'continuous',
        interpolation: 'linear',
        loopWrap: true,
        keyframes: [
          { time: 0, value: { _type: 'Vector2', x: 1, y: 2 } },
          { time: 0.5, value: { _type: 'Vector2', x: 3, y: 4 } },
        ],
      },
      {
        type: 'method',
        nodePath: 'Sprite',
        method: 'set_visible',
        keyframes: [{ time: 0.25, args: [false] }],
      },
    ],
    JSON.stringify(idle),
  );
  for (const each of tracks) {
    await call('scene_animation', { ...scene, op: 'add_track', animationName: 'moves/walk', track: each });
  }
  const walk = await call('scene_animation', { ...scene, op: 'read', animationName: 'moves/walk' });
  assert.deepEqual(get(walk, 'tracks'), tracks, 'and the tracks it read add to another animation unchanged');
  assert.equal(get(walk, 'loopMode'), 'none', JSON.stringify(walk));
  const listed = asArray(
    get(await call('scene_animation', { ...scene, op: 'read' }), 'animations'),
    'animations',
  );
  const walked = listed.find((one) => get(one, 'animationName') === 'moves/walk');
  assert.deepEqual(
    walked,
    { animationName: 'moves/walk', length: 1, loopMode: 'none', step: 0.1, tracks: 2 },
    `without an animationName the player's animations are listed: ${JSON.stringify(listed)}`,
  );
  assert.match(
    await refusal('scene_animation', { ...scene, op: 'read', animationName: 'moves/run' }),
    /has no animation moves\/run\. It has: .*moves\/walk/,
  );
  const untracked = await call('scene_animation', {
    ...scene,
    op: 'remove_track',
    animationName: 'moves/idle',
    track: tracks[1],
  });
  assert.deepEqual(
    [get(untracked, 'removed'), get(untracked, 'keysRemoved'), get(untracked, 'tracks')],
    [{ type: 'method', nodePath: 'Sprite', method: 'set_visible' }, 1, 1],
    JSON.stringify(untracked),
  );
  assert.deepEqual(
    get(await call('scene_animation', { ...scene, op: 'read', animationName: 'moves/idle' }), 'tracks'),
    [tracks[0]],
    "and the track goes from the editor's scene",
  );

  const later = await call('scene_animation', {
    ...scene,
    op: 'add_track',
    animationName: 'moves/walk',
    track: {
      type: 'property',
      nodePath: 'Sprite',
      property: 'position',
      keyframes: [{ time: 0.75, value: [5, 6] }],
    },
  });
  assert.deepEqual(
    [get(later, 'trackIndex'), get(later, 'existingTrack'), get(later, 'keys')],
    [0, true, 3],
    JSON.stringify(later),
  );
  const shorter = await call('scene_animation', {
    ...scene,
    op: 'set',
    animationName: 'moves/walk',
    length: 0.5,
  });
  assert.match(
    String(get(shorter, 'pastLength')),
    /past its end, where it never plays: Sprite:position at 0\.75 s\./,
  );
  assert.match(fileText(project, 'moves/library.tres'), /\nlength = 0\.5\n/);
  await call('scene_animation', { ...scene, op: 'rename', animationName: 'moves/walk', newName: 'stroll' });
  assert.match(fileText(project, 'moves/library.tres'), /&"stroll"/);
  assert.doesNotMatch(fileText(project, 'moves/library.tres'), /&"walk"/);
  await call('scene_animation', { ...scene, op: 'remove', animationName: 'moves/stroll' });
  assert.doesNotMatch(fileText(project, 'moves/library.tres'), /&"stroll"/);
  assert.match(fileText(project, 'moves/library.tres'), /&"idle"/, 'and the rest of the library stays');

  assert.match(
    await refusal('scene_animation', track([{ value: [1, 2] }])),
    /^scene_animation takes track\.keyframes\[0\] with its time, which is missing\./,
  );
  assert.match(await refusal('scene_animation', track([], 'colour')), /Sprite2D has no property colour/);
  assert.match(
    await refusal('scene_animation', {
      ...track([]),
      track: { type: 'property', nodePath: 'Nowhere', property: 'position', keyframes: [] },
    }),
    /No node at Nowhere from the player's root node/,
  );

  const states = { projectPath: project, scenePath: 'res://states.tscn', animTreePath: 'Tree' };
  assert.match(
    await refusal('scene_animation', {
      ...states,
      op: 'add_state',
      stateName: 'Start',
      animationName: 'any',
    }),
    /already has a state named Start/,
  );
  const waiting = await call('scene_animation', {
    ...states,
    op: 'add_state',
    stateName: 'Waiting',
    animationName: 'any',
  });
  assert.equal(
    get(waiting, 'animationFound'),
    false,
    'a tree with no player cannot say the animation is there',
  );
  assert.match(
    await refusal('scene_animation', {
      ...states,
      op: 'connect_states',
      fromState: 'Waiting',
      toState: 'Wiating',
    }),
    /has no state named Wiating/,
  );
  assert.match(
    await refusal('scene_animation', {
      ...states,
      op: 'connect_states',
      fromState: 'End',
      toState: 'Waiting',
    }),
    /No transition can leave End/,
  );
  await call('scene_animation', { ...states, op: 'connect_states', fromState: 'Start', toState: 'Waiting' });
  assert.equal(
    await refusal('scene_animation', {
      ...states,
      op: 'disconnect_states',
      fromState: 'Start',
      toState: 'End',
    }),
    'The editor answered scene_animation disconnect_states with an error: There is no transition from Start to End. The ones leaving Start go to Waiting.',
  );
  const dropped = await call('scene_animation', { ...states, op: 'remove_state', stateName: 'Waiting' });
  assert.deepEqual(
    [get(dropped, 'removed'), get(dropped, 'transitionsRemoved')],
    ['Waiting', [{ from: 'Start', to: 'Waiting' }]],
    JSON.stringify(dropped),
  );
  const lost = await call('scene_animation', {
    projectPath: project,
    scenePath: 'res://moves/treed.tscn',
    animTreePath: 'Tree',
    op: 'add_state',
    stateName: 'Lost',
    animationName: 'moves/missing',
  });
  assert.equal(get(lost, 'animationFound'), false, JSON.stringify(lost));
  assert.match(
    String(get(lost, 'animationMissing')),
    /^The AnimationPlayer at Body\/Player has no animation moves\/missing yet, so the state plays nothing until it has one\./,
  );
  const treed = await call('scene_animation', {
    projectPath: project,
    scenePath: 'res://moves/treed.tscn',
    animTreePath: 'Tree',
    op: 'read_states',
  });
  const lostRead = asArray(get(treed, 'states'), 'states').find(
    (state) => get(state, 'stateName') === 'Lost',
  );
  assert.deepEqual(
    [get(lostRead, 'animationFound'), get(lostRead, 'animationMissing')],
    [false, get(lost, 'animationMissing')],
    JSON.stringify(treed),
  );

  for (const [inner, type] of [
    ['res://moves/library.tres::Animation_idle', 'Animation'],
    ['res://states.tscn::StateMachine_1', 'AnimationNodeStateMachine'],
  ] as const) {
    const kept = await call('resource_edit', { projectPath: project, op: 'read', resourcePath: inner });
    assert.equal(get(kept, 'resourceType'), type, JSON.stringify(kept));
    assert.equal(get(kept, 'resourcePath'), inner, JSON.stringify(kept));
  }
}

async function testTilesDrawWhatTheyName({ call, refusal, project }: Editor): Promise<void> {
  await call('editor_rescan', { projectPath: project });
  const tileset = { projectPath: project, resourcePath: 'res://tiles/set.tres', op: 'create_tileset' };
  const made = await call('resource_edit', {
    ...tileset,
    sources: [{ texture: 'res://tiles/atlas.png', tileSize: { x: 4, y: 4 } }],
  });
  assert.deepEqual(
    get(made, 'sources'),
    [{ sourceId: 0, texture: 'res://tiles/atlas.png', tiles: 1, leftBlank: [{ x: 1, y: 0 }] }],
    'one tile, for the one cell of the atlas that is not clear, and that cell named',
  );
  assert.match(
    await refusal('resource_edit', {
      ...tileset,
      sources: [{ texture: 'res://tiles/atlas.png', tileSize: { x: 4, y: 4 } }],
    }),
    /res:\/\/tiles\/set\.tres already exists/,
  );
  assert.match(
    await refusal('resource_edit', {
      ...tileset,
      resourcePath: 'res://tiles/other.tres',
      sources: [{ texture: 'res://tiles/nothing.png', tileSize: { x: 4, y: 4 } }],
    }),
    /no texture at res:\/\/tiles\/nothing\.png\. .*resource_edit create with resourceType PlaceholderTexture2D and properties \{"size": \{"x": 64, "y": 32\}\} makes a stand-in of that size\./,
  );
  await call('resource_edit', {
    projectPath: project,
    op: 'create',
    resourcePath: 'res://tiles/stand_in.tres',
    resourceType: 'PlaceholderTexture2D',
    properties: { size: { x: 64, y: 32 } },
  });
  const stoodIn = await call('resource_edit', {
    ...tileset,
    resourcePath: 'res://tiles/stood_in.tres',
    sources: [{ texture: 'res://tiles/stand_in.tres', tileSize: { x: 32, y: 32 } }],
  });
  assert.equal(
    get(asArray(get(stoodIn, 'sources'), 'sources')[0], 'texture'),
    'res://tiles/stand_in.tres',
    JSON.stringify(stoodIn),
  );
  const outside = await refusal('resource_edit', {
    ...tileset,
    resourcePath: 'res://tiles/other.tres',
    sources: [{ texture: '../../outside.png', tileSize: { x: 4, y: 4 } }],
  });
  assert.match(outside, /outside the project/, `a texture outside the project is refused: ${outside}`);

  const map = { projectPath: project, scenePath: 'res://tiles/map.tscn' };
  await call('scene_node', {
    ...map,
    op: 'set',
    nodePath: 'Ground',
    properties: { tile_set: 'res://tiles/set.tres' },
  });
  const cell = (atlasCoords: unknown) => ({
    ...map,
    op: 'set_tilemap_cells',
    nodePath: 'Ground',
    cells: [{ coords: { x: 0, y: 0 }, sourceId: 0, atlasCoords }],
  });
  assert.equal(
    get(await call('scene_node', cell({ x: 0, y: 0 })), 'placed'),
    1,
    'a TileMapLayer takes cells',
  );
  assert.match(nodeBody(fileText(project, 'tiles/map.tscn'), 'Ground'), /tile_map_data = PackedByteArray/);
  assert.match(
    await refusal('scene_node', cell({ x: 1, y: 0 })),
    /cells\[0\] at \(0, 0\): source 0 has no tile at \(1, 0\)\. It has tiles at \(0, 0\)\. Nothing was placed\./,
  );
  const ground = await call('scene_node', { ...map, op: 'get', nodePath: 'Ground' });
  assert.deepEqual(
    { count: get(ground, 'cellCount'), cells: get(ground, 'cells') },
    {
      count: 1,
      cells: [{ coords: { x: 0, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 }, alternativeTile: 0 }],
    },
    text(ground),
  );
  assert.match(
    await refusal('scene_node', { ...cell({ x: 0, y: 0 }), layer: 1 }),
    /TileMapLayer, which is one layer/,
  );
}

async function testABakeReadsOnlyItsOwnScene({ call, project }: Editor): Promise<void> {
  await hook(project, { op: 'open', path: 'res://nav/other.tscn' });
  const baked = await call('scene_node', {
    projectPath: project,
    scenePath: 'res://nav/grouped.tscn',
    op: 'bake_navigation',
    nodePath: 'Region',
  });
  assert.equal(get(baked, 'savedTo'), 'res://nav/outline.tres', text(baked));
  const saved = fileText(project, 'nav/outline.tres');
  const listed = /^vertices = PackedVector2Array\(([^)]*)\)/m.exec(saved)?.[1] ?? '';
  const numbers = listed.split(',').map(Number);
  const points = numbers.flatMap((x, at) => (at % 2 === 0 ? [[x, numbers[at + 1] ?? Number.NaN]] : []));
  assert.ok(
    points.some(([x = 0, y = 0]) => Math.hypot(x - 150, y - 150) <= 41),
    `the scene's own pillar is carved out: ${listed}`,
  );
  const inOthers = points.filter(([x = 0, y = 0]) => x >= 219 && x <= 281 && y >= 19 && y <= 81);
  assert.deepEqual(inOthers, [], `the open scene's wall is not carved: ${listed}`);
}

async function testAWriteThroughTheEditorBehindALinkOutIsRefused({
  attempt,
  project,
}: Editor): Promise<void> {
  const scene = '[gd_scene format=3]\n\n[node name="S" type="Node3D"]\n';
  const library =
    '[gd_resource type="AnimationLibrary" format=3]\n\n[sub_resource type="Animation" id="Animation_walk"]\n' +
    'resource_name = "walk"\nlength = 1.0\n\n[resource]\n_data = {\n&"walk": SubResource("Animation_walk")\n}\n';
  const player =
    '[gd_scene format=3]\n\n[ext_resource type="AnimationLibrary" path="res://shared/anims.tres" id="1_lib"]\n\n' +
    '[node name="A" type="Node3D"]\n\n[node name="Player" type="AnimationPlayer" parent="."]\n' +
    'libraries = {&"": ExtResource("1_lib")}\n';
  const outside = mkdtempSync(join(realpathSync.native(tmpdir()), 'gdharness-editor-out-'));
  const shared = join(project, 'shared');
  writeFileSync(join(outside, 's.tscn'), scene);
  writeFileSync(join(outside, 'anims.tres'), library);
  writeFileSync(join(project, 'a.tscn'), player);
  symlinkSync(outside, shared, 'junction');
  try {
    const through = 'through the link res://shared/';
    const added = await attempt('scene_node', {
      projectPath: project,
      op: 'add',
      scenePath: 'res://shared/s.tscn',
      nodeName: 'N',
      nodeType: 'Node3D',
    });
    assert.ok(added.text.includes(through), added.text);
    const saved = await attempt('scene_create', {
      projectPath: project,
      op: 'save',
      scenePath: 'res://shared/s.tscn',
      from: 'editor',
    });
    assert.ok(saved.text.includes(through), saved.text);
    assert.equal(readFileSync(join(outside, 's.tscn'), 'utf8'), scene);

    const before = readFileSync(join(project, 'a.tscn'), 'utf8');
    const track = await attempt('scene_animation', {
      projectPath: project,
      op: 'add_track',
      scenePath: 'res://a.tscn',
      playerNodePath: 'Player',
      animationName: 'walk',
      track: {
        type: 'property',
        nodePath: '.',
        property: 'position',
        keyframes: [{ time: 0, value: { x: 1, y: 2, z: 3 } }],
      },
    });
    assert.ok(
      track.text.includes(
        'res://shared/anims.tres leads out of the project through the link res://shared/, and only what is inside the project is written here.',
      ),
      track.text,
    );
    assert.equal(readFileSync(join(outside, 'anims.tres'), 'utf8'), library);
    assert.equal(readFileSync(join(project, 'a.tscn'), 'utf8'), before);
  } finally {
    if (process.platform === 'win32') {
      rmdirSync(shared);
    } else {
      unlinkSync(shared);
    }
    rmSync(outside, { recursive: true, force: true });
  }
}

// An editor saves by writing a new file and swapping it in, which on Windows does not carry a write
// through a link.
async function withFileLinksIn(
  { call, project }: Editor,
  folder: string,
  fixture: { files: Record<string, string>; links: Record<string, string> },
  body: (at: string) => Promise<void>,
): Promise<void> {
  const at = join(project, folder);
  mkdirSync(at);
  for (const [name, written] of Object.entries(fixture.files)) {
    writeFileSync(join(at, name), written);
  }
  for (const [name, target] of Object.entries(fixture.links)) {
    symlinkSync(join(at, target), join(at, name), 'file');
  }
  let passed = false;
  try {
    await body(at);
    passed = true;
  } finally {
    const left = await forgetFolder(call, project, folder);
    if (passed) {
      assert.deepEqual(left, [], `the editor still holds what ${folder} held`);
    }
  }
}

async function forgetFolder(call: Editor['call'], project: string, folder: string): Promise<string[]> {
  const at = join(project, folder);
  await call('editor_rescan', { projectPath: project });
  const names = readdirSync(at);
  const uids = new Set<string>();
  for (const name of names) {
    const uid = /^\[gd_\w+ [^\]]*uid="(uid:\/\/\w+)"/.exec(readFileSync(join(at, name), 'utf8'))?.[1];
    if (uid !== undefined) {
      uids.add(uid);
    }
  }
  const paths = names.map((name) => `res://${folder}/${name}`);
  const deadline = Date.now() + 60_000;
  while (get(await hook(project, { op: 'forget', paths }), 'forgotten') === undefined) {
    assert.ok(Date.now() < deadline, `the editor went on scanning, so ${folder} was never forgotten`);
    await delay(100);
  }
  rmSync(at, { recursive: true, force: true });
  await call('editor_rescan', { projectPath: project });
  const left: string[] = [];
  for (const uid of uids) {
    if (get(await hook(project, { op: 'uid_known', uid }), 'known') === true) {
      left.push(uid);
    }
  }
  if (get(await hook(project, { op: 'listed', path: `res://${folder}/` }), 'listed') === true) {
    left.push(`res://${folder}/`);
  }
  return left;
}

function linkKeptHolding(path: string, target: string, pattern: RegExp, answer: unknown): void {
  assert.ok(lstatSync(path).isSymbolicLink(), `${path} is no link any more: ${JSON.stringify(answer)}`);
  assert.match(readFileSync(target, 'utf8'), pattern, JSON.stringify(answer));
}

async function testAKinSceneThatIsAFileLinkKeepsItsLink(editor: Editor): Promise<void> {
  const files = {
    'desk.tscn':
      '[gd_scene format=3]\n\n[node name="Desk" type="Node3D"]\n\n[node name="Top" type="Node3D" parent="."]\n\n' +
      '[node name="Lamp" type="Node3D" parent="Top"]\n',
    'room.txt':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://kinlink/desk.tscn" id="1_desk"]\n\n' +
      '[node name="Room" type="Node3D"]\n\n[node name="Desk" parent="." instance=ExtResource("1_desk")]\n\n' +
      '[node name="Lamp" parent="Desk/Top"]\nvisible = false\n\n[editable path="Desk"]\n',
  };
  await withFileLinksIn(editor, 'kinlink', { files, links: { 'room.tscn': 'room.txt' } }, async (at) => {
    const renamed = await editor.call('scene_node', {
      projectPath: editor.project,
      op: 'set',
      scenePath: 'res://kinlink/desk.tscn',
      nodePath: 'Top',
      properties: { name: 'Surface' },
    });
    assert.deepEqual(get(renamed, 'followed'), ['res://kinlink/room.tscn'], JSON.stringify(renamed));
    linkKeptHolding(
      join(at, 'room.tscn'),
      join(at, 'room.txt'),
      /name="Lamp" parent="Desk\/Surface"/,
      renamed,
    );
  });
}

async function testAChangeOfTypeThroughAFileLinkKeepsTheLink(editor: Editor): Promise<void> {
  const files = {
    'held.tscn':
      '[gd_scene format=3]\n\n[node name="Kept" type="Node2D"]\n\n' +
      '[node name="Panel" type="Node2D" parent="." unique_id=418027365]\n',
  };
  await withFileLinksIn(editor, 'idlink', { files, links: { 'kept.tscn': 'held.tscn' } }, async (at) => {
    const retyped = await editor.call('scene_node', {
      projectPath: editor.project,
      op: 'change_type',
      scenePath: 'res://idlink/kept.tscn',
      nodePath: 'Panel',
      nodeType: 'Marker2D',
    });
    linkKeptHolding(
      join(at, 'kept.tscn'),
      join(at, 'held.tscn'),
      /^\[node name="Panel" type="Marker2D" parent="\." unique_id=418027365\]$/m,
      retyped,
    );
  });
}

async function testAConnectionPutBackThroughAFileLinkKeepsTheLink(editor: Editor): Promise<void> {
  const files = {
    'quitting.tscn':
      '[gd_scene format=3]\n\n[node name="Menu" type="Control"]\n\n[node name="Quit" type="Button" parent="."]\n\n' +
      '[connection signal="pressed" from="Quit" to="." method="_on_quit" binds= [3]]\n',
  };
  await withFileLinksIn(
    editor,
    'unmadelink',
    { files, links: { 'quits.tscn': 'quitting.tscn' } },
    async (at) => {
      const relabelled = await editor.call('scene_node', {
        projectPath: editor.project,
        op: 'set',
        scenePath: 'res://unmadelink/quits.tscn',
        nodePath: 'Quit',
        properties: { text: 'Quit' },
      });
      assert.match(
        readFileSync(join(at, 'quitting.tscn'), 'utf8'),
        /text = "Quit"/,
        JSON.stringify(relabelled),
      );
      linkKeptHolding(join(at, 'quits.tscn'), join(at, 'quitting.tscn'), /method="_on_quit"/, relabelled);
    },
  );
}

async function testASaveThroughAFileLinkToAnotherNameIsMade(editor: Editor): Promise<void> {
  const files = {
    'room.txt':
      '[gd_scene format=3 uid="uid://droomhw2x"]\n\n[node name="Room" type="Node2D"]\n\n' +
      '[node name="Top" type="Node2D" parent="."]\n',
  };
  await withFileLinksIn(editor, 'savelink', { files, links: { 'room.tscn': 'room.txt' } }, async (at) => {
    const before = readdirSync(at).toSorted();
    const renamed = await editor.call('scene_node', {
      projectPath: editor.project,
      op: 'set',
      scenePath: 'res://savelink/room.tscn',
      nodePath: 'Top',
      properties: { name: 'Surface' },
    });
    linkKeptHolding(join(at, 'room.tscn'), join(at, 'room.txt'), /\[node name="Surface"/, renamed);
    assert.match(
      readFileSync(join(at, 'room.txt'), 'utf8'),
      /^\[gd_scene format=3 uid="uid:\/\/droomhw2x"\]/,
    );
    assert.deepEqual(readdirSync(at).toSorted(), before);
  });
}

async function testACreateMakesWhatWasAsked({ call, refusal, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: 'res://once.tscn' };
  await call('scene_create', { ...scene, rootNodeType: 'Node2D' });
  assert.match(
    await refusal('scene_create', { ...scene, rootNodeType: 'Node' }),
    /res:\/\/once\.tscn already exists/,
  );
  assert.match(fileText(project, 'once.tscn'), /type="Node2D"/, 'and the scene there is the one made first');
  assert.match(
    await refusal('scene_create', {
      projectPath: project,
      scenePath: 'res://twice.tscn',
      rootNodeType: 'Resource',
    }),
    /rootNodeType must be a node class, and Resource is not one/,
  );
  const named = { projectPath: project, scenePath: 'res://arena.tscn' };
  const made = await call('scene_create', {
    ...named,
    rootNodeType: 'Node2D',
    rootNodeName: 'Arena',
    script: 'res://layers/tool_node.gd',
  });
  assert.equal(get(made, 'rootNodeName'), 'Arena', JSON.stringify(made));
  assert.equal(
    get(made, 'script'),
    'res://layers/tool_node.gd',
    `the answer names the script: ${JSON.stringify(made)}`,
  );
  assert.match(
    nodeBody(fileText(project, 'arena.tscn'), 'Arena'),
    /script = ExtResource/,
    'the root is saved under its name, carrying the script',
  );
  const clapped = await call('scene_create', {
    projectPath: project,
    scenePath: 'res://clapped.tscn',
    rootNodeType: 'Clapper',
  });
  assert.deepEqual(
    [get(clapped, 'rootNodeType'), get(clapped, 'scriptClass'), get(clapped, 'rootNodeName')],
    ['Node', 'Clapper', 'Clapper'],
    JSON.stringify(clapped),
  );
  assert.match(
    fileText(project, 'clapped.tscn'),
    /\[node name="Clapper" type="Node"/,
    fileText(project, 'clapped.tscn'),
  );
  assert.match(
    fileText(project, 'clapped.tscn'),
    /path="res:\/\/clapper\.gd"/,
    fileText(project, 'clapped.tscn'),
  );
  const added = await call('scene_node', {
    projectPath: project,
    scenePath: 'res://clapped.tscn',
    op: 'add',
    nodeName: 'Second',
    nodeType: 'Clapper',
  });
  assert.deepEqual(
    [get(added, 'nodeType'), get(added, 'scriptClass')],
    ['Node', 'Clapper'],
    JSON.stringify(added),
  );
  assert.match(nodeBody(fileText(project, 'clapped.tscn'), 'Second'), /script = ExtResource/);
  assert.match(
    await refusal('scene_create', {
      projectPath: project,
      scenePath: 'res://slash.tscn',
      rootNodeName: 'A/B',
    }),
    /A\/B is not a name a node can have/,
  );
  assert.match(
    await refusal('scene_create', {
      projectPath: project,
      scenePath: 'res://wrong.tscn',
      script: 'res://layers/tool_resource.gd',
    }),
    /extends Resource, so it cannot be on a Node root/,
  );
  assert.ok(
    !existsSync(join(project, 'slash.tscn')) && !existsSync(join(project, 'wrong.tscn')),
    'and a refused create leaves no file',
  );
  writeFileSync(
    join(project, 'layers', 'uncompiled.gd'),
    'extends Control\n\n\nfunc _ready() -> void:\n\tNowhereClass.call_me()\n',
  );
  for (const [tool, args] of [
    ['scene_create', { projectPath: project, scenePath: 'res://uncompiled.tscn', rootNodeType: 'Control' }],
    [
      'resource_edit',
      { projectPath: project, resourcePath: 'res://uncompiled.tres', op: 'create', resourceType: 'Resource' },
    ],
  ] as const) {
    const refused = await refusal(tool, { ...args, script: 'res://layers/uncompiled.gd' });
    assert.match(refused, /res:\/\/layers\/uncompiled\.gd does not compile in the editor/, refused);
    assert.match(refused, /script_diagnostics on it gives the parser's errors/, refused);
    assert.doesNotMatch(refused, /extends ,/, `${tool} does not blame an extends the script has: ${refused}`);
  }
  assert.match(
    await refusal('scene_create', { ...named, op: 'save', rootNodeType: 'Node' }),
    /scene_create save does not take rootNodeType/,
  );
  assert.match(
    await refusal('scene_node', { ...scene, op: 'add', nodeType: 'Timer2', nodeName: 'Late' }),
    /nodeType must be a node class or a class_name in the project's class list, and Timer2 is neither\. The nearest (is|are) [^.]*\bTimer\b/,
  );
  assert.match(
    await refusal('scene_node', { ...scene, op: 'duplicate', nodePath: '.', newName: 'Again' }),
    /cannot be copied into its own scene/,
  );

  const resource = {
    projectPath: project,
    resourcePath: 'res://once.tres',
    op: 'create',
    resourceType: 'Resource',
  };
  assert.match(
    await refusal('resource_edit', { ...resource, script: 'res://nothing.gd' }),
    /: No script at res:\/\/nothing\.gd\. /,
  );
  await call('resource_edit', resource);
  assert.match(await refusal('resource_edit', resource), /res:\/\/once\.tres already exists/);

  const tooled = { projectPath: project, resourcePath: 'res://tooled.tres' };
  await call('resource_edit', { ...resource, ...tooled, script: 'res://layers/tool_resource.gd' });
  assert.equal(
    get(await call('resource_edit', { ...tooled, op: 'read' }), 'script'),
    'res://layers/tool_resource.gd',
    'a read names the script the resource carries',
  );
  const kept = fileText(project, 'tooled.tres');
  assert.match(
    await refusal('resource_edit', {
      ...tooled,
      op: 'modify',
      properties: { resource_name: 'renamed', hidden: 3 },
    }),
    /res:\/\/tooled\.tres\.hidden would load from the file as 0: it is not a property the file keeps/,
  );
  assert.equal(fileText(project, 'tooled.tres'), kept, 'and the file is put back as it was');

  await call('editor_rescan', { projectPath: project });
  assert.match(
    await refusal('resource_edit', {
      projectPath: project,
      resourcePath: 'res://tiles/atlas.png',
      op: 'modify',
      properties: { resource_name: 'renamed' },
    }),
    /res:\/\/tiles\/atlas\.png is imported/,
  );

  writeFileSync(
    join(project, 'clamped_stock.gd'),
    'extends Resource\n\n@export var stock: int = 0:\n\tset(value):\n\t\tstock = maxi(value, 0)\n',
  );
  const clamped = await call('resource_edit', {
    projectPath: project,
    op: 'create',
    resourcePath: 'res://clamped.tres',
    resourceType: 'Resource',
    script: 'res://clamped_stock.gd',
    properties: { stock: -5 },
  });
  assert.deepEqual(
    [get(clamped, 'properties'), get(clamped, 'script')],
    [{ stock: -5 }, 'res://clamped_stock.gd'],
    JSON.stringify(clamped),
  );
  assert.match(fileText(project, 'clamped.tres'), /^stock = -5$/m, 'the file holds the value given');
}

async function testEditorRescan({ call, project }: Editor): Promise<void> {
  writeFileSync(join(project, 'late.gd'), 'extends Resource\n');
  await call('editor_rescan', { projectPath: project });

  const scan = get(await call('editor_status', {}), 'editor', 'scan');
  assert.equal(get(scan, 'scanning'), false, `the scan it waited for is over: ${JSON.stringify(scan)}`);
  const finishedMsAgo = get(scan, 'finishedMsAgo');
  assert.ok(
    typeof finishedMsAgo === 'number' && finishedMsAgo >= 0 && finishedMsAgo < 60_000,
    `and the editor says how long ago it finished: ${JSON.stringify(scan)}`,
  );

  const attached = await call('resource_edit', {
    projectPath: project,
    resourcePath: 'res://custom.tres',
    op: 'create',
    resourceType: 'Resource',
    script: 'res://late.gd',
  });
  assert.equal(get(attached, 'resourcePath'), 'res://custom.tres');
  assert.match(fileText(project, 'custom.tres'), /late\.gd/, 'the script should be on the resource');
}

async function testAReimportGoesThroughTheEditor({ call, project }: Editor): Promise<void> {
  writeFileSync(join(project, 'reimport_good.png'), solidPng(40, 160, 40));
  writeFileSync(join(project, 'reimport_broken.png'), 'not an image yet');
  await call('editor_rescan', { projectPath: project });
  const failed = await call('project_import', {
    projectPath: project,
    op: 'status',
    resourcePath: 'reimport_broken.png',
  });
  assert.equal(
    get(failed, 'resources', 0, 'status'),
    'failed',
    `the scan's import should fail: ${text(failed)}`,
  );

  writeFileSync(join(project, 'reimport_broken.png'), solidPng(160, 40, 40));
  const fixed = await call('project_import', { projectPath: project, op: 'reimport' });
  assert.equal(get(fixed, 'via'), 'editor', text(fixed));
  assert.ok(
    asArray(get(fixed, 'reimported')).includes('res://reimport_broken.png'),
    `a failed import whose source was fixed should be reimported: ${text(fixed)}`,
  );

  const sidecar = fileText(project, 'reimport_good.png.import');
  const output = /^path="res:\/\/([^"]+)"/m.exec(sidecar)?.[1];
  assert.ok(output !== undefined, `the image should name its output: ${sidecar}`);
  const past = new Date(Date.now() - 60_000);
  utimesSync(join(project, output), past, past);
  const forced = await call('project_import', {
    projectPath: project,
    op: 'reimport',
    resourcePath: 'reimport_good.png',
    force: true,
  });
  assert.equal(get(forced, 'via'), 'editor', text(forced));
  assert.deepEqual(asArray(get(forced, 'reimported')), ['res://reimport_good.png'], text(forced));
  assert.ok(
    statSync(join(project, output)).mtimeMs > past.getTime() + 1000,
    `the editor should have rewritten ${output}`,
  );
}

async function testAReimportTakesInFilesTheEditorHasNotSeen({ call, project }: Editor): Promise<void> {
  const dir = join(project, 'installed_avatars');
  mkdirSync(dir, { recursive: true });
  const sidecar = (name: string): string =>
    `[remap]\n\nimporter="texture"\ntype="CompressedTexture2D"\npath="res://.godot/imported/${name}-0.ctex"\n\n[deps]\n\nsource_file="res://installed_avatars/${name}"\n\n[params]\n\ncompress/mode=0\n`;
  for (let index = 0; index < 3; index += 1) {
    writeFileSync(join(dir, `avatar${index}.png`), solidPng(30 * index, 90, 160));
    writeFileSync(join(dir, `avatar${index}.png.import`), sidecar(`avatar${index}.png`));
  }
  for (const name of ['broken0.png', 'broken1.png']) {
    writeFileSync(join(dir, name), 'not an image');
    writeFileSync(join(dir, `${name}.import`), sidecar(name));
  }

  const reimported = await call('project_import', { projectPath: project, op: 'reimport' });
  assert.equal(get(reimported, 'via'), 'editor', text(reimported));
  const images = [0, 1, 2].map((index) => `res://installed_avatars/avatar${index}.png`);
  for (const image of images) {
    assert.ok(
      asArray(get(reimported, 'reimported')).includes(image),
      `${image} is imported though the editor had not seen it: ${text(reimported)}`,
    );
  }
  assert.deepEqual(
    asArray(get(reimported, 'importedByTheScan'))
      .map((path) => asString(path))
      .filter((path) => images.includes(path)),
    images,
    `the scan imported them, and they are named for it: ${text(reimported)}`,
  );
  const broken = asArray(get(reimported, 'notReimported')).filter((group) =>
    asArray(get(group, 'paths')).some((path) => asString(path).startsWith('res://installed_avatars/')),
  );
  assert.equal(broken.length, 1, `the two that failed for one reason are one entry: ${text(reimported)}`);
  assert.deepEqual(
    asArray(get(broken[0], 'paths'))
      .map((path) => asString(path))
      .toSorted(),
    ['res://installed_avatars/broken0.png', 'res://installed_avatars/broken1.png'],
    text(reimported),
  );
  assert.equal(get(broken[0], 'status'), 'failed', text(reimported));

  rmSync(dir, { recursive: true, force: true });
  await call('editor_rescan', { projectPath: project });
}

async function testARunImportsThroughTheEditorFirst({ call, project }: Editor): Promise<void> {
  const status = async (): Promise<unknown> =>
    get(
      await call('project_import', {
        projectPath: project,
        op: 'status',
        resourcePath: 'pictures/stave.png',
      }),
      'resources',
      0,
    );
  assert.equal(get(await status(), 'status'), 'up_to_date', 'the editor imported it when it opened');

  writeFileSync(join(project, 'pictures', 'stave.png'), solidPng(160, 40, 40));
  assert.equal(get(await status(), 'reason'), 'the source changed after it was imported');
  const checked = await call('editor_run', { projectPath: project, op: 'check' });
  assert.ok(
    asArray(get(checked, 'importedFirst')).includes('res://pictures/stave.png'),
    `the boot check imported it first: ${text(checked)}`,
  );
  assert.equal(get(await status(), 'status'), 'up_to_date', 'and status reads it current after');
  assert.deepEqual(await staleImports(project), [], 'nothing is left behind for the next run to import');
}

async function testAClassTheEditorCannotSee({ call, project }: Editor): Promise<void> {
  writeFileSync(join(project, 'late_class.gd'), 'class_name LateClass\nextends RefCounted\n');

  const rebuilt = await call('project_import', { projectPath: project, op: 'refresh_classes' });
  const cache = join(project, '.godot', 'global_script_class_cache.cfg');
  assert.ok(readFileSync(cache, 'utf8').includes('LateClass'), 'the cache on disk should list it');
  assert.equal(get(rebuilt, 'classesUnchecked'), undefined, `the editor answered: ${text(rebuilt)}`);
  const named = asArray(get(rebuilt, 'unseenByEditor') ?? []).map((entry) => get(entry, 'className'));
  assert.ok(
    named.length === 0 || named.join(',') === 'LateClass',
    `the only class it could be missing is the one just written: ${text(rebuilt)}`,
  );

  const seeing = await call('editor_rescan', { projectPath: project });
  assert.equal(get(seeing, 'ok'), true, `a scanned project resolves its own classes: ${text(seeing)}`);
  assert.equal(get(seeing, 'unseenByEditor'), undefined, `with nothing to name: ${text(seeing)}`);
}

async function testACreatedClassIsOneTheEditorSees({ call, project }: Editor): Promise<void> {
  const created = await call('script_edit', {
    projectPath: project,
    scriptPath: 'res://created_class.gd',
    op: 'create',
    className: 'CreatedClass',
    extends: 'RefCounted',
  });
  assert.deepEqual(
    [get(created, 'registered'), get(created, 'editorRescanned'), get(created, 'unseenByEditor')],
    [true, true, undefined],
    `the editor scanned for it and sees it: ${text(created)}`,
  );
  const rebuilt = await call('project_import', { projectPath: project, op: 'refresh_classes' });
  assert.equal(get(rebuilt, 'classesUnchecked'), undefined, `the editor answered: ${text(rebuilt)}`);
  assert.equal(get(rebuilt, 'unseenByEditor'), undefined, `asked again, it holds it: ${text(rebuilt)}`);
}

async function testAScanWritesTheCacheFromTheEditor({ call, project }: Editor): Promise<void> {
  writeFileSync(join(project, 'parted.gd'), 'class_name PartedClass\nextends RefCounted\n');
  await call('project_import', { projectPath: project, op: 'refresh_classes' });
  const cache = join(project, '.godot', 'global_script_class_cache.cfg');
  assert.ok(readFileSync(cache, 'utf8').includes('PartedClass'), 'the rebuild should have listed it');

  writeFileSync(cache, 'list=[]\n');
  const scanned = await call('editor_rescan', { projectPath: project });
  assert.equal(get(scanned, 'ok'), true, `the scan should settle: ${text(scanned)}`);
  assert.ok(
    readFileSync(cache, 'utf8').includes('PartedClass'),
    "the scan should write the editor's list back over the emptied file",
  );
  assert.equal(
    get(scanned, 'unseenByEditor'),
    undefined,
    `and it holds every class it wrote: ${text(scanned)}`,
  );
}

async function testARescanKeepsWhatTheRebuildWrote({ call, project }: Editor): Promise<void> {
  const cache = join(project, '.godot', 'global_script_class_cache.cfg');
  const crowd = join(project, 'crowd');
  mkdirSync(crowd, { recursive: true });
  for (let index = 0; index < 400; index += 1) {
    writeFileSync(join(crowd, `filler_${index}.gd`), `class_name Filler${index}\nextends RefCounted\n`);
  }
  writeFileSync(join(project, 'offered.gd'), 'class_name OfferedClass\nextends RefCounted\n');

  const rebuilt = await call('project_import', { projectPath: project, op: 'refresh_classes' });
  assert.ok(
    readFileSync(cache, 'utf8').includes('OfferedClass'),
    `the rebuild should have written it: ${text(rebuilt)}`,
  );

  const blind = asArray(get(rebuilt, 'unseenByEditor') ?? []).map((one) => asString(get(one, 'className')));
  assert.ok(
    blind.includes('OfferedClass'),
    `the editor should be blind to the new class, or this proves nothing: ${blind.length} unseen`,
  );

  const scanned = await call('editor_rescan', { projectPath: project });
  const after = readFileSync(cache, 'utf8');
  const missing = ['OfferedClass', 'Filler0', 'Filler399'].filter((name) => !after.includes(name));
  assert.deepEqual(missing, [], `the rescan must not leave the file short: ${text(scanned)}`);

  const lost = asArray(get(scanned, 'cacheLost') ?? []).map((one) => asString(one));
  if (lost.length > 0) {
    const restored = new Set(asArray(get(scanned, 'cacheRestored') ?? []).map((one) => asString(one)));
    assert.deepEqual(
      lost.filter((name) => !restored.has(name)),
      [],
      `everything it lost should be named as put back: ${text(scanned)}`,
    );
    assert.match(
      asString(get(scanned, 'note')),
      /editor_launch restart/,
      `and the editor still holding the short list should be said: ${text(scanned)}`,
    );
  }
}

async function testARescanDropsAClassWhoseScriptIsGone({ call, project }: Editor): Promise<void> {
  const cache = join(project, '.godot', 'global_script_class_cache.cfg');
  const ui = join(project, 'ui');
  mkdirSync(ui, { recursive: true });
  writeFileSync(join(ui, 'pace.gd'), 'class_name Pace\nextends RefCounted\n');
  writeFileSync(
    join(ui, 'settings.gd'),
    'class_name Settings\nextends RefCounted\n\nenum Pace { SLOW, FAST }\n',
  );
  const picked = await call('editor_rescan', { projectPath: project });
  assert.ok(
    readFileSync(cache, 'utf8').includes('"Pace"'),
    `the editor should hold Pace first: ${text(picked)}`,
  );
  // Reloading the editor addon's tool executor script while it served a call took a Linux editor down,
  // so the addons' own scripts are never reloaded by a rescan.
  assert.deepEqual(
    asArray(get(picked, 'dependentsReloaded') ?? [])
      .map((one) => asString(one))
      .filter((path) => path.startsWith('res://addons/gdharness_')),
    [],
    `a rescan reloads none of the addons' own scripts: ${text(picked)}`,
  );

  writeFileSync(join(ui, 'tempo.gd'), 'class_name Tempo\nextends RefCounted\n');
  rmSync(join(ui, 'pace.gd'));
  if (existsSync(join(ui, 'pace.gd.uid'))) {
    renameSync(join(ui, 'pace.gd.uid'), join(ui, 'tempo.gd.uid'));
  }

  const scanned = await call('editor_rescan', { projectPath: project });
  const after = readFileSync(cache, 'utf8');
  assert.ok(after.includes('"Tempo"'), `the new class is in the cache: ${text(scanned)}`);
  assert.ok(
    !after.includes('res://ui/pace.gd'),
    `and the old path is not, whatever the editor still holds: ${text(scanned)}\n${after}`,
  );
  for (const [, path] of after.matchAll(/"path":\s*"res:\/\/([^"]+)"/g)) {
    assert.ok(existsSync(join(project, path ?? '')), `every cached path exists: res://${path}`);
  }
  assert.deepEqual(
    asArray(get(scanned, 'cacheDropped') ?? []).map((one) => asString(one)),
    ['Pace'],
    `the answer names what it dropped: ${text(scanned)}`,
  );
  assert.match(
    asString(get(scanned, 'note')),
    /editor_launch restart/,
    `and says the editor still holds it: ${text(scanned)}`,
  );
  assert.equal(get(scanned, 'ok'), true, `the cache is right when the call comes back: ${text(scanned)}`);

  const checked = await call('editor_run', { projectPath: project, op: 'check' });
  assert.equal(
    get(checked, 'exitCode'),
    0,
    `an engine reading the cache after the scan runs: ${text(checked)}`,
  );
  assert.ok(asNumber(get(checked, 'frames')) >= 1, `and draws frames: ${text(checked)}`);
  const parseFailures = asArray(get(checked, 'entries')).filter((entry) =>
    asString(get(entry, 'text')).includes('Could not parse global class'),
  );
  assert.deepEqual(parseFailures, [], `with no ghost class to fail parsing on: ${text(checked)}`);
}

async function testTheClassCheckKnowsWhichProjectItIsAbout({ call, project }: Editor): Promise<void> {
  const elsewhere = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-other-'));
  try {
    writeFileSync(join(elsewhere, 'project.godot'), 'config_version=5\n');
    writeFileSync(join(elsewhere, 'stranger.gd'), 'class_name Stranger\nextends RefCounted\n');

    const rebuilt = await call('project_import', { projectPath: elsewhere, op: 'refresh_classes' });
    assert.equal(get(rebuilt, 'unseenByEditor'), undefined, `Stranger is not unseen: ${text(rebuilt)}`);
    assert.match(
      String(get(rebuilt, 'classesUnchecked')),
      /open on .*not this one/,
      `the answer should say it did not check, and why: ${text(rebuilt)}`,
    );
    assert.notEqual(project, elsewhere, 'the two projects have to be two projects');
  } finally {
    sweep(elsewhere);
  }
}

async function testAPresetAddedBesideTheEditorIsNoted({ call, project }: Editor): Promise<void> {
  const presets = join(project, 'export_presets.cfg');
  assert.equal(existsSync(presets), false, 'the fixture project starts with no presets');
  try {
    const added = await call('project_export', {
      projectPath: project,
      op: 'add_preset',
      preset: 'Beside',
      platform: 'Linux',
      outputPath: 'build/beside.x86_64',
    });
    assert.deepEqual(
      [get(added, 'preset'), get(added, 'runnable'), get(added, 'export_path')],
      ['Beside', true, 'build/beside.x86_64'],
      JSON.stringify(added),
    );
    assert.match(
      asString(get(added, 'editorNote')),
      /^The editor open on this project read export_presets\.cfg when it started and does not list this preset/,
      JSON.stringify(added),
    );
    assert.match(readFileSync(presets, 'utf8'), /name="Beside"/);
  } finally {
    rmSync(presets, { force: true });
  }
}

async function testASettingReadFromTheEditor({ call, refusal, project }: Editor): Promise<void> {
  const named = 'application/config/description';
  const written = 'what only the file says';
  const read = async (from?: 'editor'): Promise<string> =>
    asString(
      get(
        await call('project_settings', {
          projectPath: project,
          op: 'get',
          setting: named,
          ...(from === undefined ? {} : { from }),
        }),
        'value',
      ),
    );

  const before = await call('project_settings', {
    projectPath: project,
    op: 'get',
    setting: named,
    from: 'editor',
  });
  assert.equal(get(before, 'exists'), true, `the editor should hold the setting: ${text(before)}`);
  assert.equal(asString(get(before, 'value')), '', `and it opened with nothing in it: ${text(before)}`);

  const file = join(project, 'project.godot');
  const original = readFileSync(file, 'utf8');
  assert.match(
    original,
    /^\[application\]$/m,
    'the fixture project has an application section to write into',
  );
  writeFileSync(
    file,
    original.replace(/^\[application\]$/m, `[application]\n\nconfig/description="${written}"`),
  );
  assert.equal(await read(), written, 'disk reads the file');
  assert.equal(await read('editor'), '', 'the editor answers with what it is holding');

  const through = 'written through the tool';
  const set = await call('project_settings', {
    projectPath: project,
    op: 'set',
    setting: named,
    value: through,
  });
  assert.ok(
    asArray(get(set, 'editorAdopted')).includes(named),
    `the editor should take the write: ${text(set)}`,
  );
  assert.equal(await read(), through, 'the write reaches the file');
  assert.equal(await read('editor'), through, 'and the editor holds it too');

  const putBack = readFileSync(file, 'utf8').replace(
    /^config\/description=.*$/m,
    `config/description="${written}"`,
  );
  writeFileSync(file, putBack);
  assert.equal(await read('editor'), through, 'the editor still holds the later value');
  const again = await call('project_settings', {
    projectPath: project,
    op: 'set',
    setting: named,
    value: written,
  });
  assert.equal(readFileSync(file, 'utf8'), putBack, `the file already held it: ${text(again)}`);
  assert.ok(
    asArray(get(again, 'editorAdopted') ?? []).includes(named),
    `the editor is told though the file did not change: ${text(again)}`,
  );
  assert.equal(await read('editor'), written, 'and holds the value the file holds');

  const action = await call('project_settings', {
    projectPath: project,
    op: 'add_input_action',
    actionName: 'gdharness_adopted',
    events: [{ type: 'key', keycode: 'J' }],
  });
  assert.ok(asArray(get(action, 'editorAdopted')).includes('input/gdharness_adopted'), text(action));
  const held = await call('project_settings', {
    projectPath: project,
    op: 'get',
    setting: 'input/gdharness_adopted',
    from: 'editor',
  });
  assert.equal(get(held, 'exists'), true, `the editor should hold the new action: ${text(held)}`);
  const width = await call('project_settings', {
    projectPath: project,
    op: 'get',
    setting: 'display/window/size/viewport_width',
    from: 'editor',
  });
  assert.equal(
    typeof get(width, 'at_default'),
    'boolean',
    `the editor should say at_default: ${text(width)}`,
  );
  const laid = join(project, 'override.cfg');
  writeFileSync(laid, '[display]\n\nwindow/size/viewport_width=1234\n');
  try {
    const overridden = await call('project_settings', {
      projectPath: project,
      op: 'get',
      setting: 'display/window/size/viewport_width',
      from: 'editor',
    });
    assert.deepEqual(
      [get(overridden, 'value'), get(overridden, 'overridden_in')],
      [get(width, 'value'), { file: 'res://override.cfg', value: 1234 }],
      `the editor's value, and what a run reads from the file: ${text(overridden)}`,
    );
  } finally {
    rmSync(laid, { force: true });
  }
  const mobile = await call('project_settings', {
    projectPath: project,
    op: 'get',
    setting: 'display/window/size/viewport_width.mobile',
    from: 'editor',
  });
  assert.deepEqual(
    [get(mobile, 'exists'), get(mobile, 'override_of'), get(mobile, 'holds')],
    [false, 'display/window/size/viewport_width', get(width, 'value')],
    `an override the project does not set reads as its base: ${text(mobile)}`,
  );

  writeFileSync(join(project, 'adopted_autoload.gd'), 'extends Node\n');
  const autoload = 'autoload/AdoptedAutoload';
  await call('project_settings', {
    projectPath: project,
    op: 'add_autoload',
    name: 'AdoptedAutoload',
    path: 'res://adopted_autoload.gd',
  });
  const registered = await call('project_settings', {
    projectPath: project,
    op: 'get',
    setting: autoload,
    from: 'editor',
  });
  assert.equal(get(registered, 'exists'), true, `the editor should hold the autoload: ${text(registered)}`);
  await call('project_settings', { projectPath: project, op: 'remove_autoload', name: 'AdoptedAutoload' });
  const gone = await call('project_settings', {
    projectPath: project,
    op: 'get',
    setting: autoload,
    from: 'editor',
  });
  assert.equal(get(gone, 'exists'), false, `the editor should let the removed autoload go: ${text(gone)}`);

  const family = await call('project_settings', {
    projectPath: project,
    op: 'get',
    prefix: 'debug/gdscript/warnings/',
    from: 'editor',
  });
  const settings = asArray(get(family, 'settings') ?? []);
  assert.ok(settings.length > 40, `the editor should list the whole family: ${settings.length}`);
  const kinds = new Set(settings.map((one) => asString(get(one, 'type'))));
  assert.ok(kinds.has('int'), `the levels are ints: ${[...kinds].join(', ')}`);
  assert.ok(kinds.has('bool'), `and enable is not: ${[...kinds].join(', ')}`);

  const refused = await refusal('project_settings', {
    projectPath: project,
    op: 'set',
    setting: named,
    value: 'x',
    from: 'editor',
  });
  assert.match(refused, /does not take from/, `a write has no editor reading to choose: ${refused}`);
}

async function testAClassWrittenUnderTheEditorNeedsARescan({ call, project }: Editor): Promise<void> {
  writeFileSync(
    join(project, 'chime.gd'),
    ['class_name Chime', 'extends Node', '', '', 'func strike() -> void:', '\tpass', ''].join('\n'),
  );
  writeFileSync(
    join(project, 'striker.gd'),
    [
      'extends Node',
      '',
      'var chime: Chime = Chime.new()',
      '',
      '',
      'func go() -> void:',
      '\tchime.strike()',
      '',
    ].join('\n'),
  );

  const rebuilt = await call('project_import', { projectPath: project, op: 'refresh_classes' });
  assert.deepEqual(get(rebuilt, 'added'), ['Chime'], `the cache should gain it: ${JSON.stringify(rebuilt)}`);

  const readStriker = async (): Promise<unknown> => {
    await delay(2500);
    return await call('script_diagnostics', { projectPath: project, scriptPath: 'res://striker.gd' });
  };
  const namesChime = (answered: unknown): boolean =>
    asArray(get(answered, 'diagnostics'))
      .map((entry) => asString(get(entry, 'message'), 'message'))
      .some((message) => message.includes('Chime'));

  const before = await readStriker();
  assert.ok(
    namesChime(before),
    `the editor should not resolve a class written under it: ${JSON.stringify(before)}`,
  );
  assert.deepEqual(
    get(before, 'typesTheEditorHasNotLoaded'),
    [{ type: 'Chime', declaredIn: 'res://chime.gd', inTheClassCache: true }],
    `and the answer should name it, with the cache answer that picks the remedy: ${JSON.stringify(before)}`,
  );
  assert.match(
    asString(get(before, 'staleAnalysis'), 'staleAnalysis'),
    /editor_rescan/,
    'and should send the caller to the cheap remedy rather than to a restart',
  );

  for (const attemptNumber of [1, 2]) {
    assert.ok(
      namesChime(await readStriker()),
      `waiting alone should not clear it (attempt ${attemptNumber}), or the rescan below is being credited with time passing`,
    );
  }

  await call('editor_rescan', { projectPath: project });
  const after = await readStriker();
  assert.equal(
    namesChime(after),
    false,
    `editor_rescan should make the editor resolve it, with no restart: ${JSON.stringify(after)}`,
  );
  assert.equal(get(after, 'typesTheEditorHasNotLoaded'), undefined, 'and the answer should stop naming it');
  assert.equal(get(after, 'clean'), true, JSON.stringify(after));
}

async function testAMethodScriptEditAddsIsSeenByTheEditor({ call, project }: Editor): Promise<void> {
  const script = 'res://chime.gd';
  writeFileSync(
    join(project, 'chime.gd'),
    ['extends Node', '', '', 'func ring() -> void:', '\tpass', ''].join('\n'),
  );
  writeFileSync(
    join(project, 'chime.tscn'),
    [
      '[gd_scene load_steps=2 format=3]',
      '',
      `[ext_resource type="Script" path="${script}" id="1_chime"]`,
      '',
      '[node name="Chime" type="Node"]',
      'script = ExtResource("1_chime")',
      '',
      '[node name="Striker" type="Node" parent="."]',
      '',
    ].join('\n'),
  );
  try {
    await call('editor_rescan', { projectPath: project });
    const scene = { projectPath: project, scenePath: 'res://chime.tscn' };
    const connection = {
      sourceNodePath: 'Striker',
      signalName: 'renamed',
      targetNodePath: '.',
      methodName: '_on_struck',
    };
    const missing = await call('scene_signal', { ...scene, op: 'connect', ...connection });
    assert.equal(get(missing, 'methodFound'), false, `nothing declares it yet: ${text(missing)}`);
    const opened = await hook(project, { op: 'tab_open', path: script });
    assert.equal(get(opened, 'tabOpen'), true, `the script is open in a tab: ${JSON.stringify(opened)}`);

    const modify = (name: string): Promise<unknown> =>
      call('script_edit', {
        projectPath: project,
        scriptPath: script,
        op: 'modify',
        modifications: [{ type: 'add_function', name, body: 'pass' }],
      });
    const added = await modify('_on_struck');
    assert.equal(get(added, 'editorReloaded'), true, text(added));
    assert.equal(get(added, 'editorNote'), undefined, text(added));
    const found = await call('scene_signal', { ...scene, op: 'connect', ...connection });
    assert.equal(get(found, 'methodFound'), true, `the editor holds the script as written: ${text(found)}`);
    const shown = await hook(project, { op: 'tab_text', path: script });
    assert.match(
      String(get(shown, 'text')),
      /func _on_struck\(/,
      `and the tab shows it: ${JSON.stringify(shown)}`,
    );
    assert.equal(get(shown, 'unsaved'), false, JSON.stringify(shown));

    const typed = await hook(project, { op: 'tab_type', path: script });
    assert.equal(get(typed, 'unsaved'), true, `the tab holds unsaved edits: ${JSON.stringify(typed)}`);
    const over = await modify('_on_rung');
    assert.equal(get(over, 'unsavedInEditor'), true, text(over));
    assert.match(
      String(get(over, 'editorNote')),
      new RegExp(
        `^${script.replaceAll('.', '\\.')} is open in the editor's script tab with unsaved edits, and saving that tab there writes its text over what was written here`,
      ),
      text(over),
    );
    assert.equal(get(await hook(project, { op: 'tab_close', path: script }), 'closed'), true);
    assert.match(
      fileText(project, 'chime.gd'),
      /func _on_rung\(/,
      'closing the tab unsaved leaves the file as written',
    );
  } finally {
    rmSync(join(project, 'chime.gd'), { force: true });
    rmSync(join(project, 'chime.tscn'), { force: true });
    await call('editor_rescan', { projectPath: project });
  }
}

async function testAMethodAddedToAnAnalysedTypeIsPickedUp({ call, project }: Editor): Promise<void> {
  const read = async (): Promise<unknown> => {
    await delay(2500);
    return await call('script_diagnostics', { projectPath: project, scriptPath: 'res://ringer.gd' });
  };

  const analysed = await read();
  assert.equal(
    get(analysed, 'clean'),
    true,
    `the dependent starts clean and analysed: ${JSON.stringify(analysed)}`,
  );

  const declaring = await call('script_diagnostics', {
    projectPath: project,
    scriptPath: 'res://bell.gd',
  });
  assert.equal(get(declaring, 'clean'), true, JSON.stringify(declaring));

  writeFileSync(
    join(project, 'bell.gd'),
    [
      'class_name Bell',
      'extends Node',
      '',
      'var clapper: Clapper = Clapper.new()',
      'var tolls: int = 0',
      '',
      '',
      'func toll() -> int:',
      '\ttolls += clapper.weight()',
      '\treturn tolls',
      '',
      '',
      'func silence() -> void:',
      '\ttolls = 0',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'ringer.gd'),
    [
      'class_name Ringer',
      'extends Node',
      '',
      'var bell: Bell = Bell.new()',
      '',
      '',
      'func ring_once() -> int:',
      '\treturn bell.toll()',
      '',
      '',
      'func hush() -> void:',
      '\tbell.silence()',
      '',
    ].join('\n'),
  );

  const analyserFirst = await read();
  const reloaded = await call('editor_rescan', {
    projectPath: project,
    reloadScript: 'res://bell.gd',
    listMembers: true,
  });
  assert.equal(get(reloaded, 'reloadProblem'), undefined, JSON.stringify(reloaded));
  assert.deepEqual(
    get(reloaded, 'methodsAdded'),
    ['silence'],
    `what the reload added: ${JSON.stringify(reloaded)}`,
  );
  const names = (field: string): string[] =>
    asArray(get(reloaded, field)).map((entry) => asString(entry, 'method'));

  assert.equal(
    get(analyserFirst, 'clean'),
    true,
    `the analyser should resolve the new method before any remedy: ${JSON.stringify(analyserFirst)}`,
  );
  assert.ok(
    !names('heldBeforeReload').includes('silence'),
    `while the built copy has not got it: ${names('heldBeforeReload').join(', ')}`,
  );
  assert.ok(
    names('heldBeforeReload').includes('toll'),
    'and should be a real copy of that script rather than an empty answer',
  );

  assert.ok(
    names('reloadedMethods').includes('silence'),
    `the recompiled copy should have the method added since it was built: ${names('reloadedMethods').join(', ')}`,
  );
  assert.ok(names('reloadedMethods').includes('toll'), 'and should still have the one it was built with');

  const grown = await read();
  assert.equal(
    get(grown, 'clean'),
    true,
    `a call to the new method resolves with nothing asked of the editor: ${JSON.stringify(grown)}`,
  );
  assert.equal(
    get(grown, 'contradictedByTheFile'),
    undefined,
    'and there is nothing for the contradiction check to name, because the editor kept up',
  );
}

async function testAnEnumMemberAddedToAHeldTypeIsPickedUp({ call, project }: Editor): Promise<void> {
  const read = async (): Promise<unknown> => {
    await delay(2500);
    return await call('script_diagnostics', { projectPath: project, scriptPath: 'res://tower.gd' });
  };

  const analysed = await read();
  assert.equal(get(analysed, 'clean'), true, `the dependent starts clean: ${JSON.stringify(analysed)}`);
  const held = await call('editor_rescan', {
    projectPath: project,
    reloadScript: 'res://peal.gd',
    listMembers: true,
  });
  assert.ok(
    asArray(get(held, 'heldBeforeReload')).includes('chime'),
    `the editor should hold a built copy of Peal: ${JSON.stringify(held)}`,
  );
  assert.deepEqual(
    get(held, 'reloadedConstants'),
    ['Kind', 'Kind.LONG', 'Kind.SHORT', 'ROUNDS'],
    `and the reload names its constants, the enum's values under the enum: ${JSON.stringify(held)}`,
  );
  writeFileSync(join(project, 'knocker.gd'), 'extends Peal\n\nconst TONE: int = 3\n');
  const inherits = await call('editor_rescan', {
    projectPath: project,
    reloadScript: 'res://knocker.gd',
    listMembers: true,
  });
  assert.deepEqual(
    [get(inherits, 'reloadedConstants'), asArray(get(inherits, 'reloadedMethods')).includes('count')],
    [['Kind', 'Kind.LONG', 'Kind.SHORT', 'ROUNDS', 'TONE'], true],
    `a script's constants include those it inherits, as its methods do: ${JSON.stringify(inherits)}`,
  );
  const opened = await call('script_diagnostics', { projectPath: project, scriptPath: 'res://peal.gd' });
  assert.equal(get(opened, 'clean'), true, JSON.stringify(opened));

  writeFileSync(
    join(project, 'peal.gd'),
    PEAL_GD.join('\n')
      .replace('LONG }', 'LONG, DOUBLE }')
      .replace('const ROUNDS: int = 2', 'const ROUNDS: int = 2\nconst CHANGES: int = 5'),
  );
  writeFileSync(
    join(project, 'tower.gd'),
    TOWER_GD.join('\n').replace('Kind.LONG', 'Kind.DOUBLE').replace('Peal.ROUNDS', 'Peal.CHANGES'),
  );
  const grown = await read();
  assert.equal(
    get(grown, 'clean'),
    true,
    `the new member and constant resolve with nothing asked of the editor: ${JSON.stringify(grown)}`,
  );
  const regrown = await call('editor_rescan', { projectPath: project, reloadScript: 'res://peal.gd' });
  assert.deepEqual(
    [get(regrown, 'constantsAdded'), get(regrown, 'constantsRemoved'), get(regrown, 'reloadedConstants')],
    [['CHANGES', 'Kind.DOUBLE'], [], undefined],
    `the reload should recompile it with the new member and constant, and say only those: ${JSON.stringify(regrown)}`,
  );

  writeFileSync(
    join(project, 'tower.gd'),
    TOWER_GD.join('\n')
      .replace('Kind.LONG', 'Kind.NEVER')
      .replace('Peal.ROUNDS', 'Peal.NOWHERE')
      .replace('Peal.count()', 'Peal.nope()'),
  );
  const missing = await read();
  assert.deepEqual(
    asArray(get(missing, 'diagnostics')).map((entry) => get(entry, 'message')),
    [
      'Cannot find member "NEVER" in base "Peal.Kind".',
      'Cannot find member "NOWHERE" in base "Peal".',
      'Static function "nope()" not found in base "Peal".',
      'The method "nope()" is not present on the inferred type "Peal" (but may be present on a subtype). (Warning treated as error.)',
    ],
    `the engine words a missing enum member, constant and static function as the check reads them: ${JSON.stringify(missing)}`,
  );
  assert.equal(
    get(missing, 'contradictedByTheFile'),
    undefined,
    'and a member the file does not declare is not claimed as stale',
  );

  writeFileSync(join(project, 'tower.gd'), TOWER_GD.join('\n'));
  const towerHeld = await call('editor_rescan', {
    projectPath: project,
    reloadScript: 'res://tower.gd',
    listMembers: true,
  });
  assert.deepEqual(
    get(towerHeld, 'reloadedMethods'),
    ['counted', 'kind', 'rounds'],
    JSON.stringify(towerHeld),
  );
  writeFileSync(join(project, 'tower.gd'), `${TOWER_GD.join('\n')}\n\nfunc broken( -> int:\n\treturn 1\n`);
  const refused = await call('editor_rescan', {
    projectPath: project,
    reloadScript: 'res://tower.gd',
    listMembers: true,
  });
  assert.match(
    String(get(refused, 'reloadProblem')),
    /^res:\/\/tower\.gd did not compile: Godot answered error 43, Parse error\. The copy the editor holds was compiled again from the text it was built from, which puts it back as it was/,
    `a refused reload says why in Godot's words and that the copy is intact: ${JSON.stringify(refused)}`,
  );
  assert.deepEqual(
    get(refused, 'heldBeforeReload'),
    ['counted', 'kind', 'rounds'],
    'with the reading of the copy it kept',
  );
  assert.match(
    String(get(refused, 'reloadProblem')),
    /The editor holds none of what it is compiled against, [^.]*Peal \(res:\/\/peal\.gd\)[^.]*, so no stale copy is what it fails on\./,
    'and the class it names, which was checked and is not behind',
  );
  assert.equal(get(refused, 'reloadedMethods'), undefined, 'and nothing claimed as reloaded');

  writeFileSync(join(project, 'tower.gd'), TOWER_GD.join('\n'));
  const mended = await call('editor_rescan', {
    projectPath: project,
    reloadScript: 'res://tower.gd',
    listMembers: true,
  });
  assert.deepEqual(
    [get(mended, 'heldBeforeReload'), get(mended, 'reloadedMethods'), get(mended, 'reloadProblem')],
    [['counted', 'kind', 'rounds'], ['counted', 'kind', 'rounds'], undefined],
    `and once the file compiles the same copy reloads whole: ${JSON.stringify(mended)}`,
  );
}

async function testAClassReloadedOnceItsBaseExistsReachesItsUsers({
  call,
  project,
  lspPort,
}: Editor): Promise<void> {
  const read = async (): Promise<unknown> => {
    await delay(2500);
    return await call('script_diagnostics', { projectPath: project, scriptPath: 'res://bench/gallery.gd' });
  };
  const messages = (answer: unknown): string[] =>
    asArray(get(answer, 'diagnostics') ?? []).map((entry) => String(get(entry, 'message')));
  const failedParse = 'Could not parse global class "Statue" from "res://bench/statue.gd".';

  mkdirSync(join(project, 'bench'), { recursive: true });
  writeFileSync(
    join(project, 'bench', 'statue.gd'),
    ['class_name Statue', 'extends Plinth', '', '', 'func height() -> int:', '\treturn 3', ''].join('\n'),
  );
  writeFileSync(
    join(project, 'bench', 'gallery.gd'),
    [
      'class_name Gallery',
      'extends Node',
      '',
      '',
      'func tallest(statue: Statue) -> int:',
      '\treturn statue.height()',
      '',
    ].join('\n'),
  );
  const hall = ['class_name Hall', 'extends Node', '', 'var centre: Statue = null', ''].join('\n');
  writeFileSync(join(project, 'bench', 'hall.gd'), hall);
  await call('project_import', { projectPath: project, op: 'refresh_classes' });
  await call('editor_rescan', { projectPath: project });
  const holder = await holdOpen(lspPort, project, join(project, 'bench', 'hall.gd'), hall);
  try {
    await caseBody();
  } finally {
    holder.destroy();
  }

  async function caseBody(): Promise<void> {
    const missing = await read();
    assert.ok(
      messages(missing).includes(failedParse),
      `with the base missing, the class does not parse: ${JSON.stringify(missing)}`,
    );

    writeFileSync(
      join(project, 'bench', 'plinth.gd'),
      ['class_name Plinth', 'extends Node', '', '', 'func base_height() -> int:', '\treturn 1', ''].join(
        '\n',
      ),
    );
    await call('project_import', { projectPath: project, op: 'refresh_classes' });
    const rescanned = await call('editor_rescan', { projectPath: project });
    assert.ok(
      asArray(get(rescanned, 'dependentsReloaded') ?? []).includes('res://bench/statue.gd'),
      `the rescan bringing the base in reloads the class that names it: ${JSON.stringify(rescanned)}`,
    );
    const registered = await read();
    assert.deepEqual(
      messages(registered),
      [],
      `and the script naming the class resolves it, with the failed parse held open: ${JSON.stringify(registered)}`,
    );

    const reloaded = await call('editor_rescan', {
      projectPath: project,
      reloadScript: 'res://bench/statue.gd',
      listMembers: true,
    });
    assert.equal(get(reloaded, 'reloadProblem'), undefined, JSON.stringify(reloaded));
    assert.ok(asArray(get(reloaded, 'reloadedMethods')).includes('height'), JSON.stringify(reloaded));
    const resolved = await read();
    assert.deepEqual(
      messages(resolved),
      [],
      `once the class is reloaded, the script naming it resolves it: ${JSON.stringify(resolved)}`,
    );
  }
  rmSync(join(project, 'bench'), { recursive: true, force: true });
  await call('project_import', { projectPath: project, op: 'refresh_classes' });
  await call('editor_rescan', { projectPath: project });
}

async function holdOpen(port: number, project: string, file: string, source: string): Promise<Socket> {
  const socket = connect(port, '127.0.0.1');
  let heard = '';
  const published = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(`the language server published nothing for ${file} within 30 s: ${heard.slice(-500)}`),
      );
    }, 30_000);
    socket.on('data', (chunk: Buffer) => {
      heard += chunk.toString('utf8');
      if (heard.includes('textDocument/publishDiagnostics')) {
        clearTimeout(timer);
        resolve();
      }
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  const send = (message: Record<string, unknown>): void => {
    const body = JSON.stringify({ jsonrpc: '2.0', ...message });
    socket.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`);
  };
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  send({
    id: 1,
    method: 'initialize',
    params: { processId: null, rootUri: pathToFileURL(project).href, capabilities: {} },
  });
  send({ method: 'initialized', params: {} });
  send({
    method: 'textDocument/didOpen',
    params: {
      textDocument: { uri: pathToFileURL(file).href, languageId: 'gdscript', version: 1, text: source },
    },
  });
  await published;
  return socket;
}

async function testAChangedUidIsReadByTheRescan({ call, project }: Editor): Promise<void> {
  const uidOf = (name: string): string => readFileSync(join(project, `${name}.uid`), 'utf8').trim();
  const duplicateWarnings = async (): Promise<string[]> =>
    asArray(
      get(await call('project_import', { projectPath: project, op: 'refresh_uids' }), 'engine_messages') ??
        [],
    )
      .map((entry) => String(get(entry, 'text')))
      .filter((line) => line.includes('UID duplicate detected'));

  writeFileSync(join(project, 'twin_a.gd'), 'extends Node\n\n\nfunc twin() -> int:\n\treturn 1\n');
  await call('editor_rescan', { projectPath: project });
  assert.match(uidOf('twin_a.gd'), /^uid:\/\/\w+$/, 'the editor writes a UID for a new script');
  writeFileSync(join(project, 'twin_b.gd'), readFileSync(join(project, 'twin_a.gd'), 'utf8'));
  writeFileSync(join(project, 'twin_b.gd.uid'), `${uidOf('twin_a.gd')}\n`);
  const nested = join(project, 'nested_project');
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, 'project.godot'), 'config_version=5\n');
  writeFileSync(join(nested, 'twin_c.gd'), readFileSync(join(project, 'twin_a.gd'), 'utf8'));
  writeFileSync(join(nested, 'twin_c.gd.uid'), `${uidOf('twin_a.gd')}\n`);
  writeFileSync(join(nested, 'own.gd'), 'extends Node\n');
  writeFileSync(join(nested, 'own.gd.uid'), 'uid://nestedown1234\n');
  const copied = await call('editor_rescan', { projectPath: project });
  assert.ok(
    !JSON.stringify(get(copied, 'uidsReread') ?? []).includes('nested_project'),
    `a nested project's files are not read again: ${JSON.stringify(copied)}`,
  );
  assert.deepEqual(
    get(copied, 'uidsDuplicatedOnDisk'),
    [['res://twin_a.gd', 'res://twin_b.gd']],
    `two files naming one UID on disk are named: ${JSON.stringify(copied)}`,
  );
  assert.match(
    String(get(copied, 'note')),
    /twin_a\.gd and res:\/\/twin_b\.gd name one UID/,
    JSON.stringify(copied),
  );

  writeFileSync(join(project, 'twin_b.gd.uid'), 'uid://twinuid12345\n');
  writeFileSync(join(nested, 'twin_c.gd.uid'), 'uid://nestedtwin5678\n');
  const reread = await call('editor_rescan', { projectPath: project });
  assert.deepEqual(
    get(reread, 'uidsReread'),
    ['res://twin_a.gd', 'res://twin_b.gd'],
    `the rescan reads the pair again and not the nested project's file: ${JSON.stringify(reread)}`,
  );
  assert.deepEqual(
    await duplicateWarnings(),
    [],
    'and an engine reading the editor cache afterwards finds no duplicate',
  );
  const settled = await call('editor_rescan', { projectPath: project });
  assert.equal(
    get(settled, 'uidsReread'),
    undefined,
    `nothing is read again once it agrees: ${JSON.stringify(settled)}`,
  );

  writeFileSync(join(project, 'twin_b.gd.uid'), `${uidOf('twin_a.gd')}\n`);
  await call('editor_rescan', { projectPath: project });
  rmSync(join(project, 'twin_b.gd.uid'));
  const cured = await call('editor_rescan', { projectPath: project });
  assert.notEqual(
    uidOf('twin_b.gd'),
    uidOf('twin_a.gd'),
    `the editor wrote the copy a UID of its own: ${JSON.stringify(cured)}`,
  );
  assert.equal(get(cured, 'uidsDuplicatedOnDisk'), undefined, JSON.stringify(cured));
  assert.deepEqual(await duplicateWarnings(), [], 'and the duplicate is gone');

  for (const name of ['twin_a.gd', 'twin_a.gd.uid', 'twin_b.gd', 'twin_b.gd.uid']) {
    rmSync(join(project, name), { force: true });
  }
  rmSync(nested, { recursive: true, force: true });
  await call('editor_rescan', { projectPath: project });
}

async function testAMemberRenameWaitsForTheClassesItTypesBy({
  call,
  refusal,
  project,
}: Editor): Promise<void> {
  const dir = join(project, 'gauged');
  mkdirSync(dir, { recursive: true });
  const gauge =
    'class_name Gauge\nextends RefCounted\n\nvar level: int = 0\n\n\nfunc rise() -> void:\n\tlevel += 1\n';
  const reader =
    'extends Node\n\nvar gauge: Gauge = Gauge.new()\n\n\nfunc _ready() -> void:\n\tgauge.rise()\n\tprint(gauge.level)\n';
  writeFileSync(join(dir, 'gauge.gd'), gauge);
  writeFileSync(join(dir, 'reader.gd'), reader);
  const rename = {
    op: 'rename',
    projectPath: project,
    scriptPath: 'res://gauged/gauge.gd',
    symbol: 'level',
    newName: 'height',
  };
  try {
    assert.match(
      await refusal('script_edit', rename),
      /^Nothing was renamed: Gauge is a class this project declares that the editor has not loaded, so its language server cannot tell the type of a value of it, and a use of level through one would be left as it was\. editor_rescan brings it in\. Rename after it\./,
    );
    assert.equal(readFileSync(join(dir, 'gauge.gd'), 'utf8'), gauge, 'and nothing was written');
    assert.equal(readFileSync(join(dir, 'reader.gd'), 'utf8'), reader, 'in either file');

    await call('editor_rescan', { projectPath: project });
    const renamed = await call('script_edit', rename);
    assert.equal(get(renamed, 'ok'), true, JSON.stringify(renamed));
    assert.match(
      readFileSync(join(dir, 'reader.gd'), 'utf8'),
      /print\(gauge\.height\)/,
      'the use was reached',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await call('editor_rescan', { projectPath: project });
  }
}

async function testAutoReloadMissesNoWrite({ project, printed }: Editor): Promise<void> {
  const script = join(project, 'watched', 'watched.gd');
  const before = readFileSync(script, 'utf8');
  const reloads = (): number => printed().split('reloading: res://watched/watched.gd').length - 1;
  const reloaded = async (times: number, what: string): Promise<void> => {
    for (let waited = 0; reloads() < times && waited < 5000; waited += 100) {
      await delay(100);
    }
    assert.equal(reloads(), times, `${what}:\n${printed().slice(-2000)}`);
  };
  try {
    const already = reloads();
    await hook(project, { op: 'open', path: 'res://watched/watched.tscn' });
    writeWatched(script, before.replace('LEVEL: int = 1', 'LEVEL: int = 2'));
    await reloaded(already + 1, 'a script written as its scene opened is reloaded');
    const first = statSync(script).mtime;
    writeWatched(script, before.replace('LEVEL: int = 1', 'LEVEL: int = 3'));
    utimesSync(script, first, first);
    await reloaded(already + 2, 'and one written again inside the same second');
    await delay(3000);
    assert.equal(reloads(), already + 2, 'each write reloaded once');
  } finally {
    writeWatched(script, before);
  }
}

async function testAutoReloadLeavesAGoneScene({ call, project, printed }: Editor): Promise<void> {
  const path = 'res://leaving.tscn';
  const file = join(project, 'leaving.tscn');
  const scene = '[gd_scene format=3]\n\n[node name="Leaving" type="Node2D"]\n';
  writeFileSync(file, scene);
  await call('editor_rescan', { projectPath: project });
  try {
    const opened = await hook(project, { op: 'open', path });
    assert.ok(asArray(get(opened, 'open')).includes(path), `the scene is open: ${JSON.stringify(opened)}`);
    writeWatched(file, `${scene}\n[node name="Changed" type="Node" parent="."]\n`);
    for (let waited = 0; !printed().includes(`reloading: ${path}`) && waited < 5000; waited += 100) {
      await delay(100);
    }
    assert.ok(printed().includes(`reloading: ${path}`), `the scene is watched:\n${printed().slice(-2000)}`);
    const reopened = await hook(project, { op: 'report', path });
    assert.ok(
      asArray(get(reopened, 'open')).includes(path),
      `the reload kept its tab: ${JSON.stringify(reopened)}`,
    );
    const reloads = printed().split(`reloading: ${path}`).length;
    // Retried: on Windows the editor can still hold the file open from that reload.
    rmSync(file, { maxRetries: 20, retryDelay: 100 });
    await delay(3000);
    assert.equal(
      printed().split(`reloading: ${path}`).length,
      reloads,
      `the gone scene is not reloaded:\n${printed().slice(-2000)}`,
    );
    const tabs = await hook(project, { op: 'report', path });
    assert.ok(asArray(get(tabs, 'open')).includes(path), `and its tab stays: ${JSON.stringify(tabs)}`);
  } finally {
    writeWatched(file, scene);
  }
}

interface SaveFrame {
  front: string;
  changed: boolean;
  away: boolean;
  busy: string;
}

async function testAShownSceneIsSavedAsTheEditorHoldsIt({ project, printed }: Editor): Promise<void> {
  const mainScene = 'res://main.tscn';
  const other = 'res://shown/other.tscn';
  const shaped = /shape = PackedVector2Array\(0, 0, 400, 300\)/;
  const card = (number: number): string => `res://shown/card_${number}.tscn`;
  const cardFile = (number: number): string => fileText(project, `shown/card_${number}.tscn`);
  const save = async (number: number, from = 'editor'): Promise<unknown> =>
    await hook(project, { op: 'save_from_editor', path: card(number), from });
  const during = async (request: Record<string, unknown>): Promise<void> => {
    await hook(project, { op: 'during', other, ...request });
  };
  const tabs = async (): Promise<{ open: unknown[]; unsaved: unknown[]; current: unknown }> => {
    const held = await hook(project, { op: 'report', path: '' });
    return {
      open: asArray(get(held, 'open')),
      unsaved: asArray(get(held, 'unsaved')),
      current: get(held, 'current'),
    };
  };
  const frames = async (): Promise<SaveFrame[]> =>
    asArray(get(await hook(project, { op: 'trace' }), 'trace')).map((frame) => ({
      front: asString(get(frame, 'front'), 'front'),
      changed: get(frame, 'changed') === true,
      away: get(frame, 'away') === true,
      busy: asString(get(frame, 'busy'), 'busy'),
    }));
  const reset = async (): Promise<void> => {
    await hook(project, { op: 'close_all', path: '' });
    await hook(project, { op: 'open', path: mainScene });
  };
  const answerOf = (saved: unknown): unknown => get(saved, 'answer');
  const refusalOf = (saved: unknown): string => {
    assert.equal(get(answerOf(saved), 'ok'), false, `the save should be refused: ${JSON.stringify(saved)}`);
    return asString(get(answerOf(saved), 'error'), 'error');
  };
  const left = async (number: number): Promise<void> => {
    const held = await tabs();
    assert.ok(!held.open.includes(card(number)), `card ${number} is in no open tab: ${JSON.stringify(held)}`);
    assert.equal(held.current, mainScene, `and the main scene is in front: ${JSON.stringify(held)}`);
  };
  const gateAfter = (saved: unknown): void => {
    assert.equal(get(saved, 'away'), false, 'and the gate is open again');
    assert.equal(get(saved, 'showing'), '', 'with nothing shown');
  };

  await reset();

  const plain = await save(1, '');
  assert.equal(
    get(answerOf(plain), 'from'),
    'file',
    `a save without from is of the file: ${JSON.stringify(plain)}`,
  );
  assert.doesNotMatch(cardFile(1), shaped, 'and stores no laid out shape');

  const closed = await save(1);
  assert.equal(
    get(answerOf(closed), 'from'),
    'editor',
    `a closed card is saved by the editor: ${JSON.stringify(closed)}`,
  );
  assert.equal(get(answerOf(closed), 'openedFirst'), true, 'which opened it first');
  assert.match(cardFile(1), shaped, 'with the shape it has once laid out');
  await left(1);
  const run = await frames();
  const inFront = run.filter((frame) => frame.front === card(1));
  const before = inFront.filter((frame) => !frame.changed).length;
  const after = inFront.filter((frame) => frame.changed).length;
  assert.ok(
    before >= 3 && after >= 3,
    `the card is in front for frames either side of the save: ${before}, ${after}`,
  );
  assert.ok(
    run.every((frame) => frame.away && frame.busy === 'saving a scene'),
    `and every call is turned away throughout: ${JSON.stringify(run)}`,
  );
  gateAfter(closed);

  await hook(project, { op: 'open', path: card(1) });
  await hook(project, { op: 'open', path: mainScene });
  const open = await save(1);
  assert.equal(
    get(answerOf(open), 'openedFirst'),
    undefined,
    `an open card was not opened first: ${JSON.stringify(open)}`,
  );
  assert.equal(get(answerOf(open), 'stillOpen'), undefined, 'nor is it held open');
  assert.ok((await tabs()).open.includes(card(1)), 'and its tab stays');
  await reset();

  await during({ when: 'front', times: 1 });
  const once = await save(2);
  assert.equal(get(once, 'fired'), true, 'the editor was switched away');
  assert.equal(
    get(answerOf(once), 'from'),
    'editor',
    `and the save still came from the editor: ${JSON.stringify(once)}`,
  );
  assert.match(cardFile(2), shaped, 'of the card laid out');
  const stray = await tabs();
  assert.ok(
    stray.unsaved.includes(other),
    `the other scene's edit is still unsaved: ${JSON.stringify(stray)}`,
  );
  assert.doesNotMatch(fileText(project, 'shown/other.tscn'), /Stray/, 'and not saved with the card');
  await reset();

  const untouched = cardFile(3);
  await during({ when: 'front', times: 3 });
  const never = await save(3);
  assert.match(refusalOf(never), /did not keep res:\/\/shown\/card_3.tscn in front/);
  assert.equal(cardFile(3), untouched, 'a refused save leaves the file');
  const refused = await tabs();
  assert.ok(!refused.open.includes(card(3)), `the card's tab is closed: ${JSON.stringify(refused)}`);
  assert.ok(refused.open.includes(other), 'the other scene stays open');
  assert.ok(refused.unsaved.includes(other), 'with its edit unsaved');
  assert.equal(refused.current, mainScene, 'the main scene is in front');
  gateAfter(never);
  await reset();

  await during({ when: 'changed', times: 1 });
  const leaving = await save(4);
  assert.equal(
    get(answerOf(leaving), 'openedFirst'),
    true,
    `the card was closed: ${JSON.stringify(leaving)}`,
  );
  assert.match(cardFile(4), shaped, 'after its shape was saved');
  await left(4);
  const away = await tabs();
  assert.ok(
    away.open.includes(other) && away.unsaved.includes(other),
    'the other scene is open with its edit',
  );
  const leave = await frames();
  const last = leave.map((frame) => frame.front).lastIndexOf(card(4));
  let reopened = last;
  while (reopened > 0 && leave[reopened - 1]?.front === card(4)) {
    reopened -= 1;
  }
  assert.equal(leave[reopened - 1]?.front, other, 'the run is of the card coming back after the switch');
  assert.ok(
    last - reopened + 1 >= 3,
    `the card is in front for frames before it is closed: ${last - reopened + 1}`,
  );
  const settled = leave.length - 1 - last;
  assert.ok(settled >= 3, `and the call goes on for frames after the close: ${settled}`);
  await reset();

  await during({ when: 'front', times: 6 });
  const kept = await save(5);
  assert.match(refusalOf(kept), /still holds res:\/\/shown\/card_5.tscn open/);
  assert.ok((await tabs()).open.includes(card(5)), 'and its tab is open');
  await reset();
  await during({ when: 'changed', times: 4 });
  const stuck = await save(6);
  assert.equal(
    get(answerOf(stuck), 'stillOpen'),
    true,
    `a card that cannot be closed is said to be open: ${JSON.stringify(stuck)}`,
  );
  assert.equal(get(answerOf(stuck), 'openedFirst'), undefined, 'and not to have been closed');
  assert.ok((await tabs()).open.includes(card(6)), 'and its tab is open');
  await reset();

  await during({ when: 'changed', act: 'poll', times: 1 });
  const polled = await save(7);
  assert.equal(get(polled, 'fired'), true, 'the poll ran');
  assert.deepEqual(
    get(polled, 'polled'),
    ['saving a scene'],
    `while the save held the card: ${JSON.stringify(polled)}`,
  );
  assert.doesNotMatch(printed(), /reloading: res:\/\/shown\/card_7\.tscn/, 'and reloaded nothing');
  await reset();

  const screen = await hook(project, { op: 'view_frames' });
  assert.equal(
    get(screen, 'changedAfter'),
    0,
    `the editor changes screen as it is asked: ${JSON.stringify(screen)}`,
  );
  assert.ok(
    asNumber(get(screen, 'returnedAfter'), 'returnedAfter') >= 3,
    'and the call returns frames later',
  );

  writeFileSync(
    join(project, 'shown', 'broken.tscn'),
    ['[gd_scene format=3]', '', '[node name="Broken" type="Node"', 'this line is no scene text', ''].join(
      '\n',
    ),
  );
  writeFileSync(
    join(project, 'shown', 'missing.tscn'),
    [
      '[gd_scene load_steps=2 format=3]',
      '',
      '[ext_resource type="PackedScene" path="res://shown/gone.tscn" id="1_gone"]',
      '',
      '[node name="Missing" type="Node"]',
      '',
      '[node name="Gone" parent="." instance=ExtResource("1_gone")]',
      '',
    ].join('\n'),
  );
  const tabsBefore = await tabs();
  const unloaded = async (name: string): Promise<string> =>
    refusalOf(
      await hook(project, { op: 'save_from_editor', path: `res://shown/${name}.tscn`, from: 'editor' }),
    );
  assert.match(await unloaded('broken'), /Failed to load/);
  assert.match(await unloaded('missing'), /gone\.tscn/);
  assert.match(await unloaded('absent'), /Scene not found/);
  assert.deepEqual(await tabs(), tabsBefore, 'a refusal opens no tab');
  assert.deepEqual(get(await hook(project, { op: 'dialogs' }), 'dialogs'), [], 'and puts up no dialog');
  await hook(project, { op: 'open', path: 'res://shown/broken.tscn' });
  let dialogs: unknown[] = [];
  for (let attempt = 0; attempt < 40 && dialogs.length === 0; attempt += 1) {
    await delay(250);
    dialogs = asArray(get(await hook(project, { op: 'dialogs', hide: true }), 'dialogs'));
  }
  assert.equal(
    dialogs.length,
    1,
    `the editor answers a broken scene with a dialog: ${JSON.stringify(dialogs)}`,
  );
  assert.deepEqual(get(await hook(project, { op: 'dialogs' }), 'dialogs'), [], 'which is hidden again');
  await reset();
}

async function testACaptureOfASceneThatDoesNotLoadIsRefusedFirst({
  project,
  refusal,
}: Editor): Promise<void> {
  const mainScene = 'res://main.tscn';
  const card = 'res://shown/card_1.tscn';
  const cardPath = join(project, 'shown', 'card_1.tscn');
  const capture = async (name: string): Promise<string> =>
    await refusal('editor_capture', { projectPath: project, scenePath: name });
  const tabs = async (): Promise<{ open: unknown[]; current: unknown }> => {
    const held = await hook(project, { op: 'report', path: '' });
    return { open: asArray(get(held, 'open')), current: get(held, 'current') };
  };
  const reset = async (): Promise<void> => {
    await hook(project, { op: 'close_all', path: '' });
    await hook(project, { op: 'open', path: mainScene });
  };
  const noDialog = async (): Promise<void> => {
    assert.deepEqual(
      get(await hook(project, { op: 'dialogs' }), 'dialogs'),
      [],
      'the editor shows no dialog',
    );
  };
  writeFileSync(
    join(project, 'shown', 'broken.tscn'),
    ['[gd_scene format=3]', '', '[node name="Broken" type="Node"', 'this line is no scene text', ''].join(
      '\n',
    ),
  );
  writeFileSync(
    join(project, 'shown', 'missing.tscn'),
    [
      '[gd_scene load_steps=2 format=3]',
      '',
      '[ext_resource type="PackedScene" path="res://shown/gone.tscn" id="1_gone"]',
      '',
      '[node name="Missing" type="Node"]',
      '',
      '[node name="Gone" parent="." instance=ExtResource("1_gone")]',
      '',
    ].join('\n'),
  );
  await reset();
  const before = await tabs();
  assert.equal(before.current, mainScene, 'the main scene is in front');

  const refusedWith = /answered editor_capture with an error: /;
  const broken = await capture('res://shown/broken.tscn');
  assert.match(broken, refusedWith);
  assert.match(broken, /Failed to load/);
  const gone = await capture('res://shown/missing.tscn');
  assert.match(gone, refusedWith);
  assert.match(gone, /gone\.tscn/);
  const absent = await capture('res://shown/absent.tscn');
  assert.match(absent, refusedWith);
  assert.match(absent, /Scene not found/);
  assert.deepEqual(await tabs(), before, 'a refusal opens no tab');
  await noDialog();

  assert.match(gone, /Not read: \S+ names/);
  assert.match(gone, /the editor does not open the scene/);
  assert.doesNotMatch(gone, /Nothing was written/);
  assert.doesNotMatch(gone, /a save would drop/);

  assert.match(
    await capture('res://shown/card_2.tscn'),
    /needs an editor that draws, and this one runs headless/,
    'a scene that loads reaches the headless refusal',
  );
  assert.deepEqual(await tabs(), before, 'which opens no tab');

  const original = readFileSync(cardPath, 'utf8');
  try {
    await hook(project, { op: 'open', path: card });
    await hook(project, { op: 'open', path: mainScene });
    writeFileSync(cardPath, '[gd_scene format=3]\n\n[node name="Card" type="Node"\nno scene text\n');
    assert.match(
      await capture(card),
      /needs an editor that draws, and this one runs headless/,
      'a scene the editor holds is not loaded from its file',
    );
  } finally {
    writeFileSync(cardPath, original);
    await reset();
  }
  await noDialog();
}

async function testASaveFromTheEditorIsAskedByName({ call, refusal, project }: Editor): Promise<void> {
  const mainScene = 'res://main.tscn';
  const other = 'res://shown/other.tscn';
  const card = (number: number): string => `res://named/card_${number}.tscn`;
  const cardFile = (number: number): string => fileText(project, `named/card_${number}.tscn`);
  const shaped = (number: number): RegExp => {
    const { width, height } = namedCardSize(number);
    return new RegExp(`shape = PackedVector2Array\\(0, 0, ${width}, ${height}\\)`);
  };
  const save = async (number: number, scenePath = `named/card_${number}.tscn`): Promise<unknown> =>
    await call('scene_create', { projectPath: project, op: 'save', scenePath, from: 'editor' });
  const tabs = async (): Promise<{ open: unknown[]; unsaved: unknown[]; current: unknown }> => {
    const held = await hook(project, { op: 'report', path: '' });
    return {
      open: asArray(get(held, 'open')),
      unsaved: asArray(get(held, 'unsaved')),
      current: get(held, 'current'),
    };
  };
  const reset = async (): Promise<void> => {
    await hook(project, { op: 'close_all', path: '' });
    await hook(project, { op: 'open', path: mainScene });
  };
  const closed = async (number: number): Promise<void> => {
    const held = asArray(get(await call('editor_status', {}), 'editor', 'openScenes'));
    assert.ok(!held.includes(card(number)), `card ${number} is in no open tab: ${JSON.stringify(held)}`);
  };

  await reset();

  const untouched = cardFile(1);
  assert.doesNotMatch(untouched, shaped(1), 'the card is stored with no laid out shape');
  const first = await save(1);
  assert.equal(
    get(first, 'from'),
    'editor',
    `a closed card is saved by the editor: ${JSON.stringify(first)}`,
  );
  assert.equal(get(first, 'openedFirst'), true, 'which opened it first');
  assert.equal(get(first, 'writtenBy'), 'the editor', 'and says who wrote it');
  assert.match(cardFile(1), shaped(1), 'the file holds the shape the card has once laid out');
  await closed(1);
  assert.equal((await tabs()).current, mainScene, 'and the main scene is in front again');

  writeFileSync(join(project, 'named', 'card_1.tscn'), untouched);
  await call('editor_rescan', { projectPath: project });
  const absolute = await save(1, join(project, 'named', 'card_1.tscn'));
  assert.equal(
    get(absolute, 'from'),
    'editor',
    `an absolute path is saved by the editor: ${JSON.stringify(absolute)}`,
  );
  assert.equal(get(absolute, 'scenePath'), card(1), 'as the scene the editor names');
  assert.match(cardFile(1), shaped(1), 'with its laid out shape');
  await closed(1);

  await hook(project, { op: 'edit', path: card(2), node: 'Late' });
  const front = await save(2);
  assert.equal(get(front, 'from'), 'editor', `an open card is saved by the editor: ${JSON.stringify(front)}`);
  assert.equal(get(front, 'openedFirst'), undefined, 'and was not opened for it');
  assert.equal(get(front, 'unsavedInEditor'), false, 'with nothing left unsaved');
  assert.match(cardFile(2), /\[node name="Late"/, 'the edit is in the file');
  const infront = await tabs();
  assert.ok(infront.open.includes(card(2)), 'the tab is still open');
  assert.equal(infront.current, card(2), 'and still in front');
  await reset();

  await hook(project, { op: 'edit', path: card(3), node: 'ByHand' });
  await hook(project, { op: 'open', path: mainScene });
  const behind = await save(3);
  assert.equal(
    get(behind, 'from'),
    'editor',
    `a card behind another is saved by the editor: ${JSON.stringify(behind)}`,
  );
  assert.equal(get(behind, 'openedFirst'), undefined, 'and was not opened for it');
  assert.match(cardFile(3), /\[node name="ByHand"/, 'the edit is in the file');
  const behindTabs = await tabs();
  assert.ok(behindTabs.open.includes(card(3)), 'the tab is still open');
  assert.equal(behindTabs.current, mainScene, 'and the main scene is still in front');
  await reset();

  await hook(project, { op: 'open', path: card(4) });
  await hook(project, { op: 'open', path: mainScene });
  for (const pass of [1, 2]) {
    const again = await save(4);
    assert.equal(get(again, 'from'), 'editor', `pass ${pass} is the editor's: ${JSON.stringify(again)}`);
    assert.ok((await tabs()).open.includes(card(4)), `and leaves the tab open after pass ${pass}`);
  }
  await reset();

  const shapes: Record<number, RegExp> = {};
  for (let number = 2; number <= NAMED_CARDS; number += 1) {
    shapes[number] = shaped(number);
    if (number === 4) {
      await hook(project, { op: 'during', other, when: 'front', times: 3 });
      await hook(project, { op: 'watch', path: card(4) });
      const said = await refusal('scene_create', {
        projectPath: project,
        op: 'save',
        scenePath: 'named/card_4.tscn',
        from: 'editor',
      });
      const watched = await hook(project, { op: 'watched' });
      assert.match(said, /did not keep res:\/\/named\/card_4\.tscn in front/);
      assert.equal(get(watched, 'fired'), true, 'the editor was switched away');
      assert.equal(get(watched, 'away'), false, 'and the refusal leaves the gate open');
      assert.equal(get(watched, 'showing'), '', 'with nothing shown');
      await closed(4);
      continue;
    }
    const saved = await save(number);
    assert.equal(
      get(saved, 'from'),
      'editor',
      `card ${number} is saved by the editor: ${JSON.stringify(saved)}`,
    );
    assert.match(cardFile(number), shapes[number] ?? /unset/, `with its own shape: ${cardFile(number)}`);
  }
  await reset();

  const copy = await refusal('scene_create', {
    projectPath: project,
    op: 'save_as',
    scenePath: 'named/card_5.tscn',
    newPath: 'named/copy.tscn',
    from: 'editor',
  });
  assert.match(copy, /scene_create save_as does not take from/);
  const before = cardFile(5);
  const file = await refusal('scene_create', {
    projectPath: project,
    op: 'save',
    scenePath: 'named/card_5.tscn',
    from: 'file',
  });
  assert.match(file, /only as editor, not "file"/, `a value other than editor is refused naming it: ${file}`);
  assert.equal(cardFile(5), before, 'and the file is as it was');

  const outside = join(project, '..', 'outside_save.tscn');
  const outsideText = '[gd_scene format=3]\n\n[node name="Outside" type="Node2D"]\n';
  writeFileSync(outside, outsideText);
  try {
    const refused = await refusal('scene_create', {
      projectPath: project,
      op: 'save',
      scenePath: '../outside_save.tscn',
      from: 'editor',
    });
    assert.match(refused, /resolves outside the project directory/);
    assert.equal(readFileSync(outside, 'utf8'), outsideText, 'and the scene beside the project is as it was');
  } finally {
    rmSync(outside, { force: true });
  }
  await reset();
}

async function testAutoReloadKeepsUnsavedEdits({ call, project, printed }: Editor): Promise<void> {
  const path = 'res://watched/watched.tscn';
  const file = join(project, 'watched', 'watched.tscn');
  const before = readFileSync(file, 'utf8');
  const count = (phrase: string): number => printed().split(phrase).length - 1;
  const held = `${path} changed on disk while the editor holds unsaved changes to it`;
  const reloaded = `reloading: ${path}`;
  const heldBefore = count(held);
  const reloadedBefore = count(reloaded);
  try {
    const edited = await hook(project, { op: 'edit', path, node: 'Unsaved' });
    assert.ok(
      asArray(get(edited, 'unsaved')).includes(path),
      `the edit is unsaved: ${JSON.stringify(edited)}`,
    );
    writeWatched(file, `${before}\n[node name="Outside" type="Node" parent="."]\n`);
    for (let waited = 0; count(held) === heldBefore && waited < 5000; waited += 100) {
      await delay(100);
    }
    assert.equal(count(held), heldBefore + 1, `the change is said:\n${printed().slice(-2000)}`);
    assert.equal(count(reloaded), reloadedBefore, 'and the scene is not reloaded');
    const kept = await hook(project, { op: 'report', path });
    assert.deepEqual(get(kept, 'children'), ['Unsaved'], `the edit is kept: ${JSON.stringify(kept)}`);
    assert.ok(asArray(get(kept, 'unsaved')).includes(path), `and still unsaved: ${JSON.stringify(kept)}`);

    await call('scene_create', { projectPath: project, scenePath: path, op: 'save' });
    await hook(project, { op: 'open', path });
    writeWatched(file, before);
    let back: unknown = null;
    for (let waited = 0; waited < 5000; waited += 250) {
      back = await hook(project, { op: 'report', path });
      if (asArray(get(back, 'children')).length === 0) {
        break;
      }
      await delay(250);
    }
    assert.deepEqual(get(back, 'children'), [], `a saved scene takes the file in: ${JSON.stringify(back)}`);
  } finally {
    writeWatched(file, before);
  }
}

async function testARenameFollowsTheEngine({ call, project, printed }: Editor): Promise<void> {
  const dir = join(project, 'renamed');
  await hook(project, { op: 'open', path: 'res://renamed/stage.tscn' });
  const loggedAbout = (): string[] => {
    const lines = printed().split(/\r?\n/);
    return lines
      .map((line, at) => (/^(?:SCRIPT )?ERROR:/.test(line) ? lines.slice(at, at + 3).join(' ') : ''))
      .filter((said) => said.includes('res://renamed/'));
  };
  const loggedBefore = loggedAbout();
  const autoReloaded = async (times: number): Promise<void> => {
    const said = (): number => printed().split('reloading: res://renamed/speaker.gd').length - 1;
    for (let waited = 0; said() < times && waited < 15_000; waited += 250) {
      await delay(250);
    }
    assert.ok(said() >= times, `auto_reload reloaded the open scene's script:\n${printed().slice(-3000)}`);
  };

  const member = await call('script_edit', {
    op: 'rename',
    projectPath: project,
    scriptPath: 'res://renamed/speaker.gd',
    symbol: 'speak',
    newName: 'utter',
  });
  assert.equal(get(member, 'ok'), true, `the member rename settled: ${JSON.stringify(member)}`);
  await autoReloaded(1);
  assert.deepEqual(loggedAbout(), loggedBefore, 'reloading after the member rename logged no error');
  assert.deepEqual(get(member, 'overridesRenamed'), ['res://renamed/shouter.gd'], JSON.stringify(member));
  const shouter = readFileSync(join(dir, 'shouter.gd'), 'utf8');
  assert.match(
    shouter,
    /func utter\(times: int\)[\s\S]*super\.utter\(times \* 2\)[\s\S]*\tutter\(1\)/,
    shouter,
  );
  const listener = readFileSync(join(dir, 'listener.gd'), 'utf8');
  assert.match(
    listener,
    /heard\.utter\(1\)\n\tloud\.utter\(2\)\n\tprint\(Echo\.new\(\)\.speak\(3\)\)/,
    listener,
  );
  assert.match(
    listener,
    /\tfunc speak\(times: int\) -> int:/,
    'another class with a method of the same name keeps it',
  );
  assert.match(readFileSync(join(dir, 'speaker.gd'), 'utf8'), /\tutter\(2\)\n\tcall\("speak", 1\)/);
  const left = asArray(get(member, 'leftAlone')).map(
    (one) => `${asString(get(one, 'file'))} ${asString(get(one, 'kind'))}`,
  );
  assert.ok(
    left.includes('res://renamed/speaker.gd string'),
    `the string is quoted as left: ${JSON.stringify(left)}`,
  );
  assert.deepEqual(
    get(member, 'leftAloneOtherSymbols'),
    [
      { why: NOT_INHERITED, files: [{ file: 'res://renamed/listener.gd', lines: [7] }] },
      { why: RESOLVED_ELSEWHERE, files: [{ file: 'res://renamed/listener.gd', lines: [14] }] },
    ],
    `another class's method of the same name is answered as another symbol: ${JSON.stringify(member)}`,
  );
  assert.deepEqual(
    asArray(get(member, 'editor', 'reloaded'))
      .map((one) => asString(one))
      .filter((path) => path.startsWith('res://renamed/')),
    ['res://renamed/listener.gd', 'res://renamed/shouter.gd', 'res://renamed/speaker.gd'],
    `every changed script was reloaded, the subclass after its base: ${JSON.stringify(member)}`,
  );

  const kept = await call('script_edit', {
    op: 'rename',
    projectPath: project,
    scriptPath: 'res://renamed/speaker.gd',
    symbol: 'Speaker',
    newName: 'Talker',
  });
  assert.equal(get(kept, 'ok'), true, `the class rename settled: ${JSON.stringify(kept)}`);
  assert.match(readFileSync(join(dir, 'listener.gd'), 'utf8'), /var heard: Talker = Talker\.new\(\)/);
  assert.match(readFileSync(join(dir, 'shouter.gd'), 'utf8'), /^class_name Shouter\nextends Talker\n/);
  await autoReloaded(2);
  assert.deepEqual(loggedAbout(), loggedBefore, 'reloading after the class rename logged no error');
  await hook(project, { op: 'open', path: 'res://main.tscn' });

  await call('project_settings', {
    projectPath: project,
    op: 'add_autoload',
    name: 'Speaking',
    path: 'res://renamed/speaker.gd',
  });
  const moved = await call('script_edit', {
    op: 'rename',
    projectPath: project,
    scriptPath: 'res://renamed/speaker.gd',
    symbol: 'Talker',
    newName: 'Orator',
    newScriptPath: 'res://renamed/orator.gd',
  });
  assert.equal(get(moved, 'ok'), true, `the class rename settled: ${JSON.stringify(moved)}`);
  const autoload = await call('project_settings', {
    projectPath: project,
    op: 'get',
    setting: 'autoload/Speaking',
    from: 'editor',
  });
  assert.equal(get(autoload, 'value'), '*res://renamed/orator.gd', JSON.stringify(autoload));
  assert.ok(
    asArray(get(moved, 'editor', 'settingsAdopted')).includes('autoload/Speaking'),
    JSON.stringify(get(moved, 'editor')),
  );
  await call('project_settings', { projectPath: project, op: 'remove_autoload', name: 'Speaking' });
  assert.equal(get(moved, 'editor', 'stillHolds'), undefined, JSON.stringify(moved));
  const after = await call('editor_rescan', { projectPath: project });
  assert.equal(
    get(after, 'cacheDropped'),
    undefined,
    `the editor let go of the old class, so a later scan writes nothing back: ${JSON.stringify(after)}`,
  );
  const cache = readFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'utf8');
  assert.match(cache, /"class": &"Orator",[\s\S]*?"path": "res:\/\/renamed\/orator\.gd"/);
  assert.doesNotMatch(cache, /&"(?:Speaker|Talker)"/);
  for (const script of ['shouter.gd', 'listener.gd', 'orator.gd']) {
    const diagnostics = await call('script_diagnostics', {
      projectPath: project,
      scriptPath: `res://renamed/${script}`,
    });
    assert.equal(
      get(diagnostics, 'clean'),
      true,
      `${script} reads clean afterwards: ${JSON.stringify(diagnostics)}`,
    );
  }
}

async function testAPlayedRunOutlivesTheServerUnderIt(godotPath: string): Promise<void> {
  await withEditor(godotPath, async (own) => {
    const started = await own.play({ op: 'start', headless: true });
    assert.equal(get(started, 'started'), true, `the editor should have played the scene: ${text(started)}`);
    assert.equal(get(started, 'through'), 'editor', `the editor should be the one playing: ${text(started)}`);
    const latest = readLatestRun(own.project, String(own.serverEnv['GDHARNESS_RUNTIME_DIR']));
    assert.deepEqual(
      [latest === null, latest?.pid],
      [false, null],
      `a played run is written down as the latest started: ${JSON.stringify(latest)}`,
    );
    const pid = asNumber(get(started, 'runtime', 'pid'), 'the played run needs a process of its own');
    assert.ok(pid > 0 && alive(pid), `the run should be up before anything is replaced: ${text(started)}`);

    own.server.child.stdin?.end();
    await exited(own.server.child);
    assert.ok(own.server.exited, 'the server should be gone, or nothing below is a test of anything');

    await delay(2500);
    assert.ok(
      alive(pid),
      'a game the editor is playing must outlive the server that was talking to its debugger',
    );

    const replacement = new ServerProcess({ env: own.serverEnv });
    try {
      await replacement.initialize('played-run-fixture');
      const answered = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
        parseTextContent(await replacement.request('tools/call', { name, arguments: args }, TOOL_TIMEOUT_MS));

      const until = Date.now() + CONNECT_TIMEOUT_MS;
      let back = false;
      while (!back && Date.now() < until) {
        back = get(await answered('editor_status', {}), 'editor', 'connected') === true;
        if (!back) await delay(500);
      }
      assert.ok(back, 'the editor should reach the replacement server, or the rest proves nothing');

      const found = await answered('editor_status', {});
      assert.equal(
        get(found, 'game', 'playingInEditor', 'playing'),
        true,
        `the replacement should see the run the editor is still playing: ${text(found)}`,
      );
      assert.equal(
        get(found, 'game', 'processActive'),
        true,
        `and that it is a process rather than a record: ${text(found)}`,
      );
      const picked = await answered('editor_output', {});
      assert.equal(get(picked, 'heldAt'), null, `a running game picked up is not held: ${text(picked)}`);
      const stopResponse = await replacement.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        TOOL_TIMEOUT_MS,
      );
      const ended = parseTextContent(stopResponse);
      assert.equal(
        get(ended, 'stopped'),
        true,
        `and be able to end it, rather than: ${textOf(stopResponse) ?? text(ended)}`,
      );
      assert.equal(get(ended, 'through'), 'editor', `through the editor that owns it: ${text(ended)}`);
      await delay(1500);
      assert.ok(!alive(pid), 'after which the game is actually gone, rather than reported gone');
    } catch (error) {
      throw withTheAccountOf(replacement, error);
    } finally {
      await replacement.stop();
    }
  });
}

async function testAHeldGameIsStillHeldForTheReplacement(godotPath: string): Promise<void> {
  await withEditor(godotPath, async (own) => {
    const pid = await holdAGameAtABreakpoint(own);
    await checksTheReplacementOfAHeldGame(own, pid);
  });
}

type Answered = (name: string, args: Record<string, unknown>) => Promise<unknown>;

async function holdAGameAtABreakpoint(own: Editor): Promise<number> {
  const mainScript = { projectPath: own.project, scriptPath: 'res://main.gd' };
  await own.call('debug_breakpoint', { ...mainScript, op: 'set', line: BREAK_LINE });
  const run = await own.play({ op: 'start', headless: true });
  assert.equal(get(run, 'through'), 'editor', `the editor should be the one playing: ${text(run)}`);
  const pid = asNumber(get(run, 'runtime', 'pid'), 'the played run needs a process of its own');
  await stackWithin(own.attempt, 'the game should stop at the breakpoint', (stack) => stack.length > 0);

  const before = await own.call('editor_output', {});
  assert.equal(
    get(before, 'heldAt', 'reason'),
    'breakpoint',
    `held, seen by the first server: ${text(before)}`,
  );
  const waitAsked = Date.now();
  const waited = await own.call('editor_run', { op: 'wait', timeoutMs: 60_000 });
  const waitedMs = Date.now() - waitAsked;
  assert.equal(get(waited, 'heldAt', 'reason'), 'breakpoint', `a wait says where: ${text(waited)}`);
  assert.ok(waitedMs < 15_000, `and answered in ${waitedMs}ms: ${text(waited)}`);

  const second = new GodotDAPClient(own.dapPort);
  await second.connect();
  await second.attach();
  assert.ok(second.isStopped(), 'a session attaching to a held game learns that it is held');
  assert.equal(second.whereItStopped()?.reason, 'attached', 'and says how it came to know');
  const seen = await second.getStackTrace();
  assert.equal(get(seen[0], 'line'), BREAK_LINE, `on the line it is held at: ${JSON.stringify(seen[0])}`);
  await second.abandon();
  const stillSaid = await own.attempt('debug_state', { op: 'stack' });
  const still = stillSaid.ok ? asArray(stillSaid.answer, 'stackFrames') : [];
  assert.equal(get(still[0], 'line'), BREAK_LINE, `and asking did not release it: ${stillSaid.text}`);

  own.server.child.stdin?.end();
  await exited(own.server.child);
  assert.ok(own.server.exited, 'the server should be gone, or nothing below is a test of anything');
  await delay(1500);
  assert.ok(alive(pid), 'the game outlives the server that was holding it');
  return pid;
}

async function checksTheReplacementOfAHeldGame(own: Editor, pid: number): Promise<void> {
  const replacement = new ServerProcess({ env: own.serverEnv });
  try {
    await replacement.initialize('held-game-fixture');
    const answered: Answered = async (name, args) =>
      parseTextContent(await replacement.request('tools/call', { name, arguments: args }, TOOL_TIMEOUT_MS));
    await waitForTheEditorToReach(answered);
    await checksTheReplacementFindsItHeld(replacement, answered);
    await releasesThroughTheReplacement(own, replacement, answered);
    await waitsForTheGameToTick(own, replacement);
    await stopsTheReleasedGame(replacement, pid);
    await replaysTheBreakpoint(own, answered);
  } catch (error) {
    throw withTheAccountOf(replacement, error);
  } finally {
    await replacement.stop();
  }
}

async function waitForTheEditorToReach(answered: Answered): Promise<void> {
  const until = Date.now() + CONNECT_TIMEOUT_MS;
  let back = false;
  while (!back && Date.now() < until) {
    back = get(await answered('editor_status', {}), 'editor', 'connected') === true;
    if (!back) await delay(500);
  }
  assert.ok(back, 'the editor should reach the replacement server, or the rest proves nothing');
}

async function checksTheReplacementFindsItHeld(
  replacement: ServerProcess,
  answered: Answered,
): Promise<void> {
  const output = await answered('editor_output', {});
  assert.equal(
    get(output, 'heldAt', 'reason'),
    'unanswered',
    `the replacement finds the game held, from the runtime not answering: ${text(output)}`,
  );
  assert.equal(get(output, 'heldUnknown'), undefined, 'and does not also say it could not tell');
  const stack = await replacement.request(
    'tools/call',
    { name: 'debug_state', arguments: { op: 'stack' } },
    TOOL_TIMEOUT_MS,
  );
  assert.match(
    textOf(stack) ?? '',
    /The game is held, and this server cannot read its stack/,
    `and the stack refusal says held and why it cannot be read, not running: ${textOf(stack)}`,
  );
}

async function releasesThroughTheReplacement(
  own: Editor,
  replacement: ServerProcess,
  answered: Answered,
): Promise<void> {
  const bystander = new GodotDAPClient(own.dapPort);
  await bystander.connect();
  assert.equal(bystander.holdIsKnown(), false, 'a bare connection opened now has been told nothing');

  const released = await replacement.request(
    'tools/call',
    { name: 'debug_control', arguments: { op: 'continue' } },
    TOOL_TIMEOUT_MS,
  );
  assert.equal(
    get(parseTextContent(released), 'continued'),
    true,
    `continue through the replacement: ${textOf(released)}`,
  );
  const afterwards = await answered('editor_output', {});
  assert.equal(get(afterwards, 'heldAt'), null, `and the session now knows it runs: ${text(afterwards)}`);
  const toldToo = Date.now() + 5000;
  while (!bystander.holdIsKnown() && Date.now() < toldToo) {
    await delay(50);
  }
  assert.ok(bystander.holdIsKnown(), 'a continue by another client is reported to every connection');
  assert.equal(bystander.isStopped(), false, 'as a game that runs');
  await bystander.abandon();
}

async function waitsForTheGameToTick(own: Editor, replacement: ServerProcess): Promise<void> {
  const patience = Date.now() + GAME_STOP_TIMEOUT_MS;
  let ticked = 0;
  let lastAnswer = '';
  while (ticked === 0 && Date.now() < patience) {
    const ticksResponse = await replacement.request(
      'tools/call',
      {
        name: 'runtime_inspect',
        arguments: {
          projectPath: own.project,
          op: 'property',
          nodePath: '/root/Main',
          property: 'ticks',
        },
      },
      TOOL_TIMEOUT_MS,
    );
    lastAnswer = textOf(ticksResponse) ?? '';
    const value = get(parseTextContent(ticksResponse), 'value');
    ticked = typeof value === 'number' ? value : 0;
    if (ticked === 0) await delay(500);
  }
  assert.ok(ticked > 0, `a released game ticks, which a held one cannot: ${lastAnswer}`);
}

async function stopsTheReleasedGame(replacement: ServerProcess, pid: number): Promise<void> {
  const ended = parseTextContent(
    await replacement.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop' } },
      TOOL_TIMEOUT_MS,
    ),
  );
  assert.equal(get(ended, 'stopped'), true, `the replacement should be able to end it: ${text(ended)}`);
  await delay(1500);
  assert.ok(!alive(pid), 'after which the game is gone');
}

async function replaysTheBreakpoint(own: Editor, answered: Answered): Promise<void> {
  const one = [{ scriptPath: 'res://main.gd', lines: [BREAK_LINE] }];
  const replayed = await answered('editor_run', {
    projectPath: own.project,
    op: 'start',
    headless: true,
  });
  assert.deepEqual(
    get(replayed, 'breakpoints'),
    one,
    `a play through the replacement sends the breakpoint the first server set: ${text(replayed)}`,
  );
  const stopsAgain = Date.now() + GAME_STOP_TIMEOUT_MS;
  let reason: unknown = null;
  while (reason !== 'breakpoint' && Date.now() < stopsAgain) {
    reason = get(await answered('editor_output', {}), 'heldAt', 'reason');
    if (reason !== 'breakpoint') await delay(500);
  }
  assert.equal(reason, 'breakpoint', 'and the game stops on it, for a server that never set it');
  const cleared = await answered('debug_breakpoint', {
    projectPath: own.project,
    scriptPath: 'res://main.gd',
    op: 'remove',
    line: BREAK_LINE,
  });
  assert.deepEqual(get(cleared, 'held'), [], `the replacement can take it off again: ${text(cleared)}`);
  await answered('editor_run', { op: 'stop' });
}

function lspMessages(bytes: Buffer): Record<string, unknown>[] {
  const messages: Record<string, unknown>[] = [];
  let at = 0;
  for (;;) {
    const headerEnd = bytes.indexOf('\r\n\r\n', at);
    if (headerEnd < 0) {
      return messages;
    }
    const length = Number(
      /Content-Length: (\d+)/i.exec(bytes.subarray(at, headerEnd).toString('ascii'))?.[1],
    );
    const bodyStart = headerEnd + 4;
    if (!Number.isInteger(length) || bytes.length < bodyStart + length) {
      return messages;
    }
    messages.push(
      asObject(JSON.parse(bytes.subarray(bodyStart, bodyStart + length).toString('utf8')), 'an LSP message'),
    );
    at = bodyStart + length;
  }
}

async function testTheLspCommandBridgesToTheEditor({ project, lspPort }: Editor): Promise<void> {
  const recorded = readdirSync(join(project, '.godot', 'gdharness-editors')).map((name): unknown =>
    JSON.parse(readFileSync(join(project, '.godot', 'gdharness-editors', name), 'utf8')),
  );
  assert.ok(
    recorded.some((one) => get(one, 'lsp_port') === lspPort && typeof get(one, 'pid') === 'number'),
    `the editor recorded the port it serves: ${JSON.stringify(recorded)}`,
  );
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env['GDHARNESS_LSP_PORT'];
  const bridge = spawnHidden(process.execPath, ['build/cli.js', 'lsp', project, '--wait', '60'], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = Buffer.alloc(0);
  let said = '';
  bridge.stdout.on('data', (chunk: Buffer) => {
    out = Buffer.concat([out, chunk]);
  });
  bridge.stderr.on('data', (chunk: Buffer) => {
    said += String(chunk);
  });
  const ended = new Promise<number | null>((resolveEnd) => {
    bridge.once('exit', (code) => {
      resolveEnd(code);
    });
  });
  try {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { processId: null, rootPath: project, rootUri: pathToFileURL(project).href, capabilities: {} },
    });
    bridge.stdin.write(`Content-Length: ${String(Buffer.byteLength(body))}\r\n\r\n${body}`);
    const until = Date.now() + LSP_READY_TIMEOUT_MS;
    let messages = lspMessages(out);
    while (
      !messages.some((message) => message['id'] === 1) &&
      Date.now() < until &&
      bridge.exitCode === null
    ) {
      await delay(100);
      messages = lspMessages(out);
    }
    const answer = messages.find((message) => message['id'] === 1);
    assert.ok(answer !== undefined, `the editor answered initialize through the bridge: ${said}`);
    assert.equal(typeof get(answer, 'result', 'capabilities'), 'object', JSON.stringify(answer));
    assert.deepEqual(
      messages.filter((message) => message['method'] === 'gdscript_client/changeWorkspace'),
      [],
      'and answered it for this project',
    );
    bridge.stdin.end();
    assert.equal(await ended, 0, `the client ending its input ends the bridge: ${said}`);
  } finally {
    bridge.kill();
  }

  const elsewhere = mkdtempSync(join(tmpdir(), 'gdharness-lsp-elsewhere-'));
  try {
    writeFileSync(join(elsewhere, 'project.godot'), 'config_version=5\n');
    const refused = spawnSyncHidden(
      process.execPath,
      ['build/cli.js', 'lsp', elsewhere, '--port', String(lspPort), '--wait', '0'],
      { encoding: 'utf8', env, timeout: TOOL_TIMEOUT_MS },
    );
    assert.equal(refused.status, 1, refused.stderr);
    assert.equal(refused.stdout, '', 'nothing but LSP traffic goes to standard output');
    assert.match(
      refused.stderr,
      new RegExp(
        `no language server of .+ answered in 0 s\\.\\n {2}port ${String(lspPort)} \\(--port\\): The language server on port ${String(lspPort)} belongs to the editor of .+\\. No editor of .+ answers there\\.`,
      ),
      refused.stderr,
    );
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
}

async function testLanguageServer({ call, attempt, project }: Editor): Promise<void> {
  const sound = { projectPath: project, scriptPath: 'res://sound.gd' };

  const ready = Date.now() + LSP_READY_TIMEOUT_MS;
  let attempted = await attempt('script_diagnostics', sound);
  while (!attempted.ok && Date.now() < ready) {
    await delay(500);
    attempted = await attempt('script_diagnostics', sound);
  }
  if (!attempted.ok) {
    const symbols = await attempt('script_info', { ...sound, op: 'symbols' });
    assert.fail(
      `the language server never published diagnostics: ${attempted.text}\n` +
        `symbols ${symbols.ok ? 'answered' : 'was refused'}: ${symbols.text.slice(0, 400)}`,
    );
  }

  const clean = await call('script_diagnostics', sound);
  assert.equal(get(clean, 'clean'), true, 'a script that parses should come back clean');
  assert.equal(get(clean, 'errors'), 0);
  assert.equal(get(clean, 'warnings'), 0, 'and with no warnings on it either');
  assert.equal(get(clean, 'checkedBy'), 'language server', JSON.stringify(clean));
  const both = await call('script_diagnostics', {
    projectPath: project,
    scriptPath: ['res://sound.gd', 'res://broken.gd'],
  });
  assert.deepEqual(
    [get(both, 'scriptsChecked'), get(both, 'checkedBy')],
    [2, 'language server'],
    JSON.stringify(both),
  );

  const broken = await call('script_diagnostics', { projectPath: project, scriptPath: 'res://broken.gd' });
  assert.equal(get(broken, 'clean'), false, 'and a script that does not parse should not');
  assert.ok(asNumber(get(broken, 'errors'), 'errors') >= 1, 'with the errors counted');
  assert.match(
    asArray(get(broken, 'diagnostics'), 'diagnostics')
      .map((entry) => asString(get(entry, 'message'), 'message'))
      .join('\n'),
    /Expected parameter name/,
    'and the parser saying what it wanted',
  );

  const symbols = symbolNames(
    asArray(get(await call('script_info', { ...sound, op: 'symbols' }), 'symbols')),
  );
  for (const declared of ['ring', 'count', 'rang']) {
    assert.ok(symbols.includes(declared), `symbols should name ${declared}: ${symbols.join(', ')}`);
  }

  const brokenLines = asArray(get(broken, 'diagnostics'), 'diagnostics').map((entry) => get(entry, 'line'));
  assert.ok(brokenLines.includes(4), `the parse error is answered at line 4: ${JSON.stringify(broken)}`);

  const hover = await call('script_info', { ...sound, op: 'hover', line: 9, character: 7 });
  assert.match(
    text(get(hover, 'hover', 'contents', 'value')),
    /var count: int/,
    'hover should answer with the declaration under the cursor',
  );

  const narrowed = await call('script_info', { ...sound, op: 'completion', line: 10, character: 4 });
  const labels = asArray(get(narrowed, 'completions'), 'completions').map((entry) =>
    asString(get(entry, 'label'), 'label'),
  );
  assert.equal(get(narrowed, 'typed'), 'ra', JSON.stringify(narrowed));
  assert.ok(labels.includes('rang'), `completions should offer the script's own names: ${labels.join(', ')}`);
  assert.ok(
    labels.every((label) => label.toLowerCase().startsWith('ra')),
    `and only what starts with what was typed: ${labels.join(', ')}`,
  );
  assert.equal(get(narrowed, 'total'), labels.length, JSON.stringify(narrowed));

  const everything = await call('script_info', { ...sound, op: 'completion', line: 9, character: 2 });
  const offered = asArray(get(everything, 'completions'), 'completions');
  assert.equal(get(everything, 'typed'), undefined, JSON.stringify(get(everything, 'total')));
  assert.equal(offered.length, 100, `capped at a hundred: ${offered.length}`);
  assert.equal(
    asNumber(get(everything, 'omitted'), 'omitted'),
    asNumber(get(everything, 'total'), 'total') - 100,
    'with the rest counted',
  );

  writeFileSync(
    join(project, 'unseen_base.gd'),
    'class_name UnseenBase\nextends Node\n\nvar health: int = 3\n',
  );
  writeFileSync(join(project, 'unseen_child.gd'), 'extends UnseenBase\n\n\nfunc hit() -> void:\n\tself.\n');
  const child = {
    projectPath: project,
    scriptPath: 'res://unseen_child.gd',
    op: 'completion',
    line: 5,
    character: 7,
  };
  try {
    const blind = await call('script_info', child);
    assert.deepEqual(
      get(blind, 'unseenByEditor'),
      [{ className: 'UnseenBase', path: 'res://unseen_base.gd' }],
      JSON.stringify(blind),
    );
    assert.match(
      text(get(blind, 'unseenNote')),
      /^The editor cannot see UnseenBase yet, though its script declares it/,
    );
    await call('editor_rescan', { projectPath: project });
    const seen = await call('script_info', child);
    const offeredNow = asArray(get(seen, 'completions'), 'completions').map((entry) =>
      asString(get(entry, 'label'), 'label'),
    );
    assert.ok(
      offeredNow.includes('health'),
      `once scanned, the base's members are offered: ${offeredNow.join(', ')}`,
    );
    assert.equal(get(seen, 'unseenByEditor'), undefined, JSON.stringify(get(seen, 'unseenNote')));
  } finally {
    rmSync(join(project, 'unseen_base.gd'), { force: true });
    rmSync(join(project, 'unseen_child.gd'), { force: true });
    await call('editor_rescan', { projectPath: project });
  }
}

async function stackWithin(
  attempt: Editor['attempt'],
  what: string,
  reached: (frames: unknown[]) => boolean,
): Promise<unknown[]> {
  const deadline = Date.now() + GAME_STOP_TIMEOUT_MS;
  let frames: unknown[] = [];
  let said = '';
  while (!reached(frames) && Date.now() < deadline) {
    const stack = await attempt('debug_state', { op: 'stack' });
    said = stack.text;
    frames = stack.ok ? asArray(stack.answer, 'stackFrames') : [];
    if (!reached(frames)) await delay(500);
  }
  assert.ok(reached(frames), `${what}, and the adapter answered with: ${said}`);
  return frames;
}

async function testDebugging({ call, refusal, attempt, play, project }: Editor): Promise<void> {
  const mainScript = { projectPath: project, scriptPath: 'res://main.gd' };

  const noStack = await refusal('debug_state', { op: 'stack' });
  assert.match(noStack, /no debug session to answer for/, noStack);
  assert.match(noStack, /editor_run start/, `a stack with nothing playing names what starts one: ${noStack}`);
  assert.match(
    await refusal('debug_control', { op: 'continue' }),
    /no debug session to answer for/,
    'and so should a step asked for with nothing playing',
  );

  await call('debug_breakpoint', { ...mainScript, op: 'set', line: BREAK_LINE });

  const run = await play();
  assert.equal(get(run, 'through'), 'editor', 'the editor should be the one playing it');

  const frames = await stackWithin(
    attempt,
    'the game should stop at the breakpoint',
    (stack) => stack.length > 0,
  );
  assert.equal(get(frames[0], 'name'), '_ready', 'in the function the breakpoint is in');
  assert.equal(get(frames[0], 'line'), BREAK_LINE, 'on the line it was set on');

  const scopes = asArray(get(await call('debug_state', { op: 'variables' }), 'scopes'), 'scopes');
  assert.deepEqual(
    scopes.map((scope) => text(get(scope, 'name'))),
    ['Locals', 'Members', 'Globals'],
    'all three scopes should have arrived, not the empty list the first ask answers with',
  );
  const named = scopes.flatMap((scope) => asArray(get(scope, 'variables'), 'variables'));
  const total = named.find((variable) => text(get(variable, 'name')) === 'total');
  assert.ok(total, `total should be in scope at the breakpoint; saw ${JSON.stringify(named)}`);
  assert.match(text(get(total, 'value')), /\b4\b/, 'and should read as the 4 the line above worked out');
  const unnamed = await call('debug_state', { op: 'evaluate', expression: 'no_such_name' });
  assert.deepEqual(
    [get(unnamed, 'failed'), get(unnamed, 'note')],
    ["Invalid named index 'no_such_name' for base type Object", undefined],
    JSON.stringify(unnamed),
  );
  const reported = await call('editor_output', {});
  assert.ok(
    asArray(get(reported, 'entries'), 'entries').some(
      (entry) =>
        get(entry, 'raisedBy') === 'debug_state evaluate' &&
        text(get(entry, 'text')).includes('no_such_name'),
    ) && get(reported, 'errors') === 0,
    `the expression's error is the evaluate's: ${JSON.stringify(reported)}`,
  );

  const over = await call('debug_control', { op: 'step_over' });
  assert.equal(get(over, 'heldAgain'), true, `the step should stop the game again: ${JSON.stringify(over)}`);
  const overStack = asArray(get(over, 'stack'), 'stack');
  assert.ok(
    overStack.length > 0 && asNumber(get(overStack[0], 'line')) > BREAK_LINE,
    `the step's answer should have the game held past line ${BREAK_LINE}: ${JSON.stringify(over)}`,
  );

  // Godot's adapter implements req_next and req_stepIn and nothing for stepOut, so that request is never
  // answered.
  const into = await call('debug_control', { op: 'step_into' });
  const inside = asArray(get(into, 'stack'), 'stack');
  assert.equal(
    inside.length > 0 ? text(get(inside[0], 'name')) : '',
    '_twice',
    `step_into's answer should have the game inside the function that line calls: ${JSON.stringify(into)}`,
  );
  assert.ok(inside.length > 1, 'with the caller still under it on the stack');

  await call('debug_control', { op: 'continue' });

  const printed = Date.now() + GAME_STOP_TIMEOUT_MS;
  let adapter = '';
  while (!adapter.includes('the game said 4') && Date.now() < printed) {
    adapter = asArray(get(await call('debug_state', { op: 'output' }), 'output'), 'output')
      .map(text)
      .join('\n');
    if (!adapter.includes('the game said 4')) await delay(500);
  }
  assert.match(adapter, /the game said 4/, `the adapter should have the game's console: ${adapter}`);

  const output = await call('editor_output', {});
  assert.equal(get(output, 'through'), 'editor', 'the console should come from the editor session');
  const console_ = asArray(get(output, 'entries'), 'entries')
    .map((entry) => text(get(entry, 'text')))
    .join('\n');
  assert.match(console_, /the game said 4/, `and reach editor_output; it carried:\n${console_}`);

  assert.match(
    await refusal('debug_control', { op: 'pause' }),
    /A game the editor plays cannot be paused from here: Godot's debug adapter answers a pause by reporting the game stopped and leaving it running/,
    'a pause of an editor-played game is refused with the reason',
  );

  assert.match(
    await refusal('debug_control', { op: 'step_out' }),
    /A game the editor plays cannot be stepped out of a function from here: Godot's debug adapter implements no stepOut/,
    'step_out of an editor-played game is refused: the adapter never answers a stepOut request',
  );

  assert.match(
    await refusal('debug_state', { op: 'stack' }),
    /running, not stopped.*debug_breakpoint set/s,
    'a stack asked for while the game runs should say so and name what stops it',
  );

  await call('debug_breakpoint', { ...mainScript, op: 'remove', line: BREAK_LINE });
}

async function testRuntime({ call, refusal, attempt, project, lspPort, dapPort }: Editor): Promise<void> {
  const game = { projectPath: project };

  const reached = await attempt('runtime_inspect', { ...game, op: 'tree', nodePath: '/root' });
  assert.ok(reached.ok, `the game should be reachable over the runtime socket: ${reached.text}`);

  const tree = await call('runtime_inspect', { ...game, op: 'tree', nodePath: '/root', depth: 3 });
  const paths = JSON.stringify(tree);
  assert.match(paths, /Main/, 'the tree should carry the running scene');
  assert.match(paths, /Ticker/, 'and the nodes it made at runtime, which no .tscn has');

  const found = asArray(
    get(await call('runtime_inspect', { ...game, op: 'find', className: 'Timer' }), 'nodes'),
    'nodes',
  );
  assert.equal(found.length, 2, `find should answer with both timers: ${JSON.stringify(found)}`);

  const timed = asArray(
    get(
      await call('runtime_inspect', {
        ...game,
        op: 'find',
        className: 'Node',
        namePattern: '*e*',
        property: 'wait_time',
      }),
      'nodes',
    ),
    'nodes',
  );
  const waits = new Map(
    timed.map((node) => [
      text(get(node, 'name')),
      get(node, 'has_property') === true ? get(node, 'value') : null,
    ]),
  );
  assert.equal(
    waits.get('Ticker'),
    0.2,
    `Ticker's own wait should come back with it: ${JSON.stringify(timed)}`,
  );
  assert.equal(waits.get('Late'), 1, "and Late's, which is a different number on a node of the same class");
  assert.equal(waits.get('Panel'), null, 'a matched node without that property should not claim a value');
  assert.equal(
    get(
      timed.find((node) => text(get(node, 'name')) === 'Panel'),
      'has_property',
    ),
    false,
    'and should say plainly that it has not got it',
  );

  const rect = await call('runtime_inspect', { ...game, op: 'rect', nodePath: '/root/Main/Panel' });
  assert.equal(get(rect, 'canvas', 'size', 'x'), 320, 'rect should measure the control it was given');
  assert.equal(get(rect, 'canvas', 'position', 'y'), 20, 'and place it where the game put it');
  assert.equal(
    asString(get(rect, 'canvas', 'position', '_type')),
    'Vector2',
    `a vector off a running game is tagged: ${text(rect)}`,
  );

  const doubled = await call('runtime_inspect', {
    ...game,
    op: 'property',
    nodePath: '/root/Main',
    property: 'doubled',
  });
  assert.equal(get(doubled, 'value'), 8, 'property should read what _ready worked out');
  assert.equal(get(doubled, 'property'), 'doubled', 'and say which property it answered for');

  assert.match(
    await refusal('runtime_inspect', { ...game, op: 'property', nodePath: '/root/Main', property: 'nope' }),
    /has no property nope/,
    'a property that does not exist is refused',
  );

  const metrics = await call('runtime_inspect', { ...game, op: 'metrics', metrics: ['object_node_count'] });
  assert.deepEqual(
    Object.keys(asObject(get(metrics, 'data'))),
    ['object_node_count'],
    'metrics should answer with the ones named and no others',
  );
  assert.match(
    await refusal('runtime_inspect', { ...game, op: 'metrics', metrics: ['frames_per_second'] }),
    /Unknown metrics: frames_per_second/,
    'and refuse a name that is not one, rather than answering with everything',
  );

  assert.equal(
    get(
      await call('runtime_invoke', {
        ...game,
        op: 'call',
        nodePath: '/root/Main',
        method: 'stow',
        args: [7],
      }),
      'result',
    ),
    7,
    'a method should run in the game and answer with what it returned',
  );
  await call('runtime_invoke', { ...game, op: 'set', nodePath: '/root/Main', property: 'stash', value: 9 });
  assert.equal(
    get(
      await call('runtime_invoke', { ...game, op: 'call', nodePath: '/root/Main', method: 'peek' }),
      'result',
    ),
    9,
    'and the property set on it should be what the game reads back',
  );

  const frames = await call('runtime_wait', { ...game, op: 'frames', frames: 5 });
  assert.equal(get(frames, 'frames'), 5, 'waiting for frames should let that many pass');

  const signalled = await call('runtime_wait', {
    ...game,
    op: 'signal',
    nodePath: '/root/Main',
    signal: 'ticked',
    timeoutMs: 10_000,
  });
  assert.equal(get(signalled, 'fired'), true, 'waiting for a signal should catch it');
  assert.equal(typeof get(signalled, 'args', 0), 'number', 'and carry what it was emitted with');

  const until = await call('runtime_wait', {
    ...game,
    op: 'until',
    nodePath: '/root/Main',
    property: 'answer',
    value: 42,
    timeoutMs: 10_000,
  });
  assert.equal(get(until, 'met'), true, 'waiting for a property should answer when it reads that');
  assert.equal(get(until, 'value'), 42, 'and with what it read');

  const mismatched = await refusal('runtime_wait', {
    ...game,
    op: 'until',
    nodePath: '/root/Main',
    property: 'held',
    value: 'a timer is not a string',
    timeoutMs: 2000,
  });
  assert.match(mismatched, /cannot be compared/, `it says why it will not: ${mismatched}`);
  assert.match(mismatched, /Object/, `naming what the property holds: ${mismatched}`);
  assert.match(mismatched, /String/, `and what it was given: ${mismatched}`);

  assert.equal(
    get(await call('runtime_wait', { ...game, op: 'frames', frames: 2 }), 'frames'),
    2,
    'the game should still be drawing frames after a refused wait',
  );

  const unfittable = await refusal('runtime_invoke', {
    ...game,
    op: 'call',
    nodePath: '/root/Main',
    method: 'stow',
    args: [{ _type: 'Object', class: 'RefCounted' }],
  });
  assert.match(unfittable, /cannot be converted|takes int/, `a bad argument is refused: ${unfittable}`);

  const worded = await refusal('runtime_invoke', {
    ...game,
    op: 'call',
    nodePath: '/root/Main',
    method: 'get_child',
    args: ['not an index'],
  });
  assert.match(worded, /cannot be converted/, `a word where an index goes is refused: ${worded}`);
  assert.match(worded, /String/, `naming what arrived: ${worded}`);

  assert.equal(
    get(
      await call('runtime_invoke', {
        ...game,
        op: 'call',
        nodePath: '/root/Main',
        method: 'stow',
        args: ['7'],
      }),
      'result',
    ),
    7,
    'a number written as text is still a number',
  );

  const written = await refusal('runtime_invoke', {
    ...game,
    op: 'set',
    nodePath: '/root/Main',
    property: 'ticks',
    value: 'not a count',
  });
  assert.match(written, /cannot become one/, `a word where a count goes is refused: ${written}`);

  const impossible = await refusal('runtime_wait', {
    ...game,
    op: 'until',
    nodePath: '/root/Main',
    property: 'ticks',
    value: 'not a count',
    timeoutMs: 1500,
  });
  assert.match(impossible, /cannot become one/, `a wait that could never be met is refused: ${impossible}`);

  const mistyped = await refusal('runtime_wait', {
    ...game,
    op: 'until',
    nodePath: '/root/Main',
    property: 'tikcs',
    value: 1,
    timeoutMs: 1500,
  });
  assert.match(mistyped, /tikcs/, `the name nobody has is named: ${mistyped}`);
  assert.match(mistyped, /no property|has no/, `and said to be missing: ${mistyped}`);

  const both = await refusal('runtime_wait', {
    ...game,
    op: 'until',
    nodePath: '/root/Main',
    property: 'ticks',
    value: 1,
    says: 'Go',
    timeoutMs: 1500,
  });
  assert.match(both, /says or a property, not both/, `both at once is refused: ${both}`);
  assert.match(both, /ticks/, `naming the one that was going to be dropped: ${both}`);

  const said = await call('runtime_wait', {
    ...game,
    op: 'until',
    nodePath: '/root/Main',
    says: 'Go',
    timeoutMs: 1500,
  });
  assert.equal(get(said, 'met'), true, `the button's own text is on the screen: ${text(said)}`);

  const indexed = await call('runtime_invoke', {
    ...game,
    op: 'call',
    nodePath: '/root/Main',
    method: 'get_indexed',
    args: ['doubled'],
  });
  assert.equal(get(indexed, 'result'), 8, 'a string where a NodePath is wanted is still a NodePath');
  const numeric = await call('runtime_invoke', {
    ...game,
    op: 'call',
    nodePath: '/root/Main',
    method: 'stow',
    args: [3],
  });
  assert.equal(get(numeric, 'result'), 3, 'and a float where an int is wanted is still a number');

  const clicked = await call('runtime_input', { ...game, op: 'click', nodePath: '/root/Main/Press' });
  assert.equal(get(clicked, 'landed'), true, 'the click should reach the control it named');
  assert.equal(get(clicked, 'control_afterwards'), 'in_tree', 'which is still there afterwards');
  assert.equal(
    get(
      await call('runtime_invoke', { ...game, op: 'call', nodePath: '/root/Main', method: 'peek_clicks' }),
      'result',
    ),
    1,
    'and the game should have acted on it',
  );

  const where = await call('runtime_inspect', { ...game, op: 'rect', nodePath: '/root/Main/Press' });
  const centre = {
    x: asNumber(get(where, 'window', 'position', 'x')) + asNumber(get(where, 'window', 'size', 'x')) / 2,
    y: asNumber(get(where, 'window', 'position', 'y')) + asNumber(get(where, 'window', 'size', 'y')) / 2,
  };
  await call('runtime_input', { ...game, op: 'mouse_motion', ...centre });
  await call('runtime_input', { ...game, op: 'mouse_click', ...centre, pressed: true });
  await call('runtime_wait', { ...game, op: 'frames', frames: 1 });
  await call('runtime_input', { ...game, op: 'mouse_click', ...centre, pressed: false });
  await call('runtime_wait', { ...game, op: 'frames', frames: 2 });
  assert.equal(
    get(
      await call('runtime_invoke', { ...game, op: 'call', nodePath: '/root/Main', method: 'peek_clicks' }),
      'result',
    ),
    2,
    'a mouse button sent by position should press what is under it',
  );

  const injected = await call('runtime_input', {
    ...game,
    op: 'action',
    action: FIXTURE_ACTION,
    pressed: true,
  });
  assert.equal(get(injected, 'action'), FIXTURE_ACTION, 'an action should be injected by name');
  assert.equal(
    get(
      await call('runtime_invoke', { ...game, op: 'call', nodePath: '/root/Main', method: 'holding' }),
      'result',
    ),
    true,
    'and the game should read it as held',
  );
  await call('runtime_wait', { ...game, op: 'frames', frames: 2 });
  assert.equal(
    get(
      await call('runtime_invoke', { ...game, op: 'call', nodePath: '/root/Main', method: 'last_action' }),
      'result',
    ),
    FIXTURE_ACTION,
    'and the tree should have been handed the event',
  );
  await call('runtime_input', { ...game, op: 'action', action: FIXTURE_ACTION, pressed: false });

  const whole = await call('runtime_input', { ...game, op: 'action', action: FIXTURE_ACTION });
  assert.equal(get(whole, 'whole'), true, 'an action with no pressed should be the whole press');
  assert.equal(
    get(
      await call('runtime_invoke', { ...game, op: 'call', nodePath: '/root/Main', method: 'holding' }),
      'result',
    ),
    false,
    'and should leave nothing held',
  );
  await call('runtime_input', { ...game, op: 'key', keycode: 'Space' });
  await call('runtime_wait', { ...game, op: 'frames', frames: 2 });
  assert.equal(
    get(
      await call('runtime_invoke', { ...game, op: 'call', nodePath: '/root/Main', method: 'last_key' }),
      'result',
    ),
    SPACE_KEYCODE,
    'a key should arrive as the key it names',
  );

  assert.match(
    await refusal('runtime_input', { ...game, op: 'action', action: 'no_such_action' }),
    /Action not found/,
    'an action nothing declares should be refused rather than injected into nowhere',
  );
  assert.match(
    await refusal('runtime_input', { ...game, op: 'key', keycode: 'Ctrl-Alt-Nonsense' }),
    /^No key is called Ctrl-Alt-Nonsense\. .*such as "Space"/,
    'and so should a key name that is not one',
  );

  assert.match(
    await refusal('runtime_capture', game),
    /no window/,
    'a capture with nothing drawing should be refused, not answered with the last frame',
  );
  assert.match(
    await refusal('runtime_capture', { ...game, op: 'viewport', viewportPath: '/root/Main/Panel' }),
    /not a Viewport/,
    'and a viewport capture of something that is not one should say which mistake was made',
  );

  const status = await call('editor_status', {});
  assert.equal(get(status, 'editor', 'lspPort'), lspPort, 'the editor should say where it serves the LSP');
  assert.equal(get(status, 'editor', 'dapPort'), dapPort, 'and where its debug adapter is');
  assert.equal(
    get(status, 'game', 'playingInEditor', 'playing'),
    true,
    'the editor should say it is playing',
  );
  assert.match(
    text(get(status, 'game', 'playingInEditor', 'scene')),
    /main\.tscn/,
    'and which scene it has running',
  );

  await call('editor_run', { op: 'stop' });
}

async function testAPlayIsItsOwn({ call, attempt, refusal, play, project }: Editor): Promise<void> {
  await attempt('editor_run', { op: 'stop' });
  await play();
  const first = await call('editor_output', {});
  const transcript = get(first, 'transcript');
  assert.equal(typeof transcript, 'string', `a played run writes a transcript: ${JSON.stringify(first)}`);
  await call('editor_run', { op: 'stop' });
  const after = await hook(project, { op: 'playing' });
  assert.equal(
    get(after, 'playing'),
    false,
    `the editor holds the play over once the stop has answered: ${JSON.stringify(after)}`,
  );

  const started = await hook(project, { op: 'play' });
  assert.equal(
    get(started, 'playing'),
    true,
    `the hook should have started a play: ${JSON.stringify(started)}`,
  );
  try {
    const picked = await call('editor_output', {});
    assert.equal(get(picked, 'through'), 'editor', JSON.stringify(picked));
    assert.notEqual(
      get(picked, 'transcript'),
      transcript,
      `the play picked up is not given the earlier play's transcript: ${JSON.stringify(picked)}`,
    );
  } finally {
    await attempt('editor_run', { op: 'stop' });
  }

  await play();
  const before = get(await call('editor_output', {}), 'transcript');
  const swapped = await hook(project, { op: 'stop_then_play' });
  assert.deepEqual(
    [get(swapped, 'stopped'), get(swapped, 'playing')],
    [true, true],
    `the hook should have stopped through the addon and played: ${JSON.stringify(swapped)}`,
  );
  assert.equal(
    get(swapped, 'playAfter'),
    Number(get(swapped, 'playBefore')) + 1,
    `the play begun in the same frame is numbered when asked: ${JSON.stringify(swapped)}`,
  );
  try {
    const next = await call('editor_output', {});
    assert.notEqual(
      get(next, 'transcript'),
      before,
      `a play begun in the frame the addon stopped the last one is its own: ${JSON.stringify(next)}`,
    );
  } finally {
    await attempt('editor_run', { op: 'stop' });
  }

  await call('project_settings', {
    projectPath: project,
    op: 'set',
    setting: 'application/run/main_scene',
    value: 'res://gone.tscn',
  });
  try {
    assert.match(
      await refusal('editor_run', { projectPath: project }),
      /The main scene, res:\/\/gone\.tscn, is not there/,
    );
  } finally {
    await call('project_settings', {
      projectPath: project,
      op: 'set',
      setting: 'application/run/main_scene',
      value: 'res://main.tscn',
    });
  }
}

async function testNoDebuggerSessionIsActiveWithNoGame({ attempt, project }: Editor): Promise<void> {
  await attempt('editor_run', { op: 'stop' });
  const read = await hook(project, { op: 'active_session' });
  assert.equal(get(read, 'session'), -1, JSON.stringify(read));
}

async function testAPlayedGameIsProfiled({ call, attempt, play, project }: Editor): Promise<void> {
  await attempt('editor_run', { op: 'stop' });
  const twice = async (times: number): Promise<void> => {
    for (let round = 0; round < times; round += 1) {
      await call('runtime_invoke', {
        projectPath: project,
        op: 'call',
        nodePath: '/root/Main',
        method: '_twice',
        args: [round],
      });
    }
  };
  const callsOfTwice = async (expected: number): Promise<number> => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const profile = await call('editor_run', { op: 'profile', limit: 100 });
      const row = asArray(get(profile, 'functions')).find((one) => get(one, 'function') === '_twice');
      const calls = row === undefined ? 0 : asNumber(get(row, 'calls'), 'calls');
      if (calls >= expected || Date.now() >= deadline) {
        return calls;
      }
      await delay(250);
    }
  };
  try {
    const started = await play({ profile: true, engineCalls: true });
    assert.match(
      String(get(started, 'profile', 'totals')),
      /^On from the game's start, through the editor's debugger session\./,
      `the start says the profiler is on, and whose: ${JSON.stringify(started)}`,
    );
    assert.equal(get(started, 'profile', 'on'), true, JSON.stringify(started));
    const held = await hook(project, { op: 'profile_held' });
    assert.deepEqual(
      [get(held, 'profiled'), get(held, 'frameFunctions'), get(held, 'engineCalls')],
      [true, frameFunctionsFor(queuedMessagesOf(readFileSync(join(project, 'project.godot'), 'utf8'))), true],
      `the profiler went on with the cap the server asked for: ${JSON.stringify(held)}`,
    );
    await twice(25);
    assert.equal(
      await callsOfTwice(26),
      26,
      "every call of a play profiled from its start, _ready's own included",
    );
    const first = await call('editor_run', { op: 'profile', limit: 100 });
    assert.equal(get(first, 'through'), 'editor', JSON.stringify(first));
    assert.equal(get(first, 'connected'), true, JSON.stringify(first));
    assert.ok(
      asNumber(get(first, 'frames'), 'frames') > 0,
      `frames reached the editor: ${JSON.stringify(first)}`,
    );

    const asked = Date.now();
    await attempt('runtime_invoke', {
      projectPath: project,
      op: 'call',
      nodePath: '/root/Main',
      method: 'leave',
    });
    let gone = -1;
    while (Date.now() - asked < 10_000) {
      if (get(await call('editor_status', {}), 'game', 'playingInEditor', 'playing') === false) {
        gone = Date.now() - asked;
        break;
      }
      await delay(50);
    }
    const whole = await call('editor_run', { op: 'profile', limit: 100 });
    assert.equal(get(whole, 'complete'), true, `the totals arrived: ${JSON.stringify(whole)}`);
    const ready = asArray(get(whole, 'functions')).find((one) => get(one, 'function') === '_ready');
    assert.ok(
      asNumber(get(ready, 'engineMs'), `_ready's add_child calls are engine time: ${JSON.stringify(whole)}`) >
        0,
      JSON.stringify(whole),
    );
    assert.ok(
      gone >= 0 && gone < 2000,
      `the game left ${gone}ms after it was asked to, so the editor answered its word that the totals were sent`,
    );

    await attempt('editor_run', { op: 'stop' });
    await play();
    await twice(5);
    const switched = await call('editor_run', { op: 'profile' });
    assert.equal(
      get(switched, 'started'),
      true,
      `asking switches the profiler on: ${JSON.stringify(switched)}`,
    );
    assert.match(
      String(get(switched, 'note')),
      /switched on now.*its first frame has arrived/,
      JSON.stringify(switched),
    );
    assert.equal(
      get(await hook(project, { op: 'profile_held' }), 'frameFunctions'),
      frameFunctionsFor(queuedMessagesOf(readFileSync(join(project, 'project.godot'), 'utf8'))),
      'and with the cap the server asked for, as the armed start had',
    );
    await twice(10);
    assert.equal(await callsOfTwice(10), 10, 'only the calls after the profiler went on');
    const untimed = await call('editor_run', { op: 'profile', limit: 100 });
    assert.deepEqual(
      asArray(get(untimed, 'functions')).filter((one) => get(one, 'engineMs') !== undefined),
      [],
      `no row has engineMs without engineCalls: ${JSON.stringify(untimed)}`,
    );
    assert.match(String(get(untimed, 'note')), /engineCalls: true/, JSON.stringify(untimed));
  } finally {
    await attempt('editor_run', { op: 'stop' });
  }
}

async function testAnEditDoesNotReachTheRunningGame({ call, attempt, play, project }: Editor): Promise<void> {
  await attempt('editor_run', { op: 'stop' });
  const game = { projectPath: project };
  const source = join(project, 'main.gd');
  const before = readFileSync(source, 'utf8');
  const asked = { ...game, op: 'call', nodePath: '/root/Main', method: '_twice', args: [4] };
  try {
    await play();
    assert.equal(
      get(await call('runtime_invoke', asked), 'result'),
      8,
      'the running game should answer from the code it started with',
    );

    const changed = before.replace('\treturn n * 2', '\treturn n * 3');
    assert.notEqual(changed, before, 'the fixture should still hold the line this rewrites');
    writeFileSync(source, changed);
    const searched = await call('project_search', {
      projectPath: project,
      query: 'return n * 3',
      fileTypes: ['gd'],
    });
    assert.match(
      text(searched),
      /main\.gd/,
      `the edit should be on disk where the tools read it: ${text(searched)}`,
    );

    await delay(3000);

    assert.equal(
      get(await call('runtime_invoke', asked), 'result'),
      8,
      'and should still answer from it after the file under it changed',
    );

    await call('editor_run', { op: 'stop' });
    await play();
    assert.equal(
      get(await call('runtime_invoke', asked), 'result'),
      12,
      'a game started after the edit should answer from the edited file',
    );
  } finally {
    writeFileSync(source, before);
    await attempt('editor_run', { op: 'stop' });
  }
}

async function testTheDebuggerGetsAPortOfItsOwn({ call, attempt, play }: Editor): Promise<void> {
  await attempt('editor_run', { op: 'stop' });

  try {
    const took = asNumber(get(await play(), 'debugPort'), 'debugPort');
    assert.notEqual(took, SHARED_DEBUGGER_PORT, 'the editor should not play on the shared default');
    assert.ok(took > 0 && took <= 65535, `and what it took should be a port: ${took}`);
    assert.equal(
      get(await call('editor_status', {}), 'editor', 'debugPort'),
      took,
      'and the editor should report the one it is on',
    );

    const deadline = Date.now() + GAME_STOP_TIMEOUT_MS;
    let said = '';
    while (!said.includes('the game said 4') && Date.now() < deadline) {
      said += (await attempt('editor_output', {})).text;
      if (!said.includes('the game said 4')) await delay(500);
    }
    assert.match(said, /the game said 4/, `the console should reach the editor: ${said}`);
  } finally {
    await attempt('editor_run', { op: 'stop' });
  }
}

async function testTheGameIsHandedItsOwnArguments({ call, attempt, play, project }: Editor): Promise<void> {
  await attempt('editor_run', { op: 'stop' });

  try {
    const run = await play({ headless: true, args: ['--fixture-flag=7', '--quiet'] });
    assert.equal(
      get(run, 'through'),
      'gdharness',
      `a run with arguments should be started here: ${JSON.stringify(run)}`,
    );
    assert.match(
      text(get(run, 'message')),
      /Its debugger is the keeper holding it rather than the editor/,
      'and the answer should say what its debugger is, since the editor is not holding it',
    );

    const given = await call('runtime_invoke', {
      projectPath: project,
      op: 'call',
      nodePath: '/root/Main',
      method: 'given_args',
    });
    const whole = await call('runtime_invoke', {
      projectPath: project,
      op: 'call',
      nodePath: '/root/Main',
      method: 'given_command_line',
    });
    assert.deepEqual(
      asArray(get(given, 'result'), 'result'),
      ['--fixture-flag=7', '--quiet'],
      `the game should be handed what the caller asked for, and its command line was ${JSON.stringify(whole)}`,
    );

    const refused = await attempt('editor_run', { projectPath: project, args: [7] });
    assert.match(
      refused.text,
      /editor_run takes args\[0\] as string, not 7\./,
      `arguments that are not strings should be refused: ${refused.text}`,
    );
  } finally {
    await attempt('editor_run', { op: 'stop' });
  }
}

async function testAPlayedRunsConsoleArrivesOnItsOwn({ call, play, project }: Editor): Promise<void> {
  await play();

  const started = Date.now();
  const until = started + GAME_STOP_TIMEOUT_MS;
  let said = '';
  while (!said.includes('the game said 4') && Date.now() < until) {
    const output = await call('editor_output', {});
    said = asArray(get(output, 'entries'), 'entries')
      .map((entry) => text(get(entry, 'text')))
      .join('\n');
    if (!said.includes('the game said 4')) await delay(500);
  }
  const waited = Date.now() - started;
  assert.match(said, /the game said 4/, `the console should reach editor_output: ${said}`);
  console.log(`  an editor-played run's first line reached editor_output in ${waited}ms`);
  assert.ok(waited < 15_000, `and without a wait nobody would sit through: ${waited}ms`);

  await call('runtime_invoke', {
    projectPath: project,
    op: 'call',
    nodePath: '/root/Main',
    method: 'announce',
  });
  await delay(1000);

  await play();
  const second = Date.now() + GAME_STOP_TIMEOUT_MS;
  let lines: string[] = [];
  while (!lines.some((line) => line.includes('the game said 4')) && Date.now() < second) {
    lines = asArray(get(await call('editor_output', {}), 'entries'), 'entries').map((entry) =>
      text(get(entry, 'text')),
    );
    if (!lines.some((line) => line.includes('the game said 4'))) await delay(500);
  }
  assert.ok(
    lines.some((line) => line.includes('the game said 4')),
    `the second run's own console should be there: ${lines.join('\n')}`,
  );
  assert.equal(
    lines.filter((line) => line.includes('the first run said its piece')).length,
    0,
    `and the run before it should not be:\n${lines.join('\n')}`,
  );

  const running = await call('editor_output', {});
  const path = text(get(running, 'transcript'));
  assert.ok(path.length > 0, `an editor-played run should name its transcript: ${text(running)}`);
  const atFirst = statSync(path).size;
  await call('runtime_invoke', {
    projectPath: project,
    op: 'call',
    nodePath: '/root/Main',
    method: 'announce',
  });
  const grown = Date.now() + 15_000;
  let after = atFirst;
  while (after === atFirst && Date.now() < grown) {
    await delay(250);
    after = statSync(path).size;
  }
  assert.ok(after > atFirst, `the file should grow with the run, not with the polling: ${atFirst}`);
  assert.match(readFileSync(path, 'utf8'), /the first run said its piece/, 'and hold what was printed');

  const asked = await call('editor_output', { cpu: true });
  const pid = asNumber(get(asked, 'pid'), 'a played game that announced is named by that number');
  const status = await call('editor_status', {});
  assert.equal(pid, asNumber(get(status, 'game', 'runtimes', 0, 'pid')));
  assert.equal(
    get(status, 'game', 'runtimes', 0, 'editorPid'),
    asNumber(get(status, 'editor', 'editorPid'), 'the editor should say which process it is'),
    `the played game announces the editor that played it: ${text(status)}`,
  );
  const cpuSeconds = get(asked, 'cpuSeconds');
  assert.ok(
    (typeof cpuSeconds === 'number' && cpuSeconds >= 0) ||
      text(get(asked, 'note')).includes('this platform would not say what the run has used'),
    `and asked by it: ${text(asked)}`,
  );

  const before = await call('editor_status', {});
  const announced = asArray(get(before, 'game', 'runtimes')).map((one) => asNumber(get(one, 'pid')));
  assert.equal(announced.length, 1, `one game should be announced before the stop: ${text(before)}`);
  const ended = await call('editor_run', { op: 'stop' });
  assert.equal(get(ended, 'stopped'), true, `the run should stop: ${text(ended)}`);
  assert.equal(
    get(ended, 'endedPid'),
    announced[0],
    `an editor-played run is named by the process its game announced: ${text(ended)}`,
  );
  assert.match(
    text(get(ended, 'note')),
    /is not the editor's to stop and was not signalled\. andChildren ends/,
    `and what a stop does not reach is said, with the argument that reaches it: ${text(ended)}`,
  );
}

async function testAnErrorTheGameBrokeOnIsReported({ call, attempt, play, project }: Editor): Promise<void> {
  const game = { projectPath: project };
  await play();
  const reached = await attempt('runtime_inspect', { ...game, op: 'tree', nodePath: '/root' });
  assert.ok(reached.ok, `the game should be answering before it is broken: ${reached.text}`);

  const clean = await call('editor_output', {});
  assert.equal(get(clean, 'clean'), true, 'a game that has not broken should read as clean');
  assert.equal(get(clean, 'heldAt'), null, 'and as held nowhere');

  await attempt('runtime_invoke', {
    ...game,
    op: 'call',
    nodePath: '/root/Main',
    method: 'break_on_purpose',
  });

  const broke = Date.now() + GAME_STOP_TIMEOUT_MS;
  let output = await call('editor_output', {});
  while (get(output, 'clean') !== false && Date.now() < broke) {
    await delay(500);
    output = await call('editor_output', {});
  }
  assert.equal(
    get(output, 'clean'),
    false,
    `a game broken on an error is not a clean run: ${JSON.stringify(output)}`,
  );
  assert.equal(
    asNumber(get(output, 'errors')),
    1,
    `and the error is counted once: ${JSON.stringify(output)}`,
  );

  const said = asArray(get(output, 'entries'), 'entries').filter(
    (entry) => text(get(entry, 'severity')) === 'error',
  );
  assert.equal(said.length, 1, `the error should be one entry: ${JSON.stringify(output)}`);
  assert.equal(
    text(get(said[0], 'source')),
    'transcript',
    "the game's own report, read through the transcript",
  );
  assert.match(
    text(get(said[0], 'text')),
    /null/i,
    `carrying the engine's own words: ${JSON.stringify(said)}`,
  );
  assert.match(
    asArray(get(said[0], 'detail')).map(text).join('\n'),
    /at: break_on_purpose \(res:\/\/main\.gd:\d+\)/,
    `and where it broke: ${JSON.stringify(said)}`,
  );

  assert.equal(get(output, 'heldAt', 'reason'), 'exception', 'and the console says it is held');
  const status = await call('editor_status', {});
  assert.equal(
    get(status, 'game', 'heldAt', 'reason'),
    'exception',
    `and editor_status says the same about the same run: ${text(status)}`,
  );

  const asked = Date.now();
  const refused = await attempt('runtime_inspect', { ...game, op: 'tree', nodePath: '/root' });
  const waited = Date.now() - asked;
  assert.equal(refused.ok, false, `a runtime call to a held game is refused: ${refused.text}`);
  assert.match(refused.text, /held by the editor's debugger, on an error: .*null/i, refused.text);
  assert.match(refused.text, /debug_control continue lets it go/, refused.text);
  assert.ok(waited < 5000, `and refused at once rather than after the runtime timeout: ${waited}ms`);

  const counted = asNumber(get(output, 'errors'));
  assert.equal(
    asNumber(get(await call('editor_output', {}), 'errors')),
    counted,
    'and one error stays one error however often the console is read',
  );

  await call('editor_run', { op: 'stop' });
}

async function ticksWithin(attempt: Editor['attempt'], project: string, what: string): Promise<void> {
  const deadline = Date.now() + GAME_STOP_TIMEOUT_MS;
  let ticked = 0;
  let said = '';
  while (ticked === 0 && Date.now() < deadline) {
    const asked = await attempt('runtime_inspect', {
      projectPath: project,
      op: 'property',
      nodePath: '/root/Main',
      property: 'ticks',
    });
    said = asked.text;
    const value = asked.ok ? get(asked.answer, 'value') : 0;
    ticked = typeof value === 'number' ? value : 0;
    if (ticked === 0) await delay(500);
  }
  assert.ok(ticked > 0, `${what}: ${said}`);
}

async function testAnAdapterIsBoundAgainInPlace({ call, project, dapPort }: Editor): Promise<void> {
  const mainScript = { projectPath: project, scriptPath: 'res://main.gd' };
  await call('debug_breakpoint', { ...mainScript, op: 'set', line: BREAK_LINE });

  const rebound = await call('editor_launch', { op: 'rebind' });
  assert.deepEqual(
    [get(rebound, 'rebound'), get(rebound, 'dapListening'), get(rebound, 'lspListening')],
    [true, true, true],
    `the adapter is started again and listens: ${text(rebound)}`,
  );
  assert.deepEqual(
    asArray(get(rebound, 'serversSaid'), 'serversSaid').map(String),
    ['--- Debug adapter server stopped ---', `--- Debug adapter server started on port ${dapPort} ---`],
    `Godot says it stopped the adapter and started it again on the same port: ${text(rebound)}`,
  );

  const onlooker = new GodotDAPClient(dapPort);
  await onlooker.initialize();
  await onlooker.abandon();
  const again = await call('debug_breakpoint', { ...mainScript, op: 'set', line: BREAK_LINE });
  assert.deepEqual(
    get(again, 'held'),
    [{ scriptPath: 'res://main.gd', lines: [BREAK_LINE] }],
    `and the server's next call goes through it: ${text(again)}`,
  );
  await call('debug_breakpoint', { ...mainScript, op: 'remove', line: BREAK_LINE });
}

async function testABreakpointHoldsForEveryPlay({
  call,
  attempt,
  play,
  project,
  dapPort,
}: Editor): Promise<void> {
  const mainScript = { projectPath: project, scriptPath: 'res://main.gd' };
  const one = [{ scriptPath: 'res://main.gd', lines: [BREAK_LINE] }];
  const set = await call('debug_breakpoint', { ...mainScript, op: 'set', line: BREAK_LINE });
  assert.deepEqual(get(set, 'held'), one, `the set answer lists what is held: ${text(set)}`);

  const status = await call('editor_status', {});
  assert.equal(
    get(status, 'editor', 'syncsBreakpoints'),
    true,
    `the editor keeps its breakpoints: ${text(status)}`,
  );
  assert.equal(
    get(status, 'editor', 'hidden'),
    process.env['GDHARNESS_WINDOWED_EDITOR'] !== '1',
    `the editor says whether it has a window: ${text(status)}`,
  );
  assert.equal(
    get(status, 'editor', 'breakpointsAtRisk'),
    undefined,
    `so nothing is said against it: ${text(status)}`,
  );
  const onlooker = new GodotDAPClient(dapPort);
  await onlooker.initialize();
  const toldOf = (): boolean =>
    onlooker
      .breakpointsInEditor()
      .some((file) => file.scriptPath.endsWith('main.gd') && file.lines.includes(BREAK_LINE));
  const patience = Date.now() + 5000;
  while (!toldOf() && Date.now() < patience) {
    await delay(50);
  }
  assert.ok(
    toldOf(),
    `a session opening is told the breakpoint rather than clearing it: ${JSON.stringify(onlooker.breakpointsInEditor())}`,
  );
  await onlooker.abandon();

  // The adapter echoes a set with forward slashes where this server names the file with backslashes on
  // Windows.
  const again = await call('debug_breakpoint', { ...mainScript, op: 'set', line: BREAK_LINE });
  assert.deepEqual(get(again, 'held'), one, `a second set holds the same line: ${text(again)}`);
  assert.deepEqual(
    get(again, 'setInEditor'),
    [],
    `and the line set here is not the editor's own as well: ${text(again)}`,
  );

  const gutterLine = BREAK_LINE - 1;
  const gutter = new GodotDAPClient(dapPort);
  const watcher = new GodotDAPClient(dapPort);
  const watched = (): boolean =>
    watcher
      .breakpointsInEditor()
      .some((file) => file.lines.includes(gutterLine) && file.scriptPath.endsWith('main.gd'));
  try {
    await gutter.initialize();
    await watcher.initialize();
    // The adapter names the file by its real path: macOS reaches the temporary directory through /var where
    // the engine has /private/var.
    const godotsPath = text(get(again, 'breakpoints', 0, 'source', 'path'));
    await gutter.setBreakpoint(godotsPath, gutterLine);
    const heard = Date.now() + 5000;
    while (!watched() && Date.now() < heard) {
      await delay(50);
    }
    assert.ok(
      watched(),
      `the adapter tells every session of the gutter's line: ${JSON.stringify(watcher.breakpointsInEditor())}`,
    );
    await delay(1000);
    const theirs = [{ scriptPath: 'res://main.gd', lines: [gutterLine] }];
    const listed = await call('debug_breakpoint', { ...mainScript, op: 'set', line: BREAK_LINE });
    assert.deepEqual(
      get(listed, 'setInEditor'),
      theirs,
      `the gutter's line is listed as the editor's own: ${text(listed)}`,
    );
    await delay(1000);
    assert.ok(
      watched(),
      `and a set from here left it in place: ${JSON.stringify(watcher.breakpointsInEditor())}`,
    );

    await gutter.removeBreakpoint(godotsPath, BREAK_LINE);
    const offAt = Date.now() + 5000;
    while (readBreakpointNote(project).length > 0 && Date.now() < offAt) {
      await delay(100);
    }
    assert.deepEqual(
      readBreakpointNote(project),
      [],
      'a line of ours clicked off in the gutter is no longer held',
    );
    await gutter.removeBreakpoint(godotsPath, gutterLine);
  } finally {
    await gutter.abandon();
    await watcher.abandon();
  }
  const back = await call('debug_breakpoint', { ...mainScript, op: 'set', line: BREAK_LINE });
  assert.deepEqual(get(back, 'held'), one, `set again for the plays: ${text(back)}`);
  assert.deepEqual(get(back, 'setInEditor'), [], `with the gutter's line gone: ${text(back)}`);

  const first = await play({ headless: true });
  assert.deepEqual(
    get(first, 'breakpoints'),
    one,
    `the start says what the game was told to stop on: ${text(first)}`,
  );
  await stackWithin(attempt, 'the first play stops at the breakpoint', (stack) => stack.length > 0);
  await call('debug_control', { op: 'continue' });
  await call('editor_run', { op: 'stop' });

  const second = await play({ headless: true });
  assert.deepEqual(get(second, 'breakpoints'), one, `the second start says the same: ${text(second)}`);
  await stackWithin(attempt, 'the second play stops at the same breakpoint', (stack) => stack.length > 0);
  await call('debug_control', { op: 'continue' });

  const removed = await call('debug_breakpoint', { ...mainScript, op: 'remove', line: BREAK_LINE });
  assert.deepEqual(get(removed, 'held'), [], `removing it empties the set: ${text(removed)}`);
  await call('editor_run', { op: 'stop' });

  const third = await play({ headless: true });
  assert.equal(get(third, 'breakpoints'), undefined, `a play with nothing held says nothing: ${text(third)}`);
  await ticksWithin(attempt, project, 'and runs through the line the breakpoint was on');
  await call('editor_run', { op: 'stop' });
}

async function testEditorRestart({ call, refusal, project }: Editor): Promise<void> {
  const before = get(await call('editor_status', {}), 'editor');
  assert.equal(
    get(before, 'addonVersion'),
    SERVER_VERSION,
    'the editor should report the version of the addon it loaded',
  );
  assert.equal(get(before, 'addonIsStale'), false, 'which is the one this server ships');
  assert.equal(typeof get(before, 'editorPid'), 'number', 'and say which process it is');

  assert.match(
    await refusal('editor_launch', { projectPath: project, op: 'open' }),
    /already connected.*editor_launch restart/s,
    'opening a second editor should be refused while one is connected',
  );

  assert.match(
    await refusal('editor_launch', { op: 'restart' }),
    /headless/,
    'a headless editor should refuse to restart, and say why',
  );

  const after = get(await call('editor_status', {}), 'editor');
  assert.equal(get(after, 'connected'), true, 'and still be there afterwards');
  assert.equal(
    get(after, 'editorPid'),
    get(before, 'editorPid'),
    'as the same process, since a refused restart must not have restarted anything',
  );
}

async function testAnEvaluateNamesAGlobalClassThatDoesNotParse({
  call,
  refusal,
  attempt,
  play,
  project,
}: Editor): Promise<void> {
  const peek = { projectPath: project, scriptPath: 'res://peek.gd' };
  const files = ['shattered.gd', 'peek.gd', 'peek.tscn'];
  writeFileSync(
    join(project, 'shattered.gd'),
    'class_name Shattered\nextends Node\n\n\nfunc _ready() -> void:\n\tvar missing: int = undefined_name + 1\n\tprint(missing)\n',
  );
  writeFileSync(
    join(project, 'peek.gd'),
    'extends Node\n\n\nfunc _ready() -> void:\n\tvar seen: int = 1\n\tvar nothing: Object = null\n\tnothing.call("go", seen)\n',
  );
  writeFileSync(
    join(project, 'peek.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://peek.gd" id="1"]\n\n' +
      '[node name="Peek" type="Node"]\nscript = ExtResource("1")\n',
  );
  await call('editor_rescan', { projectPath: project });
  const unreadable =
    /so loaded res:\/\/shattered\.gd, which does not parse\. Until the game next stops, the engine answers every frame's variables with none/;
  try {
    await call('debug_breakpoint', { ...peek, op: 'set', line: 6 });
    await play({ scene: 'res://peek.tscn' });
    await stackWithin(attempt, 'the game should stop at the breakpoint', (stack) => stack.length > 0);

    const evaluated = await call('debug_state', { op: 'evaluate', expression: 'seen' });
    assert.equal(get(evaluated, 'value'), '1', JSON.stringify(evaluated));
    assert.match(text(get(evaluated, 'note')), unreadable, JSON.stringify(evaluated));
    const stack = asArray(await call('debug_state', { op: 'stack' }), 'stackFrames');
    assert.equal(get(stack[0], 'line'), 6, JSON.stringify(stack));
    for (const args of [{ op: 'variables' }, { op: 'evaluate', expression: 'seen' }]) {
      assert.match(await refusal('debug_state', args), unreadable, `${args.op} is refused with the reason`);
    }

    const over = await call('debug_control', { op: 'step_over' });
    assert.equal(get(over, 'heldAgain'), true, JSON.stringify(over));
    const again = await call('debug_state', { op: 'evaluate', expression: 'seen' });
    assert.deepEqual([get(again, 'value'), get(again, 'note')], ['1', undefined], JSON.stringify(again));

    await call('debug_control', { op: 'continue' });
    const broke = Date.now() + GAME_STOP_TIMEOUT_MS;
    let output = await call('editor_output', {});
    while (get(output, 'heldAt', 'reason') !== 'exception' && Date.now() < broke) {
      await delay(500);
      output = await call('editor_output', {});
    }
    assert.equal(
      get(output, 'heldAt', 'reason'),
      'exception',
      `the null call broke the game: ${JSON.stringify(output)}`,
    );
    const entries = asArray(get(output, 'entries'), 'entries');
    const errors = entries.filter((entry) => get(entry, 'severity') === 'error');
    assert.ok(
      errors.length === 1 && /null/i.test(text(get(errors[0], 'text'))),
      `the null call is the run's one error: ${JSON.stringify(output)}`,
    );
    assert.ok(
      entries.some(
        (entry) =>
          get(entry, 'severity') === 'info' &&
          get(entry, 'raisedBy') === 'debug_state evaluate' &&
          text(get(entry, 'text')).startsWith('Parse Error: Identifier "undefined_name"'),
      ),
      `the parse error is the evaluate's: ${JSON.stringify(output)}`,
    );
  } finally {
    await attempt('debug_breakpoint', { ...peek, op: 'remove', line: 6 });
    await attempt('editor_run', { projectPath: project, op: 'stop' });
    for (const file of files) {
      rmSync(join(project, file), { force: true });
    }
    await call('editor_rescan', { projectPath: project });
  }
}

async function timedCase(name: string, run: () => Promise<void>): Promise<void> {
  const began = performance.now();
  await run();
  console.log(`${name} took ${((performance.now() - began) / 1000).toFixed(1)}s`);
}

async function main(): Promise<void> {
  syncSharedGdscript();
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT'] === '1') {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and no Godot answered --version.');
    }
    console.log('editor tests skipped (no Godot found)');
    return;
  }

  const CASES: [string, (editor: Editor) => Promise<void>][] = [
    ['testSceneNodes', testSceneNodes],
    [
      'testAWriteBesideAViewportTextureSaysNothingOfItsPath',
      testAWriteBesideAViewportTextureSaysNothingOfItsPath,
    ],
    ['testALargeValueCrossesTheEditorsSocket', testALargeValueCrossesTheEditorsSocket],
    ['testABranchIsSavedAsItsOwnScene', testABranchIsSavedAsItsOwnScene],
    ['testValuesSurviveBeingRead', testValuesSurviveBeingRead],
    ['testAValueTheSceneCannotHoldIsRefused', testAValueTheSceneCannotHoldIsRefused],
    ['testAPathWritesOneComponent', testAPathWritesOneComponent],
    ['testSceneSignals', testSceneSignals],
    ['testSceneAnimation', testSceneAnimation],
    ['testResources', testResources],
    ['testABuiltInResourceIsReadWithWhatItHolds', testABuiltInResourceIsReadWithWhatItHolds],
    [
      'testAThemeBaseTheEngineRefusesIsRefusedWithItsReasonInTheEditor',
      testAThemeBaseTheEngineRefusesIsRefusedWithItsReasonInTheEditor,
    ],
    ['testResourcesOnNodes', testResourcesOnNodes],
    ['testAWriteKeepsWhatTheSceneComesFrom', testAWriteKeepsWhatTheSceneComesFrom],
    ['testAHeldSceneIsWrittenFromItsFile', testAHeldSceneIsWrittenFromItsFile],
    ['testAMoveBringsTheEditorAlong', testAMoveBringsTheEditorAlong],
    ['testAnEditInTheEditorIsKept', testAnEditInTheEditorIsKept],
    ['testASetIsReadBack', testASetIsReadBack],
    ['testAWriteWaitsForTheEditorsScan', testAWriteWaitsForTheEditorsScan],
    ['testAScanWaitsOutAProgressTask', testAScanWaitsOutAProgressTask],
    ['testSignalsAreTheFilesOwn', testSignalsAreTheFilesOwn],
    ['testAnimationEditsLandWhereKept', testAnimationEditsLandWhereKept],
    ['testTilesDrawWhatTheyName', testTilesDrawWhatTheyName],
    ['testABakeReadsOnlyItsOwnScene', testABakeReadsOnlyItsOwnScene],
    ['testAWriteThroughTheEditorBehindALinkOutIsRefused', testAWriteThroughTheEditorBehindALinkOutIsRefused],
    ['testAKinSceneThatIsAFileLinkKeepsItsLink', testAKinSceneThatIsAFileLinkKeepsItsLink],
    ['testAChangeOfTypeThroughAFileLinkKeepsTheLink', testAChangeOfTypeThroughAFileLinkKeepsTheLink],
    [
      'testAConnectionPutBackThroughAFileLinkKeepsTheLink',
      testAConnectionPutBackThroughAFileLinkKeepsTheLink,
    ],
    ['testASaveThroughAFileLinkToAnotherNameIsMade', testASaveThroughAFileLinkToAnotherNameIsMade],
    ['testACreateMakesWhatWasAsked', testACreateMakesWhatWasAsked],
    ['testEditorRescan', testEditorRescan],
    ['testAReimportGoesThroughTheEditor', testAReimportGoesThroughTheEditor],
    ['testAReimportTakesInFilesTheEditorHasNotSeen', testAReimportTakesInFilesTheEditorHasNotSeen],
    ['testARunImportsThroughTheEditorFirst', testARunImportsThroughTheEditorFirst],
    ['testAClassTheEditorCannotSee', testAClassTheEditorCannotSee],
    ['testACreatedClassIsOneTheEditorSees', testACreatedClassIsOneTheEditorSees],
    ['testAScanWritesTheCacheFromTheEditor', testAScanWritesTheCacheFromTheEditor],
    ['testARescanKeepsWhatTheRebuildWrote', testARescanKeepsWhatTheRebuildWrote],
    ['testARescanDropsAClassWhoseScriptIsGone', testARescanDropsAClassWhoseScriptIsGone],
    ['testTheClassCheckKnowsWhichProjectItIsAbout', testTheClassCheckKnowsWhichProjectItIsAbout],
    ['testASettingReadFromTheEditor', testASettingReadFromTheEditor],
    ['testAPresetAddedBesideTheEditorIsNoted', testAPresetAddedBesideTheEditorIsNoted],
    ['testLanguageServer', testLanguageServer],
    ['testTheLspCommandBridgesToTheEditor', testTheLspCommandBridgesToTheEditor],
    ['testAClassWrittenUnderTheEditorNeedsARescan', testAClassWrittenUnderTheEditorNeedsARescan],
    ['testAMethodAddedToAnAnalysedTypeIsPickedUp', testAMethodAddedToAnAnalysedTypeIsPickedUp],
    ['testAMethodScriptEditAddsIsSeenByTheEditor', testAMethodScriptEditAddsIsSeenByTheEditor],
    ['testAScenesInstancedAndPlaced', testAScenesInstancedAndPlaced],
    ['testASceneKeepsItsOwnValuesInTheEditor', testASceneKeepsItsOwnValuesInTheEditor],
    ['testAReloadedScriptIsNotWrittenBackByTheNextSave', testAReloadedScriptIsNotWrittenBackByTheNextSave],
    ['testAShaderParameterIsUnsetInTheEditor', testAShaderParameterIsUnsetInTheEditor],
    [
      'testAShaderReadSeesAGainedIncludeFunctionInTheEditor',
      testAShaderReadSeesAGainedIncludeFunctionInTheEditor,
    ],
    [
      'testAShaderReadSeesALostIncludeFunctionInTheEditor',
      testAShaderReadSeesALostIncludeFunctionInTheEditor,
    ],
    ['testAMovedNodeKeepsItsPathsInTheEditor', testAMovedNodeKeepsItsPathsInTheEditor],
    ['testASceneIsEditedAsSavedInTheEditor', testASceneIsEditedAsSavedInTheEditor],
    ['testAnEnumMemberAddedToAHeldTypeIsPickedUp', testAnEnumMemberAddedToAHeldTypeIsPickedUp],
    [
      'testAClassReloadedOnceItsBaseExistsReachesItsUsers',
      testAClassReloadedOnceItsBaseExistsReachesItsUsers,
    ],
    ['testAChangedUidIsReadByTheRescan', testAChangedUidIsReadByTheRescan],
    ['testAMemberRenameWaitsForTheClassesItTypesBy', testAMemberRenameWaitsForTheClassesItTypesBy],
    ['testARenameFollowsTheEngine', testARenameFollowsTheEngine],
    ['testAutoReloadMissesNoWrite', testAutoReloadMissesNoWrite],
    ['testAutoReloadKeepsUnsavedEdits', testAutoReloadKeepsUnsavedEdits],
    ['testAutoReloadLeavesAGoneScene', testAutoReloadLeavesAGoneScene],
    ['testAShownSceneIsSavedAsTheEditorHoldsIt', testAShownSceneIsSavedAsTheEditorHoldsIt],
    ['testACaptureOfASceneThatDoesNotLoadIsRefusedFirst', testACaptureOfASceneThatDoesNotLoadIsRefusedFirst],
    ['testASaveFromTheEditorIsAskedByName', testASaveFromTheEditorIsAskedByName],
    ['testAPlayedRunsConsoleArrivesOnItsOwn', testAPlayedRunsConsoleArrivesOnItsOwn],
    ['testDebugging', testDebugging],
    ['testRuntime', testRuntime],
    ['testAPlayIsItsOwn', testAPlayIsItsOwn],
    ['testAnEditDoesNotReachTheRunningGame', testAnEditDoesNotReachTheRunningGame],
    ['testNoDebuggerSessionIsActiveWithNoGame', testNoDebuggerSessionIsActiveWithNoGame],
    ['testAPlayedGameIsProfiled', testAPlayedGameIsProfiled],
    ['testTheDebuggerGetsAPortOfItsOwn', testTheDebuggerGetsAPortOfItsOwn],
    ['testTheGameIsHandedItsOwnArguments', testTheGameIsHandedItsOwnArguments],
    ['testAnErrorTheGameBrokeOnIsReported', testAnErrorTheGameBrokeOnIsReported],
    ['testABreakpointHoldsForEveryPlay', testABreakpointHoldsForEveryPlay],
    ['testAnAdapterIsBoundAgainInPlace', testAnAdapterIsBoundAgainInPlace],
    ['testEditorRestart', testEditorRestart],
    ['testAnEvaluateNamesAGlobalClassThatDoesNotParse', testAnEvaluateNamesAGlobalClassThatDoesNotParse],
  ];

  const OWN_PAIR: [string, (godotPath: string) => Promise<void>][] = [
    ['testAPlayedRunOutlivesTheServerUnderIt', testAPlayedRunOutlivesTheServerUnderIt],
    ['testAHeldGameIsStillHeldForTheReplacement', testAHeldGameIsStillHeldForTheReplacement],
  ];
  const wanted = process.argv.slice(2).map((argument) => argument.toLowerCase());
  const picked = <T>(from: [string, T][]): [string, T][] =>
    wanted.length === 0
      ? from
      : from.filter(([name]) => wanted.some((word) => name.toLowerCase().includes(word)));
  const chosen = picked(CASES);
  const alone = picked(OWN_PAIR);
  if (chosen.length === 0 && alone.length === 0) {
    throw new Error(`No editor case is named ${process.argv.slice(2).join(' ')}.`);
  }
  const total = CASES.length + OWN_PAIR.length;
  if (chosen.length + alone.length !== total) {
    console.log(
      `running ${chosen.length + alone.length} of ${total} editor cases, out of their usual company`,
    );
  }

  if (chosen.length > 0) {
    await withEditor(godotPath, async (editor) => {
      for (const [name, run] of chosen) {
        await timedCase(name, async () => {
          await run(editor);
        });
      }
    });
  }
  for (const [name, run] of alone) {
    await timedCase(name, async () => {
      await run(godotPath);
    });
  }

  console.log(`editor tests passed (${chosen.length + alone.length})`);
}

await main();
