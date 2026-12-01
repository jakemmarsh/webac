/**
 * Enhanced Graphics: Phase 1 (Low preset: hemi, grade, aniso). Registers through the GfxRuntime only:
 * the hemisphere and HDR shader steps, the grade composite stage, one frame hook that sets the hemisphere
 * uniform, and the anisotropy boost (undone on NO_EFFECTS, ignored under a fixed era sampling rule).
 */
import { textureSamplerPrefs, type TextureSamplerPrefs } from '../../../models/TextureSamplerPrefs.js';
import type { GfxFeatureInstaller } from '../runtime.js';
import { createGradeStage } from './grade.js';
import { createHdrStep } from './hdr.js';
import { createHemiStep } from './hemi.js';

export const LOOK_HOOK_ID = 'look';

/** The installer, with the texture prefs injectable for tests. */
export function createLookInstaller(prefs: Pick<TextureSamplerPrefs, 'setAnisotropyBoost'> = textureSamplerPrefs): GfxFeatureInstaller {
  return (rt) => {
    const hemi = createHemiStep();
    rt.shader.add(hemi.step);
    rt.shader.add(createHdrStep());
    rt.pipeline.addCompositeStage(createGradeStage());
    rt.pipeline.addFrameHook({ id: LOOK_HOOK_ID, before: (ctx) => hemi.update(ctx) });
    rt.onEffects((e) => { prefs.setAnisotropyBoost(e.aniso); });
  };
}

export const installLook: GfxFeatureInstaller = createLookInstaller();
