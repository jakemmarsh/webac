/**
 * Enhanced water: the contract the water tracks build against (plan docs/superpowers/plans/2026-12-02-enhanced-water.md,
 * sections 3 and 6). The field builder (field.ts, fieldTexture.ts), the patch (patch.ts, materials.ts, index.ts) and the
 * mirror (mirror.ts, mirrorMath.ts) take every uniform name, the field encoding, the role enum, the cache suffix and
 * waterLevel() from here, never from each other. Change it only with all three in mind.
 *
 * Pure data and pure functions: no three.js values, no module state.
 */
import type { GfxEffects } from '../contract.js';

// ------------------------------------------------------------------------------------------------ levels

/** 0 off (retail water), 1 Low, 2 Medium, 3 High. */
export type WaterLevel = 0 | 1 | 2 | 3;

/**
 * The water level a flag set asks for, with implication: `watermirror` alone is High, `waterdetail` alone is Medium.
 * The COMPILED level is waterLevel(GfxState.chosenEffects) and decides the defines; the ACTIVE level is
 * waterLevel(GfxState.effects) and drives uniforms only (`dwWaLevel`, `dwWaMirrorOn`), so a shed never recompiles.
 */
export function waterLevel(e: Readonly<Pick<GfxEffects, 'water' | 'waterdetail' | 'watermirror'>>): WaterLevel {
  return e.watermirror ? 3 : e.waterdetail ? 2 : e.water ? 1 : 0;
}

// ------------------------------------------------------------------------------------------------ roles

/**
 * What a recorded terrain material is to the water patch (registry.ts assigns it from the creation info):
 * - 1 waterBase: a base material of a water type, fine or coarse. Flow and drift, every reflection term, depth tint.
 * - 2 waterOverlay: a blend overlay of a water type, fine or coarse. As 1, plus foam on its own alpha where the cell's
 *   base is NOT water (fine only).
 * - 3 landOverlay: a FINE blend overlay of a land type. Foam only, where the cell's base IS water.
 * - 0 none: everything else (land bases, coarse land overlays). Never patched. Roads are never recorded at all.
 */
export const WATER_ROLE = Object.freeze({ none: 0, waterBase: 1, waterOverlay: 2, landOverlay: 3 } as const);
export type WaterRole = (typeof WATER_ROLE)[keyof typeof WATER_ROLE];

/** Water terrain types: 0x10 running water, 0x11-0x14 still water (lakes and seas). Same rule as WaterMap.isWaterTerrainType. */
export const WATER_TYPE_MIN = 0x10;
export const WATER_TYPE_MAX = 0x14;
/** The running-water type: the only one the flow axis moves (DW_WA_RUNNING). */
export const RUNNING_WATER_TYPE = 0x10;

export function isWaterType(terrainType: number): boolean {
  return terrainType >= WATER_TYPE_MIN && terrainType <= WATER_TYPE_MAX;
}

/** The role of a terrain material from its creation info (TerrainRenderer.terrainMaterialHooks). */
export function waterRoleOf(info: { terrainType: number; role: 'base' | 'blend'; coarse: boolean }): WaterRole {
  if (isWaterType(info.terrainType)) return info.role === 'base' ? WATER_ROLE.waterBase : WATER_ROLE.waterOverlay;
  return info.role === 'blend' && !info.coarse ? WATER_ROLE.landOverlay : WATER_ROLE.none;
}

// ------------------------------------------------------------------------------------------------ compile

/** The defines a patched program compiles with: role (1-3), tier (the COMPILED level, 1-3), running water (defined only for type 0x10). */
export const WATER_DEFINES = Object.freeze({ role: 'DW_WA_ROLE', tier: 'DW_WA_TIER', running: 'DW_WA_RUNNING' } as const);

/** The cache-key suffix prefix every patched program carries. */
export const WATER_CACHE_PREFIX = '|dwWater:';

/**
 * A patched material's program cache-key suffix: `|dwWater:<role><tier><r?>`, e.g. `|dwWater:13r` (a running-water base
 * at High) or `|dwWater:32` (a land overlay at Medium). `r` is present exactly when DW_WA_RUNNING is defined.
 */
export function waterCacheSuffix(role: Exclude<WaterRole, 0>, tier: Exclude<WaterLevel, 0>, running: boolean): string {
  return `${WATER_CACHE_PREFIX}${role}${tier}${running ? 'r' : ''}`;
}

// ------------------------------------------------------------------------------------------------ uniforms

