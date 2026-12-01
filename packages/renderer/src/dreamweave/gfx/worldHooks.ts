/**
 * Enhanced Graphics (Wave B seam): world events the streamer reports in the DreamWeave edition
 * (main.ts forwards LandblockObjectStreamer's `staticPlaced` / `blockUnloaded` deps here). Called
 * whatever the preset, so they must stay cheap. Phase 3 (lights) fills `gfxWorldHooks.impl`
 * with its static light index.
 *
 * The forwarders never throw: they run inside the streamer's load generator, where a throw would lose
 * the block for the session, so an error is logged once and swallowed.
 *
 * Consumers must dedupe by `blockKey`: a load can abort after some `staticPlaced` calls (a streaming
 * miss, a build error) and be rebuilt, so `staticPlaced` may repeat for a block, and a block may report
 * statics with no later `blockUnloaded`. A rebuild reports `blockUnloaded` and then its statics again.
 */
import type * as THREE from 'three';
import { staticLightIndex } from './lights/staticLights.js';

export interface GfxWorldHookImpl {
  /** A landblock static with a Setup id was placed at `world` (read-only: copy it to keep it). */
  staticPlaced(blockKey: number, setupId: number, world: THREE.Matrix4): void;
  /** Every object of the block is gone (unload or rebuild). */
  blockUnloaded(blockKey: number): void;
}

let logged = false;
function report(where: string, err: unknown): void {
  if (logged) return;
  logged = true;
  console.error(`[gfx] world hook ${where} failed (further failures not logged)`, err);
}

export const gfxWorldHooks = {
  /**
   * What the forwarders call: Phase 3's outdoor static light index (lights/staticLights.ts), which dedupes
   * by block and keeps statics reported before install pending until it has the Setup lookup.
   */
  impl: staticLightIndex as GfxWorldHookImpl,
  staticPlaced(blockKey: number, setupId: number, world: THREE.Matrix4): void {
    try { gfxWorldHooks.impl.staticPlaced(blockKey, setupId, world); } catch (err) { report('staticPlaced', err); }
  },
  blockUnloaded(blockKey: number): void {
    try { gfxWorldHooks.impl.blockUnloaded(blockKey); } catch (err) { report('blockUnloaded', err); }
  },
};

/** The LandblockObjectStreamer deps that report statics and unloads here (main.ts spreads them in the DreamWeave edition). */
export interface GfxStreamerDeps {
  staticPlaced: (blockKey: number, setupId: number, world: THREE.Matrix4) => void;
  blockUnloaded: (blockKey: number) => void;
}

/** The streamer deps, forwarding through `gfxWorldHooks` (so the forwarders' try/catch always applies). */
export function gfxStreamerDeps(): GfxStreamerDeps {
  return {
    staticPlaced: (blockKey, setupId, world) => gfxWorldHooks.staticPlaced(blockKey, setupId, world),
    blockUnloaded: (blockKey) => gfxWorldHooks.blockUnloaded(blockKey),
  };
}
