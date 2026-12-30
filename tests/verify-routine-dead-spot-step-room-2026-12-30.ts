/**
 * BUG.dead-spot-step-room-too-long (production 2026-12-30, JawnTide, dungeon cell 0x011C01C0): seven war bolts in a row
 * ended where they were made, one monster 1.65 m west and one behind to the south-east, and twice the routine said "no
 * room to step aside", though 3 m by hand into the next room cured it. The step was asked of the pet summon's sweep, which
 * begins past your own body: 1.5 m wanted about 2.8 m clear, 3 m about 4.3 m.
 *
 * The shipped ServerObjectManager answers for a small drawn room; the shipped AgentApi picks the step from it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import type { CreateObjectData } from '@ac/network';
import { AgentApi, type AgentHost } from '../packages/renderer/src/agent/AgentApi.ts';
import { ServerObjectManager, type ServerObject } from '../packages/renderer/src/world/ServerObjectManager.js';
import { FakeHost } from './_harness/agentFake.ts';

type V3 = { x: number; y: number; z: number };
/** The room about you (metres east, north of where you stand): where a wall is, the floor's height (null: none), a ceiling. */
interface Room { wall?: (x: number, y: number) => boolean; floor?: (x: number, y: number) => number | null; ceiling?: (x: number, y: number) => number; door?: { y: number } }
const ME = { x: 0x01 * 192 + 100, y: 0x1c * 192 + 100, z: 6 };

function manager(room: Room): ServerObjectManager {
  const som = new ServerObjectManager({} as never, {} as never, { add: () => {}, remove: () => {} } as never);
  (som as unknown as { buildMesh: () => THREE.Group }).buildMesh = () => new THREE.Group();
  som.missileLocalPlayer = () => ({ ...ME, radius: 0.5, height: 1.8, physicsRadius: 0.48 });
  const floor = room.floor ?? (() => 0);
  som.missileEnvironmentSweep = (from: V3, to: V3, r: number) => {
    for (let i = 0; i <= 200; i++) {
      const t = i / 200, x = from.x + (to.x - from.x) * t - ME.x, y = from.y + (to.y - from.y) * t - ME.y, z = from.z + (to.z - from.z) * t - ME.z;
      if (room.wall) for (let a = 0; a < 16; a++) if (room.wall(x + r * Math.cos((a * Math.PI) / 8), y + r * Math.sin((a * Math.PI) / 8))) return { t, normal: { x: 0, y: -1, z: 0 } };
      if (z + r > (room.ceiling?.(x, y) ?? Infinity)) return { t, normal: { x: 0, y: 0, z: -1 } };
      const f = floor(x, y);
      if (f !== null && z - r <= f && z > f - 1) return { t, normal: { x: 0, y: 0, z: 1 } };
    }
    return null;
  };
  som.missileObjectSweep = (o: ServerObject, from: V3, to: V3, r: number) => {
    const y = o.worldZ;
    return from.y < y && to.y + r >= y ? { t: Math.max(0, (y - r - from.y) / Math.max(1e-6, to.y - from.y)), normal: { x: 0, y: -1, z: 0 } } : null;
  };
  if (room.door) {
    som.createObject({
      guid: 0x7a000001, name: 'Door', weenieClassId: 412, itemType: 0x80, position: { landblock: 0x011C01C0, x: 100, y: 100 + room.door.y, z: 6, rw: 1, rx: 0, ry: 0, rz: 0 },
      setupId: 0x020001a3, physicsState: 0, objectDescFlags: 0, subPalettes: [], textureChanges: [], animPartChanges: [], containerId: 0, wielderId: 0, objScale: 1, timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 5],
    } as unknown as CreateObjectData);
  }
  return som;
}
const north = (room: Room, metres: number, use?: 'step'): boolean | null => manager(room).roomAhead(0, metres, use);

