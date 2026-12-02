/**
 * gfx-ab rows owned by Phase 5 (per-pixel lighting; the owner's gate verdict: per-pixel only, dungeon pool lights
 * per pixel (P-b), no crease smoothing). Each floor is about half of what the Track P acceptance run measured
 * (RTX 4080, 2026-12-01, label wcpixel-accept, pixels over the default 2/255 tolerance), so a real change keeps
 * passing and a step that compiles to nothing fails.
 */
import type { GfxExpectTable } from './types.ts';

export const SMOOTH_TABLE: GfxExpectTable = {
  id: 'smooth',
  rows: [
    {
      scene: 'holtburg-noon', b: 'fx:smoothing', expect: 'differs', minPctOver: 5,
      note: 'the sun term per pixel on models and terrain (measured 11.12%)',
    },
    {
      scene: 'holtburg-midnight', b: 'fx:smoothing', expect: 'any',
      note: 'at night the sun term is small; whatever moves is reported only (measured 1.53%)',
    },
    {
      scene: 'dungeon', b: 'fx:smoothing', expect: 'differs', minPctOver: 30,
      note: 'the dungeon pool lights per pixel (P-b) (measured 59.76%; the gate spike measured 30.75% over 8/255 between Medium and High)',
    },
    {
      scene: 'dungeon', a: 'medium', b: 'high', expect: 'differs', minPctOver: 20,
      note: 'High adds the per-pixel pool over Medium in a sealed dungeon (shadows never draw there) (measured 44.49%)',
    },
  ],
};
