import { ASSET_KINDS, ASSET_RESOLUTIONS } from '../assets/sources.js';
import {
  IMPORTED_FIRST,
  type JsonSchema,
  PROJECT_PATH,
  READ_ONLY_REBUILT,
  RESOURCE_PATH,
  SCENE_PATH,
  type ToolSpec,
} from './shared.js';

export const EXPORT_PLATFORMS: readonly string[] = [
  'Windows Desktop',
  'Linux',
  'macOS',
  'Android',
  'iOS',
  'Web',
];
const INPUT_EVENTS: JsonSchema = {
  type: 'array',
  description: 'Each event is bound to every device.',
  items: {
    type: 'object',
    properties: {
      type: { type: 'string', enum: ['key', 'mouse_button', 'joypad_button', 'joypad_motion'] },
      keycode: { type: 'string', description: 'Keys: such as "Space" or "W".' },
      button: {
        type: 'number',
        description: 'Mouse: 1 left, 2 right, 3 middle, 4 to 7 wheel, 8 and 9 side. Joypad: index, 0 is A.',
      },
      axis: {
        type: 'number',
        description: 'Joypad axis: 0 and 1 left stick, 2 and 3 right, 4 and 5 triggers.',
      },
      axisValue: { type: 'number', description: 'Joypad axis: -1 or 1.' },
      ctrl: { type: 'boolean' },
      alt: { type: 'boolean' },
      shift: { type: 'boolean' },
      physical: { type: 'boolean', description: 'Keys: bind by position, not by what it types.' },
    },
    required: ['type'],
    additionalProperties: false,
  },
};
const PROJECT_INFO_SECTIONS = [
  'autoloads',
  'classes',
  'input_actions',
  'plugins',
  'export_presets',
  'audio_buses',
  'health',
  'validation',
] as const;
export type ProjectInfoSection = (typeof PROJECT_INFO_SECTIONS)[number];

