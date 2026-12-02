/**
 * gfx-ab rows owned by cloud detail (effect `clouds`, on from Low): smooth sampling, noise-eroded edges and a faint
 * forward scatter on the retail cloud layers only.
 *
 * The judged scene, `holtburg-noon-clouds`, is Holtburg at noon (gfx-ab pins the Sunny day group) looking up into the
 * cloud layers, where most of the frame is sky. The change itself is deliberately subtle (coverage and colour stay
 * retail), so the row against Classic is report-only; what proves the effect draws is the probe row: `fx:clouds-probe`
 * paints every fragment of a patched cloud layer magenta, keeping its alpha, so a patch that never compiled, never
 * reached the cloud materials, or stood down (`dwCloudOn` 0) leaves the two captures identical. Classic is proven
 * unchanged by the base table's `classic@end` row (every patched material restored exactly), and a sealed dungeon has
 * no sky. Cost is the frame-cost phase: `--cost-variants low,fx:clouds` (Classic is always measured too).
 */
import type { SceneDef } from '../gfx-ab-lib.ts';
import type { GfxExpectTable } from './types.ts';

/** Holtburg at noon (the stock scene's place and clock), looking up into the cloud layers. */
export const HOLTBURG_NOON_CLOUDS: SceneDef = {
  name: 'holtburg-noon-clouds', teleport: '@teleloc 0xA9B40019 [84.3 5.0 94] 0.9969 0 0 -0.0785', timeOfDay: 0.5,
  look: { az: 140, alt: 35, hfov: 80 },
};

/** The judged floor for the probe row (percent of pixels over the tolerance): the cloud layers cover much of a noon sky. */
export const CLOUDS_PROBE_MIN_PCT = 5;

export const CLOUDS_TABLE: GfxExpectTable = {
  id: 'clouds',
  scenes: [HOLTBURG_NOON_CLOUDS],
  rows: [
    {
      scene: 'holtburg-noon-clouds', a: 'fx:clouds', b: 'fx:clouds-probe', expect: 'differs', minPctOver: CLOUDS_PROBE_MIN_PCT,
      note: 'the patched cloud program reaches the frame (a patch that never applied leaves these identical)',
    },
    { scene: 'holtburg-noon-clouds', b: 'fx:clouds', expect: 'any', note: 'the look change itself: subtle by design, report only' },
    { scene: 'holtburg-noon-clouds', b: 'low', expect: 'any', note: 'Low with clouds, for the look review' },
    { scene: 'holtburg-noon-clouds', b: 'high', expect: 'any', note: 'High with clouds, for the look review' },
    { scene: 'holtburg-noon', b: 'fx:clouds', expect: 'any', note: 'the stock noon frame: mostly ground, report only' },
    { scene: 'dungeon', b: 'fx:clouds', expect: 'identical', note: 'a sealed interior has no sky' },
    { scene: 'dungeon', a: 'fx:clouds', b: 'fx:clouds-probe', expect: 'identical', note: 'nor does the probe reach a dungeon frame' },
  ],
};
