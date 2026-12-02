/**
 * gfx-ab rows for outdoor portals and flames (the portal-glow fix, 2026-12-01). A portal swirl is many stacked,
 * rotating, partly transparent luminous particle layers, and a bonfire is the same kind of draw, so these are where
 * blended layers pile up furthest above 1 in the HalfFloat scene target. Every row is informational ('any'): the
 * tool reports whole-frame numbers; the portal- and flame-region numbers come from the PNGs (`--png`).
 *
 * Each `+luminousClassicCeiling=0+bloomInputCap=0` capture is the same preset with both halves of the fix switched
 * off (debug switches), so one run compares Classic, the fixed look and the look before the fix in the same frame.
 *
 *   npx tsx tools/gfx-ab.ts --expect portal --scenes portal-orange-noon,bonfire-night --png --skip-cost
 */
import type { GfxCapture, GfxExpectTable } from './types.ts';

// Each portal scene stands the character 9 m in front of an outdoor portal, facing it: the portal's
// landblock_instance row in the world DB (origin plus 9 m along its heading). Swirl colour by setup, as rendered:
// 0x020001B3 purple, 0x020005D3 green, 0x020005D4 orange, 0x020005D6 yellow.
const PORTAL_PURPLE = '@teleloc 0xA9B40002 [14.4 46.6 78.4] 1 0 0 0'; // ace43065 portal to town network, Holtburg
const PORTAL_GREEN = '@teleloc 0x1B90002C [122.3 78.4 30.5] -1.0000 0 0 0.0084'; // portalblackdrudgespawnalu
const PORTAL_ORANGE = '@teleloc 0x1BBC001F [80.1 149.5 96.4] -0.7236 0 0 -0.6902'; // ace51250 westforkdamhive
const PORTAL_YELLOW = '@teleloc 0x1FC2002D [134.7 101.9 82.5] -0.9998 0 0 -0.0218'; // portalbutchernamequest-xp
// 7 m south of a bonfire weenie at 0x0B70 [87.2 108.1 90.0], facing north.
const BONFIRE = '@teleloc 0x0B70001D [87.2 101.1 90.5] 1 0 0 0';

const CAPTURES: readonly GfxCapture[] = [
  'fx:bloom', 'fx:grade', 'fx:lights', 'fx:smoothing', 'low', 'medium', 'high',
  'high+luminousClassicCeiling=0+bloomInputCap=0', 'high+luminousClassicCeiling=0', 'high+bloomInputCap=0',
  'medium+luminousClassicCeiling=0+bloomInputCap=0', 'fx:bloom+bloomInputCap=0', 'fx:grade+luminousClassicCeiling=0',
];

export const PORTAL_TABLE: GfxExpectTable = {
  id: 'portal',
  rows: CAPTURES.map((b) => ({ scene: '*', b, expect: 'any' as const })),
  scenes: [
    { name: 'portal-orange-noon', teleport: PORTAL_ORANGE, timeOfDay: 0.5 },
    { name: 'portal-purple-noon', teleport: PORTAL_PURPLE, timeOfDay: 0.5 },
    { name: 'portal-green-noon', teleport: PORTAL_GREEN, timeOfDay: 0.5 },
    { name: 'portal-yellow-noon', teleport: PORTAL_YELLOW, timeOfDay: 0.5 },
    { name: 'bonfire-noon', teleport: BONFIRE, timeOfDay: 0.5 },
    { name: 'bonfire-night', teleport: BONFIRE, timeOfDay: 0.02 },
  ],
};
