/**
 * Enhanced Graphics - shared contract (Phase 0, 2026-12-01).
 *
 * The one file the Phase 0 tracks share. The pipeline (GfxPipeline / install), the settings store
 * and options UI (GfxSettings) and the measurement tool (tools/gfx-ab.ts) each build against these
 * types only, never against each other's internals. Change it only with all three in mind.
 *
 * Semantics:
 * - preset 'classic' means the Enhanced pipeline is OFF: no off-screen frame, no shader extension,
 *   rendering exactly as upstream/retail. It is the default.
 * - Any other preset runs the off-screen pipeline. Each effect flag turns one effect on. In Phase 0
 *   no effect is implemented yet, so every non-classic preset must look like Classic.
 * - A temporary shed (frame-time controller) lowers the ACTIVE preset without changing the player's
 *   chosen one and is never persisted.
 */

export type GfxPreset = 'classic' | 'low' | 'medium' | 'high';

/** Lowest to highest. A shed steps one entry left (floor 'low'); a restore steps back toward the chosen preset. */
export const GFX_PRESET_ORDER: readonly GfxPreset[] = ['classic', 'low', 'medium', 'high'];

export interface GfxEffects {
  /** Sky/ground ambient tint (Phase 1). */
  hemi: boolean;
  /** Colour grade and highlight shoulder (Phase 1). */
  grade: boolean;
  /** Maximum anisotropic texture filtering (Phase 1). */
  aniso: boolean;
  /** Screen-space ambient occlusion (Phase 2). */
  ao: boolean;
  /** Bloom glow around light sources (Phase 2). */
  bloom: boolean;
  /** Outdoor lamp, torch and elemental-weapon lights (Phase 3). */
  lights: boolean;
  /** Sun shadows (Phase 4). */
  shadows: boolean;
  /** Smoothed shading and per-pixel lighting (Phase 5). */
  smoothing: boolean;
  /** The Veil night sky in place of the retail star dome (sky/index.ts). */
  sky: boolean;
  /** Antialiased cut-out edges: alpha-to-coverage on alpha-tested surfaces, leaves and fences (foliage/a2c.ts). */
  foliage: boolean;
  /** Cloud detail on the retail cloud layers: smooth sampling, wispy edges, a faint sun glow (clouds/index.ts). */
  clouds: boolean;
  /** Sky detail: 1.5x moons with a clean, detailed disc, and smooth dithered sampling of the day dome (skydetail/index.ts). */
  skydetail: boolean;
  /**
   * Enhanced water, Low: water texture flow and a subtle sky tint by view angle (water/index.ts). The three water
   * flags imply downward: waterdetail implies water and watermirror implies both (water/contract.ts waterLevel).
   */
  water: boolean;
  /** Enhanced water, Medium: ripple normals, sun glint, Fresnel sky reflection, shoreline foam and a depth tint. */
  waterdetail: boolean;
  /** Enhanced water, High: a planar mirror of terrain and buildings on the water in view. */
  watermirror: boolean;
}

export const NO_EFFECTS: Readonly<GfxEffects> = Object.freeze({
  hemi: false, grade: false, aniso: false, ao: false, bloom: false, lights: false, shadows: false, smoothing: false, sky: false, foliage: false, clouds: false, skydetail: false,
  water: false, waterdetail: false, watermirror: false,
});

export interface GfxState {
  /** What the player chose (persisted). */
  chosen: GfxPreset;
  /** What is rendering now: `chosen`, or lower while the frame-time controller has shed. */
  active: GfxPreset;
  /** Effects in force for `active`, after per-effect overrides. All false when active is 'classic'. */
  effects: Readonly<GfxEffects>;
  /**
   * Effects of the CHOSEN preset, after per-effect overrides (NO_EFFECTS when chosen is 'classic'). A shed
   * leaves them as they are. Wave C's shader steps compile by these (`compile: { effect }`), so a shed never
   * recompiles a program.
   */
  chosenEffects: Readonly<GfxEffects>;
}

/** Implemented by GfxSettings; consumed by the pipeline, the frame-time controller and tools. */
export interface GfxController {
  get(): GfxState;
  /** Called after every change of chosen, active or effects. Returns an unsubscribe function. */
  subscribe(fn: (s: GfxState) => void): () => void;
  /**
   * Player choice. Persists unless `persist: false` (tools and tests). `clearOverrides` also drops every per-effect
   * override (live and, when persisting, stored), so the effects are exactly the preset's and a shed can lower them.
   */
  setPreset(p: GfxPreset, opts?: { persist?: boolean; clearOverrides?: boolean }): void;
  /** Per-effect overrides on top of the chosen preset's defaults. Persists unless `persist: false`. */
  setEffects(patch: Partial<GfxEffects>, opts?: { persist?: boolean }): void;
  /** Frame-time controller: step `active` one preset lower, never below 'low'. Returns false at the floor. */
  shed(): boolean;
  /** Frame-time controller: step `active` one preset back toward `chosen`. Returns false if already there. */
  restore(): boolean;
}

/** Debug and tool handle: main.ts sets `window.__ac.gfx` to the live GfxController. */
export const GFX_DEBUG_HANDLE = 'gfx';
