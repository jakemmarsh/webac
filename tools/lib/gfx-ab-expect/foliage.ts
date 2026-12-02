/**
 * gfx-ab rows owned by the antialiased cut-out edges (effect `foliage`, on from Low; packages/renderer/src/dreamweave/
 * gfx/foliage/a2c.ts). Alpha-to-coverage changes only the edge pixels of alpha-tested surfaces (leaves, fences), so
 * the whole-frame share it moves is small; the floor is provisional, to be set from the first GPU run (it only has to
 * catch an effect that is wired but never reaches the frame).
 *
 * The `+foliageAA=0` captures are the same variant with the effect's debug switch off: they must be exactly Classic,
 * which proves that the difference in the row above them is the effect and nothing else the variant turns on.
 * `+foliageAABlend=1` keeps the retail ONE / INVSRCALPHA blend under alpha-to-coverage (report only, with `--png`:
 * it shows the edge fringe the shipped ZERO destination factor avoids).
 *
 * `+foliageAACentered=0` draws with three's own coverage ramp, which starts at the cut-out ref, instead of the
 * centred one (ramp.ts). Judged `differs` on the tree view, because the centred ramp moves every antialiased edge
 * outward by about half a pixel. That proves the define reaches the frame. `+foliageAAMips=0` keeps the GPU's
 * box-filtered mips instead of the coverage-preserving chain (mipCoverage.ts). It is report only, because the
 * near trees draw mostly from mip 0 and the share of pixels it moves depends on how many distant trees are in view.
 * A coverage chain that leaked into Classic would fail base's `classic@end` row, which runs after these variants.
 *
 * The judged rows use `holtburg-noon-southeast`: the stock Holtburg noon drop point and clock, looking southeast
 * (owner ruling 2026-12-02: the trees are there). It is its own scene, as `holtburg-midnight-sky` is for the Veil, because
 * a SceneDef's `look` applies to every capture of that scene: putting it on the shared `holtburg-noon` would move the
 * other tables' captures. The view is level (alt 0) with an 80 degree horizontal field of view.
 *
 *   npx tsx tools/gfx-ab.ts --expect foliage --scenes holtburg-noon-southeast,holtburg-noon,dungeon --png --skip-cost
 */
import type { SceneDef } from '../gfx-ab-lib.ts';
import type { GfxExpectTable } from './types.ts';

/** Holtburg at noon from the stock drop point, looking southeast at the trees (azimuth 135, clockwise from north). */
export const HOLTBURG_NOON_SOUTHEAST: SceneDef = {
  // The stock scenes' HOLTBURG teleport (gfx-ab-lib.ts), restated as sky.ts does: a value import from gfx-ab-lib would be circular.
  name: 'holtburg-noon-southeast', teleport: '@teleloc 0xA9B40019 [84.3 5.0 94] 0.9969 0 0 -0.0785', timeOfDay: 0.5, look: { az: 135, alt: 0, hfov: 80 },
};

/** Provisional floor (percent of pixels over the tolerance) for a frame with trees in view. */
export const FOLIAGE_MIN_PCT = 0.02;

export const FOLIAGE_TABLE: GfxExpectTable = {
  id: 'foliage',
  scenes: [HOLTBURG_NOON_SOUTHEAST],
  rows: [
    { scene: 'holtburg-noon-southeast', b: 'fx:foliage', expect: 'differs', minPctOver: FOLIAGE_MIN_PCT, note: 'leaf and fence edges antialiased' },
    { scene: '*', b: 'fx:foliage+foliageAA=0', expect: 'identical', note: 'the switch off is the plain alpha test: Classic exactly' },
    { scene: 'holtburg-noon-southeast', a: 'high+foliageAA=0', b: 'high', expect: 'differs', minPctOver: FOLIAGE_MIN_PCT, note: 'the effect on top of every other High effect' },
    { scene: '*', a: 'fx:foliage', b: 'fx:foliage+foliageAABlend=1', expect: 'any', note: 'report only: the retail blend under alpha-to-coverage (edge fringe)' },
    { scene: 'holtburg-noon-southeast', a: 'fx:foliage+foliageAACentered=0', b: 'fx:foliage', expect: 'differs', minPctOver: FOLIAGE_MIN_PCT, note: 'the coverage ramp centred on the ref (edges no longer erode)' },
    { scene: 'holtburg-noon-southeast', a: 'fx:foliage+foliageAAMips=0', b: 'fx:foliage', expect: 'any', note: 'report only: coverage-preserving mips against the box-filtered ones' },
    { scene: 'holtburg-noon-southeast', a: 'fx:foliage+foliageAACentered=0+foliageAAMips=0', b: 'fx:foliage', expect: 'any', note: 'report only: both refinements against #96 as merged' },
    { scene: 'holtburg-noon', b: 'fx:foliage', expect: 'any', note: 'the stock framing (few trees in view): report only' },
    { scene: 'holtburg-midnight', b: 'fx:foliage', expect: 'any' },
    { scene: 'dungeon', b: 'fx:foliage', expect: 'any', note: 'few cut-out surfaces indoors' },
  ],
};
