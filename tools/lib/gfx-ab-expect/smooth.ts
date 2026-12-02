/**
 * gfx-ab rows owned by Phase 5 (per-pixel lighting; the owner's gate verdict: per-pixel only, dungeon pool lights
 * per pixel (P-b), no crease smoothing). Each floor is about half of what the Track P acceptance run measured
 * (RTX 4080, 2026-12-01, label wcpixel-accept, pixels over the default 2/255 tolerance), so a real change keeps
 * passing and a step that compiles to nothing fails.
 */
import type { SceneDef } from '../gfx-ab-lib.ts';
import type { GfxExpectTable } from './types.ts';

/**
 * The Town Network hub (landblock 0x0007, a sealed interior): DAT torches (intensity 100, falloff 4) on stands near
 * red-brick walls, and ceiling lights (falloff 7) whose centres sit behind the hub walls, which drew the hard pools
 * and dark discs of the owner's stage test (2026-12-01). The framing looks north-west across the fountain.
 */
export const TOWN_NETWORK_HUB: SceneDef = {
  name: 'town-network', teleport: '@teleloc 0x00070157 [78 -82 0.01] 0.9239 0 0 0.3827', timeOfDay: 0.5,
};

/**
 * The hub's west passage, looking west (review F1): the passage walls have the west room's ceiling lights about 5 m
 * behind their planes, and the hub torch at [54.1 -66.4] about 1.95 m behind. A light that deep must give no more
 * than retail (no light through the wall), where the first soft-pool cut held it at the grazing value.
 */
export const TOWN_NETWORK_WALL: SceneDef = {
  name: 'town-network-wall', teleport: '@teleloc 0x00070133 [58 -70 0.01] 0.7071 0 0 0.7071', timeOfDay: 0.5,
};

export const SMOOTH_TABLE: GfxExpectTable = {
  id: 'smooth',
  scenes: [TOWN_NETWORK_HUB, TOWN_NETWORK_WALL],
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
      note: 'the dungeon pool lights per pixel (P-b) (measured 59.76%; 56.95% with the soft pool, fix1-after; the gate spike measured 30.75% over 8/255 between Medium and High)',
    },
    {
      scene: 'dungeon', a: 'medium', b: 'high', expect: 'differs', minPctOver: 20,
      note: 'High adds the per-pixel pool over Medium in a sealed dungeon (shadows never draw there) (measured 44.49%; 53.89% with the soft pool, fix1-after)',
    },
    {
      scene: 'town-network', b: 'fx:smoothing', expect: 'differs', minPctOver: 35,
      note: 'the soft per-pixel pools of the hub torches and of the lights behind its walls (measured 72.61%, fix1-after)',
    },
    {
      scene: 'town-network', a: 'medium', b: 'high', expect: 'differs', minPctOver: 35,
      note: 'High adds the soft per-pixel pool over Medium in the hub (measured 71.64%, fix1-after)',
    },
    {
      scene: 'town-network', b: 'fx:ao', expect: 'differs', minPctOver: 3,
      note: 'AO in the hub (creases, the fountain base, the player\'s feet): measured 7.80% (fix1-after; 21.44% before the range-check fix, the halo behind the player). The table that owns the scene carries the row',
    },
    {
      scene: 'town-network-wall', a: 'medium', b: 'high', expect: 'any',
      note: 'lights in the next room behind the passage walls (review F1): look review only',
    },
    {
      scene: 'holtburg-noon', a: 'medium', b: 'high', expect: 'any',
      note: 'the player standing in the noon sun on High (shadows, the sun per pixel and AO): look review only',
    },
  ],
};
