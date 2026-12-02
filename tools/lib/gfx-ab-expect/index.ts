/**
 * gfx-ab expectation tables, combined. `base` is the rows every scene gets (the seam and the capture itself);
 * `waveb` is the Wave B acceptance: the base rows plus every phase's rows and scenes; `wavec` is
 * Wave B's tables plus Phase 4 (shadows), Phase 5 (smooth), the Veil night sky and the cut-out edges; `sky` is
 * the base rows plus the Veil's; `clouds` is the base rows plus cloud detail's; `skydetail` is the base rows plus sky detail's (moons and day dome); `portal` is the base rows plus every effect against Classic at four outdoor
 * portals and a bonfire (informational); `foliage` is the base rows plus the cut-out edges'; `water` is the base rows plus Enhanced water's. `--expect identical`
 * (every preset equals Classic) is built in tools/lib/gfx-ab-lib.ts, not here.
 */
import type { SceneDef } from '../gfx-ab-lib.ts';
import { BASE_TABLE } from './base.ts';
import { CLOUDS_TABLE } from './clouds.ts';
import { LIGHTS_TABLE } from './lights.ts';
import { LOOK_TABLE } from './look.ts';
import { PORTAL_TABLE } from './portal.ts';
import { POST_TABLE } from './post.ts';
import { SHADOWS_TABLE } from './shadows.ts';
import { SMOOTH_TABLE } from './smooth.ts';
import { FOLIAGE_TABLE } from './foliage.ts';
import { SKY_TABLE } from './sky.ts';
import { SKYDETAIL_TABLE } from './skydetail.ts';
import { WATER_TABLE } from './water.ts';
import type { GfxExpectRow, GfxExpectTable } from './types.ts';

export type { GfxCapture, GfxEffectName, GfxExpectation, GfxExpectRow, GfxExpectTable, GfxSceneSel, GfxVariant } from './types.ts';

export const EXPECT_TABLES = {
  base: [BASE_TABLE],
  waveb: [BASE_TABLE, LOOK_TABLE, POST_TABLE, LIGHTS_TABLE],
  wavec: [BASE_TABLE, LOOK_TABLE, POST_TABLE, LIGHTS_TABLE, SHADOWS_TABLE, SMOOTH_TABLE, SKY_TABLE, FOLIAGE_TABLE],
  sky: [BASE_TABLE, SKY_TABLE],
  clouds: [BASE_TABLE, CLOUDS_TABLE],
  skydetail: [BASE_TABLE, SKYDETAIL_TABLE],
  portal: [BASE_TABLE, PORTAL_TABLE],
  foliage: [BASE_TABLE, FOLIAGE_TABLE],
  water: [BASE_TABLE, WATER_TABLE],
} as const satisfies Record<string, readonly GfxExpectTable[]>;

export type GfxExpectName = keyof typeof EXPECT_TABLES;

export interface ResolvedExpect {
  rows: Array<GfxExpectRow & { table: string }>;
  /** Scenes the tables add, by name. Throws on two tables adding the same name. */
  scenes: SceneDef[];
}

/** One named expectation set, flattened. */
export function resolveExpect(name: GfxExpectName): ResolvedExpect {
  const rows: ResolvedExpect['rows'] = [];
  const scenes: SceneDef[] = [];
  for (const t of EXPECT_TABLES[name]) {
    for (const r of t.rows) rows.push({ ...r, table: t.id });
    for (const s of t.scenes ?? []) {
      if (scenes.some((x) => x.name === s.name)) throw new Error(`gfx-ab-expect: scene '${s.name}' added twice`);
      scenes.push(s);
    }
  }
  return { rows, scenes };
}
