import { dictionary } from './dictionary.js';

/**
 * The tools and ops that answer from a short-lived headless engine: no editor window, no port, no running game.
 * Kept apart because a push gate cannot depend on an editor being open. The tool reference renders its list from here.
 */
export const HEADLESS_OPERATIONS: Readonly<Record<string, Readonly<Record<string, string>>>> = dictionary({
  project_settings: dictionary({
    get: 'get_project_setting',
    set: 'set_project_setting',
    unset: 'unset_project_setting',
    add_autoload: 'add_autoload',
    remove_autoload: 'remove_autoload',
    set_main_scene: 'set_main_scene',
    add_input_action: 'add_input_action',
    remove_input_action: 'remove_input_action',
    enable_plugin: 'enable_plugin',
    disable_plugin: 'disable_plugin',
    add_audio_bus: 'create_audio_bus',
    remove_audio_bus: 'remove_audio_bus',
    set_audio_bus_effect: 'set_audio_bus_effect',
    set_audio_bus_volume: 'set_audio_bus_volume',
    rename_audio_bus: 'rename_audio_bus',
    set_audio_bus_send: 'set_audio_bus_send',
  }),
  project_import: dictionary({
    status: 'get_import_status',
    options: 'get_import_options',
    set_options: 'set_import_options',
    uid: 'get_uid',
    refresh_classes: 'refresh_class_cache',
  }),
  project_export: dictionary({ list: 'list_export_presets', add_preset: 'add_export_preset' }),
  script_edit: dictionary({ create: 'create_script', modify: 'modify_script' }),
  script_info: dictionary({ structure: 'get_script_info' }),
  editor_classes: dictionary({
    query: 'query_classes',
    info: 'query_class_info',
    inheritance: 'inspect_inheritance',
  }),
});

/**
 * Ops that are a headless engine boot with no operations script: the engine's own passes. Apart from the table above,
 * which a guard holds to commands the script answers. Minting a `.uid` only happens in the engine's import, so those are that boot.
 */
export const ENGINE_PASSES: Readonly<Record<string, readonly string[]>> = dictionary({
  project_import: ['refresh_uids', 'reimport'],
});

export const DEPENDENCY_OPERATIONS = {
  forward: 'get_dependencies',
  reverse: 'find_resource_usages',
} as const;

/** Tools with no op that always answer from a short-lived headless engine, with the operations each sends. */
export const HEADLESS_TOOLS: Readonly<Record<string, readonly string[]>> = dictionary({
  project_dependencies: Object.values(DEPENDENCY_OPERATIONS),
});

/**
 * What the open editor answers for `from: "editor"`: a read, or a save of its copy of a scene. An op with no entry
 * is refused, since a caller could not tell which answered. The name is the addon's command, the same as the engine operation's.
 */
export const EDITOR_ANSWERS: Readonly<Record<string, Readonly<Record<string, string>>>> = dictionary({
  project_settings: dictionary({ get: 'get_project_setting' }),
  scene_create: dictionary({ save: 'save_scene' }),
});

type EditorCall = readonly [command: string, effect: 'reads' | 'writes'];

/**
 * The command each scene and resource op runs, in the open editor if there is one, else headless. Reads and the move
 * are answered by the server from the file and are not listed.
 */
export const EDITOR_CALLS: Readonly<Record<string, Readonly<Record<string, EditorCall>>>> = dictionary({
  scene_node: dictionary<EditorCall>({
    add: ['add_node', 'writes'],
    get: ['get_node_properties', 'reads'],
    set: ['set_node_properties', 'writes'],
    duplicate: ['duplicate_node', 'writes'],
    reparent: ['reparent_node', 'writes'],
    save_branch: ['save_branch', 'writes'],
    delete: ['delete_node', 'writes'],
    change_type: ['change_node_type', 'writes'],
    bake_navigation: ['bake_navigation', 'writes'],
    set_tilemap_cells: ['set_tilemap_cells', 'writes'],
  }),
  scene_signal: dictionary<EditorCall>({
    connect: ['connect_signal', 'writes'],
    disconnect: ['disconnect_signal', 'writes'],
    list: ['list_connections', 'reads'],
  }),
  scene_animation: dictionary<EditorCall>({
    create: ['create_animation', 'writes'],
    add_track: ['add_animation_track', 'writes'],
    remove_track: ['remove_animation_track', 'writes'],
    set: ['set_animation', 'writes'],
    rename: ['rename_animation', 'writes'],
    remove: ['remove_animation', 'writes'],
    add_state: ['add_animation_state', 'writes'],
    remove_state: ['remove_animation_state', 'writes'],
    connect_states: ['connect_animation_states', 'writes'],
    disconnect_states: ['disconnect_animation_states', 'writes'],
  }),
  resource_edit: dictionary<EditorCall>({
    create: ['create_resource', 'writes'],
    modify: ['modify_resource', 'writes'],
    create_shader: ['create_shader', 'writes'],
    create_tileset: ['create_tileset', 'writes'],
    set_theme_color: ['set_theme_color', 'writes'],
    set_theme_font_size: ['set_theme_font_size', 'writes'],
    remove_theme_item: ['remove_theme_item', 'writes'],
  }),
});
