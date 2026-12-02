/**
 * gfx-ab base rows (Wave B seam): every scene, whatever the phases add. They prove the capture is stable,
 * the seam is inert with every effect off, and going back to Classic restores it exactly.
 */
import type { GfxExpectTable } from './types.ts';

export const BASE_TABLE: GfxExpectTable = {
  id: 'base',
  rows: [
    { scene: '*', a: 'classic', b: 'classic', expect: 'identical', note: 'the capture itself is stable' },
    { scene: '*', a: 'classic', b: 'fx:none', expect: 'identical', note: 'the seam is inert with every effect off' },
    { scene: '*', a: 'classic', b: 'fx:raw', expect: 'identical', note: 'the raw-light branch with no step contributing is Classic' },
    { scene: '*', a: 'classic', b: 'fx:direct', expect: 'identical', note: 'the direct-light share compiled and on, no step contributing, is Classic' },
    { scene: '*', a: 'classic', b: 'classic@end', expect: 'identical', note: 'teardown restored Classic (programs, aniso boost)' },
  ],
};
