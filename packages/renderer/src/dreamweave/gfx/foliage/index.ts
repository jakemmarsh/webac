/**
 * Enhanced Graphics: antialiased cut-out edges (effect `foliage`, on from Low; a2c.ts has the rule).
 *
 * The install sets MaterialFactory's `surfaceMaterialHooks.sync` once and never clears it: a material that drew with
 * alpha-to-coverage must be put back on its next draw after the effect goes (Classic, an override, the debug switch),
 * and the sync is a single test for every other material. Classic is therefore exactly Classic: no material is flagged
 * while the effect is off, and every flagged one is cleared before its next draw.
 *
 * Program cost: the flag is part of three's program key, so the first Enhanced frame compiles one extra variant per
 * distinct clip-surface program (on top of the re-key every retail program takes on the Classic -> Enhanced switch),
 * and the way back costs nothing (three keeps each material's programs). A shed never changes it: every non-classic
 * preset has the effect.
 *
 * Debug: switches `foliageAA` (default on; off = the plain alpha test, gfx-ab `+foliageAA=0`) and `foliageAABlend`
 * (default off; on = keep the retail ONE / INVSRCALPHA blend under alpha-to-coverage), report `foliage`.
 */
import { surfaceMaterialHooks } from '../../../models/MaterialFactory.js';
import type { GfxFeatureInstaller } from '../runtime.js';
import { cutoutA2cActive, cutoutA2cState, resetCutoutA2cState, syncCutoutA2c } from './a2c.js';

/** The hook this feature sets (exported for tests). */
export const CUTOUT_A2C_HOOK = syncCutoutA2c;

export const installFoliage: GfxFeatureInstaller = (rt) => {
  resetCutoutA2cState(); // debug switches back at their defaults: an earlier install's foliageAA=0 must not carry over
  surfaceMaterialHooks.sync = CUTOUT_A2C_HOOK;
  rt.onEffects((e) => { cutoutA2cState.effect = e.foliage === true; });
  rt.debugSwitch('foliageAA', (on) => { cutoutA2cState.debugOn = on; });
  rt.debugSwitch('foliageAABlend', (on) => { cutoutA2cState.keepRetailBlend = on; });
  rt.debugInfo('foliage', () => ({
    active: cutoutA2cActive(cutoutA2cState), effect: cutoutA2cState.effect, debugOn: cutoutA2cState.debugOn,
    keepRetailBlend: cutoutA2cState.keepRetailBlend, canvasMultisampled: cutoutA2cState.canvasMultisampled,
    hooked: surfaceMaterialHooks.sync === CUTOUT_A2C_HOOK,
  }));
};
