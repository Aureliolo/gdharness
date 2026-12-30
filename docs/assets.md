# Free textures, skies and models for a Godot prototype

Your agent can search [Poly Haven](https://polyhaven.com) and [ambientCG](https://ambientcg.com)
and bring an asset into your project. Both publish their assets as CC0.

## Search, then fetch

```text
project_import {"projectPath": "/games/arena", "op": "search_assets",
  "query": "brick", "kind": "texture", "maxResults": 2}
project_import {"projectPath": "/games/arena", "op": "fetch_asset",
  "asset": "polyhaven/brick_wall_001"}
```

```json
{
  "asset": "polyhaven/brick_wall_001",
  "files": [
    "res://assets/brick_wall_001/brick_wall_001_1k.gltf",
    "res://assets/brick_wall_001/textures/brick_wall_001_rough_1k.jpg",
    "res://assets/brick_wall_001/brick_wall_001.bin",
    "res://assets/brick_wall_001/textures/brick_wall_001_diffuse_1k.jpg",
    "res://assets/brick_wall_001/textures/brick_wall_001_nor_gl_1k.jpg",
    "res://assets/brick_wall_001/SOURCE.txt"
  ],
  "source": "Poly Haven",
  "licence": "CC0 1.0 (https://creativecommons.org/publicdomain/zero/1.0/)",
  "dropped": [],
  "note": "project_import reimport imports them."
}
```

`resolution` goes from `1k`, the default, to `8k`. `into` picks another folder.
`SOURCE.txt` records where the asset came from and its licence.

## What it keeps

Only image, sound, model and text files are written, and `dropped` names the rest. Downloads use
HTTPS only. Neither library has sound.

These are placeholders to get a scene looking like something. Check each asset before you ship it.