/**
 * Every uniform the patch declares, with its GLSL type. Shared ones are module-level singletons (one object for every
 * patched material, never recreated); `dwWaTint` and `dwWaFoam` are per material. Values:
 * - dwWaTime: seconds, env.cloudTime() (held by freezeTimeOfDay, so gfx-ab is deterministic).
 * - dwWaLevel: the ACTIVE level (0-3, as a float). dwWaMirrorOn: 1 only while a mirror image for this frame is bound.
 * - dwWaField: the per-vertex field (RGBA8, linear, repeat; FIELD_* below). dwWaCells: the per-cell grid (R8, nearest, repeat).
 * - dwWaFieldXf: (camVertex.x, camVertex.y, 1 / N, FIELD_VERTEX_TEXEL_OFFSET); see fieldUv below.
 * - dwWaCamY: camera world y (m). dwWaNoiseOff: camera world (x, z) mod WATER_NOISE_PERIOD_M.
 * - dwWaSkyH, dwWaSkyZ: horizon and zenith sky colours, sRGB display values (env.skyColors()).
 * - dwWaSunDir: unit world-space direction TOWARD the sun. dwWaSun: sun glint colour, already faded by sun elevation (0 at night).
 * - dwWaMirror: the mirror image (RGBA8 display-encoded, alpha = coverage), a 1x1 transparent dummy whenever unbound.
 * - dwWaMirrorMat: view space (of the main camera) to mirror-image UV (bias * P_mirror * V_mirror * inverse(V_main)).
 * - dwWaMirrorH: the mirror plane's world y (m).
 * - dwWaCeil: the output clamp, DW_LIGHT_CEILING_HDR (1.3, below the composite restore's 1.32).
 * - dwWaProbe: 1 paints roles 1-2 flat magenta (gfx-ab `fx:water-probe`).
 * - dwWaTint: per material, the depth tint of its water preset (fresh, sea or running), linear RGB multiplier.
 * - dwWaFoam: per material, 1 on FINE role 2 and role 3 materials, 0 on coarse ones (foam is fine-only; fine and
 *   coarse share one program per role and tier, so the switch is a uniform).
 */
export const WATER_UNIFORMS = Object.freeze({
  dwWaTime: 'float',
  dwWaLevel: 'float',
  dwWaMirrorOn: 'float',
  dwWaField: 'sampler2D',
  dwWaCells: 'sampler2D',
  dwWaFieldXf: 'vec4',
  dwWaCamY: 'float',
  dwWaNoiseOff: 'vec2',
  dwWaSkyH: 'vec3',
  dwWaSkyZ: 'vec3',
  dwWaSunDir: 'vec3',
  dwWaSun: 'vec3',
  dwWaMirror: 'sampler2D',
  dwWaMirrorMat: 'mat4',
  dwWaMirrorH: 'float',
  dwWaCeil: 'float',
  dwWaProbe: 'float',
  dwWaTint: 'vec3',
  dwWaFoam: 'float',
} as const);
export type WaterUniformName = keyof typeof WATER_UNIFORMS;
export type WaterGlslType = (typeof WATER_UNIFORMS)[WaterUniformName];
/** The per-material uniforms; every other name in WATER_UNIFORMS is a shared singleton. */
export const WATER_MATERIAL_UNIFORMS: readonly WaterUniformName[] = Object.freeze(['dwWaTint', 'dwWaFoam'] as const);

/** The GLSL declaration of one uniform, e.g. `uniform vec4 dwWaFieldXf;`. */
export function waterUniformDecl(name: WaterUniformName): string {
  return `uniform ${WATER_UNIFORMS[name]} ${name};`;
}

// ------------------------------------------------------------------------------------------------ field encoding

/** Vertex spacing of the field (the terrain's cell size), metres. */
export const FIELD_SPACING_M = 24;
/** Vertices (and cells) per landblock edge in the toroidal index (a block's 9th vertex row is its neighbour's 1st). */
export const FIELD_BLOCK_VERTS = 8;
/** Shore distance cap, metres: the G channel 0..1 encodes 0..FIELD_SHORE_CAP_M. */
export const FIELD_SHORE_CAP_M = 96;
/** The noise repeats every this many metres, so `rel.xz + dwWaNoiseOff` stays small near 32 km. */
export const WATER_NOISE_PERIOD_M = 384;
/** Texel-centre offset of the per-vertex grid, in texels: vertex i's texel centre is (i + 0.5) / N. */
export const FIELD_VERTEX_TEXEL_OFFSET = 0.5;

/**
 * The toroidal field's edge N, in vertices (= cells), for a streamed radius of R landblocks: 8 * (2R + 3), i.e. the
 * (2R + 1)-block grid plus one block of margin on each side. Both textures are N x N. R = 25 gives 424.
 */
export function fieldSize(loadRadius: number): number {
  return FIELD_BLOCK_VERTS * (2 * Math.max(0, Math.floor(loadRadius)) + 3);
}

/**
 * Toroidal addressing. World vertex (vx, vz) = (blockX * 8 + col, blockY * 8 + row), at world (vx * 24, vz * 24); world
 * cell (cx, cz) is the cell whose SW corner is that vertex. Both live at texel (v mod N, z mod N), in row-major data
 * index (z mod N) * N + (x mod N): x along world +X, rows along world +Z.
 */
