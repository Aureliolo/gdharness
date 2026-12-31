import { type JsonSchema, PICTURE_CHECK, RUNNING_PID, type ToolSpec } from './shared.js';

const RUNNING_PROJECT_PATH: JsonSchema = {
  type: 'string',
  description: 'Game by project folder.',
};

export const RUNTIME_TOOLS: readonly ToolSpec[] = [
  {
    name: 'runtime_inspect',
    title: 'Inspect the running game',
    callsGameCode: true,
    description:
      'Reads the running game: nodes, on-screen text, a property or performance. For a scene file, scene_tree.',
    answer: [
      'tree marks a node at the last level that has children with children_not_shown, their count, instead of children. property names a step of its path that is not there, with what was there instead.',
      'text answers lines, count, and under omitted how many lines the limit left behind. out_of_view counts the lines left out for being drawn outside the viewport or a ScrollContainer, and a note says so. A line drawn as a copy under a node saying the same words, as an outline or a glow is, reads once. copies counts those.',
      "text reads every line as drawn. That is rich text without tags, text only as far as it is typed out, and a translation rather than its key. An upper-case label reads in capitals and a secret field as its mask. Tab titles, menu bar titles, list items, a tree's column titles and rows read a line each. So do an open menu's items and the titles of its separators.",
      'find answers nodes and count. hidden counts the matches left out because the engine would not draw them. out_of_view counts those left out as drawn out of view. A note says so of each. A match drawn under a matching node drawing the same words names that node under copyOf. distinct counts the rest.',
      'find with a glob that finds nothing says under note how many nodes it would find open at both ends. A bare word that names contain says how many do and what glob would have found them. A label with a line break is matched with the break in the words. A backslash followed by n counts as one.',
      "rect answers canvas, the node's own viewport, and window, where it is drawn in the game's window, through any embedded dialog or SubViewport. A 2D node answers where it stands. A sprite, collision shape, polygon or line also answers the rectangle it covers under covers. A 3D node answers the point to aim at, the middle of what it draws. It also answers the rectangle it covers, the camera that drew it, and behind_camera when it is not in front of one.",
      'rect of a Control answers visible and in_view. in_view is false when it is drawn wholly outside its viewport or a ScrollContainer holding it. drawn_over names what a pointer at its centre would reach instead, such as a dialog over the screen. What a ScrollContainer holds out of its sight is not in the tree until it is scrolled to.',
      'rect without nodePath goes over every visible Control and answers faults, each with path and fault: outside_viewport (wholly outside), bigger_than_container (past a clipping ancestor, named under container), text_cut_off (a Label, a Button or a RichTextLabel that cannot scroll), overlapping (two clickable controls, the second under other). Content a ScrollContainer scrolls is not a fault, nor are buttons on a dialog over others. omitted counts faults past limit, and checked the controls looked at.',
      'metrics answers frame_time, the mean wall time of up to the last 120 frames (frames_timed). It includes the game, physics and the wait for the display. frame_time_max is the slowest. Both are in seconds, and null before a frame has passed. vsync says whether a frame waits for the display, and max_fps is the frame-rate cap, 0 for none.',
      "metrics counts frames and physics steps since the start under process_frames and physics_frames. physics_steps_per_second falls below physics_ticks_per_second when a frame needs more than max_physics_steps_per_frame or the editor's Game view slows it. fps, process_time_max and physics_time are the engine's monitors over the last second. memory_static is the engine's CPU-side allocation in bytes. render_video_mem_used, render_texture_mem_used and render_buffer_mem_used are the renderer's GPU memory in bytes.",
      'metrics with frames or seconds records that stretch and answers then: frames, seconds, frame_time_median, frame_time_p99 (one frame in a hundred is slower), frame_time_worst, memory_static at start and end, max_fps, vsync and the five slowest frames. Each has at (seconds into the recording), physics_steps and physics_time, nodes_added, nodes_removed, added (what was added most, by scene or class), objects_change and memory_change. Frames of a game frozen by runtime_invoke are left out. A recording ends after 120 seconds.',
      'To act while it records, give a small timeoutMs, make the calls, then collect with runtime_invoke result. A call made meanwhile takes its own time on the frame it lands in.',
      'animation watches for 0.3 s and writes nothing. stopped_by lists what holds it: inactive, paused, stopped or speed zero. at_start and at_end give what plays and its time. missing_tracks, moved and not_moved name what the tracks reach. mesh_mismatches lists skinned MeshInstance3D and Polygon2D nodes at odds with the driven skeleton.',
      'accessibility answers windows, each element with its role, name, value, description and placeholder. role is text for static text, button, check_box, or group for a control holding others. value_text is a range\'s spoken words, such as "75%". bounds is in the window\'s pixels. actions lists what a reader is offered (click, focus, toggle, set_value, select, expand_collapse, scroll_into_view), and focused marks the focused one.',
      'accessibility names under node the node that made each element. A part a node made of itself has part_of, the node drawn around it that holds its words, or part_of_candidates where several are. part: announcement marks the text a window announces through. An empty name reads as nothing. Static text takes its name from accessibility_update_set_value, and _note counts the text elements on screen with none.',
      "accessibility answers tooltip, the node's tooltip_text, which a Windows reader is not told. With nothing focused, the engine calls GdharnessRuntime focused. A read stopped at its deadline says which step it had reached.",
      'accessibility with nodePath keeps only the elements that node and those below it made, whether as node or part_of. Each window keeps the outermost of them with what they hold, and matched counts them. A screen whose dialog sits under a long list reads with omitted greater than zero. Then raise limit or point nodePath at the dialog. The answer is not yet what is on screen.',
    ].join('\n\n'),
    parameters: {
      projectPath: RUNNING_PROJECT_PATH,
      pid: RUNNING_PID,
      nodePath: {
        type: 'string',
        ops: ['tree', 'text', 'find', 'rect', 'property', 'accessibility', 'animation'],
        description:
          'tree, find, text: start here, default /root. rect, property, accessibility, animation: the node, "%Player" works. property also takes an engine singleton.',
      },
      property: {
        type: 'string',
        ops: ['property', 'find'],
        description:
          'Property or script constant. A colon path reads through held objects: "_game:run:roster:0:traits", "size:x". A call step, "get_viewport():gui_get_focus_owner()", calls an engine method marked as only reading, with literal arguments, \'get_theme_constant("separation")\'. It also calls a game method taking no arguments unless declared -> void, even one that changes the game, and runtime_wait until calls it every frame. A negative index counts from the end, and a key holding a colon is quoted, \'stock:"base:water"\'.',
      },
      depth: {
        type: 'integer',
        minimum: 0,
        ops: ['tree'],
        description: '0 is the node alone. Default 3.',
      },
      includeProperties: {
        type: 'boolean',
        ops: ['tree'],
        description: 'Every stored property. Large: prefer properties.',
      },
      properties: {
        type: 'array',
        items: { type: 'string' },
        ops: ['tree', 'accessibility'],
        description:
          'tree: properties to read off each node, colon paths allowed. accessibility: fields to keep, such as ["role", "name"].',
      },
      className: {
        type: 'string',
        ops: ['find'],
        description: 'Native class (subclasses match) or class_name.',
      },
      script: { type: 'string', ops: ['find'], description: 'Script file on the node.' },
      namePattern: {
        type: 'string',
        ops: ['find'],
        description:
          'Case-insensitive glob on the node name, or alternatives split at |, such as "Enemy*|Boss". Write \\| for a bar in a name.',
      },
      group: { type: 'string', ops: ['find'], description: 'Group name.' },
      says: {
        type: 'string',
        ops: ['find', 'accessibility'],
        description:
          'Words a node shows, as drawn, ignoring case. A bare word matches anywhere, * or ? globs the whole text, | splits alternatives. accessibility: filters elements by name, value or value_text.',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 5000,
        ops: ['find', 'text', 'rect', 'accessibility'],
        description:
          'find: nodes, default 100. text: lines, default 500. rect: faults, default 50. accessibility: elements, default all.',
      },
      includeHidden: {
        type: 'boolean',
        ops: ['text', 'find'],
        description: 'Count hidden and off-viewport nodes. Default: text false, find true.',
      },
      metrics: {
        type: 'array',
        items: { type: 'string' },
        ops: ['metrics'],
        description: 'Default all.',
      },
      frames: {
        type: 'integer',
        minimum: 1,
        maximum: 36000,
        ops: ['metrics'],
        description: 'Record this many frames: spread and slowest.',
      },
      seconds: {
        type: 'number',
        exclusiveMinimum: 0,
        maximum: 120,
        ops: ['metrics'],
        description: 'Or this much wall time.',
      },
      timeoutMs: {
        type: 'integer',
        minimum: 1,
        description:
          'After this, answers pending with a requestId, which runtime_invoke op result collects. Default 10000, accessibility 75000, a recording 130000.',
      },
    },
    requires: [],
    operations: {
      tree: {
        effect: 'read',
        summary: 'the live tree, current_scene naming the shown scene',
        requires: [],
      },
      text: {
        effect: 'read',
        summary: 'visible text under nodePath, in reading order, as drawn',
        requires: [],
      },
      find: {
        effect: 'read',
        summary: 'nodes matching className, script, namePattern, group or says, reading property off each',
        requires: [],
      },
      rect: {
        effect: 'read',
        summary: "a node's place in pixels, or without nodePath the layout faults",
        requires: [],
      },
      property: {
        effect: 'read',
        summary: 'a property of a node, or of objects it holds',
        requires: ['nodePath', 'property'],
      },
      metrics: {
        effect: 'read',
        summary: 'frame time, memory, draw calls or a stutter recording',
        requires: [],
      },
      animation: {
        effect: 'read',
        summary: 'why an animation moves nothing',
        requires: ['nodePath'],
      },
      accessibility: {
        effect: 'read',
        summary:
          'what a screen reader is told, in a windowed Windows run with engineArgs ["--accessibility", "always"] or accessibility_support at Always Active',
        requires: [],
      },
    },
    defaultOperation: 'tree',
  },
  {
    name: 'runtime_invoke',
    title: 'Set, call or run in the running game',
    description:
      'Sets a property, calls a method, runs GDScript or a command the game offers in the running game, or freezes and steps it. A call past timeoutMs is not cancelled: it answers pending with a requestId.',
    answer: [
      'freeze pauses the SceneTree, and the game still answers every runtime_* call. Nodes that process while paused keep running, and so does a timer made with process_always, which create_timer does by default. set Engine time_scale changes the speed, frozen or not.',
      'step answers the physics_frames and process_frames that ran, then the game is frozen again. A step of physics frames ends after one more process frame, so what moved is drawn. runtime_input sent while frozen answers input_held, and step or resume sends held inputs in order, results under input. held_inputs counts those a step left.',
      'A game offers a command from its own script with var gdh: Node = get_node_or_null(^"/root/GdharnessRuntime") and if gdh: gdh.call(&"add_command", "save_state", "Saves the run", save_state). Without the addon the call is skipped. commands lists each with its description and the arguments of the method given. command runs one and answers its result. It fails, with what was reported, when the command\'s script raises a script error or calls push_error.',
      'Errors raised meanwhile come back under errors and warnings. When ended_by_error_at is given, result is not a value the method returned. At most 20 errors and warnings are given, with errors_not_shown and warnings_not_shown counting the rest.',
      'A game this server started that its debugger holds is said so, with where, before a call. heldAt, the object editor_output gives, says when a call reached a breakpoint.',
      'run, call and set also change a live game. Add a node: run scene.add_child(Timer.new()). Remove: call queue_free on it. Shader parameter: call "material:set_shader_parameter", args ["amount", 0.5]. Theme override: call add_theme_color_override, args ["font_color", "#ff0000"]. TileMapLayer cell: call set_cell, args [{"x": 1, "y": 2}, 0, {"x": 0, "y": 0}]. AnimationTree: set active true, then call "parameters/playback:travel", args ["walk"].',
      'call names under result_named the result of a method declared to return an enum, such as PROCESS_MODE_INHERIT. An Error is named as the engine words it, such as Unavailable for 2. A path that reaches no object, or an object of another class than the parameter declares, is refused. So are too few or too many arguments.',
      "run takes code as a function body, such as var p := scene.get_node('Player') then return p.position. scene is the current scene, and get_tree() and /root paths work. The node running it is freed once it answers. Errors name the line of code. timeoutMs ends its loops, drops an await still waiting, and answers timedOut. A single engine call that blocks cannot be ended, and answers pending.",
      "call checks a parameter typed as a script class without class_name as the class it extends. An object of another script passes the check and the engine refuses the call. The answer then says the method did not run, with the engine's reason.",
      'set refuses a write a setter kept from changing anything, with what it reported. A write of the value the property already holds, at its own precision, answers unchanged: true. A number past the range a property is exported with, or one none of its enum values has, is written. The answer says so under outside_declared.',
    ].join('\n\n'),
    parameters: {
      projectPath: RUNNING_PROJECT_PATH,
      pid: RUNNING_PID,
      nodePath: {
        type: 'string',
        ops: ['set', 'call'],
        description:
          'Such as "/root/Main/Player", "%Player", or a singleton such as Engine or PhysicsServer2D. call: also a class_name or res:// path, for a static function.',
      },
      property: {
        type: 'string',
        ops: ['set'],
        description:
          'A colon path goes through held objects, "_game:run:day", "_game:run:roster:0:name" or "position:x". Steps as in runtime_inspect property.',
      },
      value: {
        ops: ['set'],
        blank: true,
        description:
          'Fitted to the property\'s type: vectors {"x": 140, "y": 300}, a colour "#ff8000", an enum name or number. An object property takes a path to one the game holds, or the text null to empty it, and a resource its res:// path.',
      },
      method: {
        type: 'string',
        ops: ['call'],
        description:
          'Name, or colon path through held objects, "_game:run:advance". Change a list or map with set. A 2D physics query is "get_world_2d():direct_space_state:intersect_point".',
      },
      command: { type: 'string', ops: ['command'], description: 'From commands.' },
      args: {
        type: 'array',
        ops: ['call', 'command'],
        description:
          'Fitted to parameter types. An object takes a held one\'s path, "/root/Main/Hud", or a resource\'s res:// path. Another engine object is {"_type": its class, and its properties}.',
      },
      code: {
        type: 'string',
        ops: ['run'],
        description: 'GDScript statements, run as a function body. return gives the result. await works.',
      },
      properties: {
        type: ['boolean', 'array'],
        items: { type: 'string' },
        ops: ['call', 'run'],
        description:
          'Read the returned object under result_properties: true for all its script variables, or a list of colon paths.',
      },
      timeoutMs: {
        type: 'integer',
        minimum: 1,
        ops: ['set', 'call', 'run', 'command'],
        description: 'Default 10000.',
      },
      requestId: {
        type: 'integer',
        minimum: 1,
        ops: ['result'],
        description: 'From a pending answer.',
      },
      frames: {
        type: 'integer',
        minimum: 1,
        maximum: 600,
        ops: ['step'],
        description: 'Frames of frameKind.',
      },
      seconds: {
        type: 'number',
        exclusiveMinimum: 0,
        maximum: 120,
        ops: ['step'],
        description: 'Or game time.',
      },
      frameKind: {
        type: 'string',
        enum: ['physics', 'process'],
        ops: ['step'],
        description: 'Default physics.',
      },
    },
    requires: [],
    operations: {
      set: {
        effect: 'destructive',
        summary: '',
        requires: ['nodePath', 'property', 'value'],
      },
      call: {
        effect: 'destructive',
        summary: '',
        requires: ['nodePath', 'method'],
      },
      freeze: { effect: 'additive', summary: 'pause the tree', requires: [] },
      step: {
        effect: 'destructive',
        summary: 'run while frozen',
        requires: [],
        requiresOneOf: [['frames'], ['seconds']],
      },
      resume: { effect: 'additive', summary: 'unfreeze', requires: [] },
      run: {
        effect: 'destructive',
        summary: '',
        requires: ['code'],
      },
      commands: {
        effect: 'read',
        summary: 'list the commands the game offers',
        requires: [],
      },
      command: {
        effect: 'destructive',
        summary: 'run one of them',
        requires: ['command'],
      },
      result: {
        effect: 'read',
        summary: 'collect any pending runtime_* reply',
        requires: ['requestId'],
      },
    },
  },
  {
    name: 'runtime_capture',
    title: 'Capture the screen',
    description:
      'Pictures the running game: the screen (window with dialogs and popups), a region or node at full resolution, or a viewport. Needs a game with a window. Waits for the first frame.',
    answer: [
      "A region partly outside the window is cut to it and answered clipped. The answer names the region captured in window pixels. drawnAt is given when the project draws at its own size and stretches it to the window, so the picture has the game's pixels.",
      "nodePath captures what runtime_inspect rect answers for the node: a Control's rectangle, what a 3D node's geometry covers, or what a Sprite2D draws. zoom makes each pixel a square of pixels rather than blending it. An inline picture may be a JPEG, and the text says so. outputPath saves a lossless PNG, and the answer says where.",
      'baseline answers MATCHES, DIFFERS with each changed area in picture pixels and the picture that marks them, or NOT COMPARED for another size.',
      "clip shows movement: sheets of up to 16 frames, 4 across, each frame under its time in seconds of the game's own time. To see what a press or a call sets off, start the clip with onNextCall, send the call, then collect. The answer lists the calls sent while it recorded and says why a frame is plain or missing. nodePath keeps the node in the middle with a little around it. outputPath x.png saves x-1.png, x-2.png and on.",
    ].join('\n\n'),
    parameters: {
      projectPath: RUNNING_PROJECT_PATH,
      pid: RUNNING_PID,
      viewportPath: {
        type: 'string',
        ops: ['viewport'],
        description: 'Default the root viewport. A hidden or minimised Window is refused.',
      },
      width: {
        type: 'integer',
        minimum: 1,
        ops: ['screenshot', 'viewport', 'clip'],
        description: "Scale to this width (a clip's sheets too). Height follows unless given.",
      },
      height: {
        type: 'integer',
        minimum: 1,
        ops: ['screenshot', 'viewport'],
        description: 'Width follows unless given.',
      },
      region: {
        type: 'object',
        ops: ['screenshot', 'clip'],
        description: 'x, y, width, height in window pixels, as runtime_inspect rect answers.',
      },
      nodePath: {
        type: 'string',
        ops: ['screenshot', 'clip'],
        description: 'Only where this node is drawn. Not with region.',
      },
      zoom: {
        type: 'integer',
        minimum: 1,
        maximum: 16,
        ops: ['screenshot', 'viewport'],
        description: 'Enlargement. Not with width or height. Default 1.',
      },
      outputPath: {
        type: 'string',
        description: 'Also save a PNG to this new file: absolute, outside the project.',
      },
      inline: {
        type: 'boolean',
        description:
          'Return the picture. Default true, as a JPEG when smaller than the PNG and nothing is transparent. false needs outputPath or baseline.',
      },
      ...Object.fromEntries(
        Object.entries(PICTURE_CHECK).map(([name, schema]) => [
          name,
          { ...schema, ops: ['screenshot', 'viewport'] },
        ]),
      ),
      seconds: {
        type: 'number',
        exclusiveMinimum: 0,
        maximum: 6,
        ops: ['clip'],
        description: 'Game time to record.',
      },
      fps: {
        type: 'integer',
        minimum: 1,
        maximum: 16,
        ops: ['clip'],
        description: 'Default 8.',
      },
      onNextCall: {
        type: 'boolean',
        ops: ['clip'],
        description:
          'Answer a clip number at once and record from the next runtime_input or runtime_invoke set, call or run. Default false.',
      },
      clip: {
        type: 'integer',
        minimum: 1,
        ops: ['collect'],
        description: 'The number onNextCall answered.',
      },
    },
    requires: [],
    operations: {
      screenshot: { effect: 'read', summary: '', requires: [] },
      viewport: { effect: 'read', summary: "one viewport's texture", requires: [] },
      clip: { effect: 'read', summary: 'sheets of timed frames of movement', requires: ['seconds'] },
      collect: {
        effect: 'read',
        summary: 'sheets of a clip started with onNextCall',
        requires: ['clip'],
      },
    },
    defaultOperation: 'screenshot',
  },
  {
    name: 'runtime_input',
    title: 'Send input to the game',
    changes: 'Acts on the running game. Writes no file but a recording.',
    description:
      'Sends input to the running game, headless too. Answers what was sent, and what a click or key reached. To set or call, runtime_invoke. A control hidden in a ScrollContainer is scrolled to first. After a lone wheel press, every click lands on the control that took it.',
    answer: [
      "On the hidden desktop the run's first pointer_note says why that matters. A native window no real pointer has entered gets no hover from Godot, so the runtime supplies it and the answers say hover_supplied.",
      'click answers what was under the pointer, and what became of the control: in_tree, removed or freed. A button answers pressed_signal, whether its pressed signal fired during the click. A control is scrolled into view first, each container out from it a frame after the one inside. scrolled_into_view says whether a scroll value changed.',
      'click by says answers found, the match it pressed. found.index is the index argument that presses the same match again. found.item names the tab, list entry, tree row or menu bar title pressed, with its kind, its says, and its index in its own control. For a row it gives the column of the cell saying the words.',
      'found.pressedOn is "the words" for words in a RichTextLabel pressed where they are drawn. It is "the middle of the label", with a note, when they could not be placed. found.picked says why a match was picked. found.partOf names a match saying the words only as part of more.',
      'A partOf match is refused when another control says exactly the words. It is refused too when hidden, off the screen or covered. So is one on screen taking clicks without being a button, or letting the pointer through to what is under it. Words found only inside longer words ("away" in "Faraway") rank after every other match and are refused unless index is given. Words starting a longer word count.',
      'An empty field says its placeholder, and a control with no text of its own says its accessibility name. A disabled tab, list entry or row is refused. On a rich label link_pressed says whether the press reached a link, with link_meta giving the meta the label reports clicked, an empty one included.',
      'A button in toggle mode, a CheckBox or CheckButton included, answers pressed with before and after, its button_pressed either side of the click. The same value twice is a click the game undid, and after is null when the click freed it. A refusal for a pointer turned off names where mouse_behavior_recursive was set.',
      'On a 3D node landed says the interface did not swallow the press. No control under the pointer stopped it, a control letting the pointer pass included. Every viewport on the way out from the room had the pointer over what shows the room. A disabled button, a control that does not process and one mouse_behavior_recursive turned off are refused, since the press would do nothing.',
      'choose answers what was chosen, read before the press, which is heard rather than assumed. A menu is opened rather than clicked, because its items are drawn rather than built. The item is looked for as the menu stands once open, since a game can fill a menu as it opens.',
      'choose also answers what became of the control named: in_tree, removed or freed, since a game can rebuild its screen on the pick. It answers what the button in front of the menu shows now, when it is still there. A disabled or hidden button in front of the menu is refused, and so is a press the menu did not take.',
      'action, key, mouse_click and joypad_button answer the event as it was sent. whole says whether the press was let go of again. pressed says whether it is left held down (true only after pressed true). A key gives the keycode, physical_keycode and unicode it carried. A controller button gives its number, its name and the device.',
      'A held press answers held_frames. Under held_for it answers the seconds the hold lasted and the physics_frames that ran in it. A process frame is no set time, and a headless game runs them far faster than the sixty physics ticks a second that _physics_process sees.',
      "mouse_motion answers the position and the relative movement sent, and mouse_drag from, to, motions sent and relative_total. touch answers the finger's index, the position, whole and pressed as a mouse_click has them, and emulates_mouse. touch_drag answers what mouse_drag answers, with index and emulates_mouse. joypad_motion answers the axis by number and name, the value and the device.",
      "In the game's window the engine makes mouse events from the first finger down where emulate_mouse_from_touch is on. They carry DEVICE_ID_EMULATION.",
      'key, mouse_click, click, joypad_button and joypad_motion answer actions, the InputMap actions the event also presses. For a motion, those are the ones its direction reaches past their deadzone, and none for one inside it. mouse_click, mouse_motion and mouse_drag answer hovered, the control under the pointer once the events are handled, or null over none. The other events are aimed at nothing.',
      'mouse_click with a press, and mouse_drag, answer press_went_to, read before the press. It is the path of what the press went to, a control or a window embedded over the point. It is null when nothing there takes the pointer.',
      "Given nodePath naming a Control, landed says whether what the press went to is the control or inside it. A click that did not land on a control whose mouse_filter is ignore, as a Label's is, says so under why_not_landed. One on a control with something drawn over it names that, and a window stacked above the one the control is in counts.",
      "An action, a key, a joypad_button or a joypad_motion answers focused, the path of the Control holding the keyboard focus when it went in. A focused Control gets the event before the game's _unhandled_input, so Space or Enter on a focused button presses the button. Where the press moved the focus, focused_after names the Control holding it once the event was handled, or null when nothing does. A click and a mouse_click answer focused_after too, read in the viewport holding what was clicked.",
      "A key that a focused LineEdit or TextEdit took as typing names that field under typed_into, and what it holds under holds. A field being edited keeps the key from the game's _unhandled_input. editing_ended true, on a key or on text, is a LineEdit that stopped being edited, as Enter does by submitting it. It keeps the focus, and nothing typed into it lands until it is clicked again. text with the focus on a control that is no LineEdit or TextEdit answers holds null and a note saying so.",
      "A mouse_click, mouse_motion or mouse_drag given nodePath answers it under path. Its points are in the pixels of the window they went to, and window names that window when it is not the game's own. One with a point outside the viewport it went to says so under outside_viewport, with the viewport's rectangle, and no control there receives it. A wheel button is always a whole step, as a mouse sends one. A lone wheel press holds the viewport on the control that took it, so every later click lands there.",
      'key is not for a menu a click has opened, so use choose there. An OptionButton or PopupMenu pops up as a window of its own that a key never reaches. So arrows move nothing and Enter closes it unchosen. An embedded dialog whose owner reads keys in _input gets them.',
      'An engine dialog is not answered by action. AcceptDialog reads the Escape key itself and never asks the InputMap, so ui_cancel goes in and the question stays up. action answers shortcuts, the buttons it was sent to as their Shortcut. shortcut_pressed is the one pressed, null when none took it. At most one button takes it, the last in the tree that does, passing over one that is disabled, hidden or outside its shortcut context.',
      'record saves all input. replay sends it on the same frames, so start from the same state. Unseeded randomness, time and threads can differ. A frozen game takes neither, and freeze waits for both to end. set, call, choose and click scrolling are not replayed. From the first frame, use editor_run env GDHARNESS_RECORD, then GDHARNESS_REPLAY, set to the file.',
      'text answers what it landed in and what the field then holds (a secret field as its mask), a character at a time. With a dialog focused the field is that dialog\'s focus, where the keys go. replace false types at the caret, so a field reading 2.1 typed "0.3" at reads 2.10.3. A joypad axis stays where a motion puts it until another motion moves it, and holdFrames needs a value other than 0.',
    ].join('\n\n'),
    parameters: {
      projectPath: RUNNING_PROJECT_PATH,
      pid: RUNNING_PID,
      nodePath: {
        type: 'string',
        ops: ['click', 'choose', 'mouse_click', 'mouse_motion', 'mouse_drag', 'touch', 'touch_drag'],
        description:
          'click: Control or 3D node, or with says where to look. choose: the PopupMenu, OptionButton or MenuButton. Pointer ops: the node whose space x and y are in, default the window.',
      },
      says: {
        type: 'string',
        ops: ['click'],
        description:
          'Words on the control, matched as runtime_inspect says. Best match wins, index picks among equals.',
      },
      action: {
        type: 'string',
        ops: ['action'],
        description:
          'InputMap action. A button whose Shortcut holds it is pressed too. ui_cancel does not close an AcceptDialog.',
      },
      pressed: {
        type: 'boolean',
        ops: ['action', 'key', 'mouse_click', 'joypad_button', 'touch'],
        description: 'Omit for a whole press. true holds, false releases.',
      },
      holdFrames: {
        type: 'integer',
        minimum: 1,
        maximum: 600,
        ops: ['action', 'key', 'mouse_click', 'joypad_button', 'joypad_motion', 'touch'],
        description: 'Process frames to hold a whole press. Not with pressed.',
      },
      strength: {
        type: 'number',
        minimum: 0,
        maximum: 1,
        ops: ['action'],
        description: 'Default 1.',
      },
      keycode: {
        type: ['string', 'number'],
        ops: ['key'],
        description: 'Name such as "Space" or "A", or Godot keycode.',
      },
      text: {
        type: 'string',
        ops: ['text', 'choose'],
        blank: true,
        description: "text: what to type, a newline is Enter. choose: the item's words as drawn.",
      },
      replace: {
        type: 'boolean',
        ops: ['text'],
        description: 'true overwrites the field, with text "" empties it. Default false types at the caret.',
      },
      index: {
        type: 'number',
        ops: ['click', 'choose', 'touch', 'touch_drag'],
        description: 'click: which equal match, from 0. choose: item place. touch: finger. Default 0.',
      },
      shift: { type: 'boolean', ops: ['key'], description: 'With Shift.' },
      ctrl: { type: 'boolean', ops: ['key'], description: 'With Ctrl.' },
      alt: { type: 'boolean', ops: ['key'], description: 'With Alt.' },
      file: {
        type: 'string',
        ops: ['record', 'replay', 'sequence'],
        description: 'The recording: absolute, res:// or user://. A saved play test: absolute or res://.',
      },
      steps: {
        type: 'array',
        items: { type: 'object' },
        ops: ['sequence'],
        description:
          'Each one of {"input": op, its arguments}, {"frames": physics frames}, {"seconds": game time}, {"expect": {nodePath, property, value, compare} or {says}, "timeoutMs"}, {"capture": "x.png"}.',
      },
      watch: {
        type: 'array',
        items: { type: 'object' },
        ops: ['sequence'],
        description: '{nodePath, property} to report when a step changes it.',
      },
      seed: {
        type: 'integer',
        ops: ['record'],
        description: "Seeds Godot's global generator.",
      },
      x: {
        type: 'number',
        ops: ['click', 'mouse_click', 'mouse_motion', 'mouse_drag', 'touch', 'touch_drag'],
        description: "Window pixels, or nodePath's space. click: point in the control instead of its centre.",
      },
      y: {
        type: 'number',
        ops: ['click', 'mouse_click', 'mouse_motion', 'mouse_drag', 'touch', 'touch_drag'],
        description: 'As x.',
      },
      toX: {
        type: 'number',
        ops: ['mouse_drag', 'touch_drag'],
        description: "Release point, in x's space.",
      },
      toY: {
        type: 'number',
        ops: ['mouse_drag', 'touch_drag'],
        description: 'As toX.',
      },
      via: {
        type: 'array',
        items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
        ops: ['mouse_drag', 'touch_drag'],
        description: '[x, y] points passed through. Default straight.',
      },
      frames: {
        type: 'integer',
        minimum: 1,
        maximum: 600,
        ops: ['mouse_drag', 'touch_drag'],
        description: 'Process frames. A hand takes 20 to 60.',
      },
      button: {
        type: ['string', 'number'],
        ops: ['click', 'mouse_click', 'mouse_drag', 'joypad_button'],
        description:
          'Mouse: left, right, middle, wheel_up, wheel_down or a button number, default left. Joypad: a, start, dpad_up, left_shoulder, or a JoyButton number.',
      },
      axis: {
        type: ['string', 'number'],
        ops: ['joypad_motion'],
        description: 'left_x, trigger_right, or a JoyAxis number.',
      },
      value: {
        type: 'number',
        minimum: -1,
        maximum: 1,
        ops: ['joypad_motion'],
        description:
          'Down and right positive, a trigger 0 to 1. Holds until another motion, or for holdFrames. 0 releases.',
      },
      device: {
        type: 'number',
        minimum: 0,
        ops: ['joypad_button', 'joypad_motion'],
        description: 'Controller from 0.',
      },
      doubleClick: {
        type: 'boolean',
        ops: ['click', 'mouse_click'],
        description: 'Second press is marked double_click.',
      },
      relativeX: {
        type: 'number',
        ops: ['mouse_motion'],
        description: 'Default the distance from the last injected pointer event.',
      },
      relativeY: {
        type: 'number',
        ops: ['mouse_motion'],
        description: 'As relativeX.',
      },
    },
    requires: [],
    operations: {
      click: {
        effect: 'additive',
        summary: 'a Control named by nodePath or says, or a 3D node where drawn',
        requires: [],
      },
      choose: {
        effect: 'additive',
        summary: 'take an item out of a menu, by its words in text or its place in index',
        requires: ['nodePath'],
      },
      action: { effect: 'additive', summary: 'press or hold', requires: ['action'] },
      key: {
        effect: 'additive',
        summary: 'press or hold, not for an open menu',
        requires: ['keycode'],
      },
      text: {
        effect: 'additive',
        summary: 'type into the edited field',
        requires: ['text'],
      },
      mouse_click: {
        effect: 'additive',
        summary: '',
        requires: ['x', 'y'],
      },
      mouse_motion: {
        effect: 'additive',
        summary: '',
        requires: ['x', 'y'],
      },
      mouse_drag: {
        effect: 'additive',
        summary: 'press at x, y, move each frame, release at toX, toY',
        requires: ['x', 'y', 'toX', 'toY', 'frames'],
      },
      touch: {
        effect: 'additive',
        summary: 'finger tap or hold',
        requires: ['x', 'y'],
      },
      touch_drag: {
        effect: 'additive',
        summary: 'one-finger drag',
        requires: ['x', 'y', 'toX', 'toY', 'frames'],
      },
      joypad_button: {
        effect: 'additive',
        summary: 'press or hold',
        requires: ['button'],
      },
      joypad_motion: {
        effect: 'additive',
        summary: 'move a stick or trigger',
        requires: ['axis', 'value'],
      },
      record: {
        effect: 'additive',
        summary: 'save all input to file',
        requires: ['file'],
      },
      save_recording: { effect: 'additive', summary: 'end it', requires: [] },
      replay: {
        effect: 'additive',
        summary: 'send a recording again',
        requires: ['file'],
      },
      sequence: {
        effect: 'additive',
        summary: 'run timed steps and expectations, pass or fail',
        requires: [],
        requiresOneOf: [['steps'], ['file']],
      },
    },
  },
  {
    name: 'runtime_wait',
    title: 'Wait in the running game',
    callsGameCode: true,
    description:
      'Waits for frames, time, a signal, a value or words on screen in the game. Arm a watch before the causing call, since a change can be over before your next one. A call sent beside a wait can run during it, noted in ranAlongside. A game held by its debugger answers nothing until it resumes.',
    answer: [
      'until answers met, and value, the last reading of the property when the wait answered, whatever the wait asked for. A wait that was not met also answers waited_for, the value it compared against. elapsed_ms and frames say how long it waited.',
      'until with nodePath "Performance" compares a figure runtime_inspect metrics answers, property being its name, such as fps, memory_static, object_orphan_node_count or render_total_draw_calls. A runtime_input sequence expect takes the same. A node at /root/Performance keeps the path.',
      'until with == or != answers outside_declared when the value waited for is not one the property declares. A number no value of an enum has, or one past an export range, is waited for all the same. A game may store one.',
      'until with says counts the frames the wait spanned and the looks it took. looking_ms and longest_hold_ms say how long the looks took. A wait that runs out while a hidden node holds the words says so under unseen_note. What is drawn over a node is not looked at, so words under a dialog or a panel count either way.',
      'signal with a watch answers at once, with fired_before_wait, when the signal fired after the watch was armed, and otherwise waits for it. times counts how often it fired, and args is what the first carried. fired_after_ms is the milliseconds from the arming to the first, and elapsed_ms how long the wait itself took. A watch that never fired says that one fired before the arming is not counted. The watch goes with the answer either way.',
      'recorded answers changes, each with value and frame, the process frames since the watch was armed, 0 for the reading at arming. elapsed_ms is the wall-clock milliseconds since the arming. game_time is the seconds of process time the game was given since the arming, scaled by Engine.time_scale as a tween is.',
      'Use game_time as the clock, since a headless game runs process frames far faster than 60 a second. A property that changes every frame records one change a frame up to 1000, an answer of tens of thousands of characters. frames and elapsed_ms say how long it recorded.',
      'recorded answers calls, each runtime_invoke set or call and runtime_input sent while it recorded, in order. Each has call (the tool and op) and what it was given of path, method, property, action, keycode, button, pressed and says. Its frame is the last reading taken before it ran. So what it changed shows from the next reading at the earliest. Two calls sent one after the other arrive frames apart, which frame tells apart from a delay in the game itself.',
      'calls_dropped counts any call past 1000. dropped says so when more than 1000 changes came. ended says recording stopped before it was collected: the node was freed, the path stopped reading, or 120000 ms passed.',
    ].join('\n\n'),
    parameters: {
      projectPath: RUNNING_PROJECT_PATH,
      pid: RUNNING_PID,
      frames: {
        type: 'integer',
        minimum: 1,
        maximum: 600,
        ops: ['frames'],
        description: 'Frame count.',
      },
      seconds: {
        type: 'number',
        exclusiveMinimum: 0,
        maximum: 120,
        ops: ['seconds'],
        description: 'Game time, scaled by Engine.time_scale.',
      },
      nodePath: {
        type: 'string',
        ops: ['signal', 'watch', 'until'],
        description:
          'Such as "/root/Main/Player" or "%Player". says: default /root. "Performance": property names a metric.',
      },
      signal: {
        type: 'string',
        ops: ['signal', 'watch'],
        description: 'watch takes it or property, not both.',
      },
      watch: {
        type: 'integer',
        minimum: 1,
        ops: ['signal', 'recorded'],
        description:
          'From an earlier watch, used up by the answer. For signal, replaces nodePath and signal.',
      },
      property: {
        type: 'string',
        ops: ['until', 'watch'],
        description: 'watch: recorded every frame. until: name or colon path as runtime_inspect reads.',
      },
      value: {
        ops: ['until'],
        blank: true,
        description:
          "Fitted to the property's type and compared at its precision. An enum takes a name or a number, and an object property the text null.",
      },
      compare: {
        type: 'string',
        enum: ['==', '!=', '>=', '<=', '>', '<'],
        ops: ['until'],
        description: 'Default ==. Use >= or <= for counters that step.',
      },
      says: {
        type: 'string',
        ops: ['until'],
        description:
          'Words to appear instead of a property, matched as runtime_inspect says. Not with property.',
      },
      includeHidden: {
        type: 'boolean',
        ops: ['until'],
        description: 'With says: count hidden and off-viewport words. Default false.',
      },
      timeoutMs: {
        type: 'integer',
        minimum: 1,
        maximum: 120000,
        ops: ['signal', 'until'],
        description: 'Answer anyway after this. Default 5000.',
      },
    },
    requires: [],
    operations: {
      frames: { effect: 'read', summary: 'frames pass', requires: ['frames'] },
      seconds: {
        effect: 'read',
        summary: 'game time passes, which headless frames do not measure',
        requires: ['seconds'],
      },
      signal: {
        effect: 'read',
        summary: 'wait for the signal and answer with what it carried, at once if the watch saw it fire',
        requires: [],
        requiresOneOf: [['nodePath', 'signal'], ['watch']],
        unmet: {
          said: 'runtime_wait signal needs nodePath and signal, or the watch an earlier runtime_wait watch answered.',
        },
      },
      watch: {
        effect: 'read',
        summary: 'record a signal or property, answering the watch number for signal or recorded',
        requires: ['nodePath'],
      },
      recorded: {
        effect: 'read',
        summary: 'what a property watch recorded',
        requires: ['watch'],
      },
      until: {
        effect: 'read',
        summary: 'wait for property to read as value, or for the words in says under nodePath',
        requires: [],
        requiresOneOf: [['nodePath'], ['says']],
        unmet: {
          said: 'runtime_wait until needs nodePath to wait for a property: the property belongs to that node.',
          next: ['With says instead of property, nodePath can be left out and the whole game is searched'],
        },
      },
    },
  },
];
