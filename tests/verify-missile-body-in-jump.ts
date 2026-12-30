// BUG.missile-body-double-jump (2026-12-30) — the body a missile is swept against is where the character is, also in a jump.
import { describe, expect, it } from 'vitest';
import { missileBodyOf } from '../packages/renderer/src/world/ObjectRangeChecks.js';
import { currentFeetHeight } from '../packages/renderer/src/world/ArrivalFeet.js';

describe('our body for the missile sweeps', () => {
  const body = (airborne: boolean, offsetY: number) => {
    // main.ts playerRangeBody: `y` is playerFeetY = currentFeetHeight(...).
    const y = currentFeetHeight({ airborne, airborneBaseY: 260, offsetY, lastGroundY: 260, pendingArrivalZ: null }, 0);
    return missileBodyOf({ x: 10, y, z: 20, radius: 0.68, height: 1.83 }, 0.48, 0xBC11002A);
  };
  it('stands on the ground at its feet, in AC axes', () => {
    expect(body(false, 0)).toEqual({ x: 10, y: 20, z: 260, radius: 0.68, height: 1.83, physicsRadius: 0.48, cell: 0xBC11002A });
  });
  it('10 m up in a jump it is 10 m up, not 20', () => {
    expect(body(true, 10).z).toBe(270);
  });
});
