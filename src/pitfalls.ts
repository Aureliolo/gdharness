export const PITFALLS = `# Godot 4 pitfalls

## Names that changed since Godot 3

- \`@export\`, \`@onready\` and \`@tool\` are annotations.
- \`await signal_name\` replaces \`yield\`.
- \`button.pressed.connect(_on_pressed)\` replaces \`connect("pressed", self, "_on_pressed")\`.
- \`scene.instantiate()\` replaces \`instance()\`.
- \`CharacterBody2D\` replaces \`KinematicBody2D\`. Set \`velocity\`, then call \`move_and_slide()\` with no
  arguments.
- \`create_tween()\` replaces a \`Tween\` node.

## Order and lifetime

- A node's children are ready before it is. In \`_ready\`, a child cannot count on its parent.
- An \`@onready\` variable is null until the node has entered the tree and is about to be ready.
- \`queue_free()\` frees at the end of the frame. Check a kept reference with \`is_instance_valid()\`.
- Changing collision objects inside a physics callback such as \`body_entered\` is refused. Use
  \`set_deferred\` or \`call_deferred\`.

## Values

- A loaded resource is shared by everything that loads it. Call \`duplicate()\` before changing it for
  one node.
- Dividing two integers gives an integer: \`5 / 2\` is \`2\`.
- An untyped array cannot be assigned to an \`Array[int]\`. Use \`assign()\`.
- Move things by \`delta\`, and physics bodies in \`_physics_process\`.

## Input and interface

- A \`Control\` with \`mouse_filter\` at Stop, the default for many, keeps clicks from what is behind it.
- A container sets its children's position and size. Set their size flags and minimum size instead.

## Files and exports

- \`res://\` is read-only in an exported game. Write to \`user://\`.
- An exported game does not hold source files where they were. List a \`res://\` folder with
  \`ResourceLoader.list_directory()\`, not \`DirAccess\`.
- Commit \`.uid\` and \`.import\` files. Leave \`.godot/\` out.
`;
