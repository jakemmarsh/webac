/**
 * BUG.agent-missile-closed-door — Rithwic Crypt (dungeon 0x01CD), AC1999, 2026-12-18. An archer's ac_attack stood
 * 1.4 m from a closed Door with a Gnawer Shreth 1.8 m away on its far side and shot 17 arrows, each answered "Your
 * missile attack hit the environment.", while the Shreth bit through the door and stamina ran 41 → 0 unannounced.
 * Driven through the real ServerObjectManager and the real AgentApi on the fake host (tests/_harness/agentFake.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { ItemType } from '@ac/shared';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { ServerObjectManager, type ServerObject } from '../packages/renderer/src/world/ServerObjectManager.js';
import { FakeHost, run } from './_harness/agentFake.ts';

type P = { x: number; y: number; z: number };

describe('ServerObjectManager.missileArcOfFire: a closed door our copy of the target overlaps', () => {
  const DOOR = 0x701cd036, T = 0x80000091;
  /** You at (100, 100) facing north; the door is a plane across the line at y = `doorY`. */
  const make = (doorY: number | null, doorState = 0): ServerObjectManager => {
    const som = new ServerObjectManager({ loadSetupModel: () => null } as never, {} as never, new THREE.Scene());
    som.missileLocalPlayer = () => ({ x: 100, y: 100, z: 10, radius: 0.48, height: 1.8 });
    som.missileEnvironmentSweep = () => null;
    const objects = (som as unknown as { objects: Map<number, ServerObject> }).objects;
    if (doorY !== null) {
      objects.set(DOOR, { guid: DOOR, name: 'Door', itemType: 0x80, physicsState: doorState, mesh: new THREE.Group(), worldX: 100, worldZ: doorY, worldY: 10, collisionRadius: 0, collisionHeight: 0 } as unknown as ServerObject);
      som.missileObjectSweep = (o, from: P, to: P, r: number) => {
        if (o.guid !== DOOR || from.y + r >= doorY || to.y + r < doorY) return null;
        return { t: (doorY - r - from.y) / (to.y - from.y), normal: { x: 0, y: -1, z: 0 } };
      };
    }
    return som;
  };
  const put = (som: ServerObjectManager, y: number, radius: number, height: number): void => {
    (som as unknown as { objects: Map<number, ServerObject> }).objects.set(T, {
      guid: T, name: 'Gnawer Shreth', itemType: ItemType.Creature, physicsState: 0, mesh: new THREE.Group(),
      worldX: 100, worldZ: y, worldY: 10, collisionRadius: radius, collisionHeight: height,
    } as unknown as ServerObject);
  };

  it('a door 1.4 m ahead, the target\'s centre 1.8 m off and its body through the door: blocked, naming the door', () => {
    // The arrow spawns 1.16 m ahead (2 × (0.48 + 0.1)); the target's surface is nearer than the door.
    for (const radius of [0.6, 0.35]) {
      const som = make(101.4);
      put(som, 101.8, radius, 0.8);
      const arc = som.missileArcOfFire(T, { speed: 24, aim: 'low' })!;
      expect(arc.blockedAt, `radius ${radius}`).not.toBeNull();
      expect(arc.blockedAt!).toBeGreaterThan(1.1);
      expect(arc.blockedAt!).toBeLessThan(1.5);
      expect(arc).toMatchObject({ blocker: 'Door', blockerGuid: DOOR });
    }
  });

  it('a door well short of the target was and is blocked, with its guid; the bolt\'s line names it too', () => {
    const som = make(104);
    put(som, 109, 0.5, 1.6);
    expect(som.missileArcOfFire(T, { speed: 24 })).toMatchObject({ blocker: 'Door', blockerGuid: DOOR });
    expect(som.lineOfFire(T)).toMatchObject({ blocker: 'Door', blockerGuid: DOOR });
  });

  it('the opposite failure: an open (ethereal) door, a doorway with no door, and a door behind the target refuse nothing', () => {
    const open = make(101.4, 0x4); // PhysicsState.Ethereal: the door stands open
    put(open, 101.8, 0.6, 0.8);
    expect(open.missileArcOfFire(T, { speed: 24, aim: 'low' })?.blockedAt).toBeNull();
    const none = make(null);
    put(none, 101.8, 0.6, 0.8);
    expect(none.missileArcOfFire(T, { speed: 24, aim: 'low' })?.blockedAt).toBeNull();
    // A closed door just past the target's centre (it stands in front of the door, on your side).
    const behind = make(102.0);
    put(behind, 101.8, 0.6, 0.8);
    expect(behind.missileArcOfFire(T, { speed: 24, aim: 'low' })?.blockedAt).toBeNull();
  });

  it('a low target on the floor against a wall: the floor and wall inside its body do not block (walls end at its surface, as before)', () => {
    const som = make(null);
    put(som, 106, 0.6, 0.3);
    // A floor at z 10 and a wall at y 106.2 (through the target's body, past its near surface).
    som.missileEnvironmentSweep = (from: P, to: P, r: number) => {
      if (Math.min(from.z, to.z) - r < 10.02) return { t: 0.5, normal: { x: 0, y: 0, z: 1 } };
      if (to.y + r >= 106.2) return { t: 0.5, normal: { x: 0, y: -1, z: 0 } };
      return null;
    };
    // Aim low at a 0.3 m tall creature: the aim point is within the arrow's radius of the floor.
    expect(som.missileArcOfFire(T, { speed: 24, aim: 'low' })?.blockedAt).toBeNull();
  });
});

