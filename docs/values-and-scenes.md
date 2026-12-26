# Values and scene writes

How values cross JSON, how they are written, and how a scene file is edited.
[How it works](architecture.md) lists the other pages.

## Values over JSON

### The serialiser

`serialisation.gd` turns Godot values into JSON, for the editor's answers, the running game's and the
headless ones, and `deserialisation.gd` reads them back. The build and every suite write a copy of
each into each addon, because an addon is installed as a directory and cannot preload out of one.
Git tracks the ones beside the operations, and a copy changed by hand stops the build.

What is tagged is what JSON cannot carry. JSON does not refuse such a value. It writes the value's
own text instead. A `Polygon2D`'s points would come back as the string `"[(1.0, 2.0), (3.0, 4.0)]"`
and a `Quaternion` as `"(0, 0, 0, 1)"`. Each reads like an answer and cannot be read back.

So a test walks the engine's own type list rather than a list kept here. Every type is carried
out through JSON and built back. A type with no case fails rather than being skipped.

### What is left untagged

What JSON does carry exactly is left alone. So a plugin list is still `["res://addons/x/plugin.cfg"]`,
not a wrapper around one. `type_convert` restores the exact packed type wherever the receiver knows
which one it wanted.

### Infinity and NaN

Infinity and NaN are numbers JSON cannot carry. The engine writes infinity as `1e99999` and NaN as
`null`. The server reads the first as `Infinity` and writes both back out as `null`. So a property
holding `INF` would be answered as holding nothing.

Each is tagged as `{"_type": "float", "value": "inf"}` (or `"-inf"`, `"nan"`), bare or as a
component of a vector, colour or rectangle. A write accepts the same tag. That test also checks that
the wire text itself has neither spelling. A round trip through the engine's own JSON reads
`1e99999` back as infinity, so it would pass on the wire that loses it.

### Large whole numbers

Whole numbers of 2^53 or more are the other numbers JSON cannot carry. The server and the engine
both read a JSON number as a double. From 2^53 on, two neighbouring whole numbers share one.

A RefCounted's instance id has its top bit set. A resource uid is 63 bits. Both would come back as a
neighbouring id.

Such a number is answered as its digits, `{"_type": "int", "value": "..."}`, and built back from
them. One arriving as a bare number for an int is refused, since it may already be a neighbour of the
one sent. An RID is answered as its id and built back from it. So a viewport's RID read off one call
is an argument to the next.

### Whole numbers in untyped containers

JSON writes 7 and 7.0 alike. A typed property or element says which one it wants, but an untyped
Array or Dictionary does not. There, a whole float is answered as `{"_type": "float", "value": 7}`,
and a bare whole number written there becomes an int, as the GDScript literal does. A read written
back then saves the same types. A property or method parameter that declares no type takes a bare
whole number as an int too. A property holding a float keeps it, since a read answers that float as
a bare number.

### Dictionary keys

JSON keys are text. So a dictionary keyed by anything else is answered as its entries,
`{"_type": "Dictionary", "entries": [[1, "a"]]}`. A write accepts the same. Answered as text, an int
key would come back as `"1"`.

A whole-number key is built back as an int. JSON gives every number as
a float. A dictionary keys `1.0` apart from `1`.

### Answers too large for the client

An answer too large for the client never goes out. Claude Code closes the connection on a message
past 16 MB. That loses the call and every later tool until the server reconnects. The text is also
escaped again inside the JSON-RPC message.

An answer past 4 MB is written to files in a scratch directory. The answer says where, beside the
short fields of its top level. `project_test` bounds its own answer first. Identical reports in a
case are folded, and at most twenty different ones are kept. Past about a megabyte, the failing
cases with the largest reports are named with their first message only.

## Writing values

### Values arriving to be written

