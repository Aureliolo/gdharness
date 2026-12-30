import type { DebugObserver } from './debugger-link.js';
import type { GodotValue } from './godot-variant.js';

const ASK_EVERY_MS = 100;
// scene:scene_tree is flat, six values a node: child count, name, type, id, scene file and view flags.
const NODE_FIELDS = 6;
const SCENE_FIELD = 4;

// Live editing adds a child under every instance of the anchor scene, so only one instanced once will do.
function anchorIn(tree: readonly GodotValue[]): string | undefined {
  const scenes: string[] = [];
  for (let at = SCENE_FIELD; at < tree.length; at += NODE_FIELDS) {
    const scene = tree[at];
    if (typeof scene === 'string' && scene !== '') {
      scenes.push(scene);
    }
  }
  return scenes.find((scene) => scenes.indexOf(scene) === scenes.lastIndexOf(scene));
}

export function shippedRuntimeObserver(scene: string): DebugObserver {
  let asking: NodeJS.Timeout | undefined;
  return {
    connected(send) {
      asking = setInterval(() => {
        send('scene:request_scene_tree', []);
      }, ASK_EVERY_MS);
      asking.unref();
    },
    message(received, send) {
      if (asking === undefined || !('message' in received) || received.message !== 'scene:scene_tree') {
        return;
      }
      const anchor = anchorIn(received.data);
      if (anchor === undefined) {
        return;
      }
      clearInterval(asking);
      asking = undefined;
      send('scene:live_set_root', ['/root', anchor]);
      send('scene:live_instantiate_node', ['/root', scene, 'GdharnessRuntime']);
    },
    closed() {
      clearInterval(asking);
    },
  };
}
