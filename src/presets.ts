import { isRecord } from './records.js';
import { type OperationParams, readArray, readString } from './tool-args.js';

type Fields = Readonly<Record<string, unknown>>;

interface Preset {
  readonly type?: string;
  readonly properties: Fields;
}

const xyz = (x: number, y: number, z = 0): Fields => ({ x, y, z });
const xy = (x: number, y: number): Fields => ({ x, y });

function ramp(...stops: readonly (readonly [number, string])[]): Fields {
  return {
    _type: 'Gradient',
    offsets: stops.map(([offset]) => offset),
    colors: stops.map(([, colour]) => colour),
  };
}

const SOFT_DOT: Fields = {
  _type: 'GradientTexture2D',
  gradient: ramp([0, '#ffffffff'], [1, '#ffffff00']),
  fill: 'FILL_RADIAL',
  fill_from: xy(0.5, 0.5),
  fill_to: xy(0.5, 0),
  width: 32,
  height: 32,
};

interface Particles {
  readonly amount: number;
  readonly lifetime: number;
  readonly colours: readonly (readonly [number, string])[];
  readonly additive?: boolean;
  readonly extra?: Fields;
  // Sizes and speeds in metres. In 2D a metre is PIXELS pixels and y points down.
  readonly speed: readonly [number, number];
  readonly size: readonly [number, number];
  readonly direction: number;
  readonly spread: number;
  readonly rise: number;
  readonly sphere?: number;
  readonly box?: readonly [number, number];
}

const PIXELS = 100;
const DOT_PIXELS = 32;

function process(particles: Particles, flat: boolean): Fields {
  const unit = flat ? PIXELS : 1;
  const up = flat ? -1 : 1;
  const scale = flat ? PIXELS / DOT_PIXELS : 1;
  const { speed, size, sphere, box } = particles;
  return {
    _type: 'ParticleProcessMaterial',
    direction: xyz(0, up * particles.direction),
    spread: particles.spread,
    initial_velocity_min: speed[0] * unit,
    initial_velocity_max: speed[1] * unit,
    gravity: xyz(0, up * particles.rise * unit),
    scale_min: size[0] * scale,
    scale_max: size[1] * scale,
    color_ramp: { _type: 'GradientTexture1D', gradient: ramp(...particles.colours) },
    ...(sphere === undefined
      ? {}
      : { emission_shape: 'EMISSION_SHAPE_SPHERE', emission_sphere_radius: sphere * unit }),
    ...(box === undefined
      ? {}
      : {
          emission_shape: 'EMISSION_SHAPE_BOX',
          emission_box_extents: xyz(box[0] * unit, 0.1 * unit, flat ? 1 : box[1]),
        }),
    ...(flat ? { particle_flag_disable_z: true } : {}),
  };
}

function particlePair(name: string, particles: Particles): Record<string, Preset> {
  const common = { amount: particles.amount, lifetime: particles.lifetime, ...particles.extra };
  const blend = particles.additive === true ? { blend_mode: 'BLEND_MODE_ADD' } : {};
  return {
    [`${name}_2d`]: {
      type: 'GPUParticles2D',
      properties: {
        ...common,
        texture: SOFT_DOT,
        ...(particles.additive === true ? { material: { _type: 'CanvasItemMaterial', ...blend } } : {}),
        visibility_rect: { x: -1000, y: -1000, width: 2000, height: 2000 },
        process_material: process(particles, true),
      },
    },
    [`${name}_3d`]: {
      type: 'GPUParticles3D',
      properties: {
        ...common,
        draw_pass_1: {
          _type: 'QuadMesh',
          size: xy(1, 1),
          material: {
            _type: 'StandardMaterial3D',
            transparency: 'TRANSPARENCY_ALPHA',
            shading_mode: 'SHADING_MODE_UNSHADED',
            vertex_color_use_as_albedo: true,
            billboard_mode: 'BILLBOARD_PARTICLES',
            billboard_keep_scale: true,
            albedo_texture: SOFT_DOT,
            ...blend,
          },
        },
        visibility_aabb: { position: xyz(-10, -10, -10), size: xyz(20, 20, 20) },
        process_material: process(particles, false),
      },
    },
  };
}

