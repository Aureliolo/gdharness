import { NODE_PRESET_NAMES, TRACK_PRESET_NAMES } from '../presets.js';
import {
  CLASSES_REBUILT,
  type JsonSchema,
  PROJECT_PATH,
  PROPERTIES,
  SCENE_PATH,
  type ToolSpec,
  WITHOUT_AN_EDITOR,
  XY,
} from './shared.js';

export const ALSO_SAVED =
  'A scene is saved as the engine holds it once loaded. One not last saved by an editor can gain or lose lines on any node, and alsoSaved lists each.';
const NODE_PATH: JsonSchema = {
  type: 'string',
  description: 'From the scene root, such as "Player/Sprite2D". "." is the root.',
};
const ANIMATION_TRACK: JsonSchema = {
  type: 'object',
  description: 'add_track: the track to add. remove_track: the one to remove, as read answers it.',
  properties: {
    type: {
      type: 'string',
      description: 'add_track: property, method, bezier or audio. remove_track: any of these types.',
      enum: [
        'property',
        'method',
        'position_3d',
        'rotation_3d',
        'scale_3d',
        'blend_shape',
        'bezier',
        'audio',
        'animation',
      ],
    },
    nodePath: {
      type: 'string',
      description:
        'Relative to the player\'s root_node. A property track also takes "Sprite2D:position" instead of property. Audio: a player node.',
    },
    property: {
      type: 'string',
      description: 'Property tracks, and bezier ones, which key one number.',
    },
    update: {
      type: 'string',
      enum: ['continuous', 'discrete', 'capture'],
      description:
        'Default: as the RESET track, else continuous for a whole float, vector, colour or transform property, else discrete, position:x too.',
    },
    interpolation: {
      type: 'string',
      enum: ['nearest', 'linear', 'cubic', 'linear_angle', 'cubic_angle'],
      description: 'Default: linear, or as the RESET track. An existing track keeps its own.',
    },
    loopWrap: {
      type: 'boolean',
      description: 'Blend the last key into the first. Default true, or as the RESET track.',
    },
    method: {
      type: 'string',
      description:
        'Method tracks. A missing method or args that do not fit are written too, with methodFound or argumentsFit false. remove_track: only keys calling it.',
    },
    keyframes: {
      type: 'array',
      description: 'add_track: keys at distinct times.',
      items: {
        type: 'object',
        properties: {
          time: { type: 'number', description: 'Seconds.' },
          value: { description: 'Property and bezier.' },
          inHandle: { ...XY, description: 'Bezier: x seconds and y value from the key. Default 0.' },
          outHandle: XY,
          stream: { type: 'string', description: 'Audio: res:// path.' },
          startOffset: { type: 'number', description: 'Audio: seconds cut.' },
          endOffset: { type: 'number' },
          transition: { type: 'number', description: 'Property tracks: easing to the next key. Default 1.' },
          args: { type: 'array', description: 'Method tracks.' },
        },
        required: ['time'],
        additionalProperties: false,
      },
    },
  },
  required: ['type', 'nodePath'],
  additionalProperties: false,
};
const TILEMAP_CELLS: JsonSchema = {
  type: 'array',
  description: 'A cell named twice takes its last entry.',
  items: {
    type: 'object',
    properties: {
      coords: XY,
      sourceId: { type: 'number', description: 'TileSet source, -1 erases.' },
      atlasCoords: { ...XY, description: 'Tile in the source.' },
      alternativeTile: { type: 'number' },
    },
    required: ['coords', 'sourceId'],
    additionalProperties: false,
  },
};

const NODE_EDIT: JsonSchema = {
  type: 'object',
  properties: {
    op: { type: 'string', enum: ['add', 'set', 'duplicate', 'reparent', 'delete'] },
    nodePath: { type: 'string' },
    parentNodePath: { type: 'string' },
    nodeType: { type: 'string' },
    instancePath: { type: 'string' },
    nodeName: { type: 'string' },
    preset: { type: 'string', enum: [...NODE_PRESET_NAMES] },
    properties: { type: 'object' },
    unset: { type: 'array', items: { type: 'string' } },
    editableChildren: { type: 'boolean' },
    placeholder: { type: 'boolean' },
    addGroups: { type: 'array', items: { type: 'string' } },
    removeGroups: { type: 'array', items: { type: 'string' } },
    newName: { type: 'string' },
    newParentPath: { type: 'string' },
    keepGlobalTransform: { type: 'boolean' },
    index: { type: 'integer', minimum: 0 },
    match: {
      type: 'object',
      description: 'set: not nodePath.',
      properties: {
        type: { type: 'string' },
        group: { type: 'string' },
        name: { type: 'string', description: 'Takes * and ?.' },
      },
      additionalProperties: false,
    },
  },
  required: ['op'],
  additionalProperties: false,
};