export const PROJECT_TOOLS: readonly ToolSpec[] = [
  {
    name: 'project_info',
    title: 'Project info',
    effect: 'read',
    description: `Reads a project's name, main scene, Godot version and file counts. findProjects lists the projects under a folder instead. Call it first in an unfamiliar project. ${READ_ONLY_REBUILT}`,
    answer:
      'Assets are images, fonts, sound, models, video and shaders, and other counts every remaining file. No count includes the .import and .uid files beside others, or the addons gdharness installed. Nor does one include a file in a folder holding a .gdignore or its own project.godot, or one behind a link out of the project. ' +
      "classes lists each class_name with its script, read from the files. Those an addon declares are counted per addon under inAddons, unless addonClasses names the addon. input_actions lists the project's actions with their events, and an engine ui_ action only when the project rebinds it, as engineAction. export_presets marks as runnable the one preset of its platform the editor's one-click deploy uses. " +
      'health and validation name each script that fails with its first error, and each missing file a scene, resource or script refers to. They name each input action a script reads by a literal name that nothing defines, with every line reading it. They name each scene connection whose method or signal the node at its end lacks, or whose argument count does not fit. Validation also warns of each NodePath a scene stores that points to a node the scene does not have, with scene, node, property and path. Animation tracks are not read. ' +
      'health answers a score out of 100 and a grade, and a failed check can still grade A. Notes such as TODO under addons/ are left out.',
    parameters: {
      projectPath: PROJECT_PATH,
      include: {
        type: 'array',
        items: { type: 'string', enum: [...PROJECT_INFO_SECTIONS] },
        description:
          'Extra sections. health and validation compile every script and report broken scripts, files and connections, unknown input actions and export problems.',
      },
      findProjects: { type: 'boolean', description: 'List the projects under projectPath instead.' },
      addonClasses: {
        type: 'array',
        items: { type: 'string' },
        description: 'For classes: folders under res://addons to list rather than count.',
      },
      preset: { type: 'string', description: 'The export preset for validation.' },
      detail: {
        type: 'string',
        enum: ['summary', 'full'],
        description: 'full adds a fix for each validation finding. Needs validation in include.',
      },
    },
    requires: ['projectPath'],
  },
  {
    name: 'project_settings',
    title: 'Project settings',
    description:
      'Reads and changes project.godot and the audio bus layout, through the editor when one is open. Use it, not hand edits.',
    answer: [
      "get answers exists, true for any setting the engine knows. at_default is true when the value is the engine's own default and so has no line in project.godot. default_value is that default, given when the value is not at it. overrides is the value each feature's override holds. Each setting under prefix carries at_default too, and default_value when it is not at it.",
      "get of a setting with no engine default, such as an input action the project added, has no at_default. An override answers override_of, its base setting. One project.godot does not set answers exists false with holds, the base setting's value. A setting an override file sets is answered with the project's value and overridden_in, the file and the value a run reads.",
      "set answers old_value and new_value. was_new is true when project.godot did not set the setting before. was_default is true when what it held was the engine's own default, which old_value then is. It adds overrides with overridesNote when a feature's override still replaces the setting, and overriddenNote when an override file does. A set that writes nothing answers unchanged true and saved false.",
      'With scope: editor, get and set work on Editor Settings through the connected editor, which every project of this user shares. set answers old_value, new_value and a note saying so, and writes only a setting the editor already has. Give old_value to set again to put it back.',
      "unset answers removed, old_value and default_value, the value that holds now. default_value is null for a setting the engine does not declare. unset of an override, such as name.feature, also answers override_of and holds, the base setting's value that builds with the feature now read. On a setting the file does not set, unset answers removed false. Its note names the nearest settings when the engine does not declare it either.",
      'add_input_action on an existing action replaces its events, and its deadzone when one is given, and answers was_new false with old_events and old_deadzone. add_autoload on a name already registered replaces its entry and answers action updated with old_path.',
      'rename_audio_bus answers resent, the buses sending to the old name. rewritten lists the scene and resource lines giving a node the old bus. namedInScripts lists the scripts naming it in a string, which are left as they are. add_audio_bus lists every bus after the new one moves.',
      'add_autoload with index answers autoloads, the names in their new load order. create_project writes project.godot and a .gitignore, and refuses a folder that already holds a project.',
      "Every write changes only the lines of the settings it names, apart from the header comment and config_version. An enabled plugin's code loads on the editor's next start. editorNote, on any write, is an editor that could not take the write, or one on another release's addon that was not asked. That editor still holds the old values until editor_launch restart.",
    ].join('\n\n'),
    parameters: {
      projectPath: PROJECT_PATH,
      setting: {
        type: 'string',
        ops: ['get', 'set', 'unset'],
        description: 'Such as "display/window/size/viewport_width".',
      },
      scope: {
        type: 'string',
        enum: ['project', 'editor'],
        ops: ['get', 'set'],
        description: "Default project. editor: this user's Editor Settings, shared by all their projects.",
      },
      from: {
        type: 'string',
        enum: ['disk', 'editor'],
        ops: ['get'],
        description:
          'disk (default) reads project.godot, editor asks the open editor, unsaved changes included.',
      },
      prefix: {
        type: 'string',
        ops: ['get'],
        description: 'Every setting starting with this, such as "debug/gdscript/warnings/".',
      },
      value: {
        blank: true,
        ops: ['set'],
        description:
          'Fitted to the registered type: an enum name or number, vectors {"x": 1, "y": 2}, a colour "#ff8000". Infinity is {"_type": "float", "value": "inf"}, and "" writes an empty string. An undeclared setting is written as given, so tag a packed array {"_type": "PackedStringArray", "value": ["res://a/"]}.',
      },
      name: {
        type: 'string',
        ops: ['add_autoload', 'remove_autoload', 'create_project'],
        description:
          "add_autoload replaces one of the same name. create_project: the game's name, default the folder's.",
      },
      path: {
        type: 'string',
        ops: ['add_autoload'],
        description: 'A script or scene.',
      },
      enabled: {
        type: 'boolean',
        ops: ['add_autoload', 'set_audio_bus_effect'],
        description:
          'set_audio_bus_effect: whether the effect is on, a kept one too. Default true. add_autoload refuses false.',
      },
      index: {
        type: 'integer',
        minimum: 0,
        ops: ['add_autoload'],
        description: 'Load order, from 0.',
      },
      global: {
        type: 'boolean',
        ops: ['add_autoload'],
        description: 'A global variable. Default true.',
      },
      scenePath: { ...SCENE_PATH, ops: ['set_main_scene'] },
      actionName: {
        type: 'string',
        ops: ['add_input_action', 'remove_input_action'],
        description: 'Such as "jump".',
      },
      events: { ...INPUT_EVENTS, ops: ['add_input_action'] },
      deadzone: {
        type: 'number',
        ops: ['add_input_action'],
        minimum: 0,
        maximum: 1,
        description: "Default 0.5, or the rebound action's.",
      },
      pluginName: {
        type: 'string',
        ops: ['enable_plugin', 'disable_plugin'],
        description: 'Folder under addons/.',
      },
      busName: {
        type: 'string',
        ops: ['add_audio_bus', 'remove_audio_bus', 'rename_audio_bus'],
        description: 'Bus name. add_audio_bus: the new one.',
      },
      newBusName: {
        type: 'string',
        ops: ['rename_audio_bus'],
        description:
          'Sends follow, and every scene and resource line giving a node the old bus is rewritten. A script naming it in a string is left as it is and listed under namedInScripts.',
      },
      sendTo: {
        type: 'string',
        ops: ['set_audio_bus_send'],
        description: 'A bus name, which must come before this bus.',
      },
      parentBusIndex: {
        type: 'number',
        ops: ['add_audio_bus'],
        description:
          'Index the new bus sends to. Default 0, Master. It goes right after, so every later bus moves one along.',
      },
      busIndex: {
        type: 'number',
        ops: ['set_audio_bus_effect', 'set_audio_bus_volume', 'set_audio_bus_send'],
        description: 'Bus index.',
      },
      effectIndex: {
        type: 'number',
        ops: ['set_audio_bus_effect'],
        description:
          'Bus slot: an effect of another class is replaced and one of the same class stays with its settings. One past the last adds.',
      },
      effectType: {
        type: 'string',
        ops: ['set_audio_bus_effect'],
        description: 'Such as "AudioEffectReverb".',
      },
      volumeDb: { type: 'number', ops: ['set_audio_bus_volume'], description: 'Decibels.' },
      mute: { type: 'boolean', ops: ['set_audio_bus_volume'], description: 'false unmutes.' },
      solo: {
        type: 'boolean',
        ops: ['set_audio_bus_volume'],
        description: 'Buses not soloed go silent.',
      },
      bypassEffects: {
        type: 'boolean',
        ops: ['set_audio_bus_volume'],
        description: 'Skip its effects.',
      },
    },
    requires: ['projectPath'],
    operations: {
      get: { effect: 'read', summary: 'one setting, or all under prefix', requires: [] },
      create_project: {
        effect: 'additive',
        summary: 'a new project in the folder projectPath names',
        requires: [],
      },
      set: { effect: 'destructive', summary: '', requires: ['setting', 'value'] },
      unset: {
        effect: 'destructive',
        summary: 'back to the engine default',
        requires: ['setting'],
      },
      add_autoload: {
        effect: 'additive',
        summary: '',
        requires: ['name', 'path'],
      },
      remove_autoload: { effect: 'destructive', summary: '', requires: ['name'] },
      set_main_scene: {
        effect: 'destructive',
        summary: '',
        requires: ['scenePath'],
      },
      add_input_action: {
        effect: 'destructive',
        summary: 'add an input action, or rebind one',
        requires: ['actionName', 'events'],
      },
      remove_input_action: {
        effect: 'destructive',
        summary: '',
        requires: ['actionName'],
      },
      enable_plugin: { effect: 'destructive', summary: '', requires: ['pluginName'] },
      disable_plugin: { effect: 'destructive', summary: '', requires: ['pluginName'] },
      add_audio_bus: { effect: 'additive', summary: '', requires: ['busName'] },
      remove_audio_bus: {
        effect: 'destructive',
        summary: 'its senders go on to where it sent',
        requires: ['busName'],
      },
      set_audio_bus_effect: {
        effect: 'destructive',
        summary: 'put an effect in a bus slot',
        requires: ['busIndex', 'effectIndex', 'effectType'],
      },
      set_audio_bus_volume: {
        effect: 'destructive',
        summary: 'volume, mute, solo or bypass',
        requires: ['busIndex'],
      },
      rename_audio_bus: {
        effect: 'destructive',
        summary: 'sends to it follow',
        requires: ['busName', 'newBusName'],
      },
      set_audio_bus_send: {
        effect: 'destructive',
        summary: '',
        requires: ['busIndex', 'sendTo'],
      },
    },
  },
  {
    name: 'project_search',
    title: 'Search the project',
    effect: 'read',
    description:
      "Searches project files, one entry per matching line, grouped by file, or lists them when query is left out. For a GDScript name's uses, script_info references. Skips dot names, gdharness's addons and folders with a .gdignore or their own project.godot.",
    answer:
      'A listing answers files, their total, and truncated. It leaves out .uid and .import unless fileTypes names them. total_matches counts the matching lines, however often each holds the query. Past maxResults truncated is true, and the summary still counts the whole search. A line cut to the 400 characters around its first match carries shownFrom, the column they start at. Its lineLength is the length of the whole line. not_searched names each skipped folder or link the search passed. Among them are a link out of the project and one to a folder the search is inside. A path naming a skipped folder is searched as asked, and note says the whole-project search steps over it. When no file searched has one of fileTypes, note names the extensions there are.',
    parameters: {
      projectPath: PROJECT_PATH,
      query: { type: 'string', description: 'Left out: list the files under path.' },
      path: {
        type: 'string',
        description: 'Folder or file, such as "res://src". Default the whole project. A listing needs it.',
      },
      fileTypes: {
        type: 'array',
        items: { type: 'string' },
        description: 'Such as ["gd", "tscn"]. Default every text file.',
      },
      regex: { type: 'boolean', description: 'query is a regex.' },
      caseSensitive: { type: 'boolean', description: 'Default false.' },
      maxResults: {
        type: 'integer',
        minimum: 1,
        description: 'Default 100 matches, or 500 files listed.',
      },
    },
    requires: ['projectPath'],
  },
  {
    name: 'project_dependencies',
    title: 'Project dependencies',
    description: `Lists what a resource depends on, or what depends on it, and reports on the whole project's references. Use it before resource_edit move or delete. ${READ_ONLY_REBUILT}`,
    answer: [
      "forward lists each file this one loads or names by its path. Its kind is ext_resource, extends, preload, load or include. It is path for a path only written in a string, which the file may never load. A reference closing a cycle is marked circular, with the cycle under circular_references. A script's dependencies include every script whose class_name it uses, marked by_class, and the script of every autoload it names, marked by_autoload.",
      "forward follows an ext_resource whose uid names another file than its path to that file, as the engine loads it, with the path under stale_path. One whose uid names no file is followed by its path, with the uid under unknown_uid. A load or preload of an unknown uid is listed under that uid as missing. A shader's #include is followed relative to the shader.",
      "forward marks a file the depth stops at with beyond_depth, how many files it names that were not walked. A file's dependencies are listed at its first entry, and later entries carry dependencies_listed_above. summary.total_dependencies counts each file reached once, and total_references counts the entries in the tree. missing names each file referenced that does not exist, with the files referring to it.",
      'reverse lists every file that refers to this one and how, for a file that is gone too, answered with exists: false. A file claiming the same uid is listed under shares_uid, since the engine loads only one file per uid. summary.in_code counts only the kinds below that are uses, which is the number to read when asking whether anything still uses this.',
      'reverse kinds that are uses: ext_resource, extends, preload, load, include and path by path, with stale_path or unknown_uid as forward has them. setting, plugin, export_preset and import mark one in project.godot, a plugin.cfg, export_presets.cfg or an import sidecar. class_name and autoload mark a use of the declared name.',
      'reverse kinds that are not uses: doc, a name in a ## comment, and comment, one in ordinary prose. stale_path is not a use either, an ext_resource naming it by a path the engine does not load.',
      'unused lists under unused the scripts, scenes, resources, shaders and imported assets that nothing reaches from project.godot, the config and data files, addons, tests and editor scripts. onlyNamedByUnused names the unused files referring to one, and doubt a script building a path that could name it. They are candidates to check, not a verdict.',
      'map answers uses, what each script loads or names, signals, the connections scenes save with the scripts at both ends, signalsInCode, connect calls on an autoload or class, and loops, the groups of files that reach each other. resourcePath narrows it to one file.',
    ].join('\n\n'),
    parameters: {
      projectPath: PROJECT_PATH,
      resourcePath: { ...RESOURCE_PATH, ops: ['list', 'map'] },
      direction: {
        type: 'string',
        ops: ['list'],
        enum: ['forward', 'reverse'],
        description: 'forward (default): what it loads, as a tree. reverse: every file referring to it.',
      },
      depth: {
        type: 'integer',
        ops: ['list'],
        minimum: 1,
        description: 'forward: levels. Default unlimited, which can be huge: try 2 or 3.',
      },
      includeBuiltin: {
        type: 'boolean',
        ops: ['list'],
        description: 'forward: also list res://. files, such as under .godot. Default false.',
      },
      fileTypes: {
        type: 'array',
        ops: ['list'],
        items: { type: 'string' },
        description:
          'reverse: extensions to read, such as ["gd", "tscn"]. "godot" is project.godot. Default all that can name a resource.',
      },
    },
    requires: ['projectPath'],
    operations: {
      list: { effect: 'read', summary: 'one file, by direction', requires: ['resourcePath'] },
      unused: { effect: 'read', summary: 'files nothing reaches', requires: [] },
      map: { effect: 'read', summary: 'which scripts use and connect to which, and loops', requires: [] },
    },
    defaultOperation: 'list',
  },
  {
    name: 'project_import',
    title: 'Asset imports',
    openWorld: true,
    description:
      'Imports assets and reads or changes import settings. reimport and set_options import every file that is behind, not only resourcePath. An open editor scans the project first. search_assets and fetch_asset get CC0 assets from Poly Haven and ambientCG over the network.',
    answer: [
      "options answers remap, deps and params as the .import file holds them, so an enum option such as compress/mode is its number. Godot's documentation of the importer says what each number means.",
      'reimport is answered from a second status read. reimported lists what is current now, and notReimported what is not. Each has one entry per status and reason, with the paths sharing them. via says which of the two did the work. When nothing needed reimporting, the two lists are empty, a note says so, and there is no via.',
      "importedByTheScan names what the editor's scan imported first. On a reimport of one resourcePath, alsoImported names the others it imported. wroteInProject names, by source, what an import wrote into the project itself rather than under .godot. An example is the .translation a CSV gives each language, which version control sees and internationalization/locale/translations names.",
      "The import gives every script without a .uid sidecar one, as the editor's scan does. uidsWritten names those scripts. uidsWrittenInAddons counts the ones inside an addon, per addon. A whole-project reimport also answers missingSource, the .import files whose source is not beside them. It is there even when nothing needed reimporting, empty when there are none. One resourcePath leaves it out. stillImporting is an editor that had not finished within timeoutMs.",
      'status judges by content, with the checks the editor makes before a reimport. It finds a sidecar changed since its import, or one with no uid or written for another file. It finds an output under .godot/imported that is gone (missing_outputs) or changed, and a source whose hash differs from the recorded one. A glTF scene built before an image it names was imported is named under imported_without. failed is an import that failed, which the editor never retries on its own.',
      'set_options answers changed, each option written as {was, now}, and unchanged_options, the ones already holding the value. Nothing is written or reimported when none changed. Its reimport is answered under reimport as op reimport answers. A dictionary option keyed by numbers takes its keys as strings of digits. A font\'s opentype_features also takes a four-letter OpenType tag, so {"opentype_features": {"liga": 0}} turns ligatures off.',
      "refresh_classes answers added. For a running editor it also answers three lists. unseenByEditor is a class it cannot resolve, and heldBehindInEditor one it holds from an older text. lostSinceLastRebuild is one the editor's own save dropped from the cache, until it restarts. staleInThisEngine names a class the rebuild added that the autoloads' engine did not know.",
      "refresh_classes's twiceDeclared names a class several scripts declare, so rename it in all but one. unreadableList says the old list could not be read and every class was added.",
      'refresh_uids names under uidsCreated the sidecars it made, and under uidsCached the files the cache newly took. stillWithoutUid names the ones the engine would not import. It writes no scene and no script, unless resources is true. Then the header of each scene and resource outside addons that has no UID gets one, named under resourcesStamped.',
      'search_assets names under unreachable a library that did not answer. fetch_asset writes SOURCE.txt naming the source and licence. It keeps only image, sound, model and text files, and dropped names the rest. A Poly Haven texture comes as a glTF with its maps.',
    ].join('\n\n'),
    parameters: {
      projectPath: PROJECT_PATH,
      resourcePath: { ...RESOURCE_PATH, ops: ['status', 'options', 'set_options', 'uid', 'reimport'] },
      includeUpToDate: {
        type: 'boolean',
        ops: ['status'],
        description: 'List current ones too.',
      },
      options: {
        type: 'object',
        ops: ['set_options'],
        description:
          'Keyed as in the .import file, {"compress/mode": 1}. Number keys are digit strings, and opentype_features also takes a tag: {"opentype_features": {"liga": 0}}.',
        additionalProperties: true,
      },
      importer: {
        type: 'string',
        ops: ['set_options'],
        description: 'Such as image. Options first go back to its defaults.',
      },
      reimport: {
        type: 'boolean',
        ops: ['set_options'],
        description: 'Default true.',
      },
      query: { type: 'string', ops: ['search_assets'], description: 'Words that must all match.' },
      kind: {
        type: 'string',
        enum: [...ASSET_KINDS],
        ops: ['search_assets'],
        description: 'Default all.',
      },
      maxResults: {
        type: 'integer',
        minimum: 1,
        maximum: 100,
        ops: ['search_assets'],
        description: 'Per library. Default 10.',
      },
      asset: { type: 'string', ops: ['fetch_asset'], description: 'As search_assets answers it.' },
      resolution: {
        type: 'string',
        enum: [...ASSET_RESOLUTIONS],
        ops: ['fetch_asset'],
        description: 'Default 1k.',
      },
      into: {
        type: 'string',
        ops: ['fetch_asset'],
        description: 'A new folder. Default res://assets/<id>.',
      },
      resources: {
        type: 'boolean',
        ops: ['refresh_uids'],
        description: 'Also give each .tscn and .tres without a UID one, in its header. Default false.',
      },
      force: {
        type: 'boolean',
        ops: ['reimport'],
        description: 'Even what is current.',
      },
      timeoutMs: {
        type: 'integer',
        minimum: 1,
        ops: ['reimport', 'set_options'],
        description: 'Wait for the editor. Default 300000.',
      },
    },
    requires: ['projectPath'],
    operations: {
      status: {
        effect: 'read',
        summary: 'what is outdated or failed, and why',
        requires: [],
      },
      options: { effect: 'read', summary: "one resource's import options", requires: ['resourcePath'] },
      set_options: {
        effect: 'destructive',
        summary: 'change options or importer, then reimport',
        requires: ['resourcePath'],
      },
      reimport: {
        effect: 'destructive',
        summary: 'what status lists, or resourcePath',
        requires: [],
      },
      uid: {
        effect: 'read',
        summary: "one file's UID, or null",
        requires: ['resourcePath'],
      },
      refresh_uids: {
        effect: 'additive',
        summary: "write every script and shader's .uid and fill the uid cache",
        requires: [],
      },
      refresh_classes: {
        effect: 'destructive',
        summary: 'rewrite the class list from class_name on disk',
        requires: [],
      },
      search_assets: {
        effect: 'read',
        summary: 'find textures, skies and models',
        requires: ['query'],
      },
      fetch_asset: { effect: 'additive', summary: 'download one', requires: ['asset'] },
    },
  },
  {
    name: 'project_export',
    title: 'Export',
    description:
      "Exports builds and manages export presets. run answers size and errors, deploy and device_log the app's log. To play the project, editor_run. A secret option is never answered.",
    answer:
      "add_preset writes the keys the editor's Project > Export writes for a new preset. It writes every option a new preset of its platform shows, at its default. It makes it the platform's runnable preset when the platform has none. set_preset answers under changed what each value held before and holds now, and under unchanged what already held the value given. saved is false when nothing changed, and nothing is written when any of it is refused. Option names are the exporter's own, as the Export dialog's Options tab shows them, such as binary_format/embed_pck. An enum takes the name the dialog shows or its number. Some options show only while another is on, such as codesign/identity behind codesign/enable. Such an option is taken when the preset has that one on or the same call turns it on. A secret option, such as a signing password, is written to .godot/export_credentials.cfg, where the editor keeps secrets out of the committed file. A file an option names that is not there is written and listed under missing_files, or for a secret under secretsNamingNoFile. " +
      "exportFilter's dependencies are what the engine counts as them. A file named only in a string, such as a scene path in an exported property, is left out of the export. So is a script reached only by its class_name, though project_dependencies lists both. " +
      "remove_preset names under runnableNow the next preset of the platform that becomes runnable, or null, and takes a secret the preset held with it. A preset op answers where this engine's export templates belong and whether the preset's platform has them, and list says so for every preset. An editor open on the project does not see a preset added this way until it restarts. " +
      'run names under importedFirst what it imported first. A preset with shader_baker/enabled on, whose platform draws with Forward+ or Mobile, is exported by an editor. That editor draws with the renderer the platform uses, named under bakedWith, since a headless one bakes no shader. On Windows that editor draws out of sight. Elsewhere its window shows, which showWindow allows. run answers bytes, the size of the output. alsoWritten is what the export wrote beside it, such as the .pck a Windows or Linux build needs. Its entries are the newest two hundred distinct errors and warnings it printed. One printed more than once carries times, and errors and warnings count them. exported is true only when this run wrote the output and printed no error. ' +
      "deploy installs an Android preset's .apk over adb, restarts the app, waits five seconds and answers its log alone, the newest 200 lines, with running false when the app is gone. device_log reads that log again without touching the app.",
    parameters: {
      projectPath: PROJECT_PATH,
      preset: {
        type: 'string',
        ops: ['list', 'run', 'deploy', 'device_log', 'add_preset', 'set_preset', 'remove_preset'],
        description: 'Preset name. add_preset: the new one. list: also answers its options.',
      },
      platform: {
        type: 'string',
        ops: ['add_preset'],
        enum: [...EXPORT_PLATFORMS],
        description: 'Platform.',
      },
      outputPath: {
        type: 'string',
        ops: ['run', 'deploy', 'add_preset', 'set_preset'],
        description:
          'In the project. run: where to write, creating folders. deploy: the .apk, else the preset path. add_preset, set_preset: the path the preset stores.',
      },
      device: {
        type: 'string',
        ops: ['deploy', 'device_log'],
        description: 'Serial from adb devices, needed when several are connected.',
      },
      debug: { type: 'boolean', ops: ['run'], description: 'Default false.' },
      slotWaitMs: {
        type: 'integer',
        minimum: 1,
        ops: ['run'],
        description: 'Longest wait for a free engine slot, not a limit on the export. Default 180000.',
      },
      showWindow: {
        type: 'boolean',
        ops: ['run'],
        description: 'Linux and macOS: allow the editor window that baking shaders shows.',
      },
      pack: {
        type: 'boolean',
        ops: ['run'],
        description: 'Resources only, a .pck or .zip by outputPath, with no templates. Not with debug.',
      },
      exportFilter: {
        type: 'string',
        ops: ['set_preset'],
        enum: ['all_resources', 'scenes', 'resources', 'exclude'],
        description:
          'All but all_resources use files. scenes and resources leave out a file named only in a string or by class_name.',
      },
      files: {
        type: 'array',
        items: { type: 'string' },
        ops: ['set_preset'],
        description: 'res:// paths for exportFilter.',
      },
      includeFilter: {
        type: 'string',
        ops: ['set_preset'],
        description: 'Non-resource files to add, comma-separated, such as "*.json, data/*".',
      },
      excludeFilter: {
        type: 'string',
        ops: ['set_preset'],
        description: 'Comma-separated, such as "*.txt".',
      },
      customFeatures: {
        type: 'string',
        ops: ['set_preset'],
        description: 'Comma-separated feature tags.',
      },
      options: {
        type: 'object',
        ops: ['set_preset'],
        description:
          'Platform options, such as {"binary_format/embed_pck": true}. An enum takes the name the dialog shows, or its number.',
      },
    },
    requires: ['projectPath'],
    operations: {
      list: { effect: 'read', summary: 'the presets', requires: [] },
      run: {
        effect: 'destructive',
        summary: 'import what changed, then export',
        requires: ['preset', 'outputPath'],
      },
      deploy: {
        effect: 'destructive',
        summary: 'install and start on an Android device',
        requires: ['preset'],
      },
      device_log: { effect: 'read', summary: "the Android app's log", requires: ['preset'] },
      add_preset: {
        effect: 'additive',
        summary: 'add to export_presets.cfg',
        requires: ['preset', 'platform'],
      },
      set_preset: {
        effect: 'destructive',
        summary: 'change path, filters and options',
        requires: ['preset'],
      },
      remove_preset: {
        effect: 'destructive',
        summary: '',
        requires: ['preset'],
      },
    },
  },
  {
    name: 'project_test',
    title: 'Run tests',
    effect: 'additive',
    changes: 'Writes under `.godot` and adds `.uid` files. Changes no script or scene.',
    description:
      "Runs gdUnit4 or GUT suites and answers every case that did not pass. Needs addons/gdUnit4 or addons/gut. It first updates .godot's class list and imports what is behind. The run's user:// is its own and is deleted after, but on macOS it is the player's. A suite needing a window shows one on Linux and macOS. To just play, editor_run.",
    answer: [
      'passed is the verdict to read. failed has one entry per case that did not pass, with its first report as message and detail. failures counts the cases that failed an assertion, and errors the cases that hit an error. A case that did both counts in both. suites lists only the suites with something to say, and suitesPassed counts the rest.',
      'A case in failed with more than one report has them all under reports, in the order the case met them. A case can fail several assertions and then stop on a runtime error, which makes its status error. Identical reports fold into one with times. At most twenty different ones are kept, and reportsLeftOut counts the rest. Past a million characters the largest cases keep only their first message (failedWithoutDetail).',
      'A suite has something to say when a case failed, erred or was skipped, a hook failed, it left orphans, or an error was undeclared or declared and not printed. hookFailures is a before() or after() that failed, with its suite, line and whole message. failures and errors count cases and leave it out, so the verdict names it as failed hooks. The cases after a failed before() still run and are counted.',
      "exitCode is the engine's own exit, gdUnit4's code for what it saw (100 a case failed, 101 only warnings, 105 script errors it detected). It is 0 beside passed false when the run is failed for something gdUnit4 does not judge, such as an engine error no suite declared. leakedAtExit is the engine's lines saying it exited still holding objects, resources, memory pages or a server's RIDs, which fail the run too. Its note names any script of the project Godot itself never frees. On a run with engineArgs [\"--verbose\"] it names what the engine held.",
      "A run whose every case passed is still not called passed when it printed a script error no case failed on. gdUnit4 fails a case only on the script errors its logger sees, and it cannot see a stack overflow. uncaughtScriptErrors lists those errors, which are under engineEntries too, by index with detailUnder. It lists twenty at most, and uncaughtScriptErrorsOmitted counts the rest. One raised inside assert_error(...).is_runtime_error is the test's own and is not listed. None are when the project turns off gdUnit4's report/godot/script_error setting, and a suite declares them all the same.",
      "engineEntries holds each engine message once, with times saying how often it was printed. One that points at a project script has its script, line and function, as editor_output's entries have. An engine message keeps the frames above gdUnit4, not the twenty inside it. In a backtrace that repeats, as a recursion's does, each repeated frame or cycle of frames is written once. It names the frames it covers and how many times.",
      'undeclaredErrors lists each engine error no suite declared in its GDHARNESS_EXPECTED_ERRORS constant, with the suite and the case that printed it. An engine warning missing from GDHARNESS_EXPECTED_WARNINGS is listed too, marked warning true. An undeclared error or warning fails the run, whether or not gdUnit4 failed the case. With report/godot/push_error on, gdUnit4 also fails the case on each one, declared or not, and the note names those cases. One printed inside assert_error(...).is_push_error(...) or is_push_warning(...) passes there, and is declared all the same.',
      'declaredNotPrinted lists each declared error or warning its case did not print. A declared text must be the whole line after ERROR: or WARNING: and its space. A longer line its case printed holding the text is named under printedInstead. Either fails the run, and each suite holding one is listed with its count. engineErrors is every engine error the run printed but those a suite declared. A line of a skip reason the report holds is its text, never an engine error or warning.',
      'orphans is the total of the orphan nodes gdUnit4 counted. Each suite that left some has its count, and a warning saying how to free them, under warnings. left names each case that left some and the nodes, by class, name and script. A hook\'s are under before or after, or the one value "before or after" where no case began. gdUnit4 decides its verdict on orphans and keeps them out of its report, so they are read off what it printed.',
      'scriptErrors holds the errors in full of a script that did not load, or of an autoload that did not compile. A script that does not load stops gdUnit4 before any suite runs, and an autoload that does not compile stops the run at once. The scripts that failed only because one they depend on did are listed by path under failedThroughDependency.',
      'A script in failedThroughDependency can fail on a class whose own script has a parser error, which gdUnit4 never names. Then the engine checks that script, and its error comes first, with the class it declares under declares. followFromUnresolved keeps apart the errors a script has only because that class did not resolve, which the engine reads as Variant.',
      "time is gdUnit4's own sum of the seconds its cases took, from its report. tookMs is the whole call in milliseconds, from the class rebuild to the engine's exit. tookMsBy splits it into the class rebuild (classes), the import after it (import) and the engine running the suites (engine). Each holds any wait for the editor's scan. classes and import hold any wait for another engine importing the project, and engine any wait for an engine slot. Within engine, engineStart is what the engine spent before its first suite, and engineCompile the part of it compiling the suites, which no case's time holds.",
      'gdharness test judges a run the same way. A call that waited a second or more for engine slots, or for another engine of its project, in all has an engine_slot_wait block giving waitedMs and a note saying what it waited for. A run that ends without a report, at its timeout or otherwise, answers suitesFinished, suitesFailing with their failed cases, and suiteRunning, the one it was in. A suite that prints more than the 128 MiB a log may hold ends the engine, and the verdict names that suite. printedCapped names each list the answer cut and how many entries it left out. previousRunCut is a run a client cut off, kept in the project and carried by the next project_test there.',
      "classes is the class rebuild's answer. The classes each addon declares are counted under addedInAddons and changedInAddons rather than named. classes.lostSinceLastRebuild names a class the rebuild puts back that the cache had after the last rebuild. The editor loses it by writing its shorter list over the file on every save until restarted. uidsMissing names each suite the run ran with no .uid beside it, with uidsNote.",
      `engineNote names the engine the run used and its version, when it was not this server's. A project other than the server's own runs the engine its harness config names under GODOT_PATH. ${IMPORTED_FIRST}`,
      "A user:// of its own is made for the run on Windows and Linux and goes when the run ends. On macOS the engine reads user:// off HOME, so the run writes to the player's own, and savesNote says so. A client sending a progress token is told as each suite finishes, and at least every twenty seconds.",
      'A suite needs a window when it declares const GDHARNESS_NEEDS_WINDOW: bool = true, when a class constant of that name is true, or when it calls scene_runner and declares nothing. One declaring const GDHARNESS_ACCESSIBILITY: bool = true needs one too, and its engine starts with --accessibility always. A run holding one has a window, at the size project.godot gives its viewport and with no sound, and windowed is true. On Windows the window is on a desktop of its own. On a machine with no display such a run is headless, windowed is false, and windowNote says so.',
      'windowNote names the suites that needed a window. It also names any suite saying it runs headless whose every case was left out of a run that had a window. engines is 2 when the set mixed windowed and headless suites and ran as two engines, the windowed one first. The answer then has the counts and lists of both, and arguments the command line of each engine under windowed and headless. hung and timedOut are true when either engine was, and an engine that wrote no report has its explanation as a text part before the answer.',
      'timeoutMs is one limit for the whole call, so the second engine gets what the first left of it. With under 5000 ms of it left the second engine is not started, suitesNotRun names its suites, and engines is 1. The verdict gives the milliseconds left and the 5000 an engine needs to start. The note says the windowed suites ran and the headless ones were not started. A call cut off keeps for previousRunCut the suites the windowed engine finished and the suites not yet run.',
      'An entry of path that is not there is left out and named under missing, and such a run is never called passed. A script that declares test_ functions and does not extend GdUnitTestSuite is refused when named, and named under notSuites in a directory run whole. A case asked for by name in a script that is no suite is answered as not run. With GDHARNESS_SUITE_FILES_ONLY set, a directory is refused with the suite files under it.',
      'A case declared in a suite that passed and that gdUnit4 never ran comes back under testsNotRun. A row it skipped for data that does not fit the case comes back under rowsMismatched. A case it cannot run as declared (a parameter nothing fills, or a fuzzer after a setting) comes back under casesUnrunnable. A case, row or suite skipped with do_skip never ran and comes back under casesSkipped, with the skip_reason it was given. Each has the reason gdUnit4 wrote in its report, as written. A suite skipped whole is listed case by case.',
      'A case that failed and then passed on a retry, with the flaky check of gdUnit4 on, keeps the failure gdUnit4 wrote into its report, so the case and the run are failed. A suite asked for that never started or never finished fails the run too, named in the verdict.',
      'An ignore entry that named a case which ran all the same comes back under ignoreNotApplied, with the form that would have left the case out. Every case the list left out comes back under ignored as suite_name:test_name, and every row as suite_name:test_name:N. An entry naming no suite, case or row under path comes back under ignoreUnmatched.',
      'A run killed at the limit answers timedOut and silentForMs, how long it had printed nothing. It is called hung only when that was half the limit, or thirty seconds of a longer one. Otherwise it was still running and wants a longer timeoutMs or a narrower path. The limit is counted from the engine starting, and the class rebuild and any import before it are outside it, though tookMs counts them. Waits for engine slots share the limit, and past it nothing runs and the call says so.',
      'With failFast the counts cover only what ran, and notRun counts the cases left. printed holds the lines matched, ignoring case, in the text and the backtrace, at most 200, the newest kept. printedOmitted counts the rest.',
      "GUT suites run when the project has addons/gut and no addons/gdUnit4, or when runner is \"gut\". What is said above of gdUnit4's exit codes, reports, orphans, declared errors and skips is gdUnit4's alone. A GUT run fails on a failed case, a pending one (casesSkipped), any script error (uncaughtScriptErrors), a case GUT never ran (testsNotRun) or no report. A folder is searched for suite files named as .gutconfig.json's prefix and suffix say, and that file cannot narrow what was asked for. failFast is gdUnit4 only. gdharness test runs GUT suites too, with --gut where both are installed.",
    ].join('\n\n'),
    parameters: {
      projectPath: PROJECT_PATH,
      path: {
        type: ['string', 'array'],
        items: { type: 'string' },
        description:
          'Directory, suite file or a list. Default tests and test. "tests/suite.gd:test_name" runs one case.',
      },
      runner: {
        type: 'string',
        enum: ['gdunit4', 'gut'],
        description: 'Which suites to run when the project has both addons. Default gdunit4.',
      },
      ignore: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Leaves out "suite", "suite:test" or "suite:test:N" (row, from 0). suite is the file name without .gd, so a bare test name leaves out nothing.',
      },
      tests: {
        type: 'array',
        items: { type: 'string' },
        description: 'Only these: "test_name" or "suite:test_name".',
      },
      engineArgs: {
        type: 'array',
        items: { type: 'string' },
        description: 'Such as ["--verbose"].',
      },
      failFast: {
        type: 'boolean',
        description: 'Stop a suite at its first failure.',
      },
      timeoutMs: {
        type: 'integer',
        minimum: 1,
        description:
          'Kills the run this long after engine start. Also the longest slot wait. Default 600000.',
      },
      printed: {
        type: 'string',
        description: 'Return, under printed, output lines containing this, ignoring case.',
      },
    },
    requires: ['projectPath'],
  },
];
