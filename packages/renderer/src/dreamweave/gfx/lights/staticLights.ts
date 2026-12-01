/**
 * Enhanced Graphics Phase 3: the outdoor static lights (lamps, torches), indexed by landblock.
 *
 * The streamer reports every landblock static with a Setup (both static paths: batched and the per-object
 * fallback, which covers animated statics) through gfx/worldHooks.ts. A static whose Setup carries DAT
 * lights adds one world-space light per DAT light here: the era's light colour times the intensity (at
 * most 1.5), range `retailLightRange(falloff) * 1.4`, as the approved spike built them
 * (gfx-spike EnhancedGraphics.ts, outdoorStaticLightsBuilder). Retail never lit the outdoors with these.
 *
 * The index is kept whatever the preset (the streamer reports at load time, not per frame), so turning
 * the lights on later finds every loaded lamp. It holds no three.js objects: the frame hook reads the
 * flat list and picks the nearest few (lightSet.ts).
 *
 * Dedupe by block (gfx/worldHooks.ts): a load can abort after some statics and be rebuilt, so the same
 * static may be reported twice for one block with no unload between. A static is keyed by its Setup id
 * and its position to the centimetre; a repeat adds nothing. `blockUnloaded` drops the block.
 *
 * Statics reported before the Setup resolver exists (before install) wait in a per-block pending list
 * and are resolved when it is set.
 */
import * as THREE from 'three';
import { eraLightColorInto, retailLightRange } from '../../../models/RetailLighting.js';
import type { GfxWorldHookImpl } from '../worldHooks.js';

/** A light's position in a Setup, in AC frame axes (x, y on the ground, z up). */
export interface SetupLightLike {
  color: number;
  intensity: number;
  falloff: number;
  viewerSpaceLocation: { origin: { x: number; y: number; z: number } };
}

/** The part of a SetupModel the index reads. */
export interface SetupLightsLike {
  lights: ReadonlyMap<number, SetupLightLike>;
  sortingSphere?: { origin: { x: number; y: number; z: number }; radius: number };
}

export type SetupResolver = (setupId: number) => SetupLightsLike | null;

/** One light in world space (three.js axes). Colour already times intensity. */
export interface WorldLight {
  x: number; y: number; z: number;
  r: number; g: number; b: number;
  range: number;
  /** 1: dynamic (weapons; lights cells too). 0: an outdoor static (never lights cells). */
  w: 0 | 1;
}

/** The highest DAT intensity an outdoor static light keeps (spike). */
export const STATIC_MAX_INTENSITY = 1.5;
/** Outdoor static range over the retail range (spike). */
export const STATIC_RANGE_SCALE = 1.4;
/** A sorting sphere at or below this radius is not a real one (recentre is skipped). */
export const RECENTRE_MIN_RADIUS = 0.5;

/**
 * The recentre rule (spike): some outdoor Setups carry a light offset metres away from the model (the
 * Holtburg lamp post 0x020005D8: (-2, -2, 2)). Retail never lit the outdoors with it, so it never showed;
 * here it would put the glow beside the lamp. A light that sits outside the Setup's sorting sphere on the
 * ground plane moves back over the sphere's centre, keeping its height. Only with a real sphere (radius
 * over 0.5: a zero sphere would snap every bracket torch) and a single light (two lights on opposite sides
 * must not collapse onto one point). Returns the light's ground position (AC x, y).
 */
export function recentreLight(
  x: number, y: number,
  sphere: SetupLightsLike['sortingSphere'] | undefined, lightCount: number,
): { x: number; y: number } {
  if (sphere && sphere.radius > RECENTRE_MIN_RADIUS && lightCount === 1
    && Math.hypot(x - sphere.origin.x, y - sphere.origin.y) > sphere.radius) {
    return { x: sphere.origin.x, y: sphere.origin.y };
  }
  return { x, y };
}

const tmpV = new THREE.Vector3();
const tmpC = new THREE.Color();