const XYZ: JsonSchema = { type: 'object' };
const GRIDMAP_CELLS: JsonSchema = {
  type: 'array',
  description: 'coords and to are {x, y, z}. to fills the box from coords.',
  items: {
    type: 'object',
    properties: {
      coords: XYZ,
      to: XYZ,
      item: { type: 'integer', description: '-1 erases.' },
      yaw: { type: 'number', description: 'Degrees, a multiple of 90.' },
      orientation: { type: 'integer', description: 'As get answers it.' },
    },
    required: ['coords', 'item'],
    additionalProperties: false,
  },
};
const INSTANCES: JsonSchema = {
  type: 'array',
  description: 'Each {position, rotationDegrees, scale}, as {x, y, z}. Replaces all. Or scatter.',
  items: XYZ,
};
const SCATTER: JsonSchema = {
  type: 'object',
  description: 'Random places on onNodePath, or between min and max. A seed repeats.',
  properties: {
    count: { type: 'integer' },
    seed: { type: 'integer' },
    onNodePath: { type: 'string', description: 'A MeshInstance3D.' },
    min: XYZ,
    max: XYZ,
    minScale: { type: 'number' },
    maxScale: { type: 'number' },
    randomYaw: { type: 'boolean', description: 'Default true.' },
    alignToNormal: { type: 'boolean' },
  },
  required: ['count'],
  additionalProperties: false,
};

