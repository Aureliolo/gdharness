/**
 * What a client shows its agent on connecting: the few habits that decide whether a session goes
 * well, and what every tool of a family would repeat. Short, because every session pays for it.
 */

import { projectPathSentence, THE_GAME_PICKED_IN_SHORT } from './tool-definitions.js';

export function serverInstructions(): string {
  return [
    `${projectPathSentence()}.`,
    'A path inside the project is written either way, "scenes/main.tscn" or "res://scenes/main.tscn".',
    "Call editor_status first. It says whether an editor is connected and runs this server's addon.",
    'Start the game with editor_run start, never by spawning an engine, and wait with editor_run wait.',
    'Judge every run by editor_output, whose description says when its clean is absent.',
    'The runtime_* tools work on the running game, which needs the runtime addon.',
    'The debug_* tools work on its debugger, whether this server started the game or the editor plays it.',
    THE_GAME_PICKED_IN_SHORT,
    'Scene and resource writes go through the editor when one serves the project, else a headless engine.',
    'writtenBy says which, and alsoSaved lists lines changed on other nodes.',
    'A refusal names what would have worked.',
    "The gdharness skill's tool reference and the site say what each answer field means.",
  ].join(' ');
}
