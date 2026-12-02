/**
 * gfx-ab rows owned by Phase 1 (hemi, grade, aniso, and the Low preset: those three plus the Veil's sky and the cut-out edges).
 * The minPctOver floors are provisional: chosen from what each effect touches, to be tightened after the
 * first GPU run (they only need to catch an effect that is wired but never runs).
 */
import type { GfxExpectTable } from './types.ts';

export const LOOK_TABLE: GfxExpectTable = {
  id: 'look',
  rows: [
    // hemi: tints the ambient by surface facing, outdoors only. Off in a sealed interior, so the dungeon is Classic.
    { scene: 'holtburg-noon', b: 'fx:hemi', expect: 'differs', minPctOver: 1, note: 'sky/ground ambient tint on lit surfaces' },
    { scene: 'holtburg-midnight', b: 'fx:hemi', expect: 'any', note: 'night ambient is dim; the tint may fall under the tolerance' },
    { scene: 'dungeon', b: 'fx:hemi', expect: 'identical', note: 'hemi is off underground: the raw-light branch is never taken' },
    // grade: a full-screen composite stage, so every scene changes.
    { scene: '*', b: 'fx:grade', expect: 'differs', minPctOver: 10, note: 'shoulder, saturation, S-curve, split tone and vignette touch every pixel' },
    // aniso: only grazing-angle texture detail moves.
    { scene: 'holtburg-noon', b: 'fx:aniso', expect: 'differs', minPctOver: 0.05, note: 'ground and walls at grazing angles sharpen' },
    { scene: 'holtburg-midnight', b: 'fx:aniso', expect: 'any' },
    { scene: 'dungeon', b: 'fx:aniso', expect: 'any' },
    // the Low preset is hemi + grade + aniso + sky (the Veil, night only) + foliage (cut-out edges).
    { scene: '*', b: 'low', expect: 'differs', minPctOver: 10, note: 'Low = hemi + grade + aniso + sky + foliage' },
  ],
};