describe('room for a step of your own', () => {
  it('needs your body\'s path, not a pet\'s place past it', () => {
    const wall = (at: number): Room => ({ wall: (_x, y) => y > at });
    expect(north(wall(2.2), 1.5, 'step')).toBe(true);
    expect(north(wall(2.2), 1.5), 'a pet 1.5 m past you still wants 2.8 m').toBe(false);
    expect(north(wall(3.6), 3, 'step')).toBe(true);
    expect(north(wall(3.6), 3)).toBe(false);
    // The inverse: no step into the wall.
    expect(north(wall(1.8), 1.5, 'step')).toBe(false);
    expect(north(wall(2.2), 3, 'step')).toBe(false);
  });
  it('along a narrow corridor, even beside its wall; not across it', () => {
    const som = manager({ wall: (x) => x > 0.45 || x < -0.8 });
    for (const h of [0, 180]) expect(som.roomAhead(h, 6, 'step')).toBe(true);
    for (const h of [90, 270, 45, 225]) expect(som.roomAhead(h, 1.5, 'step')).toBe(false);
  });
  it('a closed door, and a lintel too low to walk under, take it', () => {
    expect(north({ door: { y: 1.5 } }, 1.5, 'step')).toBe(false);
    expect(north({ door: { y: 2.5 } }, 1.5, 'step')).toBe(true);
    expect(north({ ceiling: (_x, y) => (y > 1 ? 1.5 : 4) }, 1.5, 'step')).toBe(false);
  });
  it('a ledge, a hole on the way and an edge just past the end take it; a pet still has room there', () => {
    const drop = (at: number, to = Infinity): Room => ({ floor: (_x, y) => (y > at && y < to ? -5 : 0) });
    expect(north(drop(1.2), 1.5, 'step')).toBe(false);
    expect(north(drop(1.2), 1.5)).toBe(true);
    expect(north(drop(1.6), 1.5, 'step')).toBe(false);
    expect(north(drop(2.5), 1.5, 'step')).toBe(true);
    expect(north(drop(0.8, 1.8), 3, 'step')).toBe(false);
    expect(north({ floor: () => null }, 1.5, 'step')).toBe(false);
  });
  it('a ramp and stairs are walked', () => {
    for (const s of [0.4, -0.4]) expect(north({ floor: (_x, y) => s * y }, 3, 'step')).toBe(true);
    expect(north({ floor: (_x, y) => Math.max(0, Math.floor(y / 0.4) * 0.2) }, 3, 'step')).toBe(true);
  });
  it('unknown without a body', () => {
    const som = manager({});
    som.missileLocalPlayer = () => null;
    expect(som.roomAhead(0, 3, 'step')).toBeNull();
  });
});

describe('the step aside in that room', () => {
  const WEST = 0x80000001, BEHIND = 0x80000002;
  let host: FakeHost, api: AgentApi;
  beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); host = new FakeHost(); api = new AgentApi(host); });
  afterEach(() => { vi.restoreAllMocks(); });
  const monster = (guid: number, dx: number, dy: number, dz = 0): void => {
    host.add({ guid, name: 'Mosswart', itemType: 0x10, objectDescFlags: 0x10, level: 60, x: host.me.x + dx, y: host.me.y + dy, z: host.me.z + dz });
  };
  const inRoom = (room: Room): void => { const som = manager(room); (host as AgentHost).roomAhead = (h, m, use) => som.roomAhead(h, m, use); };

  it('a pocket with 2.2 m to its walls: the short step, away from the target', () => {
    monster(WEST, -1.65, 0); monster(BEHIND, 1.1, -1.1);
    inRoom({ wall: (x, y) => Math.abs(x) > 2.2 || Math.abs(y) > 2.2 });
    expect(api.boltStepAside(WEST)).toEqual({ walk: '1.5m northeast', where: '1.5 m northeast of you' });
  });
  it('only the way past the target is open: taken, when its body leaves room', () => {
    monster(WEST, -1.65, 0); monster(BEHIND, 1.1, -1.1);
    // A corridor running north-west to south-east, walled a little way on behind the second monster.
    inRoom({ wall: (x, y) => Math.abs(x + y) > 1 || x - y > 2.6 });
    expect(api.boltStepAside(WEST)?.walk).toBe('3m northwest');
    // The inverse: not through the target.
    host.objs.get(WEST)!.x = host.me.x - 1; host.objs.get(WEST)!.y = host.me.y + 1;
    expect(api.boltStepAside(WEST)).toBeNull();
  });
  it('a way away from the target goes before one past it, even when it is shorter', () => {
    monster(WEST, -1.65, 0);
    inRoom({ wall: (x, y) => (x > 2.2 || (Math.abs(y) > 1 && x > -0.7)) && !(x <= 2.2 && Math.abs(y) <= 1) });
    expect(api.boltStepAside(WEST)?.walk).toBe('1.5m east');
  });
  it('a ledge all round but one way: that way', () => {
    monster(WEST, -1.65, 0);
    inRoom({ floor: (x, y) => (y >= -0.6 && Math.abs(x) <= 0.6 ? 0 : -5) });
    expect(api.boltStepAside(WEST)?.walk).toBe('3m north');
  });
  it('not onto or through another monster; one on the floor below is none', () => {
    monster(WEST, -1.65, 0); monster(BEHIND, 1.5, 0);
    inRoom({ wall: (_x, y) => Math.abs(y) > 0.8 });
    expect(api.boltStepAside(WEST)).toBeNull();
    host.objs.get(BEHIND)!.z -= 6;
    expect(api.boltStepAside(WEST)?.walk).toBe('3m east');
  });
});
