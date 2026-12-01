/**
 * Enhanced Graphics: Phase 2 (Medium preset: ambient occlusion, bloom). Registers its two post passes
 * through the GfxRuntime (see ../runtime.ts); each decides its own enablement from the effects and the env.
 */
import type { GfxFeatureInstaller } from '../runtime.js';
import { createAoPass } from './ao.js';
import { createBloomPass } from './bloom.js';

export const installPost: GfxFeatureInstaller = (rt) => {
  rt.pipeline.addPass(createAoPass());
  rt.pipeline.addPass(createBloomPass());
};
