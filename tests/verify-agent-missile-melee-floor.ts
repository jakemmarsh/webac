/**
 * BUG.agent-missile-melee-floor — Cave of Alabree (landblock 0xA4B4, cell 0xA4B40103), AC1999, 2026-12-18. An archer
 * at the cave mouth, on the floor beside the ramp down, had Gnawer Shreths biting him from the ramp 1.4–2.3 m away and
 * a step below. observe said "no line of fire: blocked 0.6 m along it by the floor or ground", ac_attack answered
 * "1.9 m away and in range, but no clear shot: the arrow's arc would hit the floor or ground 0.6 m out: closing in …"
 * and the attack never shot while four of them killed him.
 *
 * Two causes. (1) The pre-shot test flew ACE's launch on every server: ACE tilts the spawn point by the aim motion
 * (a 75° down aim starts the arrow 0.3 m ahead at shin height, GetProjectileSpawnOrigin), while the AC1999 server and
 * GDLE start it at Height × 0.75 on the straight line to the aim point (CMissileAttackEvent::CalculateSpawnPosition).
 * (2) A target on you with the test blocked sent the attack "closing in" instead of shooting.
 *
 * Driven through the shipped gdleMissileArc / missileArc, the real ServerObjectManager (on a built slope, and on the
 * cave's own cells from the AC1999 DATs) and the real AgentApi on the fake host.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { ItemType, gdleMissileArc, missileArc, missileArcPoint, GDLE_PROJ_SPAWN_HEIGHT } from '@ac/shared';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { ERA_PROFILES, missileServerFor, string16WireFor } from '../packages/renderer/src/era/EraProfiles.ts';
import { ServerObjectManager, type ServerObject } from '../packages/renderer/src/world/ServerObjectManager.js';
import { sweepHeightfield, nearestContact } from '../packages/renderer/src/world/MissilePhysics.js';
import type { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { FakeHost, run } from './_harness/agentFake.ts';
import { DAT_SETS_DIR } from './_harness/dat.ts';

type P = { x: number; y: number; z: number };
const T = 0x80000091;

describe('gdleMissileArc: the GDLE family\'s launch (GDLE, GDL, the AC1999 server)', () => {
  const human = { shooterHeight: 1.8, shooterRadius: 0.68, speed: 24 };

  it('starts at Height × 0.75, pushed radius + arrow radius + 0.1 along the straight line to the aim point, and meets it at its time', () => {
    const from = { x: 0, y: 0, z: 10 }, to = { x: 0, y: 1.5, z: 9 };
    const arc = gdleMissileArc({ from, to, ...human, targetHeight: 0.6 })!;
    expect(arc.aim).toEqual({ x: 0, y: 1.5, z: 9.3 }); // feet + Height / 2
    const start = { x: 0, y: 0, z: 10 + 1.8 * GDLE_PROJ_SPAWN_HEIGHT };
    const len = Math.hypot(1.5, arc.aim.z - start.z);
    const push = 0.68 + 0.1 + 0.1;
    expect(arc.origin.y).toBeCloseTo((1.5 / len) * push, 6);
    expect(arc.origin.z).toBeCloseTo(start.z + ((arc.aim.z - start.z) / len) * push, 6);
    // Above the knee and pointing down at it: ACE's 75° aim tilt starts the same shot at the shin.
    expect(arc.origin.z - from.z).toBeGreaterThan(0.6);
    const ace = missileArc({ from, to, ...human, shooterRadius: 0.48, targetHeight: 0.6 })!;
    expect(ace.aimLevelDeg).toBe(-75);
    expect(ace.origin.z - from.z).toBeLessThan(0.45);
    const end = missileArcPoint(arc, arc.time);
    expect(end.x).toBeCloseTo(arc.aim.x, 6); expect(end.y).toBeCloseTo(arc.aim.y, 6); expect(end.z).toBeCloseTo(arc.aim.z, 6);
    // Nearly straight at this range: the half-way point is within a centimetre of the chord.
    const mid = missileArcPoint(arc, arc.time / 2);
    expect(Math.abs(mid.z - (arc.origin.z + arc.aim.z) / 2)).toBeLessThan(0.01);
  });

  it('aims at Height × 1/6 (low), 1/2 (medium), 5/6 (high) and names the aim motion from the true angle', () => {
    const from = { x: 0, y: 0, z: 0 }, to = { x: 0, y: 20, z: 0 };
    const z = (aim: 'low' | 'medium' | 'high'): number => gdleMissileArc({ from, to, ...human, targetHeight: 1.8, aim })!.aim.z;
    expect(z('low')).toBeCloseTo(0.3, 6); expect(z('medium')).toBeCloseTo(0.9, 6); expect(z('high')).toBeCloseTo(1.5, 6);
    expect(gdleMissileArc({ from, to: { x: 0, y: 10, z: 0 }, ...human, targetHeight: 1.8 })!.aimLevelDeg).toBe(0);
    expect(gdleMissileArc({ from, to, ...human, targetHeight: 1.8 })!.aimLevelDeg).toBe(15); // 20 m: the lift for gravity passes 7.5°
    expect(gdleMissileArc({ from, to: { x: 0, y: 1.2, z: -1 }, ...human, targetHeight: 0.6 })!.aimLevelDeg).toBe(-60);
  });

  it('missileArc takes the family: server "gdle" is this launch with the Setup radius; the default stays ACE\'s', () => {
    const o = { from: { x: 0, y: 0, z: 0 }, to: { x: 3, y: 4, z: -1 }, speed: 24, shooterHeight: 1.8, shooterRadius: 0.48, targetHeight: 0.8 };
    expect(missileArc({ ...o, server: 'gdle', shooterSetupRadius: 0.68 })).toEqual(gdleMissileArc({ ...o, shooterRadius: 0.68 }));
    expect(missileArc({ ...o, server: 'ace' })).toEqual(missileArc(o));
    expect(missileArc(o)!.origin).not.toEqual(gdleMissileArc({ ...o, shooterRadius: 0.68 })!.origin);
  });

  it('each era\'s wire names its family: ACE and ClassicACE fly ACE\'s launch, GDL / GDLE worlds and AC1999 the GDLE one', () => {
    const fam = (era: string, emu: string | null): string => missileServerFor(string16WireFor(ERA_PROFILES[era], emu));
    expect(fam('eor', 'ACE')).toBe('ace');
    expect(fam('eor', null)).toBe('ace');
    expect(fam('eor', 'GDLE')).toBe('gdle');
    expect(fam('eor', 'GDL')).toBe('gdle');
    expect(fam('classicace-customdm', null)).toBe('ace');
    expect(fam('classicace-infiltration', null)).toBe('ace');
    expect(fam('classic-dereth', null)).toBe('gdle');
    expect(fam('ac1999-retail', null)).toBe('gdle');
  });
});

describe('ServerObjectManager.missileArcOfFire on a built slope: a low target in melee range, a step below', () => {
  /** You at (100, 100, 10) facing north on a floor that ends at y = `lip`; `surface(x, y)` is the ground everywhere. */
  const make = (surface: (y: number) => number, wallY: number | null = null): ServerObjectManager => {
    const som = new ServerObjectManager({ loadSetupModel: () => null } as never, {} as never, new THREE.Scene());
    som.missileLocalPlayer = () => ({ x: 100, y: 100, z: 10, radius: 0.68, height: 1.8, physicsRadius: 0.48 });
    som.missileObjectSweep = () => null;
    som.missileEnvironmentSweep = (from: P, to: P, r: number) => {
      const n = 40;
      for (let i = 1; i <= n; i++) {
        const y = from.y + ((to.y - from.y) * i) / n, z = from.z + ((to.z - from.z) * i) / n;
        if (wallY !== null && y + r >= wallY && from.y + r < wallY) return { t: (i - 1) / n, normal: { x: 0, y: -1, z: 0 } };
        if (z - r < surface(y)) return { t: (i - 1) / n, normal: { x: 0, y: 0, z: 1 } };
      }
      return null;
    };
    return som;
  };
  const put = (som: ServerObjectManager, y: number, z: number, radius = 0.5, height = 0.6): void => {
    (som as unknown as { objects: Map<number, ServerObject> }).objects.set(T, {
      guid: T, name: 'Gnawer Shreth', itemType: ItemType.Creature, physicsState: 0, mesh: new THREE.Group(),
      worldX: 100, worldZ: y, worldY: z, collisionRadius: radius, collisionHeight: height,
    } as unknown as ServerObject);
  };
  /** Your floor to 0.8 m ahead, then a ramp down at 45°. */
  const ramp = (y: number): number => (y <= 100.8 ? 10 : 10 - (y - 100.8));
  const shot = (som: ServerObjectManager, server: 'ace' | 'gdle', aim: 'low' | 'medium' | 'high' = 'medium') => som.missileArcOfFire(T, { speed: 24, aim, server })!;

  it('a Shreth 1.5 m off and 0.7 m down the ramp: ACE\'s tilted spawn point skims the ramp\'s top edge, the GDLE launch is clear', () => {
    const som = make(ramp);
    put(som, 101.5, 9.3);
    const ace = shot(som, 'ace');
    expect(ace.blocker).toBe('the floor or ground');
    expect(ace.blockedAt!).toBeGreaterThan(0.2);
    expect(ace.blockedAt!).toBeLessThan(1);
    expect(shot(som, 'gdle').blockedAt).toBeNull();
    // With no family given the test is ACE's, as it was.
    expect(som.missileArcOfFire(T, { speed: 24 })).toEqual(ace);
  });

  it('at your feet on flat ground, 1.2–3 m off, every height: clear on both families', () => {
    const som = make(() => 10);
    for (const d of [1.2, 1.6, 2, 3]) for (const aim of ['low', 'medium', 'high'] as const) for (const server of ['ace', 'gdle'] as const) {
      put(som, 100 + d, 10);
      expect(shot(som, server, aim).blockedAt, `${server} ${aim} ${d} m`).toBeNull();
    }
  });

  it('the opposite failure: what blocked before blocks on the GDLE launch too', () => {
    // Down past a ledge 2 m ahead, the target 3 m below and 3.5 m out: the lip takes the arrow.
    const ledge = make((y) => (y <= 102 ? 10 : 7));
    put(ledge, 103.5, 7, 0.5, 1.6);
    for (const server of ['ace', 'gdle'] as const) expect(shot(ledge, server).blocker, server).toBe('the floor or ground');
    // A storey below, 1 m across: your own floor is between.
    const slab = make(() => 10);
    put(slab, 101, 6.5, 0.5, 1.6);
    for (const server of ['ace', 'gdle'] as const) expect(shot(slab, server).blocker, server).toBe('the floor or ground');
    // A wall 1 m ahead, the target 2 m off on your floor behind it.
    const wall = make(() => 10, 101);
    put(wall, 102, 10, 0.4, 1.6);
    for (const server of ['ace', 'gdle'] as const) {
      expect(shot(wall, server).blocker, server).toBe('a wall');
      expect(shot(wall, server).blockedAt!, server).toBeLessThanOrEqual(1);
    }
    // A wall hard against you (0.5 m): the GDLE spawn point is past it; the stretch from Height × 0.75 to it is swept.
    const close = make(() => 10, 100.5);
    put(close, 102, 10, 0.4, 1.6);
    expect(shot(close, 'gdle')).toMatchObject({ blocker: 'a wall' });
    expect(shot(close, 'gdle').blockedAt!).toBeLessThan(0.6);
  });
});