export function fieldTexelIndex(vx: number, vz: number, n: number): number {
  const m = (a: number): number => ((a % n) + n) % n;
  return m(vz) * n + m(vx);
}

/**
 * camVertex: the camera's world (x, z) / 24, each reduced mod N in JS double precision, so the uniform stays small and a
 * region-origin shift never rebuilds the field. `dwWaFieldXf.xy`.
 */
export function camVertex(cameraX: number, cameraZ: number, n: number): [number, number] {
  const m = (a: number): number => ((a % n) + n) % n;
  return [m(cameraX / FIELD_SPACING_M), m(cameraZ / FIELD_SPACING_M)];
}

/**
 * Where a fragment samples, given its camera-relative world offset `rel` (metres) and the field transform `xf`
 * (dwWaFieldXf): p = xf.xy + rel.xz / 24 is the position in vertex units; the per-vertex field (linear) samples at
 * (p + xf.w) * xf.z, the per-cell grid (nearest) at p * xf.z. A JS mirror of the GLSL, for tests.
 */
export function fieldUv(xf: readonly [number, number, number, number], relX: number, relZ: number): { vertex: [number, number]; cell: [number, number] } {
  const px = xf[0] + relX / FIELD_SPACING_M, pz = xf[1] + relZ / FIELD_SPACING_M;
  return { vertex: [(px + xf[3]) * xf[2], (pz + xf[3]) * xf[2]], cell: [px * xf[2], pz * xf[2]] };
}

/**
 * The per-vertex field, RGBA8 (each channel byte / 255 reads as 0..1 in GLSL):
 * - R: water flag, 1 on a vertex of type 0x10-0x14, else 0. Linearly filtered, it is a smooth water weight.
 * - G: distance from the vertex to the nearest non-water vertex, metres / FIELD_SHORE_CAP_M, capped at 1 (0 on land).
 * - B, A: the flow axis on running-water (0x10) vertices, (0.5 + 0.5 * s * dir.x, 0.5 + 0.5 * s * dir.z), where dir is
 *   the unit world-space (x, z) direction TOWARD THE NEAREST STILL WATER (types 0x11-0x14) by path through water
 *   vertices (owner ruling, plan section 8), and s in 0..1 is the flow speed. (0.5, 0.5) means still: every still-water
 *   and land vertex, and running water with no still water reachable in the loaded area.
 * The per-cell grid, R8: 1 where the cell's BASE terrain type (TexMerge's base pick, LandblockMesh.cellTerrainTypes) is water.
 */
export const FIELD_CHANNEL = Object.freeze({ water: 0, shore: 1, flowX: 2, flowZ: 3 } as const);
export const FIELD_STILL = 128; // byte for 0.5 (128 / 255 = 0.502; the shader treats |axis| < 1/255 as still)

export function encodeShore(distanceM: number): number {
  return Math.round(Math.min(1, Math.max(0, distanceM / FIELD_SHORE_CAP_M)) * 255);
}
export function decodeShore(byte: number): number {
  return (byte / 255) * FIELD_SHORE_CAP_M;
}
/** Bytes of the flow axis for a unit direction (dirX, dirZ) toward still water and a speed 0..1; speed 0 is still. */
export function encodeFlow(dirX: number, dirZ: number, speed: number): [number, number] {
  const s = Math.min(1, Math.max(0, speed));
  if (s === 0) return [FIELD_STILL, FIELD_STILL];
  const enc = (v: number): number => Math.round((0.5 + 0.5 * s * v) * 255);
  return [enc(dirX), enc(dirZ)];
}

// ------------------------------------------------------------------------------------------------ block summary

/** One water height in one block: the water cells at that surface height. */
export interface WaterHeightSummary {
  /** The water surface's world y, metres (heights within 1 cm are one entry). */
  readonly height: number;
  /** World-space AABB of those cells (x, z over the cells' extent; y = height). */
  readonly min: { readonly x: number; readonly y: number; readonly z: number };
  readonly max: { readonly x: number; readonly y: number; readonly z: number };
  /** How many of the block's cells are water at this height (the mirror's H score weight). */
  readonly cells: number;
}

/** The field's per-block summary for the mirror: one entry per water height present in the block, none for a dry block. */
export interface WaterBlockSummary {
  /** The landblock file id (TerrainManager key). */
  readonly id: number;
  readonly heights: readonly WaterHeightSummary[];
}

// ------------------------------------------------------------------------------------------------ names

/** The frame hook id, the debug report name (`__ac.gfxDebug.info().water`) and the probe switch (`fx:water-probe`). */
export const WATER_HOOK_ID = 'water';
export const WATER_DEBUG_INFO = 'water';
export const WATER_DEBUG_PROBE = 'waterProbe';