// Godot applies an anchor preset to a Control's anchors and offsets together.
const layout = (anchors: number): Preset => ({ type: 'Control', properties: { anchors_preset: anchors } });

const NODE_PRESETS: Readonly<Record<string, Preset>> = {
  ...particlePair('fire', {
    amount: 48,
    lifetime: 1,
    colours: [
      [0, '#fff3a0ff'],
      [0.4, '#ff7a1acc'],
      [1, '#80100000'],
    ],
    additive: true,
    speed: [0.4, 1],
    size: [0.25, 0.55],
    direction: 1,
    spread: 12,
    rise: 1,
    sphere: 0.2,
  }),
  ...particlePair('smoke', {
    amount: 32,
    lifetime: 3,
    colours: [
      [0, '#55555500'],
      [0.2, '#66666699'],
      [1, '#99999900'],
    ],
    speed: [0.4, 0.8],
    size: [0.5, 1.1],
    direction: 1,
    spread: 18,
    rise: 0.2,
    sphere: 0.2,
  }),
  ...particlePair('explosion', {
    amount: 64,
    lifetime: 0.8,
    colours: [
      [0, '#ffffffff'],
      [0.3, '#ffb020ff'],
      [1, '#c0200000'],
    ],
    additive: true,
    extra: { one_shot: true, explosiveness: 1 },
    speed: [2, 5],
    size: [0.15, 0.4],
    direction: 1,
    spread: 180,
    rise: -3,
    sphere: 0.1,
  }),
  ...particlePair('rain', {
    amount: 400,
    lifetime: 1,
    colours: [
      [0, '#a8c8ffaa'],
      [1, '#a8c8ffaa'],
    ],
    extra: { preprocess: 1 },
    speed: [8, 10],
    size: [0.03, 0.06],
    direction: -1,
    spread: 0,
    rise: -2,
    box: [6, 6],
  }),
  follow_camera_2d: {
    type: 'Camera2D',
    properties: {
      position_smoothing_enabled: true,
      position_smoothing_speed: 5,
      drag_horizontal_enabled: true,
      drag_vertical_enabled: true,
    },
  },
  follow_camera_3d: {
    type: 'Camera3D',
    properties: { position: xyz(0, 3, 6), rotation_degrees: xyz(-20, 0, 0), fov: 70 },
  },
  sun: {
    type: 'DirectionalLight3D',
    properties: {
      rotation_degrees: xyz(-45, -30, 0),
      light_color: '#fff4e0',
      light_energy: 1,
      shadow_enabled: true,
    },
  },
  sky: {
    type: 'WorldEnvironment',
    properties: {
      environment: {
        _type: 'Environment',
        background_mode: 'BG_SKY',
        sky: {
          _type: 'Sky',
          sky_material: {
            _type: 'ProceduralSkyMaterial',
            sky_top_color: '#3a6ea5',
            sky_horizon_color: '#a9c4dd',
            ground_horizon_color: '#a9c4dd',
            ground_bottom_color: '#33302c',
          },
        },
        ambient_light_source: 'AMBIENT_SOURCE_SKY',
        tonemap_mode: 'TONE_MAPPER_FILMIC',
        glow_enabled: true,
      },
    },
  },
  full_rect: layout(15),
  center: layout(8),
  top_bar: layout(10),
};

const shader = (code: string): Preset => ({
  type: 'ShaderMaterial',
  properties: { shader: { _type: 'Shader', code: `shader_type canvas_item;\n\n${code}` } },
});

const material = (properties: Fields): Preset => ({ type: 'StandardMaterial3D', properties });

