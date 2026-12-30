import { RESOURCE_PRESET_NAMES } from '../presets.js';
import {
  CLASSES_REBUILT,
  type JsonSchema,
  PROJECT_PATH,
  PROPERTIES,
  RESOURCE_FILE,
  RESOURCE_PATH,
  SCRIPT_PATH,
  type ToolSpec,
  WITHOUT_AN_EDITOR,
  XY,
} from './shared.js';

const PATHS_LEFT =
  'A relative path stays as written in text, tooltip_text, placeholder_text, resource_name, node names, groups, ; comment lines and .import files. A GDScript comment stays whole.';
const SCRIPT_MODIFICATIONS: JsonSchema = {
  type: 'array',
  description: 'Applied in order.',
  items: {
    type: 'object',
    properties: {
      type: {
        type: 'string',
        enum: ['add_function', 'add_variable', 'add_signal', 'add_constant', 'add_enum'],
      },
      name: { type: 'string' },
      values: {
        type: 'array',
        items: { type: 'string' },
        description: 'Enum members: a name or "FLEE = 5".',
      },
      params: { type: 'string', description: 'Functions and signals: "delta: float".' },
      returnType: { type: 'string' },
      body: {
        type: 'string',
        description: 'Function lines, separated by \\n.',
      },
      varType: { type: 'string', description: 'Variable or constant type.' },
      defaultValue: {
        type: 'string',
        description: 'Variable or constant value, as GDScript. A constant needs one.',
      },
      isExport: {
        type: 'boolean',
        description: 'Add @export. Default true with exportHint or exportGroup.',
      },
      exportHint: {
        type: 'string',
        description: '"range(0, 100)" for @export_range(0, 100).',
      },
      exportGroup: {
        type: 'string',
        description:
          'Inspector group, such as "Stats/Loot", or "" for none. Without it, an export joins the group open below the last variable.',
      },
      isOnready: { type: 'boolean' },
      isStatic: { type: 'boolean' },
      position: {
        type: 'string',
        enum: ['end', 'after_ready', 'after_init'],
        description: 'Where a function goes. Default end.',
      },
    },
    required: ['type', 'name'],
    additionalProperties: false,
  },
};
const TILESET_SOURCES: JsonSchema = {
  type: 'array',
  description: 'One per texture. A resourcePath that already exists is refused.',
  items: {
    type: 'object',
    properties: {
      texture: {
        type: 'string',
        description: 'A texture file, such as "sprites/tiles.png".',
      },
      tileSize: XY,
      separation: XY,
      offset: XY,
    },
    required: ['texture', 'tileSize'],
    additionalProperties: false,
  },
};
const COLOUR: JsonSchema = {
  type: ['object', 'string'],
  description: 'r, g, b (and optional a) from 0 to 1, or "#ff8000".',
  properties: { r: { type: 'number' }, g: { type: 'number' }, b: { type: 'number' }, a: { type: 'number' } },
  required: ['r', 'g', 'b'],
  additionalProperties: false,
};

