/**
 * Enhanced Graphics: Phase 2 (Medium preset: ambient occlusion, bloom). Registers its two post passes
 * through the GfxRuntime (see ../runtime.ts); each decides its own enablement from the effects and the env.
 * Bloom also registers the `bloomInputCap` debug switch (post/bloom.ts).
 */
import type { GfxFeatureInstaller } from '../runtime.js';
import { createAoPass } from './ao.js';
import { createBloomPass } from './bloom.js';

export const installPost: GfxFeatureInstaller = (rt) => {
  rt.pipeline.addPass(createAoPass());
  const bloom = createBloomPass();
  rt.pipeline.addPass(bloom);
  rt.debugSwitch('bloomInputCap', (on) => bloom.setDebugCap(on));
};
