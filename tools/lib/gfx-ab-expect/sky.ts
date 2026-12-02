/**
 * gfx-ab rows owned by the Veil night sky (effect `sky`, on from Low). The Veil stands in for the retail star
 * dome only while the dome is visible: at noon the dome is hidden (translucency 1) and in a sealed dungeon there is
 * no sky, so both must stay Classic.
 *
 * The judged night row uses its own scene, `holtburg-midnight-sky`: the stock midnight frame is mostly ground, so
 * there a Veil that never drew (only the dome hidden) moved 7.77% of pixels and a working one 7.76% (2026-12-01,
 * RTX 4080, runs veil-sky-1 and veil-sky-2); no floor tells those apart, so that row is report-only. The sky scene
 * looks up at the Veil's reference view (az 140, alt 28, hfov 80: the approved still), where the frame is nearly all
 * sky. A hidden dome with no Veil drawn changes that frame too (the brighter retail base sky shows), so the row
 * against Classic alone cannot catch it; the probe row (fx:sky vs fx:sky-probe: the Veil's sphere drawn flat magenta)
 * proves the Veil's own output reaches the frame. Measured 2026-12-01 (RTX 4080, pct over 2/255):
 *   working: classic vs fx:sky 72.75, fx:sky vs probe 74.80 (both pass the 30 floor)
 *   veil switch off: classic vs fx:sky 0.00 (fails)
 *   dome hidden, Veil not drawn: classic vs fx:sky 74.07 (passes!), fx:sky vs probe 0.00 (fails)
 *   Veil sorted under the base sky box (a Group root carrying the dome's order): 74.08 (passes!), probe 0.00 (fails)
 */
import type { SceneDef } from '../gfx-ab-lib.ts';
import type { GfxExpectTable } from './types.ts';

/** Holtburg at midnight (the stock scene's place and clock), looking up at the reference view of the Veil. */
export const HOLTBURG_MIDNIGHT_SKY: SceneDef = {
  name: 'holtburg-midnight-sky', teleport: '@teleloc 0xA9B40019 [84.3 5.0 94] 0.9969 0 0 -0.0785', timeOfDay: 0.02,
  look: { az: 140, alt: 28, hfov: 80 },
};

/** The judged floor for the sky scene (percent of pixels over the tolerance). */
export const SKY_SCENE_MIN_PCT = 30;
/**
 * The judged floor for the stars probe (fx:sky vs fx:sky-probe-stars): stars cover a small share of the frame, so the floor is small;
 * a points program that never draws gives 0.
 */
export const SKY_STARS_MIN_PCT = 0.2;

export const SKY_TABLE: GfxExpectTable = {
  id: 'sky',
  scenes: [HOLTBURG_MIDNIGHT_SKY],
  rows: [
    {
      scene: 'holtburg-midnight-sky', b: 'fx:sky', expect: 'differs', minPctOver: SKY_SCENE_MIN_PCT,
      note: 'the Veil replaces the retail star dome across the night sky',
    },
    {
      scene: 'holtburg-midnight-sky', a: 'fx:sky', b: 'fx:sky-probe', expect: 'differs', minPctOver: SKY_SCENE_MIN_PCT,
      note: 'the Veil\'s own output reaches the frame: a hidden retail dome with no Veil drawn passes the row above but fails this one',
    },
    {
      scene: 'holtburg-midnight-sky', a: 'fx:sky', b: 'fx:sky-probe-stars', expect: 'differs', minPctOver: SKY_STARS_MIN_PCT,
      note: 'the stars reach the frame (the sphere probe above cannot see a points program that never draws)',
    },
    { scene: 'holtburg-midnight', b: 'fx:sky', expect: 'any', note: 'mostly ground: report only (cannot tell a missing Veil from a working one)' },
    { scene: 'holtburg-noon', b: 'fx:sky', expect: 'identical', note: 'the dome is hidden by day, so the Veil never draws' },
    { scene: 'holtburg-noon', a: 'fx:sky', b: 'fx:sky-probe', expect: 'identical', note: 'nor does its probe: nothing of the Veil reaches a day frame' },
    { scene: 'holtburg-noon', a: 'fx:sky', b: 'fx:sky-probe-stars', expect: 'identical', note: 'nor do its stars' },
    { scene: 'dungeon', b: 'fx:sky', expect: 'identical', note: 'a sealed interior has no sky' },
  ],
};
