/**
 * gfx-ab rows owned by Phase 4 (sun shadows; gfx-wave-c-plan.md section 6, "Expected rows").
 *
 * The Holtburg framing has no foliage within the near cascade (fx:shadows-opaque equalled fx:shadows there on
 * the GPU, 2026-12-01), so the phase adds `holtburg-noon-trees`: the same block's southern tree line, about 12 m
 * ahead of the character (landblock 0xA9B3, cell 0x1D), at noon.
 */
import type { SceneDef } from '../gfx-ab-lib.ts';
import type { GfxExpectTable } from './types.ts';

export const HOLTBURG_NOON_TREES: SceneDef = {
  name: 'holtburg-noon-trees', teleport: '@teleloc 0xA9B3001D [82.0 117.0 102] 0.9969 0 0 -0.0785', timeOfDay: 0.5,
};

export const SHADOWS_TABLE: GfxExpectTable = {
  id: 'shadows',
  scenes: [HOLTBURG_NOON_TREES],
  rows: [
    {
      scene: 'holtburg-noon', b: 'fx:shadows', expect: 'differs', minPctOver: 2,
      note: 'buildings, the portal and the player cast sun shadows at noon (5.4% measured, wc-shadows-2)',
    },
    {
      scene: 'holtburg-midnight', b: 'fx:shadows', expect: 'identical',
      note: 'the sun is down: strength 0, no map is rendered and the scaffold keeps the retail line',
    },
    {
      scene: 'dungeon', b: 'fx:shadows', expect: 'identical',
      note: 'sealed interior: no map, and the receiver never compiles into cell kinds',
    },
    {
      scene: 'holtburg-noon-trees', b: 'fx:shadows', expect: 'differs', minPctOver: 2,
      note: 'the tree line casts onto the ground at noon',
    },
    {
      scene: 'holtburg-noon-trees', a: 'fx:shadows-opaque', b: 'fx:shadows', expect: 'differs', minPctOver: 0.05,
      note: 'leaf-shaped foliage shadows (clip-map casters) against solid quads',
    },
  ],
};