/** A Setup's DAT lights placed at a static's world matrix (the streamer's matrix: three.js axes). */
export function setupWorldLights(setup: SetupLightsLike, world: THREE.Matrix4): WorldLight[] {
  const out: WorldLight[] = [];
  const n = setup.lights.size;
  for (const light of setup.lights.values()) {
    const o = light.viewerSpaceLocation.origin;
    const g = recentreLight(o.x, o.y, setup.sortingSphere, n);
    // AC (x, y, z up) to the streamer's three.js local axes (x, z, y), as the spike's anchor child.
    tmpV.set(g.x, o.z, g.y).applyMatrix4(world);
    const k = Math.min(light.intensity, STATIC_MAX_INTENSITY);
    eraLightColorInto(tmpC, light.color);
    out.push({
      x: tmpV.x, y: tmpV.y, z: tmpV.z,
      r: tmpC.r * k, g: tmpC.g * k, b: tmpC.b * k,
      range: retailLightRange(light.falloff) * STATIC_RANGE_SCALE,
      w: 0,
    });
  }
  return out;
}

/** A static's identity within its block: Setup id plus position to the centimetre. */
function staticKey(setupId: number, world: THREE.Matrix4): string {
  const e = world.elements;
  return `${setupId >>> 0}:${Math.round(e[12] * 100)},${Math.round(e[13] * 100)},${Math.round(e[14] * 100)}`;
}

interface Pending { setupId: number; world: THREE.Matrix4 }

export class StaticLightIndex implements GfxWorldHookImpl {
  /** blockKey -> static key -> its world lights (only statics with lights). */
  private readonly blocks = new Map<number, Map<string, WorldLight[]>>();
  /** Statics reported before the resolver: blockKey -> static key -> what to resolve. */
  private readonly pending = new Map<number, Map<string, Pending>>();
  private resolver: SetupResolver | null = null;
  private flat: WorldLight[] = [];
  private dirty = false;

  /** Set (or clear) the Setup lookup; pending statics are resolved now. */
  setResolver(resolve: SetupResolver | null): void {
    this.resolver = resolve;
    if (!resolve) return;
    for (const [blockKey, statics] of this.pending) {
      for (const [key, p] of statics) this.add(blockKey, key, p.setupId, p.world);
    }
    this.pending.clear();
  }

  staticPlaced(blockKey: number, setupId: number, world: THREE.Matrix4): void {
    const key = staticKey(setupId, world);
    if (!this.resolver) {
      let statics = this.pending.get(blockKey);
      if (!statics) this.pending.set(blockKey, statics = new Map());
      if (!statics.has(key)) statics.set(key, { setupId, world: world.clone() });
      return;
    }
    this.add(blockKey, key, setupId, world);
  }

  blockUnloaded(blockKey: number): void {
    this.pending.delete(blockKey);
    if (this.blocks.delete(blockKey)) this.dirty = true;
  }

  private add(blockKey: number, key: string, setupId: number, world: THREE.Matrix4): void {
    if (this.blocks.get(blockKey)?.has(key)) return; // reported again (aborted load, rebuild)
    const setup = this.resolver!(setupId);
    if (!setup || setup.lights.size === 0) return;
    let statics = this.blocks.get(blockKey);
    if (!statics) this.blocks.set(blockKey, statics = new Map());
    statics.set(key, setupWorldLights(setup, world));
    this.dirty = true;
  }

  /** Every indexed light (a shared array, rebuilt only after a change). */
  all(): readonly WorldLight[] {
    if (this.dirty) {
      const out: WorldLight[] = [];
      for (const statics of this.blocks.values()) for (const ls of statics.values()) out.push(...ls);
      this.flat = out;
      this.dirty = false;
    }
    return this.flat;
  }

  /** Blocks with at least one light, and statics waiting for the resolver (tests, debugging). */
  get blockCount(): number { return this.blocks.size; }
  get pendingCount(): number { let n = 0; for (const s of this.pending.values()) n += s.size; return n; }

  /** Forget everything (tests). */
  clear(): void {
    this.blocks.clear();
    this.pending.clear();
    this.flat = [];
    this.dirty = false;
  }
}

/** The one index the world hooks feed (gfx/worldHooks.ts). */
export const staticLightIndex = new StaticLightIndex();