export const SCENE_TOOLS: readonly ToolSpec[] = [
  {
    name: 'scene_create',
    title: 'Create or save a scene',
    description: `Creates or saves a scene file. Add nodes with scene_node. create makes any missing folder of the path. ${CLASSES_REBUILT}`,
    answer:
      `${WITHOUT_AN_EDITOR} ${ALSO_SAVED} ` +
      "create names a folder it made under madeFolder. It names the root as scene_node get names a node. rootNodeType is its engine class, scriptClass its class_name, and script the script it carries. A root made from a class_name is made as that script's base with the script attached. With inherits, the root is an instance of that scene, so changes there reach it. The answer names the scene under inherits. A save of a scene open in the editor saves the editor's copy, unsaved changes included. save with from editor opens a closed scene in the editor, and gives its @tool scripts and layout their frames. It then saves and closes it, and says so under openedFirst, or stillOpen when it could not close it.",
    parameters: {
      projectPath: PROJECT_PATH,
      scenePath: SCENE_PATH,
      rootNodeType: {
        type: 'string',
        ops: ['create'],
        description: 'Class or class_name. Default Node.',
      },
      rootNodeName: {
        type: 'string',
        ops: ['create'],
        description: 'Default the class name.',
      },
      inherits: {
        type: 'string',
        ops: ['create'],
        description: 'A scene to inherit, such as "parts/crate.tscn". Not with rootNodeType.',
      },
      script: { type: 'string', ops: ['create'], description: 'Attached to the root.' },
      newPath: {
        type: 'string',
        ops: ['save_as'],
        description: 'An existing file is refused.',
      },
      from: {
        type: 'string',
        enum: ['editor'],
        ops: ['save'],
        description: 'editor opens a closed scene in the editor and saves it there.',
      },
    },
    requires: ['projectPath', 'scenePath'],
    operations: {
      create: { effect: 'destructive', summary: 'a scene with one root node', requires: [] },
      save: {
        effect: 'destructive',
        summary: 'as the editor holds it, or as the file loads if closed there',
        requires: [],
      },
      save_as: { effect: 'destructive', summary: 'save a copy', requires: ['newPath'] },
    },
    defaultOperation: 'create',
  },
  {
    name: 'scene_tree',
    title: 'Scene tree',
    effect: 'read',
    description: `Lists a scene file's nodes: names, classes and hierarchy. Needs no editor. For a running game, runtime_inspect tree. ${CLASSES_REBUILT}`,
    answer:
      'type is the engine class, and a node whose script declares a class_name names it under scriptClass. The nodes listed under an instance come from its file. Its editableChildren says whether this scene, or one it inherits, keeps values of its own for them. One saved as a placeholder answers placeholder true, with InstancePlaceholder as its type. The root of an inheriting scene names the scene under inherits. Every node that scene or one further down makes names its file under inheritedFrom. A node in any group answers groups, sorted, from this file and every scene it comes from. The engine stops reading at a node instancing a scene it cannot load, and notRead lists that node and every one after it. A node at the last level that has children says how many under childrenNotListed. With properties, defaultsLeftOut counts the defaults left out, and on a node another scene makes setHere names the properties this file sets. A TileMapLayer or TileMap whose cells the file sets answers cellCount and cellsListedBy, the scene_node get call that lists them. An editor serving the project answers and says whether it holds unsaved changes to the scene. With none, a headless engine reads the file without making its nodes, so no script of theirs runs. readFrom says editor or file. With from editor the scene has to be open there. The tree is what a save would write, and notSaved lists the nodes a save leaves out, as {path, type}. className, namePattern and group answer matches, a flat list in tree order, in place of tree, with matchCount. matches and notSaved hold 100 at most, and matchesNotListed and notSavedNotListed count the rest.',
    parameters: {
      projectPath: PROJECT_PATH,
      scenePath: SCENE_PATH,
      depth: {
        type: 'integer',
        minimum: 0,
        description: '0 is the root alone. Default all.',
      },
      includeProperties: {
        type: 'boolean',
        description: "Properties that differ from a new node's. Default false.",
      },
      includeDefaults: {
        type: 'boolean',
        description: 'Every stored property, about 80 on a Control. Turns includeProperties on.',
      },
      from: {
        type: 'string',
        enum: ['editor'],
        description: 'editor reads the open scene, unsaved changes included.',
      },
      className: {
        type: 'string',
        description: 'Only nodes of this class or class_name, subclasses included.',
      },
      namePattern: { type: 'string', description: 'Only names matching, with * and ?, such as "Enemy*".' },
      group: { type: 'string', description: 'Only nodes in this group.' },
    },
    requires: ['projectPath', 'scenePath'],
  },
  {
    name: 'scene_node',
    title: 'Scene nodes',
    description: `Adds, reads, changes, moves or deletes a node in a scene file, or runs GDScript against the scene. For a running game, runtime_inspect and runtime_invoke. set properties {"name": "Boss"} renames. A rename or a reparent rewrites the paths naming the node, here and in the scenes instancing or inheriting this one, saving an animation library kept in its own .tres. A delete rewrites none. ${CLASSES_REBUILT}`,
    answer: [
      WITHOUT_AN_EDITOR,
      "get answers nodeType, the node's engine class, with scriptClass when its script declares a class_name. nodePath is its path from the root however it was named, and setHere the properties this scene's own file sets on it. valuesFrom is the scene every value outside setHere comes from, when another scene makes the node. An instance of another scene also answers instanceOf, editableChildren and placeholder. groupsHere is the groups this file puts it in, when another scene puts it in others.",
      "get and measure say readFrom, editor or file. From the file, scripts run as the headless or editor instance runs them. global is {position, rotation_degrees, scale} with the scene placed at the origin, and a Control's size. bounds is {position, size, center, end, nodesMeasured} over meshes and other 3D geometry, or over Controls, sprites, polygons, 2D collision shapes and TileMapLayers. measure answers fromPosition, toPosition, offset and distance between the origins of two 3D nodes, or two 2D or Control nodes. layoutNote says a container arranges the node only in a tree, which from editor reads.",
      "get's layers gives each layer mask (collision_layer, collision_mask, visibility_layer) as the layers it holds, {layer, name}, with the name project.godot gives the layer. placement is a Node3D's position, rotation_degrees and scale from its transform. Each list is answered only when it names anything. groups lists, sorted, every group a node is in, on a get, an add that gave addGroups and every set that changes them.",
      'add and set answer each property given under properties as the node holds it once written. set answers each one unset under unset, and unsetNote names the scene an unset value now follows. An add with instancePath saves the node as an instance of that file, as Instantiate Child Scene does, and properties set its root.',
      'add and set leave out of the file a value the node has without it, as the editor does. That is what the scene it comes from gives, or its default. notStored names it, and notStoredNote says what it follows now.',
      'properties takes more forms than the listed ones. "script" is attached before the rest. An enum takes its number or its name, such as Add or BLEND_MODE_ADD. A map keyed by anything but text, such as Dictionary[Vector2i, int], takes {"_type": "Dictionary", "entries": [[key, value], ...]}. A "metadata/" key that is not there is added, and null takes it off, named under metadataRemoved.',
      'Each value is read back once set, and one the engine changed or refused is refused with what it holds. A key reaching into a built-in resource, "sources/0/0:0/0/probability" on a TileSet or "lines/1/text" on a list of resources, writes inside it. Writing to the next element of a list the engine keeps by index makes it.',
      "Every write answers alsoChanged, the other properties the engine changed in step, as {was, now}, such as a Control's offsets with its size. It also gives those a reparent changed to keep the node where it is drawn, or that the new parent sets. namesNoNode gives each node path written naming no node. sharedWith gives, for a property written through a resource built into the scene, each other {node, property} holding it, which changed too.",
      "Every write answers setByScript, what a script that is not a tool set as a headless write ran, which the file does not hold. loadsAs gives a value the node's own script changes as the scene loads. outsideDeclared names a value outside the declared range, enum or flags, a file its filter does not take, or an alpha on a colour declared without one. Each is written as given.",
      'A rename and a reparent rewrite the NodePath values and animation tracks naming the node, here and in the scenes instancing or inheriting this one. retargeted lists each rewrite and notRetargeted each one left, with the reason. followed names the other scenes rewritten, and notFollowed those left as they were, with why. A Node3D kept in place under a parent scaled unevenly ends up sheared, said under sheared.',
      'scriptsNaming lists each script line that reads a node by the old path a rename, a reparent or a delete took. Each is {scenePath, nodePath, script, line, from, to}, with to the path that reaches it now. Scripts are left as they were, as the editor leaves them, so each line listed fails until it is changed. It reads $Path, %Unique, and a string handed to get_node, get_node_or_null or has_node. A path built at run time is not seen.',
      "delete answers deletedWithIt, each node of this scene's own that went with it. stillNaming lists each node path and track that named a deleted node, here and in the scenes instancing or inheriting this one. A node-typed value that held one now holds null, marked cleared: true. connectionsRemoved lists each connection from or to a deleted node, as {sourceNodePath, signalName, targetNodePath, methodName}.",
      'delete takes from a scene instancing or inheriting this one what it kept for a deleted node. dropped lists it as {scenePath, nodePath, entry}, entry being values, node, connection or editable. That scene is named under followed.',
      'duplicate answers connectionsCopied, the connections its copy got, in the shape a delete gives. notUnique lists each copy of a node with a unique name, which the original keeps.',
      'change_type answers nodeType and wasType, with scriptClass when nodeType named a class_name. dropped names each value the new class lacks, and connectionsRemoved each connection it has no signal or method for. cleared names each node value typed so it cannot hold the new class, now null, as {nodePath, property}.',
      "save_branch writes the node and its children to newScenePath, .tscn when it has no extension. They keep their values, built-in resources, groups and the connections among them. The instance put in its place keeps the node's name, place among its siblings, position, rotation, scale and unique_id. It answers nodePath, newScenePath and index.",
      "save_branch's connectionsLost lists each connection from inside the new scene to outside it that the file cannot hold. namesOutside lists each node path or node in the new scene that reaches a node outside it, as {nodePath, property, path, names}. A path reaches it only where the scene is instanced as here, and a node is cleared (cleared: true). A %unique path across the branch edge is written as the plain path, under retargeted, and scriptsNaming gives each script line naming a node that way. A scene that instances or inherits this one and keeps values below the branch gets the instance marked editable there, named under followed.",
      'set_tilemap_cells answers placed and erased. They count the cells as they end.',
      "get also answers a GridMap's cells and library items, and a MeshInstance3D's meshFacts: aabb, surfaces and problems. An imported model is a scenePath too.",
      'add_collision shapes the body above the mesh, or a new StaticBody3D under it. bake_csg takes the top CSG shape and keeps it.',
      "bake_navigation answers polygons, vertices and savedTo, the polygon's file. made is true when the region had none and was given one. A note says why when none came out, and meshesNote gives the engine's mesh warning. A 2D bake that read no obstacle says in its note that all its outlines enclose is walkable. It names the nodes giving obstacles that sit under no region.",
      'batch saves once, all edits or none, and a later edit sees earlier ones. set with match answers matched, and notWritten for matches in closed instances.',
      "A node this scene inherits takes values of this scene's own. So does a node inside an instance once that instance's editableChildren is true. editableChildren false answers the nodes whose values went under droppedValues and the added nodes under droppedNodes. unset of a shader parameter is written back at the shader's default by an editor with a renderer on its next save.",
      'run takes code as a function body with scene, the root of the scene loaded from its file and not in a tree, so get_tree() and await do not work. return gives result, a node as its path from the root. The file is written only with save true, and not when the code raised an error or was still looping at timeoutMs. A node the code adds under the root is saved. With an editor serving the project the code runs in the editor, where scripts that are not tools do not run. Without scenePath scene is null and no file is read or written, and in the open editor the code can use EditorInterface.',
      ALSO_SAVED,
    ].join('\n\n'),
    parameters: {
      projectPath: PROJECT_PATH,
      scenePath: { ...SCENE_PATH, description: 'Such as "scenes/main.tscn". run can omit it.' },
      operations: { type: 'array', items: NODE_EDIT, ops: ['batch'], description: 'In order.' },
      preview: {
        type: 'boolean',
        ops: ['batch'],
        description: 'Write nothing.',
      },
      nodePath: {
        ...NODE_PATH,
        ops: [
          'get',
          'set',
          'duplicate',
          'reparent',
          'delete',
          'change_type',
          'save_branch',
          'set_tilemap_cells',
          'bake_navigation',
          'measure',
          'set_gridmap_cells',
          'add_collision',
          'bake_csg',
          'set_multimesh',
        ],
      },
      toNodePath: { type: 'string', ops: ['measure'], description: 'The other node.' },
      from: {
        type: 'string',
        enum: ['editor'],
        ops: ['get', 'measure', 'run'],
        description: 'editor reads the open scene, unsaved changes included.',
      },
      global: {
        type: 'boolean',
        ops: ['get'],
        description: 'Position, rotation and scale with every parent applied.',
      },
      bounds: {
        type: 'boolean',
        ops: ['get'],
        description: 'The box around the node and everything under it that has a size.',
      },
      newScenePath: {
        type: 'string',
        ops: ['save_branch'],
        description: 'Such as "props/crate.tscn". An existing file is refused.',
      },
      parentNodePath: {
        type: 'string',
        ops: ['add', 'duplicate'],
        description: 'add: the parent, default the root. duplicate: where the copy goes.',
      },
      nodeType: {
        type: 'string',
        ops: ['add', 'change_type'],
        description: 'Such as "CharacterBody2D", or a class_name.',
      },
      instancePath: {
        type: 'string',
        ops: ['add'],
        description: 'A scene to instance, such as "ui/panel.tscn".',
      },
      nodeName: { type: 'string', ops: ['add'], description: 'The new node.' },
      preset: {
        type: 'string',
        enum: [...NODE_PRESET_NAMES],
        ops: ['add', 'set'],
        description: 'A ready-made set of properties, and on add the nodeType. properties win over it.',
      },
      properties: { ...PROPERTIES, ops: ['add', 'set'] },
      unset: {
        type: 'array',
        items: { type: 'string' },
        ops: ['set'],
        description:
          "Removes these from this scene's file, such as \"modulate\", leaving the source's value. An editor's next save writes an unset shader parameter back.",
      },
      editableChildren: {
        type: 'boolean',
        ops: ['set'],
        description:
          'On an instance: whether its children are editable. false drops the values and nodes added below it.',
      },
      placeholder: {
        type: 'boolean',
        ops: ['add', 'set'],
        description: 'Save an instance as a placeholder (add with instancePath, or set).',
      },
      addGroups: {
        type: 'array',
        items: { type: 'string' },
        ops: ['add', 'set'],
        description: 'Groups to join.',
      },
      removeGroups: {
        type: 'array',
        items: { type: 'string' },
        ops: ['set'],
        description: 'Groups to leave. One it is not in is refused.',
      },
      newName: {
        type: 'string',
        ops: ['duplicate'],
        description: "The copy's name. It keeps the children's connections.",
      },
      newParentPath: {
        type: 'string',
        ops: ['reparent'],
        description: 'May be the current parent, to reorder.',
      },
      keepGlobalTransform: {
        type: 'boolean',
        ops: ['reparent'],
        description:
          'Default true: stays where drawn, as in the editor (a Control keeps position only). false keeps its own transform.',
      },
      index: {
        type: 'integer',
        minimum: 0,
        ops: ['add', 'duplicate', 'reparent'],
        description: '0 is first. Default last, or right after the original for a copy under its parent.',
      },
      includeDefaults: {
        type: 'boolean',
        ops: ['get'],
        description: 'Include default values. Default false.',
      },
      layer: {
        type: 'number',
        ops: ['set_tilemap_cells'],
        description: 'TileMap layer. Default 0.',
      },
      cells: { ...TILEMAP_CELLS, ops: ['set_tilemap_cells'] },
      code: {
        type: 'string',
        ops: ['run'],
        description: 'GDScript statements, run as a function body. return gives the result.',
      },
      save: {
        type: 'boolean',
        ops: ['run'],
        description: 'Write the scene as the code left it. Default false.',
      },
      timeoutMs: {
        type: 'integer',
        minimum: 1,
        maximum: 20000,
        ops: ['run'],
        description: 'Default 5000.',
      },
      gridCells: { ...GRIDMAP_CELLS, ops: ['set_gridmap_cells'] },
      clear: { type: 'boolean', ops: ['set_gridmap_cells'], description: 'Empty it first.' },
      shape: {
        type: 'string',
        enum: ['trimesh', 'convex', 'box', 'sphere', 'capsule'],
        ops: ['add_collision'],
        description: 'Default trimesh, for still geometry.',
      },
      mesh: {
        type: 'string',
        ops: ['set_multimesh'],
        description: 'A mesh file or MeshInstance3D. Default what it draws.',
      },
      instances: { ...INSTANCES, ops: ['set_multimesh'] },
      scatter: { ...SCATTER, ops: ['set_multimesh'] },
    },
    requires: ['projectPath', 'scenePath'],
    operations: {
      add: {
        effect: 'additive',
        summary: 'a node of class nodeType, or an instance of the scene at instancePath',
        requires: ['nodeName'],
      },
      get: {
        effect: 'read',
        summary: 'class, properties, where values come from, cells, mesh facts',
        requires: ['nodePath'],
      },
      set: {
        effect: 'destructive',
        summary: 'properties, groups, editableChildren, placeholder, any together',
        requires: ['nodePath'],
      },
      measure: {
        effect: 'read',
        summary: 'the offset and distance between two nodes',
        requires: ['nodePath', 'toNodePath'],
      },
      duplicate: {
        effect: 'additive',
        summary: 'copies the subtree',
        requires: ['nodePath', 'newName'],
      },
      reparent: {
        effect: 'destructive',
        summary: 'new parent, or new place among siblings',
        requires: ['nodePath', 'newParentPath'],
      },
      delete: { effect: 'destructive', summary: '', requires: ['nodePath'] },
      change_type: {
        effect: 'destructive',
        summary: 'keeps name, children, script and matching values',
        requires: ['nodePath', 'nodeType'],
      },
      save_branch: {
        effect: 'destructive',
        summary: 'the subtree becomes its own scene, instanced in place',
        requires: ['nodePath', 'newScenePath'],
      },
      batch: {
        effect: 'destructive',
        summary: 'many edits, all or none',
        requires: ['operations'],
      },
      set_tilemap_cells: {
        effect: 'destructive',
        summary: 'tiles in a TileMapLayer or TileMap',
        requires: ['nodePath', 'cells'],
      },
      set_gridmap_cells: {
        effect: 'destructive',
        summary: 'MeshLibrary items in a GridMap',
        requires: ['nodePath'],
      },
      add_collision: {
        effect: 'destructive',
        summary: "a shape from a MeshInstance3D's mesh. Again replaces it",
        requires: ['nodePath'],
      },
      bake_csg: {
        effect: 'destructive',
        summary: 'a CSG shape into a MeshInstance3D beside it',
        requires: ['nodePath'],
      },
      set_multimesh: {
        effect: 'destructive',
        summary: 'the instances of a MultiMeshInstance3D',
        requires: ['nodePath'],
      },
      bake_navigation: {
        effect: 'destructive',
        summary:
          "a NavigationRegion2D or 3D from the geometry under it, into the scene or the navigation resource's own file, which every scene using it shares",
        requires: ['nodePath'],
      },
      run: {
        effect: 'destructive',
        summary: 'run GDScript against the scene',
        requires: ['code'],
        spares: ['scenePath'],
      },
    },
  },
  {
    name: 'scene_signal',
    title: 'Scene signals',
    description: `Connects, disconnects and lists signals in a scene file. A connect to a missing method, or one that cannot take the signal's arguments, is written, with methodFound or argumentsFit false. A missing method is refused with binds or unbinds. A write puts back each connection the engine dropped on load, under unmadeConnections. ${CLASSES_REBUILT}`,
    answer:
      `${WITHOUT_AN_EDITOR} ${ALSO_SAVED} ` +
      'Each connection answers its flags as the number and as flagNames, binds and unbinds only when it has them. persist is on every connection, since a scene saves no other kind, and is added to flags either way. A read can name inherited, 32, on a connection an instanced scene makes. A connect of a pair already connected says alreadyConnected, and keeps what the call does not give. flagsBefore, bindsBefore and unbindsBefore show what it changed. Until a method a connect names exists, the signal fails each time it is emitted. A method may not take what the signal passes, with its unbinds, binds and appended source. Such a connection is written too, and answers argumentsFit false with misfit saying why. list gives each connection its methodFound, and misfit when it has one. It marks editable false on a connection a scene this one instances or inherits makes, and names that scene under madeIn. A file can hold a connection the engine loads the scene without. It binds to a missing method, or its source no longer declares its signal, or its node is gone. Any tool writing the scene, this one included, puts each back as the file held it and names it in its answer under unmadeConnections.',
    parameters: {
      projectPath: PROJECT_PATH,
      scenePath: SCENE_PATH,
      sourceNodePath: { type: 'string', ops: ['connect', 'disconnect'], description: 'Emitter.' },
      signalName: {
        type: 'string',
        ops: ['connect', 'disconnect'],
        description: 'Such as "pressed".',
      },
      targetNodePath: {
        type: 'string',
        ops: ['connect', 'disconnect'],
        description: 'Receiver.',
      },
      methodName: {
        type: 'string',
        ops: ['connect', 'disconnect'],
        description: 'Method on the receiver.',
      },
      flags: {
        type: 'number',
        ops: ['connect'],
        description:
          'ConnectFlags summed: deferred 1, persist 2, one_shot 4, reference_counted 8, append_source_object 16.',
      },
      binds: {
        type: 'array',
        ops: ['connect'],
        description: "Appended after the signal's arguments. [] removes them. Default unchanged.",
      },
      unbinds: {
        type: 'integer',
        minimum: 0,
        ops: ['connect'],
        description: 'Signal arguments dropped from the end. 0 removes. Default unchanged.',
      },
      nodePath: { type: 'string', ops: ['list'], description: "Only this node's." },
    },
    requires: ['projectPath', 'scenePath'],
    operations: {
      connect: {
        effect: 'additive',
        summary: '',
        requires: ['sourceNodePath', 'signalName', 'targetNodePath', 'methodName'],
      },
      disconnect: {
        effect: 'destructive',
        summary: '',
        requires: ['sourceNodePath', 'signalName', 'targetNodePath', 'methodName'],
      },
      list: { effect: 'read', summary: 'every connection', requires: [] },
    },
  },
  {
    name: 'scene_animation',
    title: 'Animations',
    description: `Reads and edits AnimationPlayer animations and AnimationTree states in a scene file. Add the player or tree with scene_node add. Autoplay is scene_node set. ${CLASSES_REBUILT}`,
    answer:
      `${WITHOUT_AN_EDITOR} ${ALSO_SAVED} read and read_states need no editor. ` +
      'scene_node set of libraries/<name> attaches an AnimationLibrary file to a player, and its unset takes it off. A track naming a node or property the scene does not have plays nothing: read marks it missing, saying which. ' +
      'add_track on an existing track adds keys to it. remove_track takes out every matching track, or with a method only the keys calling it. ' +
      "read without animationName lists the animations, each with the number of its tracks under tracks. add_track on a path the animation already has a track of that type for answers existingTrack true, and keysAdded beside keys, the track's count. replaceKeys names each key it replaced under keysReplaced, its time and the value it held, and keysAdded then counts only the new times. A key written past the animation's end, by add_track or by a set that shortens it, is kept. pastLength names it, since it never plays. To move a key, remove it with times and add it at the new time. create names a library it made under libraryMade, an empty name being the player's default library. rename renames the player's autoplay and every state playing the animation, named under autoplay and statesFollowed. remove clears the player's autoplay when it named the animation. statesPlayingNothing names the states that played it, which stay until remove_state takes them out. " +
      'read_states gives each state that plays an animation animationFound, and animationMissing saying why when the player lacks it. add_state writes a state for an animation the player lacks all the same, and answers animationFound false. It puts the state right of the rightmost state in the graph, answered under position. remove_state names the transitions it took out under transitionsRemoved. Every state machine has Start and End, which cannot be added or removed. A transition from Start sets the first state. An immediate auto transition with no advanceCondition leaves its state the frame the state is reached. advanceMode defaults to auto for a transition leaving Start, since a machine leaves Start only through an auto one. ' +
      'read_states also reads a blend tree or space. scene_node set tree_root gives the tree its root. Blend amounts are under parameters/ on the AnimationTree.',
    parameters: {
      projectPath: PROJECT_PATH,
      scenePath: SCENE_PATH,
      playerNodePath: {
        type: 'string',
        ops: ['read', 'create', 'add_track', 'remove_track', 'set', 'rename', 'remove'],
        description: 'AnimationPlayer node.',
      },
      animationName: {
        type: 'string',
        ops: [
          'read',
          'create',
          'add_track',
          'remove_track',
          'set',
          'rename',
          'remove',
          'add_state',
          'add_blend_node',
          'add_blend_point',
        ],
        description: '"walk", or "moves/walk" with its library. read: omit to list all.',
      },
      newName: {
        type: 'string',
        ops: ['rename'],
        description: 'The new name.',
      },
      length: {
        type: 'number',
        ops: ['create', 'set'],
        description: 'Seconds, above 0. create: default 1.',
      },
      loopMode: {
        type: 'string',
        ops: ['create', 'set'],
        enum: ['none', 'linear', 'pingpong'],
        description: 'create: default none.',
      },
      step: {
        type: 'number',
        ops: ['create', 'set'],
        description: 'Snap seconds, 0 or more. create: default 0.1.',
      },
      track: { ...ANIMATION_TRACK, ops: ['add_track', 'remove_track'] },
      times: {
        type: 'array',
        items: { type: 'number' },
        ops: ['remove_track'],
        description: 'Key times to remove. Default every key.',
      },
      preset: {
        type: 'string',
        enum: [...TRACK_PRESET_NAMES],
        ops: ['add_track'],
        description: 'Property and keyframes of a 2D or Control track, given type and nodePath.',
      },
      replaceKeys: {
        type: 'boolean',
        ops: ['add_track'],
        description: 'Overwrite a key at the same time. Default false refuses.',
      },
      animTreePath: {
        type: 'string',
        ops: [
          'read_states',
          'add_state',
          'remove_state',
          'connect_states',
          'disconnect_states',
          'add_blend_node',
          'add_blend_point',
          'connect_blend',
        ],
        description: 'AnimationTree node.',
      },
      stateName: {
        type: 'string',
        ops: ['add_state', 'remove_state'],
        description: 'State name.',
      },
      stateMachinePath: {
        type: 'string',
        ops: [
          'read_states',
          'add_state',
          'remove_state',
          'connect_states',
          'disconnect_states',
          'add_blend_node',
          'add_blend_point',
          'connect_blend',
        ],
        description: 'Names down to a nested machine, tree or space. Default the root.',
      },
      nodeName: {
        type: 'string',
        ops: ['add_blend_node', 'add_blend_point'],
        description: 'Name of the node. add_blend_point: default after the animation.',
      },
      nodeType: {
        type: 'string',
        ops: ['add_blend_node', 'add_blend_point'],
        enum: [
          'Animation',
          'Blend2',
          'Blend3',
          'Add2',
          'Add3',
          'Sub2',
          'OneShot',
          'TimeScale',
          'TimeSeek',
          'BlendTree',
          'StateMachine',
          'BlendSpace1D',
          'BlendSpace2D',
        ],
        description: 'Default Animation.',
      },
      position: {
        type: ['number', 'object'],
        ops: ['add_blend_point'],
        description: 'Number (1D) or {x, y} (2D). The range widens to it.',
      },
      fromNode: {
        type: 'string',
        ops: ['connect_blend'],
        description: 'Node whose result is fed in.',
      },
      toNode: {
        type: 'string',
        ops: ['connect_blend'],
        description: 'Node fed. "output" is the tree\'s result.',
      },
      input: {
        type: ['number', 'string'],
        ops: ['connect_blend'],
        description: 'Index or name. Default the first free one.',
      },
      fromState: {
        type: 'string',
        ops: ['connect_states', 'disconnect_states'],
        description: 'Source state. One from Start sets the first state.',
      },
      toState: {
        type: 'string',
        ops: ['connect_states', 'disconnect_states'],
        description: 'Target state.',
      },
      transitionType: {
        type: 'string',
        ops: ['connect_states'],
        enum: ['immediate', 'sync', 'at_end'],
        description:
          'at_end waits for the animation to end, sync keeps the playback position. Default immediate.',
      },
      advanceCondition: {
        type: 'string',
        ops: ['connect_states'],
        description: 'Name under parameters/conditions/. Needs advanceMode auto.',
      },
      advanceMode: {
        type: 'string',
        ops: ['connect_states'],
        enum: ['auto', 'enabled', 'disabled'],
        description:
          'enabled advances only by travel(). Default auto with advanceCondition or from Start, else enabled.',
      },
    },
    requires: ['projectPath', 'scenePath'],
    operations: {
      read: {
        effect: 'read',
        summary: "a player's animations, or one with tracks in add_track's shape",
        requires: ['playerNodePath'],
      },
      read_states: {
        effect: 'read',
        summary: "a state machine's states and transitions, or a blend tree's or space's parts",
        requires: ['animTreePath'],
      },
      create: {
        effect: 'additive',
        summary: 'a new animation, and its library when the player lacks it',
        requires: ['playerNodePath', 'animationName'],
      },
      add_track: {
        effect: 'additive',
        summary: 'property or method track',
        requires: ['playerNodePath', 'animationName', 'track'],
      },
      remove_track: {
        effect: 'destructive',
        summary: 'every matching track, or some of its keys, and a track left with no key goes',
        requires: ['playerNodePath', 'animationName', 'track'],
      },
      set: {
        effect: 'destructive',
        summary: 'length, loop mode or step',
        requires: ['playerNodePath', 'animationName'],
      },
      rename: {
        effect: 'destructive',
        summary: 'an animation, with what plays it',
        requires: ['playerNodePath', 'animationName', 'newName'],
      },
      remove: {
        effect: 'destructive',
        summary: "an animation, clearing the player's autoplay when it named it",
        requires: ['playerNodePath', 'animationName'],
      },
      add_state: {
        effect: 'additive',
        summary: 'a state playing an animation, written even when the player lacks it',
        requires: ['animTreePath', 'stateName', 'animationName'],
      },
      add_blend_node: {
        effect: 'additive',
        summary: 'a node in a blend tree or state machine',
        requires: ['animTreePath', 'nodeName'],
      },
      add_blend_point: {
        effect: 'additive',
        summary: 'a point in a blend space',
        requires: ['animTreePath', 'position'],
      },
      connect_blend: {
        effect: 'additive',
        summary: 'one blend tree node into another or into output',
        requires: ['animTreePath', 'fromNode', 'toNode'],
      },
      remove_state: {
        effect: 'destructive',
        summary: 'a state and its transitions',
        requires: ['animTreePath', 'stateName'],
      },
      connect_states: {
        effect: 'additive',
        summary: '',
        requires: ['animTreePath', 'fromState', 'toState'],
      },
      disconnect_states: {
        effect: 'destructive',
        summary: '',
        requires: ['animTreePath', 'fromState', 'toState'],
      },
    },
  },
];
