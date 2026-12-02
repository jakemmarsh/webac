/**
 * Enhanced water (effects `water` Low, `waterdetail` Medium, `watermirror` High): the installer, registered LAST in
 * GFX_FEATURES (install.ts) so its frame hook runs after every other phase.
 *
 * One frame hook (`water`), one debug report (`water`) and four debug switches (`waterProbe`, plus the mirror's
 * render-CPU levers `waterMirrorQuarterRes`, `waterMirrorHalfRate`, `waterMirrorTerrainOnly`). The hook's `before`:
 * 1. drains the field (track 1F, water/fieldTexture.ts; at most FIELD_DRAIN_BUDGET_MS per frame);
 * 2. patches late materials and writes the shared uniforms (track 1S, water/materials.ts, water/uniforms.ts), reading
 *    the field through setWaterFieldSource;
 * 3. renders the High mirror (track 1M, water/mirror.ts) into the patch's dwWaMirror* singletons, inside
 *    rt.shader.retailOnly.
 * Its `after` unbinds the mirror (dwWaMirrorOn 0, the dummy bound), so nothing outside the Enhanced frame samples a
 * stale image.
 *
 * Classic costs nothing: the field textures and the mirror are made on the first compiled level above 0 and disposed
 * when it returns to 0 (Classic, and uninstall, which emits NO_EFFECTS). The mirror's lever settings outlive that.
 */
import type { GfxEffects } from '../contract.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { GfxFeatureInstaller } from '../runtime.js';
import { WATER_DEBUG_INFO, WATER_DEBUG_PROBE, WATER_HOOK_ID } from './contract.js';
import { createWaterFieldTextures, type WaterFieldTextures } from './fieldTexture.js';
import { createWaterPatchFeature, type WaterPatchFeature } from './materials.js';
import { WATER_MIRROR_LEVERS, WATER_MIRROR_QUARTER_SCALE, WaterMirror, type WaterMirrorLevers } from './mirror.js';
import { WATER_MIRROR_SCALE } from './constants.js';
import { setWaterFieldSource, WATER_MIRROR_DUMMY, waterUniforms } from './uniforms.js';

/** The mirror's lever switches (owner ruling, plan section 8: apply in this order when over budget). */
export const WATER_MIRROR_SWITCHES = Object.freeze({
  quarterRes: 'waterMirrorQuarterRes', halfRate: 'waterMirrorHalfRate', terrainOnly: 'waterMirrorTerrainOnly',
} as const);

/** What the installer built, for tests. The field and the mirror exist only while water is compiled. */
export interface WaterFeature {
  readonly patch: WaterPatchFeature;
  readonly field: WaterFieldTextures | null;
  readonly mirror: WaterMirror | null;
}

/** Build the installer; `onCreated` hands tests the three parts. */
export function createWaterInstaller(onCreated?: (f: WaterFeature) => void): GfxFeatureInstaller {
  return (rt) => {
    // ---------------------------------------------------------------- 1S: patch lifecycle and shared uniforms
    const patch = createWaterPatchFeature();

    // ---------------------------------------------------------------- 1F and 1M: made only while water is compiled
    let field: WaterFieldTextures | null = null;
    let mirror: WaterMirror | null = null;
    let fieldMs = 0;
    const levers: WaterMirrorLevers = { ...WATER_MIRROR_LEVERS };
    const setLever = (patchLevers: Partial<WaterMirrorLevers>): void => {
      Object.assign(levers, patchLevers);
      if (mirror) Object.assign(mirror.levers, patchLevers);
    };

    const create = (): void => {
      // The source reads 1F's getters every frame: a load-radius change reallocates the textures.
      const f = createWaterFieldTextures({ terrainBlocks: () => rt.env().terrainBlocks(), terrainLoadRadius: () => rt.env().terrainLoadRadius() });
      field = f;
      setWaterFieldSource({
        get vertex() { return f.vertexTexture; },
        get cell() { return f.cellTexture; },
        xf: (x: number, z: number) => f.fieldXf(x, z),
      });
      mirror = new WaterMirror({
        uniforms: {
          mirror: waterUniforms.dwWaMirror, mirrorMat: waterUniforms.dwWaMirrorMat,
          mirrorH: waterUniforms.dwWaMirrorH, mirrorOn: waterUniforms.dwWaMirrorOn,
        },
        summaries: () => f.summaries(),
        retailOnly: (fn) => rt.shader.retailOnly(fn),
        dummy: WATER_MIRROR_DUMMY,
        levers,
      });
    };
    const destroy = (): void => {
      setWaterFieldSource(null);
      mirror?.dispose(); // frees its target and proxies; the shared dummy (not its own) stays
      mirror = null;
      field?.dispose();
      field = null;
      fieldMs = 0;
    };

    rt.onEffects((e: Readonly<GfxEffects>, _env, chosen) => {
      patch.onEffects(e, chosen);
      if (patch.lifecycle.compiled !== 0) { if (!field) create(); } else if (field) destroy();
    });

    rt.pipeline.addFrameHook({
      id: WATER_HOOK_ID,
      before: (ctx: GfxFrameContext) => {
        if (field) {
          const t0 = performance.now();
          field.drain();
          fieldMs = performance.now() - t0;
        }
        patch.before(ctx);
        mirror?.before(ctx);
      },
      after: () => mirror?.after(),
    });

    rt.debugSwitch(WATER_DEBUG_PROBE, (on) => patch.setProbe(on));
    rt.debugSwitch(WATER_MIRROR_SWITCHES.quarterRes, (on) => setLever({ scale: on ? WATER_MIRROR_QUARTER_SCALE : WATER_MIRROR_SCALE }));
    rt.debugSwitch(WATER_MIRROR_SWITCHES.halfRate, (on) => setLever({ renderEvery: on ? 2 : 1 }));
    rt.debugSwitch(WATER_MIRROR_SWITCHES.terrainOnly, (on) => setLever({ buildings: !on }));

    rt.debugInfo(WATER_DEBUG_INFO, () => ({
      ...patch.info(),
      field: field
        ? { blocks: field.field.blockCount(), queue: field.queued, idle: field.idle, size: field.size, generation: field.generation, lastMs: fieldMs }
        : null,
      mirror: mirror ? mirror.report() : null,
    }));
    onCreated?.({ patch, get field() { return field; }, get mirror() { return mirror; } });
  };
}

export const installWater: GfxFeatureInstaller = createWaterInstaller();
