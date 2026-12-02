/**
 * gfx-ab rows owned by Enhanced water (effects `water` Low, `waterdetail` Medium, `watermirror` High; plan
 * docs/superpowers/plans/2026-12-02-enhanced-water.md, section 5, rows of `--expect water`).
 *
 * Scenes (this table adds them): `holtburg-river-noon`, `coast-noon`, `coast-dusk`. The stock `holtburg-noon` (no water in
 * view) and `dungeon` (sealed) come from gfx-ab-lib's SCENES and carry the "no water" rows.
 *
 * Teleloc format, as every scene writes it: `@teleloc 0x<landblock:4 hex><cell:4 hex> [x y z] qw qx qy qz`. The cell is the
 * OUTDOOR cell index inside the landblock, `cx * 8 + cy + 1` with cx = floor(x / 24) and cy = floor(y / 24) (x east, y north,
 * both landblock-local metres, 0..192); check against the stock scene: (84.3, 5.0) is cx 3, cy 0, so 3 * 8 + 0 + 1 = 25 = 0x19 in
 * `0xA9B40019`. z is the terrain height at (x, y) (the stock scene stands at the terrain height 94 exactly). The quaternion is the
 * player's heading (clockwise from north `h` as w = cos(h/2), z = -sin(h/2), x = y = 0, up to sign); the camera itself is set by the
 * scene's `look`, so the heading only has to be sensible.
 *
 * Both places were found by an offline dat scan (the 9x9 height grid and terrain types of the landblocks, TerrainCollision's
 * triangle interpolation for z), NOT by looking at an engine frame: the framing is a mock-camera estimate until a gfx-ab run shows it.
 *  - River: landblock 0xADB4 has a 28 m water body (terrain type 0x10) over its whole west and south-west; a bank at 28-37 m runs
 *    diagonally east of it. Standing on the bank at local (140, 66), cell cx 5, cy 2 -> 43 = 0x2B, z = 31.5, looking west-north-west
 *    (az 292), the view crosses the water to the far north-west bank (about 100 m away). No building is in the landblock (its
 *    LandblockInfo lists none); Holtburg's buildings are four landblocks west.
 *  - Coast: landblock 0xE8D2's west edge is the east shore of the 0 m sea (type 0x14 over 0xE7D2..0xE7D4 and the north of 0xE8D2).
 *    Standing on the low shore at local (6, 66), cell cx 0, cy 2 -> 3 = 0x03, z = 1.0, looking north-north-west (az 345, 100 degrees
 *    wide) the frame holds open sea, the 170 m cliff of 0xE7D4 about 400 m out (bearing about 335) and, at its right edge, the 94 m
 *    hills of 0xE8D2 about 50 m out.
 * Dusk is a clock of 0.72 (noon is 0.5; the sun is low).
 */
import type { SceneDef } from '../gfx-ab-lib.ts';
import type { GfxExpectRow, GfxExpectTable } from './types.ts';

/** The Holtburg-area river at noon: the bank looking across the 28 m water to the far bank. */
export const HOLTBURG_RIVER_NOON: SceneDef = {
  name: 'holtburg-river-noon', teleport: '@teleloc 0xADB4002B [140 66 31.5] 0.8290 0 0 0.5592', timeOfDay: 0.5,
  look: { az: 292, alt: -4, hfov: 80 },
};
/** The 0 m sea coast at noon, looking across the water toward the cliff. */
export const COAST_NOON: SceneDef = {
  name: 'coast-noon', teleport: '@teleloc 0xE8D20003 [6 66 1] 0.9914 0 0 0.1305', timeOfDay: 0.5,
  look: { az: 345, alt: 0, hfov: 100 },
};
/** The same coast at dusk (the low sun: the glint and sky tint). */
export const COAST_DUSK: SceneDef = {
  name: 'coast-dusk', teleport: '@teleloc 0xE8D20003 [6 66 1] 0.9914 0 0 0.1305', timeOfDay: 0.72,
  look: { az: 345, alt: 0, hfov: 100 },
};

/** The judged floors (percent of pixels over the tolerance), from the plan's table. */
export const WATER_VS_CLASSIC_MIN_PCT = 1;
export const WATER_PROBE_RIVER_MIN_PCT = 3;
export const WATER_PROBE_COAST_MIN_PCT = 10;

const RIVER = 'holtburg-river-noon';
const COAST = 'coast-noon';
const DUSK = 'coast-dusk';
const HOLT = 'holtburg-noon';
const DUNGEON = 'dungeon';