A value arriving to be written goes through `property_values.gd`, which writes it and reads it back.
It extends `property_fitting.gd`, which fits a value to the property's declared type and refuses one
that cannot be. That extends `value_parsing.gd`, which builds a value from the JSON given. The
editor addon carries a copy of each, as it does of `resource_reads.gd`. The parsing reads the
serialiser's tags, so every shape a read answers with is a shape a write accepts. It adds what only
a property knows, the type wanted. So a dictionary shaped like a vector, or a bare pair of numbers,
is read as one.

`scene_node set`, `resource_edit` and `scene_animation` all go through it.

### Refusing a lossy write

It also decides whether the write happens at all. `Object.set` converts rather than refuses, and the
conversion is silent and lossy. A word written to an `int` property is stored as `0`, to a `bool` as
`true`, to a `Vector2` as `(0, 0)`.

A packed array takes whatever is in the list. So a polygon written as anything but points becomes
that many zero vectors. The file would then hold a value nobody asked for while the answer reports
the change as made.

So a value that cannot become the declared type is refused with both types named. A packed array is
asked the same of each element, and the refusal names the index. A property the object does not
declare is refused rather than ignored.

### The same check in the running game

The running game asks the same of an argument before `callv` and of a value before a wait compares
it. It does so through `acceptable` beside the serialiser, so the two sides cannot answer
differently.

### Value shapes

`value_shapes.gd`, shared the same way, holds three things. They are what each tag has to carry, the
fields it reads when present, and how a refusal spells a type. A value carrying a field its type
does not have is not built. A builder takes the fields it knows and drops the rest. So
`{"x": 1, "y": 2, "z": 3}` for a `Vector2` would be written as `(1, 2)` and answered as written.

Every refusal of a value where such a type goes ends with the key that stopped it and the shape that
is read. It comes from the same function on every side. That includes an element of a packed or
typed list and a value of a typed map. Those are fitted one by one. So the refusal that names the
index says why that element was refused and not its neighbour.

### Reading back what a setter did

A value that passes is still read back once set. A setter can refuse or change it and say so only in
the editor's log. A `Timer` given a `wait_time` of 0 holds 1. A `Sprite2D` given a material for its
texture holds nothing.

Each property set in a call is set once more after the rest. So a `ProgressBar` given `value` before
a larger `max_value` is not left clamped to the old maximum. Then anything still holding something
other than what was sent is refused with what it holds.

### What else a setter moved

The stored properties the call was not given are read before and after it. Those a setter moved come
back under `alsoChanged`. A `Gradient` given a third colour gives the new point an offset of 0. A
`Control` given a size keeps it as offsets. So the answer names what the file will hold beyond what
was asked.

A list is copied before the write, since a setter can add to one in place.

### Declared ranges and enums

A value past an export range, or a number none of an enum's values has, is stored as the engine
stores it. It is named under `outsideDeclared`, since the inspector would not have let it be entered.
An enum is written by the name of a value as well as its number.

Both come from `declared_values.gd`, which the runtime addon carries too. So a set in the running
game takes the same names and says the same under `outside_declared`. A wait takes the names a set
does.

The element types of a typed `Array` or `Dictionary` export come from the property's declaration. In
the editor, a script's exports sit behind a placeholder that stores whatever it is given.

## Scene writes

The scene tools never touch the editor's open scene. Each works on a copy of the file through
`scene_file.gd`, which does for that copy what the editor does for its own.

### Reading past the resource cache

It reads the file past the resource cache. The cached `PackedScene` is the one a preload or an
exported scene holds. A write saves a new one without touching it. So each write would otherwise
start from the copy before the last write and save over it.

### The editor's edit state

It instantiates with the editor's edit state. Without one, the copy keeps no record of which nodes
came from another scene. The pack would write an inherited scene out as a standalone copy of its
base. It would also freeze each instanced scene's root properties into the scene instancing it.

### What the scene does not own

It refuses to change what the scene does not own.

- A node inside an instanced scene whose children are not editable here.
- A node a script made as the scene was instanced.
- The removal or renaming of a node a base scene gives.

The pack saves only what the scene owns. So these changes would be answered as done and be missing
from the file.

The refusal for a node inside an instance names the `scene_node set editableChildren` calls that let
the scene keep its own values for it. There is one call for each instance around it that is not
editable, outermost first. The pack skips everything under such an instance.