const AC99 = { portal: `${DAT_SETS_DIR}/ac1999-retail/portal.dat`, cell: `${DAT_SETS_DIR}/ac1999-retail/cell.dat` };
const haveAc99 = existsSync(AC99.portal) && existsSync(AC99.cell);

describe.skipIf(!haveAc99)('Cave of Alabree\'s mouth (0xA4B4, AC1999 DATs): the floor of cell 0x0103 beside the ramp 0x0101', () => {
  const OX = 0xa4 * 192, OY = 0xb4 * 192;
  let som: ServerObjectManager;
  let dc: DungeonCollision;
  let me: P = { x: 0, y: 0, z: 0 };
  /** The walkable floor under local (x, y), searched down from `top`. */
  const floor = (x: number, y: number, top: number): number => dc.getFloorHeight(OX + x, OY + y, top, 1.5)!;
  const stand = (x: number, y: number): void => { me = { x, y, z: floor(x, y, 123) }; };
  const shreth = (x: number, y: number, top: number): number => {
    const z = floor(x, y, top);
    (som as unknown as { objects: Map<number, ServerObject> }).objects.set(T, {
      guid: T, name: 'Gnawer Shreth', itemType: ItemType.Creature, physicsState: 0, mesh: new THREE.Group(),
      worldX: OX + x, worldZ: OY + y, worldY: z, collisionRadius: 0.5, collisionHeight: 0.6,
    } as unknown as ServerObject);
    return z;
  };
  const shot = (server: 'ace' | 'gdle', aim: 'low' | 'medium' = 'medium') => som.missileArcOfFire(T, { speed: 24, aim, server })!;

  beforeAll(async () => {
    const { buildLandblockWorld } = await import('./_harness/a9b4-world.js');
    const w = (await buildLandblockWorld(0xa4, 0xb4, { interiors: true, dats: { ...AC99, ac1999: true } }))({ slidingNormal: null } as never);
    dc = w.outdoorCollision as DungeonCollision;
    som = new ServerObjectManager({ loadSetupModel: () => null } as never, {} as never, new THREE.Scene());
    // main.ts's outdoor sweep: the block's cells and statics, and the terrain where the sphere reaches the land.
    som.missileEnvironmentSweep = (from, to, radius) => {
      const h = dc.sweepSphere({ x: from.x, y: from.z, z: from.y }, { x: to.x, y: to.z, z: to.y }, radius);
      const objects = h ? { t: h.t, normal: { x: h.normal.x, y: h.normal.z, z: h.normal.y } } : null;
      const ground = sweepHeightfield(from, to, radius, (x, y) => w.terrain.getHeightAt(x, y), () => ({ x: 0, y: 0, z: 1 }),
        (x, y, z) => !dc.viewerReachesLand(x, y, z, radius));
      return nearestContact(objects, ground);
    };
    som.missileObjectSweep = () => null;
    som.missileLocalPlayer = () => ({ x: OX + me.x, y: OY + me.y, z: me.z, radius: 0.68, height: 1.835, physicsRadius: 0.48 });
  }, 180_000);

  it('the geometry: you stand on 0x0103\'s floor at 122.1, the ramp beside it runs down under the ground', () => {
    stand(7, 61.5);
    expect(me.z).toBeCloseTo(122.12, 1);
    expect(dc.findCellContaining(OX + 7, OY + 61.5, me.z + 0.5, 0)).toBe(0xa4b40103);
    const z = shreth(8, 61.5, 121.5);
    expect(z).toBeGreaterThan(120.3); expect(z).toBeLessThan(121);
    expect(dc.findCellContaining(OX + 8, OY + 61.5, z + 0.5, 0)).toBe(0xa4b40101);
  });

  it('Shreths on the ramp 1–2.2 m from you: ACE\'s launch says "the floor or ground" within 0.2–0.6 m (the report), the AC1999 server\'s launch is clear', () => {
    for (const [mx, my, tx, ty, top] of [[7, 61.5, 8, 61.5, 121.5], [7, 62, 8, 60.5, 120.8], [7, 63.5, 7.5, 62, 122], [7, 62.5, 8, 60.5, 120.8]] as const) {
      stand(mx, my); shreth(tx, ty, top);
      const at = `me (${mx}, ${my}) → (${tx}, ${ty})`;
      const ace = shot('ace');
      expect(ace.blocker, at).toBe('the floor or ground');
      expect(ace.blockedAt!, at).toBeLessThanOrEqual(0.7);
      expect(shot('gdle').blockedAt, at).toBeNull();
    }
    // Aiming low changed nothing for ACE's launch (as reported), and is clear on the server's.
    stand(7, 61.5); shreth(8, 61.5, 121.5);
    expect(shot('ace', 'low').blocker).toBe('the floor or ground');
    expect(shot('gdle', 'low').blockedAt).toBeNull();
  });

  it('pins, both families: clear where the ramp is open below you; refused under the floor\'s lip and through the mouth\'s wall', () => {
    for (const [mx, my, tx, ty, top] of [[8, 63.5, 9.5, 63, 122], [7, 60.5, 9, 60.5, 120.2], [9, 64, 9, 63, 122]] as const) {
      stand(mx, my); shreth(tx, ty, top);
      for (const server of ['ace', 'gdle'] as const) expect(shot(server).blockedAt, `${server} me (${mx}, ${my}) → (${tx}, ${ty})`).toBeNull();
    }
    // Back from the opening, the Shreth well down the ramp under your floor: the floor is between on any launch.
    for (const [mx, my, tx, ty, top] of [[6, 61, 8, 61, 120.8], [6.5, 61, 7.5, 60.5, 120.5], [7, 60.5, 8, 58.5, 119]] as const) {
      stand(mx, my); shreth(tx, ty, top);
      for (const server of ['ace', 'gdle'] as const) expect(shot(server).blocker, `${server} me (${mx}, ${my}) → (${tx}, ${ty})`).toBe('the floor or ground');
    }
    stand(7.5, 58.5); shreth(9, 58, 118.3);
    for (const server of ['ace', 'gdle'] as const) expect(shot(server).blocker, server).toBe('a wall');
  });
});

