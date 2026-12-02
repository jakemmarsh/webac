/**
 * Enhanced Graphics Phase 3: the per-frame light set and the shader step that applies it.
 *
 * Phase 3 never feeds three.js's light pool (and never touches DatLightBudget): it uploads its own small
 * array of the nearest Enhanced lights, so retail's cell-kind vertex loop never sees them and no retail
 * pool slot is taken (plan, option A).
 *
 * - `dwLPos[i]`: view-space position (xyz), w = 1 for a dynamic light (weapon), 0 for an outdoor static.
 * - `dwLCol[i]`: colour times intensity times this frame's gain (rgb), a = range in metres.
 * - `dwLCount`: how many entries are live (at most DW_L_MAX).
 *
 * The step's fragment code adds each live light per pixel, in the spike's form (EnhancedGraphics.ts
 * FRAG_LIGHT): a wrapped Lambert term times a squared linear falloff. In the cell kinds (envcell,
 * cellobject) it skips w < 0.5, so outdoor lamps never light an interior; weapons do light cells (a
 * torch-bearer in a dungeon glows).
 */
import * as THREE from 'three';
import { GLSL_IN_CELL } from '../../../models/RetailLighting.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { RetailShaderStep } from '../shaderRegistry.js';
import { STEP_ORDER } from '../uniforms.js';
import type { WorldLight } from './staticLights.js';

/** The most lights a frame uploads. */
export const DW_L_MAX = 8;
/** The point gain at night (spike `dwPointGain`). */
export const POINT_GAIN_NIGHT = 0.8;
/** How much of the night gain full daylight takes away (spike: gain * (1 - 0.85 * day)). */
export const DAYLIGHT_FADE = 0.85;
/** A light whose sphere edge is farther than this from the camera is never selected (m). */
export const MAX_EDGE_DISTANCE = 96;

/**
 * This frame's gain for every Enhanced light (spike, prepare): lamps and weapon glows read at night and
 * fade under daylight. `day` rises with the sun's elevation (smoothstep over y 0..0.45 of the unit vector
 * from the sun's target to the sun) times its intensity over 0.75 (at most 1). No sun: night.
 */
export function daylightGain(sun: THREE.DirectionalLight | null): number {
  if (!sun) return POINT_GAIN_NIGHT;
  const d = tmpSun.copy(sun.position).sub(sun.target.position);
  const len = d.length();
  const y = len > 1e-9 ? d.y / len : 0;
  const day = THREE.MathUtils.smoothstep(y, 0.0, 0.45) * Math.min(1, sun.intensity / 0.75);
  return POINT_GAIN_NIGHT * (1 - DAYLIGHT_FADE * day);
}
const tmpSun = new THREE.Vector3();

/** Ranks two lights: sphere-edge distance, then centre distance, then position (x, y, z), so the order never depends on the input order. */
function before(edgeA: number, dA: number, a: WorldLight, edgeB: number, dB: number, b: WorldLight): boolean {
  if (edgeA !== edgeB) return edgeA < edgeB;
  if (dA !== dB) return dA < dB;
  if (a.x !== b.x) return a.x < b.x;
  if (a.y !== b.y) return a.y < b.y;
  return a.z < b.z;
}

/**
 * The nearest few lights to a point, kept as they are offered: a fixed top-`max` insertion list, no
 * per-frame allocation. Ranked by the distance from the camera to the light's sphere (0 inside it), then
 * the distance to its centre, then its position (deterministic whatever the input order). A light whose
 * sphere is farther than MAX_EDGE_DISTANCE, or with no range, is dropped before any square root.
 */
export class LightPicker {
  private readonly lights: WorldLight[];
  private readonly edges: Float64Array;
  private readonly dists: Float64Array;
  private n = 0;
  private max: number;
  private cx = 0; private cy = 0; private cz = 0;

  constructor(readonly capacity: number = DW_L_MAX) {
    this.lights = new Array<WorldLight>(capacity);
    this.edges = new Float64Array(capacity);
    this.dists = new Float64Array(capacity);
    this.max = capacity;
  }

  /** Start a pick around (x, y, z), keeping at most `max` (at most the capacity). */
  reset(x: number, y: number, z: number, max: number = this.capacity): void {
    this.cx = x; this.cy = y; this.cz = z;
    this.max = Math.max(0, Math.min(max, this.capacity));
    for (let i = 0; i < this.n; i++) this.lights[i] = undefined as never;
    this.n = 0;
  }

  offer(l: WorldLight): void {
    const range = l.range;
    if (!(range > 0) || this.max === 0) return;
    const dx = l.x - this.cx, dy = l.y - this.cy, dz = l.z - this.cz;
    const d2 = dx * dx + dy * dy + dz * dz;
    const reach = MAX_EDGE_DISTANCE + range;
    if (d2 > reach * reach) return; // sphere farther than MAX_EDGE_DISTANCE
    const d = Math.sqrt(d2);
    const edge = d > range ? d - range : 0;
    const n = this.n;
    if (n === this.max && !before(edge, d, l, this.edges[n - 1], this.dists[n - 1], this.lights[n - 1])) return;
    let i = n === this.max ? n - 1 : n;
    while (i > 0 && before(edge, d, l, this.edges[i - 1], this.dists[i - 1], this.lights[i - 1])) {
      this.lights[i] = this.lights[i - 1]; this.edges[i] = this.edges[i - 1]; this.dists[i] = this.dists[i - 1];
      i--;
    }
    this.lights[i] = l; this.edges[i] = edge; this.dists[i] = d;
    if (n < this.max) this.n = n + 1;
  }

