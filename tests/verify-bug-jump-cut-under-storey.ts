/**
 * BUG.jump-cut-under-storey (webac#44, 2026-12-28: "Even jumping around in a plain room, give less height and seems like
 * you get quickly 'warped' back down to the ground", Hall of Metos and Jahannan Vault) — in a room with another storey
 * over it a jump stopped rising far under the ceiling.
 *
 * Cause: beside the real ceiling sweep (DungeonCollision.riseLimit) the airborne step ran headroomClamp, which looked
 * for a walkable from the HEAD's height and stopped the rise when it found one over the body. That floor search reaches
 * above the height it starts from (the stair preference), so the next storey's floor was "over the head" while the head
 * was still a metre or more under the ceiling: a 3.5 m jump ended at 2.98 m in Hall of Metos 0x02F50108 and at 2.19 m in
 * Jahannan Vault. Retail has no such check: the spheres rise until one meets a face (BSPTREE::find_collisions
 * @ 0053a440, handle_all_collisions @ 00514780), which riseLimit does. The clamp is gone.
 *
 * Expected heights are ACE's own physics for the same launches (tools/ace-physics-harness, `jumps` mode).
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DAT_PATHS, DAT_SETS_DIR, openDat } from './_harness/dat.ts';
import { ac1999Dats, dungeonNav } from './_harness/dungeonNav.ts';
import { liveFramesOver } from './_harness/liveFrames.ts';

type Dats = NonNullable<Parameters<typeof dungeonNav>[1]>['dats'];
type Case = readonly [cell: number, x: number, y: number, z: number, jump: number, peak: number];

/** Each standing jump's peak over its floor, flown by the shipped frame pieces. */
async function peaks(cases: readonly Case[], dats?: Dats): Promise<{ cell: string; peak: number; drop: number }[]> {
  const out: { cell: string; peak: number; drop: number }[] = [];
  for (const [cell, x, y, z, jump] of cases) {
    const lb = (cell & 0xffff0000) >>> 0;
    const nav = await dungeonNav(lb, dats ? { dats } : {});
    const r = liveFramesOver(nav, lb, { x, y, z }, { jump: { vx: 0, vy: 0, up: Math.sqrt(19.6 * jump) }, seconds: 4, dt: 1 / 125 });
    out.push({ cell: cell.toString(16), peak: r.peak - z, drop: Math.abs(r.z - z) });
  }
  return out;
}

async function expectPeaks(cases: readonly Case[], dats?: Dats): Promise<void> {
  const got = await peaks(cases, dats);
  got.forEach((g, i) => {
    expect(Math.abs(g.peak - cases[i]![5]), `0x${g.cell} rose ${g.peak.toFixed(2)} m, ACE ${cases[i]![5]}`).toBeLessThan(0.15);
    expect(g.drop, `0x${g.cell} lands on its floor`).toBeLessThan(0.1);
  });
}

const EOR: readonly Case[] = [
  [0x02f50108, 40, -90, -54, 3.5, 3.5], // Hall of Metos; pre-fix 2.98
  [0x02f5010a, 50, -80, -54, 3.5, 3.5], // pre-fix 2.98
  [0x011b0137, 40, -40, -66, 3.5, 3.5], // Jahannan Vault
  [0x011b0138, 40, -50, -66, 3.5, 3.5], // pre-fix 2.98
  [0x011b0138, 40, -50, -66, 6, 3.99], // the real ceiling (6 m) still stops it
  [0x011b0101, 60, -50, -84, 3.5, 1.02], // a 3 m room: cut at its ceiling, as retail
];

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('BUG.jump-cut-under-storey — end of retail (needs DAT files)', () => {
  it('a jump rises to its height or the ceiling, never short of both', async () => { await expectPeaks(EOR); }, 120_000);
});

const CLASSIC = { portal: resolve(DAT_SETS_DIR, 'classic-dereth-1.0/client_portal.dat'), cell: resolve(DAT_SETS_DIR, 'classic-dereth-1.0/client_cell_1.dat') };
describe.skipIf(!existsSync(CLASSIC.portal) || !existsSync(CLASSIC.cell))('BUG.jump-cut-under-storey — Dark Majesty (needs the classic DATs)', () => {
  it('the same rooms, the same heights', async () => {
    await expectPeaks(EOR, { portal: openDat(CLASSIC.portal), cell: openDat(CLASSIC.cell) });
  }, 120_000);
});

describe.skipIf(!ac1999Dats())('BUG.jump-cut-under-storey — AC1999 (needs dat-sets/ac1999-retail)', () => {
  it('Mountain Keep\'s stacked halls: the full jump (pre-fix 2.22 m; 539 of 1811 cells in six dungeons were cut)', async () => {
    await expectPeaks([[0x01d20114, 80, -80, -12, 3.5, 3.5]], ac1999Dats()!);
  }, 120_000);
});