export const SCRIPT_AND_RESOURCE_TOOLS: readonly ToolSpec[] = [
  {
    name: 'script_edit',
    title: 'Edit scripts',
    description:
      "Creates GDScript and C# files, adds members, renames a GDScript or C# class or member project-wide, or fixes safe warnings. To change a line, edit the text. Read a rename's leftAlone before calling the rename done. create writes a .uid and puts its class_name in the class list, and an open editor then scans and reloads changed scripts. ok false after a write leaves the files changed. A rename's lists past 300 lines go to a file under .godot.",
    answer: [
      'fix_warnings reads the warnings of one .gd script as script_diagnostics does and prefixes with _ each unused variable, local constant and parameter. fixed lists each change with its line, was and now. left names every other warning, and why. The script is checked again, and put back when it no longer compiles.',
      'Each GDScript write is loaded and answered with parses. modify makes every addition or none, and rename writes every file or none.',
      'A .cs scriptPath writes C#, and nothing is compiled: script_diagnostics does that. create writes a partial class named as the file, deriving from extends, and takes the resource template only. modify adds members to that class: params, varType, returnType, values, defaultValue and body are C#. add_variable and add_constant need varType. exportHint takes range(a, b). There is no isOnready.',
      "rename in a .cs file asks Microsoft's C# language server and needs no editor. It renames every use in the .cs files and what scenes and resources save for the member. Renaming the class named as its file takes newScriptPath.",
      "create answers the extends and class_name the engine read (class_name null for a script declaring none). It writes the .uid beside the script and answers it under uid. A class_name is put in the project's class list, and registered says whether it is there. An editor serving the project scans for it (editorRescanned).",
      'create refuses a class_name another script or an engine class holds, or an extends naming no class, with nothing written. parses is false for a script that fails only because a script it depends on does, and dependencies_with_errors names those.',
      "modify refuses additions that would stop a script that parses from parsing, and changes nothing. It gives the engine's reasons and the line each addition is on. With an editor serving the project it reloads the script there too (editorReloaded). editorNote says when it could not, or when a script tab holds unsaved edits that saving would write over the file.",
      'rename renames a class or a member wherever the engine uses it. A class_name is renamed from the files and needs no editor. That covers every bare use in code, the declaration, and the script_class a .tres records. It covers doc links such as [Told] and [method Told.say] too.',
      "rename of anything else, an inner class and an enum value included, works from what the editor's language server resolves to it, so it needs the editor open on this project. A method is renamed together with every override of it in the classes inheriting it. Doc links naming the member through any class inheriting it are renamed too. So is a scene's or resource's saved value of a variable on a node or resource whose script inherits it. So is a connection naming the signal on its emitter or the method on its receiver.",
      'rename refuses a new name already taken, with nothing written. For a member, that includes a new name a class inheriting it already uses in code. changed lists each file with its changed lines as they now read.',
      'leftAlone lists every other whole-word occurrence of the old name with what the tokenizer makes of it. That is code, string, comment, doc, nodePath, scene, text, or ignored for a file under a .gdignore directory. Where it is not plain, it says why. One case is a string that is the old name whole. Others are a node named like the class, and a call on a value whose type the analyser could not tell.',
      "Nothing renames or compiles such a string, such as find_children's type or a call's method name. A comment, documentation line, string or text file line with nothing more to say is under leftAloneInProse by file, kind and line. Code that is certainly another symbol of the same name is under leftAloneOtherSymbols. summary.leftAlone counts each of the three lists beside the total.",
      "Past 300 lines the two grouped lists are written with each line's text to a file under the project's .godot directory. leftAloneDetail names the file. The newest ten such files are kept. Nothing in them was changed.",
      'A member rename answers under languageServer how many requests it made and how long they took. Afterwards an open editor scans the changed files and reloads every changed script, under editor. With no editor the class cache is rebuilt and the changed scripts compiled in a fresh engine, under classCache and compiled.',
      'written is true once the files are written. ok is false when what came after the write failed. The files are then left changed, and note says so.',
      'newScriptPath also rewrites every string that names the moved script by path, in the style it was written (res:// or relative). It rewrites the relative paths in the moved script itself too. A relative string stays as written where resource_edit move leaves one.',
    ].join('\n\n'),
    parameters: {
      projectPath: PROJECT_PATH,
      scriptPath: SCRIPT_PATH,
      className: {
        type: 'string',
        ops: ['create'],
        description: 'Not with content.',
      },
      extends: {
        type: 'string',
        ops: ['create'],
        description: "Default the template's class, else Node. Not with content.",
      },
      content: {
        type: 'string',
        ops: ['create'],
        description: 'The whole file as given, instead of template, className and extends.',
      },
      template: {
        type: 'string',
        enum: ['singleton', 'state_machine', 'component', 'resource'],
        ops: ['create'],
        description: 'resource extends Resource, the others Node.',
      },
      modifications: { ...SCRIPT_MODIFICATIONS, ops: ['modify'] },
      symbol: {
        type: 'string',
        ops: ['rename'],
        description:
          'Declared by scriptPath: its class_name, or a top-level method, variable, constant, signal, enum, enum value or inner class. All but a class_name need the editor open. In .cs, any type or member.',
      },
      newName: {
        type: 'string',
        ops: ['rename'],
        description: 'Must be unused.',
      },
      newScriptPath: {
        type: 'string',
        ops: ['rename'],
        description:
          'Also moves the script here with its .uid. The paths naming it are rewritten as resource_edit move rewrites them.',
      },
      preview: {
        type: 'boolean',
        ops: ['rename'],
        description: 'Report what would change and be left alone, writing nothing. Default false.',
      },
    },
    requires: ['projectPath', 'scriptPath'],
    operations: {
      create: { effect: 'additive', summary: 'a new script file', requires: [] },
      modify: {
        effect: 'additive',
        summary: 'add members to an existing script',
        requires: ['modifications'],
      },
      rename: {
        effect: 'destructive',
        summary: 'wherever the engine uses it',
        requires: ['symbol', 'newName'],
      },
      fix_warnings: {
        effect: 'destructive',
        summary: 'prefix unused locals and parameters with _, then check',
        requires: [],
      },
    },
  },
  {
    name: 'script_info',
    title: 'Script info',
    description: 'Reads a .gd or .cs file. To find a word, project_search.',
    answer:
      'structure of a .cs file is read from its text, with no engine or .NET. It answers language C#, class_name and extends of the class named as the file, is_abstract and global_class. Then signals, variables (fields and properties, is_export for [Export]), functions, constants, enums, inner_classes and line_count, each with its line. ' +
      "The other ops on a .cs file ask Microsoft's C# language server, installed with dotnet tool install --global roslyn-language-server --prerelease. It needs a .csproj and no editor, and the first call loads the project. definition and references give each place's file, line, column and text. " +
      'structure gives each parameter\'s default as the source text after its =, so = null reads "null". A parameter with none gives null. Static variables are marked is_static. A variable written with := has the type of a literal or built-in constructor it is given, marked inferred, as a constant always does. An export in an inspector group names it under group, as "Stats/Loot" for a subgroup. Each enum has its members under values and their numbers under numbers, counted as the engine counts and left out from one given an expression. inner_classes gives each with its name, line and extends, and its own members in the same fields. It also answers class_name, extends, is_abstract and line_count. dependencies are the paths the script loads or preloads as written, by a constant too, and the paths it or an inner class extends by. Then come the scripts declaring each project class_name its code uses, which classes_used names with the class. autoloads_used names each autoload the code uses, with its script. A member or inner class with a ## comment directly above it carries the text as doc. The script\'s own comment above class_name or extends comes back as class_doc. With includeInherited each inherited member carries inherited_from, the file declaring it. The answer gains inherits_from, the chain walked, and a name the script overrides is listed at both its lines. ' +
      'symbols gives each symbol its kind, the line and column of its name, and lastLine, the end of its declaration. detail is the language server\'s own text, which writes a default through the engine (Callable() as "null::null") and leaves out a signal\'s argument types. completion is narrowed to the part of a name written before the position. symbols, completion and hover name under unseenByEditor each project class the editor cannot see yet, with unseenNote. The language server reads such a class as nothing. A completion after self. in a script extending one comes back empty. editor_rescan brings it in.',
    parameters: {
      projectPath: PROJECT_PATH,
      scriptPath: SCRIPT_PATH,
      includeInherited: {
        type: 'boolean',
        ops: ['structure'],
        description:
          'Also members inherited from project scripts. For a native base class, editor_classes info.',
      },
      line: {
        type: 'integer',
        minimum: 1,
        ops: ['completion', 'hover', 'definition', 'references'],
        description: 'From 1, as the editor shows it.',
      },
      character: {
        type: 'integer',
        minimum: 1,
        ops: ['completion', 'hover', 'definition', 'references'],
        description: 'Column from 1, a tab counts as one.',
      },
    },
    requires: ['projectPath', 'scriptPath'],
    operations: {
      structure: {
        effect: 'read',
        summary: 'members, class_name, extends and dependencies, from the file',
        requires: [],
      },
      symbols: {
        effect: 'read',
        summary: 'language server symbols with kind and lines',
        requires: [],
      },
      completion: {
        effect: 'read',
        summary: 'completions at a position, at most 100',
        requires: ['line', 'character'],
      },
      hover: {
        effect: 'read',
        summary: 'hover text at a position',
        requires: ['line', 'character'],
      },
      definition: {
        effect: 'read',
        summary: 'where the name at a position is declared',
        requires: ['line', 'character'],
      },
      references: {
        effect: 'read',
        summary: 'every use of the name at a position',
        requires: ['line', 'character'],
      },
    },
    defaultOperation: 'structure',
  },
  {
    name: 'script_diagnostics',
    title: 'Script diagnostics',
    effect: 'read',
    description: `Checks scripts for errors and warnings with the editor's language server. Use after every script edit. With no editor, a headless engine compiles and checkedBy says engine. C# is checked by dotnet build. Lines and columns count from 1. content checks text not yet written. If staleAnalysis appears, run editor_rescan. ${CLASSES_REBUILT}`,
    answer:
      'With content, a headless engine compiles that text as the .gd or .gdshader at scriptPath, which need not exist, and writes nothing to it. Errors and warnings come with lines and no columns. ' +
      'A .cs script is checked by dotnet build on the .csproj beside project.godot, which needs the .NET SDK and no engine. Its diagnostics carry severity, code, message, line and column. errorsElsewhere lists the errors the build found outside the scripts asked for, each with its file. A folder takes in .cs files where the project has a .csproj. ' +
      'Each diagnostic carries its severity, its message, and line, column, endLine and endColumn as the editor shows them. One script is answered on its own. Several are answered together, each named by its res:// path. A script with nothing to report is named in nothingReported. Every other is answered under scripts, and a script that could not be read is named with why. A folder skips what the engine skips and the addons gdharness installed. A script named under a folder holding a .gdignore is checked as asked and listed under underGdignore. One under a folder holding its own project.godot is listed under inNestedProject. A class the class cache lacks is put in it first, under classesRebuiltFirst. ' +
      'The engine, with no editor, answers every error up to the first syntax error, at its line with no column. It answers the warnings at the levels the project sets, and warnings is null when it could not. A method or property another class lacks is not a compile error, since the object may be a subclass that has it. dependenciesWithErrors names the other scripts that failed while it loaded. typesMissingFromTheClassCache names a project class the engine could not resolve because the cache lacks it. A language server that stops answering partway leaves the rest to the engine. checkedBy then says language server, then engine, and checkedByLanguageServer counts the scripts it answered. ' +
      'A diagnostic the files disprove is named rather than passed on. A member the class cache or a project class it extends declares comes back under contradictedByTheFile, with the declaring script. A project class the diagnostic could not resolve comes back under typesTheEditorHasNotLoaded, with inTheClassCache. staleAnalysis names the remedy, usually editor_rescan. For an enum member, constant or static function of a global class, the remedy is editor_rescan with reloadScript on the declaring script. After a scan that left the class cache shorter than the files, the remedy is editor_launch restart. A class missing from the cache is mended by project_import refresh_classes.',
    parameters: {
      projectPath: PROJECT_PATH,
      scriptPath: {
        type: ['string', 'array'],
        items: { type: 'string' },
        description:
          'Script, folder (all .gd and .cs below) or a list, such as ["scripts/economy", "ui/shop.gd"].',
      },
      content: {
        type: 'string',
        description: 'Text to check instead of the file: one .gd or .gdshader scriptPath.',
      },
    },
    requires: ['projectPath', 'scriptPath'],
  },

  {
    name: 'resource_edit',
    title: 'Edit resources',
    description: `Reads, creates and changes resources, and works on project files. repair mends paths broken by a move made outside gdharness. create makes a .tres of any resource class (a Material class for a material). read answers in modify's form. Theme items are properties like \`Button/colors/font_color\`. A modify drops the lines read lists under notLoaded. move with no editor writes .uid and .import files, and leaves paths in .scn and .res files (leftAlone). ${PATHS_LEFT} ${CLASSES_REBUILT}`,
    answer: [
      WITHOUT_AN_EDITOR,
      'create and modify answer each property given under properties as the file holds it once saved. modify answers each one unset under unset. A property given its default is left out of a .tres file and named under notStored. alsoChanged names what the engine changed in step with a given property. alsoSaved names what the save changed, added or dropped in the main resource, as {property, was, saved}.',
      'create and modify name under loadsAs and setByScript (with setByScriptNote) what a script of the resource changes as the file loads. When a headless engine writes a resource whose script is not a tool, what that script changes is put back before the save. One where that cannot be done is refused with the file left as it was.',
      'A resource built into a scene becomes a file of its own in two calls. First create it with its _type and the rest of what a read answers for it as properties. Then set the property to the new file.',
      'read lists under notLoaded the lines the engine does not load, which a modify drops. read of a shader says whether it compiles under compiles, with compileErrors. A Curve reads as the inspector shows it (point_count, point_0/position). A file never imported is refused with the reimport that imports it.',
      'create_tileset gives a wholly transparent cell no tile and lists it under leftBlank. It describes a strip no whole tile reaches under notInAnyTile. It answers tileSize, the size the first source sets. A custom data layer written with modify after it takes a type name such as "int". create_shader answers compiles, and compileErrors with each error\'s line. create_mesh_library takes shapes and navigation below each child, and names under skipped those with no mesh.',
      "set_theme_color and set_theme_font_size set a controlType that is no Control or Window class as a type variation, with a note saying so. A colorName or fontSizeName the engine's theme gives the class none by is set, and its note names the nearest one the theme has. remove_theme_item without item takes the type with every item, and its base_type when it is a variation. The answer names each one removed.",
      'move rewrites every path naming what moved in a scene, resource, script, project.godot or other text file. It keeps the style each was written in, res:// or relative. It rewrites the relative paths inside a moved file too. leftAlone answers what this cannot rewrite: a .scn or .res file, and a string naming it any other way, such as the start of a path built at run time. A preview is refused when the move would be.',
      'move leaves a relative string as written in the text, tooltip_text, placeholder_text and resource_name of a scene or resource. So does one in node names and groups, on a ; comment line and in a .import file. A GDScript comment stays whole.',
      "history lists each call that changed files, newest first. With id it answers each file's diff from the copy kept before the call to the file now, and changedSince. A file written but not named in the call's arguments can have earlierContent not kept. Git holds committed files: this also covers a project without it, untracked and ignored files, and uncommitted work.",
      'delete names each file still referring to what goes, with its lines, and deletes nothing unless force. .uid and .import go with a file. copy gives the copy uids of its own, points what the copied files say of each other at the copies, and drops a copied class_name, listed under classNamesDropped. replace answers each changed line as was and now, at most 100. It is a preview unless write is true.',
      'repair takes each reference to a file that is not there, or that a uid finds elsewhere, and names the file it means under repairs, with proof uid or name. name is the one file of that name and type in the project. It never picks between two: unrepaired lists the rest with their candidates and why. It shows the lines it would change, and writes them only with write: true. notRewritten names a referring file it found nothing to change in, such as a path built in code.',
      "move with an editor open brings it up to date as after a move in the FileSystem dock. With none, an import pass rebuilds the uid cache. uidTable says whether it ran, and writtenByImport names the .uid and .import files it gave. A directory's answer names each file moved.",
    ].join('\n\n'),
    parameters: {
      projectPath: PROJECT_PATH,
      resourcePath: {
        ...RESOURCE_PATH,
        ops: [
          'read',
          'create',
          'modify',
          'create_shader',
          'create_tileset',
          'create_mesh_library',
          'set_theme_color',
          'set_theme_font_size',
          'remove_theme_item',
          'move',
          'copy',
          'delete',
          'replace',
          'write_text',
          'history',
          'restore',
        ],
        description: `${RESOURCE_FILE} move, copy, delete: also a directory. replace: the folder or file, "res://" for all. history, restore: only what is under it. read: also a sub-resource, such as "res://hero.tscn::Animation_jump".`,
      },
      resourceType: {
        type: 'string',
        ops: ['create'],
        description: 'Such as "PhysicsMaterial", or a class_name.',
      },
      properties: {
        ...PROPERTIES,
        ops: ['create', 'modify'],
        description: 'Godot names, values as in scene_node properties.',
      },
      unset: {
        type: 'array',
        items: { type: 'string' },
        ops: ['modify'],
        description:
          'Removes these, such as "shader_parameter/tint". An editor\'s next save writes an unset shader parameter back.',
      },
      script: {
        type: 'string',
        ops: ['create'],
        description: 'Script to attach.',
      },
      preset: {
        type: 'string',
        enum: [...RESOURCE_PRESET_NAMES],
        ops: ['create'],
        description:
          'A ready-made 3D material, or a 2D ShaderMaterial (flash, outline). properties win over it.',
      },
      includeDefaults: {
        type: 'boolean',
        ops: ['read'],
        description: 'Include default values. Default false.',
      },
      shaderType: {
        type: 'string',
        ops: ['create_shader'],
        enum: ['canvas_item', 'spatial', 'particles', 'sky', 'fog'],
        description: 'The shader_type.',
      },
      code: {
        type: 'string',
        ops: ['create_shader'],
        description: 'Default a minimal shader of that type.',
      },
      sources: { ...TILESET_SOURCES, ops: ['create_tileset'] },
      scenePath: {
        type: 'string',
        ops: ['create_mesh_library'],
        description: 'Each child of its root is an item.',
      },
      newPath: {
        type: 'string',
        ops: ['move', 'copy'],
        description: 'In the project. .import and .uid go along.',
      },
      force: {
        type: 'boolean',
        ops: ['delete'],
        description: 'Although still referred to.',
      },
      query: { type: 'string', ops: ['replace'], description: 'Matched within one line.' },
      replacement: {
        type: 'string',
        blank: true,
        ops: ['replace'],
        description: 'With regex, $1 is a group.',
      },
      regex: {
        type: 'boolean',
        ops: ['replace'],
        description: 'Default false.',
      },
      caseSensitive: { type: 'boolean', ops: ['replace'], description: 'Default false.' },
      fileTypes: {
        type: 'array',
        items: { type: 'string' },
        ops: ['replace'],
        description: 'Default every text file.',
      },
      write: {
        type: 'boolean',
        ops: ['replace', 'repair'],
        description: 'Default false: preview.',
      },
      content: {
        type: 'string',
        blank: true,
        ops: ['write_text'],
        description: 'The whole file.',
      },
      overwrite: {
        type: 'boolean',
        ops: ['write_text', 'restore'],
        description: 'Default false.',
      },
      id: {
        type: 'string',
        ops: ['history', 'restore'],
        description: 'A change history lists.',
      },
      preview: {
        type: 'boolean',
        ops: ['move'],
        description: 'Report what would move and change, writing nothing. Default false.',
      },
      controlType: {
        type: 'string',
        ops: ['set_theme_color', 'set_theme_font_size', 'remove_theme_item'],
        description:
          'A Control or Window class such as "Button", or a type variation. A name that is no class is set as a variation.',
      },
      colorName: {
        type: 'string',
        ops: ['set_theme_color'],
        description: 'Such as "font_color".',
      },
      color: { ...COLOUR, ops: ['set_theme_color'] },
      fontSizeName: {
        type: 'string',
        ops: ['set_theme_font_size'],
        description: 'Such as "font_size".',
      },
      size: {
        type: 'number',
        ops: ['set_theme_font_size'],
        description: 'Whole pixels, 1 or more.',
      },
      item: {
        type: 'string',
        ops: ['remove_theme_item'],
        description:
          'Such as `colors/font_color`. Without it, every item of controlType goes, with its base_type when it is a variation.',
      },
    },
    requires: ['projectPath'],
    operations: {
      repair: { effect: 'destructive', summary: 'mend broken references', requires: [] },
      read: { effect: 'read', summary: 'the properties a file sets', requires: ['resourcePath'] },
      create: {
        effect: 'destructive',
        summary: '',
        requires: ['resourcePath'],
        requiresOneOf: [['resourceType'], ['preset']],
      },
      modify: {
        effect: 'destructive',
        summary: 'set or unset properties',
        requires: ['resourcePath'],
      },
      create_shader: {
        effect: 'destructive',
        summary: 'a .gdshader file',
        requires: ['resourcePath', 'shaderType'],
      },
      create_tileset: {
        effect: 'destructive',
        summary: 'a TileSet from atlases, then modify writes layers and tile data',
        requires: ['resourcePath', 'sources'],
      },
      create_mesh_library: {
        effect: 'destructive',
        summary: 'a MeshLibrary for GridMap, from a scene of meshes',
        requires: ['resourcePath', 'scenePath'],
      },
      set_theme_color: {
        effect: 'destructive',
        summary: 'Theme colour',
        requires: ['resourcePath', 'controlType', 'colorName', 'color'],
      },
      set_theme_font_size: {
        effect: 'destructive',
        summary: 'Theme font size',
        requires: ['resourcePath', 'controlType', 'fontSizeName', 'size'],
      },
      remove_theme_item: {
        effect: 'destructive',
        summary: 'one item or a whole type',
        requires: ['resourcePath', 'controlType'],
      },
      move: {
        effect: 'destructive',
        summary: 'file or directory, rewriting paths naming it',
        requires: ['resourcePath', 'newPath'],
      },
      copy: {
        effect: 'additive',
        summary: 'file or directory, its copies naming each other',
        requires: ['resourcePath', 'newPath'],
      },
      delete: {
        effect: 'destructive',
        summary: 'file or directory, refused while referred to',
        requires: ['resourcePath'],
      },
      replace: {
        effect: 'destructive',
        summary: 'text in every file under resourcePath, previewed unless write',
        requires: ['resourcePath', 'query', 'replacement'],
      },
      history: {
        effect: 'read',
        summary: 'what calls changed, or how id differs now',
        requires: [],
      },
      restore: {
        effect: 'destructive',
        summary: 'files as before change id',
        requires: ['id'],
      },
      write_text: {
        effect: 'destructive',
        summary: 'a .json, .md, .cfg or other text file',
        requires: ['resourcePath', 'content'],
      },
    },
  },
];