describe('ac_attack with a bow at a target behind a closed door (Rithwic Crypt, AC1999, 2026-12-18)', () => {
  let host: FakeHost;
  let api: AgentApi;
  const BOW = 0x50000101, T = 0x80007201, DOOR = 0x701cd036;
  const ODF_DOOR = 0x1000, ODF_ATTACKABLE = 0x10;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host.me.combatMode = 'missile';
    host.me.height = 1.8;
    host.inv = [{ guid: BOW, name: 'Shortbow', where: 'equipped', slot: 'MissileWeapon', itemType: 0x100, ammoType: 1 },
      { guid: 0x50000102, name: 'Arrow', where: 'equipped', slot: 'MissileAmmo', itemType: 0x100, stack: 80 }];
    host.appraisalDatas.set(BOW, { int: {}, float: {}, string: {}, bool: {}, did: {}, spells: [], maxVelocity: 24 });
    host.appraised.push(BOW);
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  /** The Shreth `d` m north of you on your floor. */
  const shreth = (d: number): void => { host.add({ guid: T, name: 'Gnawer Shreth', itemType: 0x10, objectDescFlags: ODF_ATTACKABLE, x: host.me.x, y: host.me.y + d, z: host.me.z, height: 0.8 }); };
  /** A door `d` m north of you, `east` m off the line; closed unless `open`. */
  const door = (d: number, east = 0, open = false): void => { host.add({ guid: DOOR, name: 'Door', itemType: 0x80, objectDescFlags: ODF_DOOR, physicsState: open ? 0x4 : 0, x: host.me.x + east, y: host.me.y + d, z: host.me.z }); };
  const shots = (): string[] => host.sent.filter((s) => s.startsWith('attack '));
  const hitEnvironment = (): void => { api.pushChat('Your missile attack hit the environment.', 0x05); host.pending = false; api.pushAttackDone(); };
  const bitten = (): void => { api.pushChat('Gnawer Shreth bites your leg for 3 points of piercing damage!', 0x06); };
  const texts = (type: string): string[] => api.eventsSince(0).filter((e) => e.type === type).map((e) => e.text);
  const settle = async (ms: number): Promise<void> => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await Promise.resolve(); await Promise.resolve(); } };

  it('A: the line test meets the closed door: the reply names it and how to open it, no arrow is shot, the attack ends on it', async () => {
    shreth(1.8); door(1.4);
    host.missileLineOfFire = () => ({ dist: 1.8, blockedAt: 1.4, blocker: 'Door', blockerGuid: DOOR });
    const r = api.attack('Gnawer Shreth');
    expect(r.message).toMatch(/in range, but no clear shot: a closed Door #701cd036 1\.4 m ahead is in the way: open it \(ac_use target=#701cd036\) or go round/);
    await settle(8000);
    expect(shots()).toHaveLength(0);
    expect(texts('target-lost')).toEqual([expect.stringMatching(/^Gnawer Shreth #80007201: no clear shot: a closed Door #701cd036 1\.4 m ahead is in the way: .*: not shooting at it through the door$/)]);
  });

  it('A: a door that does not open by hand says so instead of "ac_use"', () => {
    shreth(1.8); door(1.4);
    host.objs.get(DOOR)!.useability = 1; // ItemUseable No: a lever's door
    host.missileLineOfFire = () => ({ dist: 1.8, blockedAt: 1.4, blocker: 'Door', blockerGuid: DOOR });
    expect(api.attack('Gnawer Shreth').message).toMatch(/a closed Door #701cd036 1\.4 m ahead is in the way: it does not open by hand \(look for the lever or plate that works it\)/);
  });

  it('pins: the door open, or no door, or a closed door beside a clear line: shoots from here', () => {
    shreth(1.8); door(1.4, 0, true);
    host.missileLineOfFire = () => ({ dist: 1.8, blockedAt: null });
    expect(api.attack('Gnawer Shreth').message).toMatch(/^shooting at Gnawer Shreth .* from here/);
    run(api, host, 100);
    expect(shots()).toHaveLength(1);
    host.objs.get(DOOR)!.physicsState = 0; host.objs.get(DOOR)!.x += 0.5; // closed, in the side wall beside the line
    expect(api.attack('Gnawer Shreth').message).toMatch(/^shooting at Gnawer Shreth .* from here/);
    // A wall (not a door) on the line reads as before.
    host.missileLineOfFire = () => ({ dist: 1.8, blockedAt: 1.3, blocker: 'a wall' });
    expect(api.attack('Gnawer Shreth').message).toMatch(/but no clear shot: the arrow's arc would hit a wall 1\.3 m out: closing in/);
  });

  it('B: its bites between your arrows do not reset the count; with a closed door on the line the attack ends, naming it and the arrows spent', async () => {
    shreth(1.8); door(1.4, 0.3);
    host.missileLineOfFire = () => ({ dist: 1.8, blockedAt: null }); // the client's test misses the door; the server does not
    api.attack('Gnawer Shreth');
    run(api, host, 100);
    hitEnvironment(); bitten(); run(api, host, 1600);
    bitten(); hitEnvironment(); bitten(); run(api, host, 200);
    await settle(3000);
    expect(shots()).toHaveLength(2);
    expect(texts('task-done').at(-1)).toMatch(/2 shots in a row hit the environment \(2 spent on Gnawer Shreth this way\): a closed Door #701cd036 1\.4 m ahead is in the way: open it \(ac_use target=#701cd036\) or go round\. The attack stopped/);
    expect(texts('target-lost')).toEqual([expect.stringMatching(/Gnawer Shreth #80007201: no clear shot: a closed Door #701cd036 .* \(2 shots hit the environment\)/)]);
    await settle(5000);
    expect(shots()).toHaveLength(2);
  });

  // 2026-12-20: with it on you the attack no longer ends at two (the worst moment to stop): it ends at
  // MISSILE_ON_YOU_BLIND_SHOTS when no arrow of the attack has reached it, which a door the client cannot see still is.
  it('B: no door seen and the target on you: no arrow reaches it, so after 6 into the environment the attack ends with the count instead of shooting on', async () => {
    shreth(1.8);
    host.missileLineOfFire = () => ({ dist: 1.8, blockedAt: null });
    api.attack('Gnawer Shreth');
    run(api, host, 100);
    for (let i = 0; i < 6; i++) { hitEnvironment(); bitten(); run(api, host, 1600); }
    await settle(20_000);
    const spent = shots().length;
    expect(spent).toBeLessThanOrEqual(7);
    expect(texts('target-lost')).toEqual([expect.stringMatching(/Gnawer Shreth #80007201: no clear shot: 6 shots hit the environment from here and there is no better spot to move to/)]);
    await settle(5000);
    expect(shots().length).toBe(spent);
  });

  it('pin: one stray environment hit, then a hit of yours: the attack goes on', () => {
    shreth(8);
    host.missileLineOfFire = () => ({ dist: 8, blockedAt: null });
    api.attack('Gnawer Shreth');
    run(api, host, 100);
    hitEnvironment(); run(api, host, 1600);
    api.pushChat('You hit Gnawer Shreth for 5 points of piercing damage!', 0x06); host.pending = false; api.pushAttackDone(); run(api, host, 1600);
    hitEnvironment(); run(api, host, 1600);
    expect(shots().length).toBeGreaterThanOrEqual(4);
    expect(texts('target-lost')).toEqual([]);
    expect(texts('task-done')).toEqual([]);
  });

  it('C: "You are too fatigued to attack!" ends the attack with the reason (the chat line, or the WeenieError alone)', () => {
    for (const how of ['chat', 'error'] as const) {
      host = new FakeHost(); api = new AgentApi(host);
      host.me.combatMode = 'missile'; host.me.height = 1.8;
      host.inv = [{ guid: BOW, name: 'Shortbow', where: 'equipped', slot: 'MissileWeapon', itemType: 0x100, ammoType: 1 }];
      shreth(8);
      host.missileLineOfFire = () => ({ dist: 8, blockedAt: null });
      api.attack('Gnawer Shreth');
      run(api, host, 2100);
      host.me.stamina = { current: 0, max: 41 };
      if (how === 'chat') api.pushChat('You are too fatigued to attack!', 0x05); else api.pushWeenieError(0x03f7);
      const before = shots().length;
      run(api, host, 5000);
      expect(shots().length, how).toBe(before);
      expect(texts('task-done').at(-1), how).toMatch(/too fatigued to attack \(stamina 0\/41\): the server refuses every attack at 0 stamina and gives you no defense\. The attack on Gnawer Shreth stopped\. Bring stamina back first/);
      expect(texts('target-lost').at(-1), how).toMatch(/Gnawer Shreth #80007201: you are too fatigued to attack/);
    }
  });

  it('C: melee too', () => {
    host.me.combatMode = 'melee'; host.inv = [];
    shreth(1.5);
    api.attack('Gnawer Shreth');
    run(api, host, 500);
    api.pushChat('You are too fatigued to attack!', 0x05);
    run(api, host, 500);
    expect(texts('task-done').at(-1)).toMatch(/too fatigued to attack/);
  });

  it('C: stamina falling below a quarter during an attack raises one vitals-low; not while no attack is on', () => {
    shreth(8);
    host.missileLineOfFire = () => ({ dist: 8, blockedAt: null });
    host.me.stamina = { current: 41, max: 41 };
    run(api, host, 200);
    host.me.stamina = { current: 9, max: 41 };
    run(api, host, 200);
    expect(texts('vitals-low')).toEqual([]); // nothing being attacked
    host.me.stamina = { current: 41, max: 41 };
    run(api, host, 200);
    api.attack('Gnawer Shreth');
    run(api, host, 200);
    host.me.stamina = { current: 12, max: 41 };
    run(api, host, 200);
    expect(texts('vitals-low')).toEqual([]); // 29%: above the mark
    host.me.stamina = { current: 10, max: 41 };
    run(api, host, 200);
    host.me.stamina = { current: 8, max: 41 };
    run(api, host, 200);
    expect(texts('vitals-low')).toEqual([expect.stringMatching(/^stamina 10\/41 \(24%\): below 25% while attacking\. Each attack spends stamina; at 0 the server gives you no defense and refuses your attacks/)]);
  });
});