### Following a move into other scenes

A node renamed or reparented is followed into the other `.tscn` files that name it by path. Those
are the scenes instancing or inheriting the scene, found from the `path=` of their external
resources. The search repeats from the scenes found until it finds no more.

In each one, `scene_kin.gd` takes where the scene's instances are from its read tree. Then it
rewrites the editable paths, the entries' names and parents, and the connections it names below
them. Godot finds an entry whose node moved by `unique_id`, and its parent by `parent_id_path`. It
finds an editable path only by the path. So that scene's next save would drop what it kept below the
instance.

### Ids and scenes left alone

A reparent also drops the ids saved beside each rewritten path. They run through the old parent,
which still exists for a recovery to find. A rename keeps every id. A scene that does not load, or
that the editor holds unsaved changes to, is left as it was and named under `notFollowed`. A link
that leads out of the project to a folder or a scene file is named there too. No scene behind a
link out is read, and no scene or animation file behind one is rewritten.

### Node paths a move leaves behind

`scene_paths.gd` carries the node paths a moved node leaves behind, as the editor's `SceneTreeDock`
does on a rename. It covers NodePath values in properties, arrays, dictionaries and the resources
built into the scene. It covers the tracks of every player's animations, read from the player's root
node.

It works each path out from where its holder was and where it pointed before the move, not from the
live tree. So the same code follows the paths in the scenes `scene_kin.gd` reaches. Those are loaded
after the move and no longer resolve the old paths.

### Paths another file gives

Each scene has its own terms. A value another file gives, the instanced scene's or a base's, is in
that file's terms. That file's own pass carried it. So it is named under `notRetargeted` only when
the move has left it naming nothing. A track of an animation kept in another scene or an imported
file is treated the same way.

An animation kept in a `.tres` of its own is saved after the scene. The editor shares that resource
with every scene using it, so a refused write puts its tracks back. A delete rewrites nothing. It
lists what still names the deleted node under `stillNaming`, since dropping a track loses its keys.

### Paths in scripts

Scripts are code and are left as they were, as the editor leaves them. Even so, a line reading a
moved node as `$Status` fails once the move is saved. `script_paths.gd` reads the paths a script
names from its tokens. Those are `$Path`, `%Unique`, and a string handed to `get_node` and its kin on
the node itself. `scene_paths.gd` works each out from the node the script is on, as it does a
NodePath value.

Every line whose path no longer reaches its node is listed under `scriptsNaming`, with the path that
would. For this, `scene_kin.gd` follows a move into a scene that holds a script and no NodePath. A
script read in two scenes, as on an instance's root, is listed once.

### Checking before writing

It packs the copy and instantiates the pack before writing anything. Each tool checks its change in
that result, which is what loading the file will give. A property the node took but the file does
not keep is refused there. An example is a variable a `@tool` script does not export.

### Unsaved changes in the editor

It refuses to write a scene the editor holds unsaved changes to. The editor reloads a scene written
under it, and the reload drops those changes without a prompt. After a write it replaces the cached
copy in place, so whatever holds the scene sees the change. It reloads every tab showing the scene,
not only the one in front.

### Saving through the editor

`scene_create save` of a scene open in the editor saves the editor's copy through the editor's own
save. It brings that tab to the front for the save, then puts back the tab that was there.
The editor gives each switch, save and close its frames, and saves only once the scene is the one
in front. `auto_reload` skips its polls meanwhile. With `from: "editor"` a closed scene is opened for
the save and closed again. With no editor the call is refused.

`scene_create` with `inherits` writes the new scene's text itself, as the editor's New Inherited
Scene saves it. It does not pack an instance of the base. A headless engine instancing the base runs
its scripts, and the pack would keep what they set as the new scene's own values. It names the base
by uid on the same rule as a headless save. Then it loads the result back to check that it inherits
the base.

`resource_edit` reads the file back after saving a resource. It puts the old file back when a
property set did not survive the save.
