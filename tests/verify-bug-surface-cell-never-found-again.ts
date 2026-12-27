/**
 * BUG.surface-cell-never-found-again (prod 2026-12-26, trace 800b77ec9fc0ff5b): a walk-in at Count Phainor's Tomb portal
 * did nothing; the client sent land cell 0x482E001A from inside room 0x482E0131, whose shell is 5 m away.
 */
import { describe, expect, it } from 'vitest';
import { surfaceCellRecovery, surfaceCellScanDue, UNDER_TERRAIN_M } from '../packages/renderer/src/world/SurfaceCellScan.js';

const HILL = () => 7.9, ROOM = 0x482e0131;

describe('surfaceCellScanDue', () => {
  it('looks for the room of a body under the terrain, outside every shell', () => {
    expect(surfaceCellScanDue(0, false, 3.66, HILL)).toBe(true);
  });
  it('never tests a body on the hillside a room comes up through', () => {
    expect(surfaceCellScanDue(0, false, 7.9, HILL)).toBe(false);
    expect(surfaceCellScanDue(0, false, 7.9 - UNDER_TERRAIN_M, HILL)).toBe(false);
    expect(surfaceCellScanDue(0, false, 12, HILL)).toBe(false);
  });
  it('keeps the old rules, without reading the terrain', () => {
    const never = () => { throw new Error('terrain read'); };
    expect(surfaceCellScanDue(ROOM, false, 20, never)).toBe(true);
    expect(surfaceCellScanDue(0, true, 20, never)).toBe(true);
  });
  it('does not look before the terrain is loaded', () => {
    expect(surfaceCellScanDue(0, false, 3.66, () => null)).toBe(false);
  });
});

describe('surfaceCellRecovery', () => {
  it('names the room lost and how', () => {
    expect(surfaceCellRecovery(ROOM, false, { cell: ROOM, registered: false, at: 0 }, 5000))
      .toBe('surface room 482e0131 found again under the terrain (lost 482e0131, not registered, <10 s)');
    expect(surfaceCellRecovery(ROOM, false, { cell: ROOM, registered: true, at: 0 }, 500)).toContain('left its volume, <1 s');
    expect(surfaceCellRecovery(ROOM, false, null, 500)).toContain('none lost');
  });
  it('says nothing for an ordinary entry through a building', () => {
    expect(surfaceCellRecovery(ROOM, true, null, 0)).toBeNull();
    expect(surfaceCellRecovery(0, false, null, 0)).toBeNull();
  });
});