export const WATER_ROWS: readonly GfxExpectRow[] = [
  // classic vs fx:water
  { scene: RIVER, b: 'fx:water', expect: 'differs', minPctOver: WATER_VS_CLASSIC_MIN_PCT, note: 'Low water (flow, sky tint) changes the river' },
  { scene: COAST, b: 'fx:water', expect: 'differs', minPctOver: WATER_VS_CLASSIC_MIN_PCT, note: 'Low water changes the sea' },
  { scene: DUSK, b: 'fx:water', expect: 'any', note: 'Low water at dusk: report only' },
  { scene: HOLT, b: 'fx:water', expect: 'any', note: 'the stock noon frame: no water, report only' },
  { scene: DUNGEON, b: 'fx:water', expect: 'identical', note: 'a sealed interior has no water' },
  // fx:water vs fx:water-probe
  { scene: RIVER, a: 'fx:water', b: 'fx:water-probe', expect: 'differs', minPctOver: WATER_PROBE_RIVER_MIN_PCT, note: 'the patched water program reaches the frame (a patch that never applied leaves these identical)' },
  { scene: COAST, a: 'fx:water', b: 'fx:water-probe', expect: 'differs', minPctOver: WATER_PROBE_COAST_MIN_PCT, note: 'the patched water program reaches the sea frame' },
  { scene: DUSK, a: 'fx:water', b: 'fx:water-probe', expect: 'any', note: 'the probe at dusk: report only' },
  { scene: HOLT, a: 'fx:water', b: 'fx:water-probe', expect: 'any', note: 'the probe in the stock noon frame: report only' },
  { scene: DUNGEON, a: 'fx:water', b: 'fx:water-probe', expect: 'identical', note: 'nor does the probe reach a dungeon frame' },
  // fx:water vs fx:waterdetail
  { scene: RIVER, a: 'fx:water', b: 'fx:waterdetail', expect: 'differs', note: 'Medium detail (ripples, glint, foam, depth tint) changes the river' },
  { scene: COAST, a: 'fx:water', b: 'fx:waterdetail', expect: 'differs', note: 'Medium detail changes the sea' },
  { scene: DUSK, a: 'fx:water', b: 'fx:waterdetail', expect: 'any', note: 'Medium detail at dusk: report only' },
  { scene: HOLT, a: 'fx:water', b: 'fx:waterdetail', expect: 'any', note: 'the stock noon frame: report only' },
  { scene: DUNGEON, a: 'fx:water', b: 'fx:waterdetail', expect: 'identical', note: 'a sealed interior has no water' },
  // fx:waterdetail vs fx:watermirror
  { scene: RIVER, a: 'fx:waterdetail', b: 'fx:watermirror', expect: 'differs', note: 'the High mirror shows the banks in the river' },
  { scene: COAST, a: 'fx:waterdetail', b: 'fx:watermirror', expect: 'differs', note: 'the High mirror shows the cliff and shore in the sea' },
  { scene: DUSK, a: 'fx:waterdetail', b: 'fx:watermirror', expect: 'any', note: 'the High mirror at dusk: report only' },
  { scene: HOLT, a: 'fx:waterdetail', b: 'fx:watermirror', expect: 'identical', note: 'no water in view: the mirror is skipped, so High equals Medium here' },
  { scene: DUNGEON, a: 'fx:waterdetail', b: 'fx:watermirror', expect: 'identical', note: 'a sealed interior renders no mirror' },
  // medium vs fx:high-shed
  { scene: RIVER, a: 'medium', b: 'fx:high-shed', expect: 'identical', note: 'a shed High (High programs compiled, Medium active) draws no mirror, so it equals Medium; if it differs, check info().water.mirror.rendered === false before failing the plan' },
  { scene: COAST, a: 'medium', b: 'fx:high-shed', expect: 'identical', note: 'a shed High equals Medium at the coast' },
  { scene: DUSK, a: 'medium', b: 'fx:high-shed', expect: 'any', note: 'a shed High at dusk: report only' },
  { scene: HOLT, a: 'medium', b: 'fx:high-shed', expect: 'any', note: 'a shed High in the stock noon frame: report only' },
  { scene: DUNGEON, a: 'medium', b: 'fx:high-shed', expect: 'identical', note: 'a sealed interior: a shed High equals Medium' },
];

export const WATER_TABLE: GfxExpectTable = {
  id: 'water',
  rows: WATER_ROWS,
  scenes: [HOLTBURG_RIVER_NOON, COAST_NOON, COAST_DUSK],
};