describe('ac_attack with a bow at a target that is on you (Cave of Alabree, AC1999, 2026-12-18)', () => {
  let host: FakeHost;
  let api: AgentApi;
  const BOW = 0x50000101, G = 0x600207fe, DOOR = 0x701cd036;
  const ODF_DOOR = 0x1000, ODF_ATTACKABLE = 0x10;
  const FLOOR = { dist: 1.9, blockedAt: 0.6, blocker: 'the floor or ground' };
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host.me.combatMode = 'missile';
    host.me.height = 1.8;
    host.inv = [{ guid: BOW, name: 'Longbow', where: 'equipped', slot: 'MissileWeapon', itemType: 0x100, ammoType: 1 },
      { guid: 0x50000102, name: 'Arrow', where: 'equipped', slot: 'MissileAmmo', itemType: 0x100, stack: 80 }];
    host.appraisalDatas.set(BOW, { int: {}, float: {}, string: {}, bool: {}, did: {}, spells: [], maxVelocity: 24 });
    host.appraised.push(BOW);
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  /** The Shreth `d` m north of you, `down` m below your feet. */
  const shreth = (d: number, down = 0): void => { host.add({ guid: G, name: 'Gnawer Shreth', itemType: 0x10, objectDescFlags: ODF_ATTACKABLE, x: host.me.x, y: host.me.y + d, z: host.me.z - down, height: 0.6 }); };
  const shots = (): string[] => host.sent.filter((s) => s.startsWith('attack '));
  const hitEnvironment = (): void => { api.pushChat('Your missile attack hit the environment.', 0x05); host.pending = false; api.pushAttackDone(); };
  /** A CombatEnemy (0x15) line: the Shreth's blow on you. */
  const bitten = (): void => { api.pushChat('Gnawer Shreth bites your leg for 3 points of piercing damage!', 0x15); };
  const texts = (type: string): string[] => api.eventsSince(0).filter((e) => e.type === type).map((e) => e.text);
  const settle = async (ms: number): Promise<void> => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await Promise.resolve(); await Promise.resolve(); } };

  it('biting you 1.9 m off, the arc test saying "the floor or ground 0.6 m out": the attack shoots from here and says the server decides', async () => {
    shreth(1.9, 1);
    host.missileLineOfFire = () => FLOOR;
    run(api, host, 100); bitten(); run(api, host, 100);
    const r = api.attack('Gnawer Shreth');
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/^shooting at Gnawer Shreth \(#600207fe\) from here: it is on you, 2\.1 m away\. The client's test says the arrow's arc would hit the floor or ground 0\.6 m out, but the server decides/);
    expect(r.message).not.toMatch(/closing in/);
    run(api, host, 100);
    expect(shots()).toHaveLength(1);
    // It keeps shooting while the shots land.
    api.pushChat('You hit Gnawer Shreth for 8 points of piercing damage!', 0x06); host.pending = false; api.pushAttackDone();
    bitten(); await settle(1700);
    expect(shots().length).toBeGreaterThanOrEqual(2);
    expect(texts('target-lost')).toEqual([]);
  });

  it('every height and a wall as the blocker shoot too; at 2.3 m and 3 m down it still counts as on you', () => {
    for (const [d, down, blocker] of [[1.4, 0.5, 'the floor or ground'], [2.3, 3, 'the floor or ground'], [1.6, 0, 'a wall']] as const) {
      host = new FakeHost(); api = new AgentApi(host);
      host.me.combatMode = 'missile'; host.me.height = 1.8;
      host.inv = [{ guid: BOW, name: 'Longbow', where: 'equipped', slot: 'MissileWeapon', itemType: 0x100, ammoType: 1 }];
      host.appraisalDatas.set(BOW, { int: {}, float: {}, string: {}, bool: {}, did: {}, spells: [], maxVelocity: 24 });
      host.appraised.push(BOW);
      shreth(d, down);
      host.missileLineOfFire = () => ({ dist: d, blockedAt: 0.6, blocker });
      run(api, host, 100); bitten(); run(api, host, 100);
      expect(api.attack('Gnawer Shreth', { height: 'low' }).message, `${d} m`).toMatch(/^shooting at Gnawer Shreth .* from here: it is on you/);
      run(api, host, 100);
      expect(shots(), `${d} m`).toHaveLength(1);
    }
  });

  // 2026-12-20 (AGENT.archer-hour item 11): two such answers ended the attack on a monster alive and in melee, the
  // worst moment to stop. On you, it shoots on: MISSILE_ON_YOU_BLIND_SHOTS while no arrow has reached it, then ends.
  it('the server is the judge: with it on you and no arrow reaching it, the attack shoots on for 6 "hit the environment" answers, then ends with the count', async () => {
    shreth(1.9, 1);
    host.missileLineOfFire = () => FLOOR;
    run(api, host, 100); bitten(); run(api, host, 100);
    api.attack('Gnawer Shreth');
    run(api, host, 100);
    hitEnvironment(); bitten(); run(api, host, 1600);
    hitEnvironment(); bitten(); run(api, host, 200);
    // Not ended at two: said, and the next arrow goes out.
    expect(texts('target-lost')).toEqual([]);
    expect(texts('chat').filter((t) => /\[Agent\] 2 shots in a row hit the environment with Gnawer Shreth on you \([\d.]+ m\), 2 this fight: none has reached it yet \(the attack ends at 6 if none does\)\. Shooting on: it is in melee with you and there is no better spot\. ac_combat_mode mode=melee fights it hand to hand instead/.test(t))).toHaveLength(1);
    run(api, host, 1600);
    expect(shots().length).toBeGreaterThanOrEqual(3);
    for (let i = 0; i < 4; i++) { hitEnvironment(); bitten(); run(api, host, 1600); }
    await settle(20_000);
    const spent = shots().length;
    expect(texts('target-lost')).toEqual([expect.stringMatching(/Gnawer Shreth #600207fe: no clear shot: 6 shots hit the environment from here and there is no better spot to move to/)]);
    await settle(5000);
    expect(shots().length).toBe(spent);
  });

  it('once an arrow of this attack has reached it, environment hits with it on you never end the attack', async () => {
    shreth(1.9, 1);
    host.missileLineOfFire = () => FLOOR;
    run(api, host, 100); bitten(); run(api, host, 100);
    api.attack('Gnawer Shreth');
    run(api, host, 100);
    api.pushChat('You hit Gnawer Shreth for 5 points of piercing damage!', 0x06); host.pending = false; api.pushAttackDone(); run(api, host, 1600);
    for (let i = 0; i < 10; i++) { hitEnvironment(); bitten(); run(api, host, 1600); }
    await settle(3000);
    expect(texts('target-lost')).toEqual([]);
    expect(host.sent).not.toContain('cancel');
    expect(shots().length).toBeGreaterThanOrEqual(8); // well past the two that used to end it and the six a blind fight gets
    expect(texts('chat').some((t) => /hit the environment with Gnawer Shreth on you .*your arrows have reached it from here, so the line is open\. Shooting on/.test(t))).toBe(true);
  });

  it('it reaches you while the attack is closing in on a blocked line: the shooting starts', async () => {
    shreth(6);
    host.missileLineOfFire = () => ({ dist: 6, blockedAt: 4, blocker: 'the floor or ground' });
    expect(api.attack('Gnawer Shreth').message).toMatch(/6\.0 m away and in range, but no clear shot: the arrow's arc would hit the floor or ground 4\.0 m out: closing in/);
    run(api, host, 300);
    expect(shots()).toHaveLength(0);
    const o = host.objs.get(G)!;
    o.y = host.me.y + 1.5;
    host.missileLineOfFire = () => ({ dist: 1.5, blockedAt: 0.6, blocker: 'the floor or ground' });
    bitten();
    await settle(3000);
    expect(shots().length).toBeGreaterThanOrEqual(1);
    // And goes on: a shot that lands, its bite, the next arrow.
    const before = shots().length;
    api.pushChat('You hit Gnawer Shreth for 8 points of piercing damage!', 0x06); host.pending = false; api.pushAttackDone();
    bitten(); await settle(2000);
    expect(shots().length).toBeGreaterThan(before);
    expect(texts('target-lost')).toEqual([]);
  });

  it('the opposite failure: not on you (no blow, not come at you), a storey away, or behind a closed door: no shot from here', async () => {
    // Beside you but not attacking: closes in, as before.
    shreth(1.9, 1);
    host.missileLineOfFire = () => FLOOR;
    expect(api.attack('Gnawer Shreth').message).toMatch(/2\.1 m away and in range, but no clear shot: the arrow's arc would hit the floor or ground 0\.6 m out: closing in only until/);
    api.stopAttacking(); api.stopMoving();
    // Hitting you from 5 m down (the floor below): beyond "on you".
    host.objs.delete(G); host.sent.length = 0;
    shreth(1.5, 5);
    host.missileLineOfFire = () => ({ dist: 1.5, blockedAt: 0.3, blocker: 'the floor or ground' });
    run(api, host, 100); bitten(); run(api, host, 100);
    expect(api.attack('Gnawer Shreth').message).toMatch(/but no clear shot: the arrow's arc would hit the floor or ground 0\.3 m out: closing in/);
    expect(shots()).toHaveLength(0);
    api.stopAttacking(); api.stopMoving();
    // Biting you through a closed door: named, no arrow, the attack ends on the door (BUG.agent-missile-closed-door).
    host.objs.delete(G); host.sent.length = 0;
    shreth(1.8);
    host.add({ guid: DOOR, name: 'Door', itemType: 0x80, objectDescFlags: ODF_DOOR, physicsState: 0, x: host.me.x, y: host.me.y + 1.4, z: host.me.z });
    host.missileLineOfFire = () => ({ dist: 1.8, blockedAt: 1.4, blocker: 'Door', blockerGuid: DOOR });
    run(api, host, 100); bitten(); run(api, host, 100);
    expect(api.attack('Gnawer Shreth').message).toMatch(/in range, but no clear shot: a closed Door #701cd036 1\.4 m ahead is in the way/);
    bitten();
    await settle(8000);
    expect(shots()).toHaveLength(0);
    expect(texts('target-lost').at(-1)).toMatch(/a closed Door #701cd036 1\.4 m ahead is in the way: .*: not shooting at it through the door$/);
  });
});