const RESOURCE_PRESETS: Readonly<Record<string, Preset>> = {
  metal: material({ albedo_color: '#b8bcc2', metallic: 1, roughness: 0.3 }),
  glass: material({ transparency: 'TRANSPARENCY_ALPHA', albedo_color: '#cfe8ff40', roughness: 0.05 }),
  glow: material({
    albedo_color: '#ffb347',
    emission_enabled: true,
    emission: '#ffb347',
    emission_energy_multiplier: 2,
  }),
  flash: shader(`uniform vec4 flash_color : source_color = vec4(1.0);
uniform float flash_amount : hint_range(0.0, 1.0) = 0.0;

void fragment() {
	COLOR.rgb = mix(COLOR.rgb, flash_color.rgb, flash_amount);
}
`),
  outline: shader(`uniform vec4 outline_color : source_color = vec4(0.0, 0.0, 0.0, 1.0);
uniform float outline_width : hint_range(0.0, 8.0) = 1.0;

void fragment() {
	vec2 step_size = TEXTURE_PIXEL_SIZE * outline_width;
	float around = texture(TEXTURE, UV + vec2(step_size.x, 0.0)).a;
	around = max(around, texture(TEXTURE, UV - vec2(step_size.x, 0.0)).a);
	around = max(around, texture(TEXTURE, UV + vec2(0.0, step_size.y)).a);
	around = max(around, texture(TEXTURE, UV - vec2(0.0, step_size.y)).a);
	COLOR = mix(vec4(outline_color.rgb, around * outline_color.a), COLOR, COLOR.a);
}
`),
};

const key = (time: number, value: unknown): Fields => ({ time, value });

const TRACK_PRESETS: Readonly<Record<string, Fields>> = {
  fade_in: { property: 'modulate:a', keyframes: [key(0, 0), key(0.5, 1)] },
  fade_out: { property: 'modulate:a', keyframes: [key(0, 1), key(0.5, 0)] },
  pulse: { property: 'scale', keyframes: [key(0, xy(1, 1)), key(0.2, xy(1.15, 1.15)), key(0.4, xy(1, 1))] },
};

export const NODE_PRESET_NAMES: readonly string[] = Object.keys(NODE_PRESETS);
export const RESOURCE_PRESET_NAMES: readonly string[] = Object.keys(RESOURCE_PRESETS);
export const TRACK_PRESET_NAMES: readonly string[] = Object.keys(TRACK_PRESETS);

const given = (value: unknown): Fields => (isRecord(value) ? value : {});

// Only add and set take a preset. Any other edit keeps it, and is refused by name.
function inBatch(edit: unknown): unknown {
  if (isRecord(edit) && (edit['op'] === 'add' || edit['op'] === 'set')) {
    return withPreset('scene_node', edit['op'], edit);
  }
  return edit;
}

// What the caller gave beside a preset is written over what it sets.
export function withPreset(tool: string, op: string, args: OperationParams): OperationParams {
  if (tool === 'scene_node' && op === 'batch') {
    return { ...args, operations: (readArray(args, 'operations') ?? []).map(inBatch) };
  }
  const name = readString(args, 'preset');
  if (name === undefined) {
    return args;
  }
  const { preset: _preset, ...rest } = args;
  if (tool === 'scene_animation') {
    return { ...rest, track: { ...TRACK_PRESETS[name], ...given(rest['track']) } };
  }
  const found = (tool === 'resource_edit' ? RESOURCE_PRESETS : NODE_PRESETS)[name];
  if (found === undefined) {
    return rest;
  }
  const properties = { ...found.properties, ...given(rest['properties']) };
  if (tool === 'resource_edit') {
    return { resourceType: found.type, ...rest, properties };
  }
  const instanced = rest['instancePath'] !== undefined;
  return { ...(op === 'add' && !instanced ? { nodeType: found.type } : {}), ...rest, properties };
}
