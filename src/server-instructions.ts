import { projectPathSentence, THE_GAME_PICKED_IN_SHORT } from './tool-definitions.js';

export function serverInstructions(listing = ''): string {
  return [
    'gdharness builds, runs, tests and debugs Godot 4 games.',
    'Search for its tools to read or change scenes, scripts, resources and project settings, run the game, take screenshots, send input, set breakpoints or run gdUnit4 and GUT tests.',
    'Move, rename, copy or delete project files with resource_edit. A move or rename rewrites the references to them.',
    ...(listing === '' ? [] : [listing]),
    `${projectPathSentence()}.`,
    'A path inside the project is written either way, "scenes/main.tscn" or "res://scenes/main.tscn".',
    'Call editor_status when a call says no editor is connected, or before relying on unsaved editor state.',
    'Start the game with editor_run start, never by spawning an engine, and wait with editor_run wait.',
    'Judge every run by editor_output, whose description says when its clean is absent.',
    'The runtime_* tools work on the running game, which needs the runtime addon.',
    'The debug_* tools work on its debugger, whether this server started the game or the editor plays it.',
    THE_GAME_PICKED_IN_SHORT,
    'Scene and resource writes go through the editor when one serves the project, else a headless engine.',
    'writtenBy says which, and alsoSaved lists lines changed on other nodes.',
    'A refusal names what would have worked.',
    "The resource godot://guide/tools (the gdharness skill's tool reference) and the site say what each answer field means.",
  ].join(' ');
}