  /** How many are kept. */
  get count(): number { return this.n; }

  /** The kept lights, nearest first (a view of the picker's own array: valid until the next reset). */
  picked(out: WorldLight[]): WorldLight[] {
    out.length = this.n;
    for (let i = 0; i < this.n; i++) out[i] = this.lights[i];
    return out;
  }
}

/**
 * The nearest `max` lights to `cam`, nearest first (LightPicker's rank). Writes into `out` (cleared) and
 * returns it.
 */
export function selectLights(
  candidates: Iterable<WorldLight>, cam: { x: number; y: number; z: number }, max: number, out: WorldLight[] = [],
): WorldLight[] {
  const p = new LightPicker(Math.max(0, max));
  p.reset(cam.x, cam.y, cam.z, max);
  for (const l of candidates) p.offer(l);
  return p.picked(out);
}

/** The step's uniforms (module singletons, set only in the frame hook). */
export const LIGHT_UNIFORMS = {
  dwLPos: { value: Array.from({ length: DW_L_MAX }, () => new THREE.Vector4()) },
  dwLCol: { value: Array.from({ length: DW_L_MAX }, () => new THREE.Vector4()) },
  dwLCount: { value: 0 },
};

const tmpV = new THREE.Vector3();

/**
 * Upload `lights` (world space) as this frame's set: view-space positions through `view` (the camera's
 * matrixWorldInverse, current), colours times `gain`. Returns the count written.
 */
export function writeLightUniforms(lights: readonly WorldLight[], view: THREE.Matrix4 | null, gain: number): number {
  const n = Math.min(lights.length, DW_L_MAX);
  if (n > 0 && !view) throw new Error('writeLightUniforms: lights need the view matrix');
  for (let i = 0; i < n; i++) {
    const l = lights[i];
    tmpV.set(l.x, l.y, l.z).applyMatrix4(view!);
    LIGHT_UNIFORMS.dwLPos.value[i].set(tmpV.x, tmpV.y, tmpV.z, l.w);
    LIGHT_UNIFORMS.dwLCol.value[i].set(l.r * gain, l.g * gain, l.b * gain, l.range);
  }
  for (let i = n; i < DW_L_MAX; i++) {
    LIGHT_UNIFORMS.dwLPos.value[i].set(0, 0, 0, 0);
    LIGHT_UNIFORMS.dwLCol.value[i].set(0, 0, 0, 0);
  }
  LIGHT_UNIFORMS.dwLCount.value = n;
  return n;
}

export const LIGHTS_FRAGMENT_PARS = `uniform vec4 dwLPos[ ${DW_L_MAX} ];
uniform vec4 dwLCol[ ${DW_L_MAX} ];
uniform int dwLCount;`;

const LIGHTS_FRAGMENT_LOOP = `
		vec3 dwLP = - vViewPosition;
		for ( int dwLI = 0; dwLI < ${DW_L_MAX}; dwLI ++ ) {
			if ( dwLI >= dwLCount ) break;
			vec4 dwLp = dwLPos[ dwLI ];
			#if ${GLSL_IN_CELL}
			if ( dwLp.w < 0.5 ) continue; // outdoor statics never light an interior
			#endif
			vec3 dwLv = dwLp.xyz - dwLP;
			float dwLd = length( dwLv );
			float dwLr = dwLCol[ dwLI ].a;
			if ( dwLd < dwLr ) {
				float dwLw = 1.0 - dwLd / dwLr;
				float dwLnl = clamp( ( dot( dwLN, dwLv / max( dwLd, 1e-4 ) ) + 0.35 ) / 1.35, 0.0, 1.0 );
				dwL += dwLCol[ dwLI ].rgb * ( dwLnl * dwLw * dwLw );
			}
		}`;

/** The per-pixel loop with three's fragment normal (Low, Medium: byte-identical to Wave B). */
export const LIGHTS_FRAGMENT_LIGHT = `\t\tvec3 dwLN = normalize( normal );${LIGHTS_FRAGMENT_LOOP}`;
/**
 * Where the direct share compiles (Wave C, High): the same loop on the seam's shading normal `dwPN`, so it
 * follows Phase 5's smoothed normal. Same value as `normalize( normal )` except on back faces of landscape and
 * AC_CULL_NONE materials (double-sided terrain, the portal tunnel), where `dwPN` keeps retail's front-normal side
 * (DW_FACE_SIGN, shaderRegistry.ts).
 */
export const LIGHTS_FRAGMENT_LIGHT_DIRECT = `\t\tvec3 dwLN = dwPN;${LIGHTS_FRAGMENT_LOOP}`;

/**
 * The shader step. `prepare` builds and uploads this frame's set (idempotent per frame) and returns its
 * count: the scaffold's hook asks `needsRawLight` before any phase hook runs, so the step prepares the
 * frame itself rather than reading a count a frame stale.
 */
export function createLightsStep(prepare: (ctx: GfxFrameContext) => number): RetailShaderStep {
  return {
    id: 'lights',
    order: STEP_ORDER.lights,
    kinds: ['landscape', 'object', 'envcell', 'cellobject'],
    compile: 'always',
    uniforms: LIGHT_UNIFORMS,
    fragmentPars: LIGHTS_FRAGMENT_PARS,
    fragmentLight: LIGHTS_FRAGMENT_LIGHT,
    fragmentLightDirect: LIGHTS_FRAGMENT_LIGHT_DIRECT,
    needsRawLight: (ctx: GfxFrameContext) => prepare(ctx) > 0,
  };
}
