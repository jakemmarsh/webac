/**
 * TELEM.unasked-move-body-trail (2026-12-23) — `portal_unasked_move` says what our body did between the last
 * AutonomousPosition and the snap (`trail`), what it last ran into (`hit`), how far the previous MoveToState's
 * position was from the placement (`mtsPrevDist`) and the motion it last moved in (`motion`).
 *
 * OBS.dm-forward-run-snap: a GDL-family Dark Majesty server forced a player 10.9 m ahead with no jump. Drives the real
 * PortalUseReporter, the real DungeonCollision and movement step, and the bridge's sanitizeClientPortal.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { PortalUseReporter, serverFramePoint, type PortalUnaskedMoveEvent } from '../packages/renderer/src/telemetry/PortalUseReporter';
import { BodyTrail, HIT_KINDS, LastHit, TRAIL_ENTRIES, guidOfBlockerKey, type Blocker } from '../packages/renderer/src/telemetry/BodyTrail';
import { DungeonCollision, collisionKey } from '../packages/renderer/src/world/DungeonCollision';
import { addObjectCollision, type ObjectPhysicsModel } from '../packages/renderer/src/world/ObjectCollision';
import { addCreatureObstacles } from '../packages/renderer/src/world/CreatureCollision';
import { stepPlayerMovement, type MovementServices } from '../packages/renderer/src/player/OutdoorMovement';
import { sanitizeClientPortal, PORTAL_HIT_KINDS } from '../services/ws-tcp-bridge/src/clientWorld';
import { CLIENT_PREWORLD_MAX_BODY } from '../services/ws-tcp-bridge/src/clientPreworld';

const HILL = 0xc98c0021;
const BX = 0xc9 * 192, BY = 0x8c * 192;
const DRUDGE = 0x80001234;

function rig(era = 'eor', blockers: Record<number, Blocker> = {}) {
  const clock = { t: 50_000 };
  const bodies: string[] = [];
  const r = new PortalUseReporter({
    endpoint: 'http://x/client-preworld', build: 'b1', trace: '0123456789abcdef',
    era: () => era, server: () => 'someworld', now: () => clock.t, snapshot: () => null,
    blocker: (g) => blockers[g] ?? null,
    send: (_u, b) => { bodies.push(b); },
  });
  r.reset();
  r.loginCompleteSent();
  const send = (kind: 'ap' | 'mts', x: number, y: number, heading: number, motion?: string): void =>
    r.positionSent(serverFramePoint(HILL, x, y, 20), { cell: HILL, kind, contact: true, motion, body: { x: BX + x, y: BY + y, heading } });
  const at = (x: number, y: number, heading: number): void => r.bodyAt(BX + x, BY + y, heading);
  const snap = (x: number, y: number): PortalUnaskedMoveEvent => {
    r.serverMoved('blip', serverFramePoint(HILL, x, y, 20), { indoors: false, cell: HILL });
    return JSON.parse(bodies[bodies.length - 1]) as PortalUnaskedMoveEvent;
  };
  return { r, clock, bodies, send, at, snap };
}

describe('portal_unasked_move — trail, hit, mtsPrevDist, motion', () => {
  it('the reported shape, every era: run east, pressed on a dying creature and slipping back, forced ahead', () => {
    for (const era of ['eor', 'dm', 'ac1999']) {
      const x = rig(era, { [DRUDGE]: { kind: 'creature', dying: true, offM: 1.44, wcid: 7 } });
      const EAST = -Math.PI / 2; // AC heading, counter-clockwise from north
      x.send('mts', 90, 60, EAST, 'fr');
      x.clock.t += 500;
      x.send('ap', 100, 60, EAST);
      x.r.bodyMoved(0x44000007);
      for (let i = 0; i < 60; i++) { // 1 s at 60 fps, 1.6 m back and 0.3 m to the south
        x.clock.t += 1000 / 60;
        x.r.bodyStep(`creature:${DRUDGE}:c0`, 0.05, false, false);
        x.at(100 - 1.6 * (i + 1) / 60, 60 - 0.3 * (i + 1) / 60, EAST - 0.2 * (i + 1) / 60);
      }
      x.send('mts', 98.4, 59.7, EAST, '');
      x.clock.t += 40;
      const e = x.snap(109.3, 59.7);
      expect(e.trail).toHaveLength(TRAIL_ENTRIES);
      const ms = e.trail.map((t) => t[0]);
      expect([...ms].sort((a, b) => b - a)).toEqual(ms);
      expect(e.trail[4]).toEqual([40, -1.6, 0.3, 11]); // south of an eastward heading is its right; the turn is to the right
      expect(e.trail[0][0]).toBeGreaterThan(900);
      expect(e.hit).toEqual([40, 'creature', true, 1.4, 7]);
      expect(e.motion).toBe(7);
      expect(e.mtsPrevDist).toBe(19.3);
      expect(e.mtsPrevCmd).toBe('fr');
    }
  });

  it('nothing to say: no AutonomousPosition, no collision, one MoveToState', () => {
    const x = rig();
    x.at(100, 60, 0);
    x.send('mts', 100, 60, 0, 'fr');
    x.at(101, 60, 0);
    expect(x.snap(100, 60)).toMatchObject({ trail: [], hit: null, mtsPrevDist: null, motion: null });
  });

  it('a placement, an arrival and another session start the trail again; an arrival also drops the hit', () => {
    const x = rig();
    const run = (): void => {
      x.send('ap', 100, 60, 0);
      x.clock.t += 100;
      x.r.bodyStep(collisionKey.scenery(HILL, 3, 'c', 0), 0.1, false, false);
      x.at(100, 61, 0);
    };
    run();
    x.r.positionPlaced(serverFramePoint(HILL, 100, 65, 20));
    x.at(100, 65, 0);
    expect(x.snap(100, 66)).toMatchObject({ trail: [], hit: [0, 'static', false, null, null] });
    run();
    x.r.teleportArrived();
    expect(x.snap(100, 66)).toMatchObject({ trail: [], hit: null });
    run();
    x.r.worldLeft();
    x.r.reset();
    expect(x.snap(100, 66)).toMatchObject({ trail: [], hit: null });
  });

  it('via tp: trail and hit are the ones before the PlayerTeleport, whatever portal space does after', () => {
    const x = rig();
    x.send('ap', 100, 60, 0);
    x.clock.t += 200;
    x.at(100, 62, 0);
    x.r.teleported();
    x.clock.t += 6000;
    x.at(100, 90, 0);
    x.r.serverMoved('tp', serverFramePoint(HILL, 100, 70, 20), { indoors: false, cell: HILL });
    const e = JSON.parse(x.bodies[x.bodies.length - 1]) as PortalUnaskedMoveEvent;
    expect(e.trail).toEqual([[0, 2, 0, 0]]);
  });

  it('the bridge keeps the four, bounded, and the whole event fits the route', () => {
    expect([...PORTAL_HIT_KINDS]).toEqual([...HIT_KINDS]);
    const x = rig('dm', { [DRUDGE]: { kind: 'creature', dying: false, offM: 3, wcid: 7 } });
    x.send('mts', 100, 60, 0, 'fr');
    x.send('ap', 100, 60, 0);
    for (let i = 0; i < 8; i++) { x.clock.t += 500; x.r.serverEcho(serverFramePoint(HILL, 12345.6, 60, 20)); x.at(100 + i * 1111, 60, i); }
    x.r.bodyStep(`creature:${DRUDGE}:s1`, 0.1, false, false);
    x.send('mts', 100, 60, 0, '');
    const sent = x.snap(110, 60) as unknown as Record<string, unknown>;
    const kept = sanitizeClientPortal(sent) as unknown as Record<string, unknown>;
    for (const k of ['trail', 'hit', 'mtsPrevDist', 'motion']) expect(kept[k], k).toEqual(sent[k]);
    expect(JSON.stringify(sent).length).toBeLessThan(CLIENT_PREWORLD_MAX_BODY / 2);
    const junk = sanitizeClientPortal({
      ...sent, trail: [[1, 2, 3, 4], [1, 2], 'Bob', [5, 'x', 1e9, 900], ...Array(9).fill([1, 1, 1, 1])],
      hit: [5, 'Bob the Player', true, 1, 7], mtsPrevDist: 'far', motion: 0x44000007,
    }) as unknown as Record<string, unknown>;
    expect(junk).toMatchObject({ hit: null, mtsPrevDist: null, motion: null });
    expect((junk.trail as unknown[]).slice(0, 2)).toEqual([[1, 2, 3, 4], [5, null, null, null]]);
    expect((junk.trail as unknown[]).length).toBeLessThanOrEqual(5);
    // A player's wcid is never kept, whatever the page said; an older page has none of the four.
    expect((sanitizeClientPortal({ ...sent, hit: [5, 'player', false, 1, 1] }) as unknown as Record<string, unknown>).hit).toEqual([5, 'player', false, 1, null]);
    const old = { ...sent }; for (const k of ['trail', 'hit', 'mtsPrevDist', 'motion']) delete old[k];
    expect(sanitizeClientPortal(old)).toMatchObject({ trail: null, hit: null, mtsPrevDist: null, motion: null });
  });
});

/**
 * TELEM.unasked-move-hit-object (2026-12-24) — `hitAt`: the object behind the hit and where the body stood.
 * OBS.ac1999-blips-after-portal: prod 2026-12-24, AC1999, block 0xDA56: forward held, our body still for 4 s on `static`
 * while the server's copy ran 33.8 m. The offline sweep's only such place is a notch between two scenery pieces.
 */
describe('portal_unasked_move — hitAt', () => {
  const CELL = 0xda560038, X0 = 0xda * 192, Y0 = 0x56 * 192;
  const TRUNK = 0x02000111, ROCK = 0x02000222;
  const model = (objId: number, shape: Partial<ObjectPhysicsModel>): ObjectPhysicsModel => ({
    objId, parts: [], hasPhysicsBSP: false, cylSpheres: [], spheres: [], sortingSphere: { origin: { x: 0, y: 0, z: 0 }, radius: 1 }, ...shape,
  });
  const upright = { w: 1, x: 0, y: 0, z: 0 };
  /** The two pieces at their places and sizes, on level ground. */
  function world(which: 'both' | 'trunk' | 'rock') {
    const col = new DungeonCollision();
    if (which !== 'rock') addObjectCollision(col, (k, i) => collisionKey.scenery(0xda56ffff, 73, k, i), model(TRUNK, { cylSpheres: [{ origin: { x: 0, y: 0, z: 0 }, radius: 1.304, height: 7.67 }] }), { x: 153.71, y: 181.20, z: 0 }, upright, 1, X0, Y0);
    if (which !== 'trunk') addObjectCollision(col, (k, i) => collisionKey.scenery(0xda56ffff, 99, k, i), model(ROCK, { spheres: [{ origin: { x: 0, y: 0, z: 0 }, radius: 2.45 }] }), { x: 157.80, y: 181.77, z: 0.55 }, upright, 1, X0, Y0);
    return col;
  }
  /** Forward held on `deg` for `s` seconds at 9 m/s, 60 fps, through the shipped movement step, reported as main.ts reports it. */
  function press(col: DungeonCollision, r: PortalUseReporter | null, clock: { t: number }, deg: number, s: number) {
    const w: MovementServices = {
      terrain: { isWalkable: () => true, getHeightAt: () => 0, getTriangleNormalAt: () => ({ x: 0, y: 1, z: 0 }) },
      water: { blockWaterTypeAt: () => null }, dungeonCollision: null, outdoorCollision: col, creatureObstacles: null,
      defaultPlayerRadius: 0.48, slide: { slidingNormal: null }, edgeSlide: true, stepDownHeight: 0.6,
    };
    let x = X0 + 154.96 - 2 * Math.sin(deg * Math.PI / 180), z = Y0 + 182.49 - 2 * Math.cos(deg * Math.PI / 180), stillMs = 0;
    const dt = 1 / 60, mx = Math.sin(deg * Math.PI / 180) * 9 * dt, mz = Math.cos(deg * Math.PI / 180) * 9 * dt;
    for (let i = 0; i < s * 60; i++) {
      clock.t += 1000 * dt;
      col.blockedBy = null;
      const sliding = w.slide!.slidingNormal !== null;
      const m = stepPlayerMovement({ x, z, floorY: 0, inDungeon: false, airborne: false }, mx, mz, dt, w);
      const key = col.blockedBy as string | null;
      r?.bodyStep(key, Math.hypot(mx - (m.x - x), mz - (m.z - z)), sliding, false, key === null ? null : col.sourceObjectId(key), m.x, m.z);
      stillMs = Math.hypot(m.x - x, m.z - z) < 1e-4 ? stillMs + 1000 * dt : 0;
      x = m.x; z = m.z;
    }
    return { x: x - X0, y: z - Y0, stillMs };
  }

  it('the notch holds the body as retail physics does, either piece alone does not, and the event names the piece and the place', () => {
    const x = rig('ac1999');
    x.r.positionSent(serverFramePoint(CELL, 154, 184, 21), { cell: CELL, kind: 'mts', contact: true, motion: 'fr' });
    const held = press(world('both'), x.r, x.clock, 145, 5);
    expect(held.stillMs).toBeGreaterThan(4000);
    expect(held.x).toBeCloseTo(154.96, 0);
    expect(held.y).toBeCloseTo(182.49, 0);
    x.r.serverMoved('blip', serverFramePoint(0xda56003f, 174, 154, 20), { indoors: false, cell: 0xda56003f });
    const e = JSON.parse(x.bodies[x.bodies.length - 1]) as PortalUnaskedMoveEvent;
    expect(e.hit).toEqual([0, 'static', false, null, null]);
    expect([TRUNK, ROCK]).toContain(e.hitAt![0]);
    expect(e.hitAt![1]).toBeCloseTo(held.x, 2);
    expect(e.hitAt![2]).toBeCloseTo(held.y, 2);
    expect(sanitizeClientPortal(e as unknown as Record<string, unknown>)).toMatchObject({ hit: e.hit, hitAt: e.hitAt });
    for (const one of ['trunk', 'rock'] as const) expect(press(world(one), null, { t: 0 }, 145, 5).stillMs, one).toBe(0);
  });

  it('names a room by its EnvCell and a static by its model, never a server object; a removed source is forgotten', () => {
    const col = world('trunk');
    const key = collisionKey.scenery(0xda56ffff, 73, 'c', 0);
    expect(col.sourceObjectId(key)).toBe(TRUNK);
    expect(col.sourceObjectId(0x01aa0105)).toBe(0x01aa0105);
    col.removeKey(key);
    expect(col.sourceObjectId(key)).toBeNull();
    const [creature] = addCreatureObstacles(col, [{ guid: DRUDGE, setupId: TRUNK, worldX: 0, worldY: 0, worldZ: 0, quat: upright, scale: 1, physicsState: 0 } as never],
      () => model(TRUNK, { spheres: [{ origin: { x: 0, y: 0, z: 0 }, radius: 1 }] }));
    expect(creature).toContain('creature:');
    expect(col.sourceObjectId(creature)).toBeNull();
  });

  it('a slide keeps the object and follows the body; terrain has none; no hit or no cell sent gives none', () => {
    const h = new LastHit();
    expect(h.place(0, CELL)).toBeNull();
    h.step(0, 'sc:1:2:c0', 0.1, false, false, null, TRUNK, X0 + 10, Y0 + 20);
    h.step(16, null, 0.1, true, false, null, null, X0 + 10.5, Y0 + 20);
    expect(h.place(16, CELL)).toEqual([TRUNK, 10.5, 20]);
    expect(h.place(16, null)).toBeNull();
    h.step(32, null, 0.1, false, false, null, null, X0 + 11, Y0 + 20);
    expect(h.place(32, CELL)).toEqual([null, 11, 20]);
    expect(h.place(20_000, CELL)).toBeNull();
    h.clear();
    expect(h.place(32, CELL)).toBeNull();
  });

  it('the bridge drops junk and takes an older page without the field', () => {
    const kept = (hitAt: unknown): unknown => (sanitizeClientPortal({ outcome: 'portal_unasked_move', via: 'blip', hitAt }) as unknown as { hitAt: unknown }).hitAt;
    expect(kept([TRUNK, 1.234, 5])).toEqual([TRUNK, 1.23, 5]);
    expect(kept(['Bob', 1, 5])).toEqual([null, 1, 5]);
    for (const bad of [undefined, 'Bob', [1, 2], [TRUNK, 'x', 5], [TRUNK, 1, 1e9]]) expect(kept(bad)).toBeNull();
  });
});

describe('BodyTrail and LastHit', () => {
  it('the ring holds the last 4 s at any frame rate, newest last', () => {
    for (const fps of [5, 30, 60, 240]) {
      const t = new BodyTrail();
      t.start(0, 0, 0);
      const end = 20_000;
      for (let now = 0; now <= end; now += 1000 / fps) t.sample(now, 0, now / 1000, 0);
      const read = t.read(end);
      expect(read).toHaveLength(5);
      expect(read[4][0]).toBeLessThan(1000 / fps + 1);
      expect(read[0][0]).toBeGreaterThan(3500);
      expect(read[0][0]).toBeLessThan(fps === 5 ? 8100 : 5000);
      for (const e of read) expect(e[1]).toBeCloseTo((end - e[0]) / 1000, 0);
    }
  });

  it('a hit goes on through a slide that no longer tests the blocker; a refused step with nothing hit is terrain or the cell', () => {
    const seen: number[] = [];
    let dying = false;
    const look = (g: number): Blocker => { seen.push(g); return { kind: 'creature', dying, offM: 0, wcid: 7 }; };
    const h = new LastHit();
    h.step(0, `creature:${DRUDGE}:c0`, 0.1, false, false, look);
    dying = true;
    h.step(16, null, 0.1, true, false, look); // same contact, re-read at most every 100 ms
    expect(h.read(16)).toEqual([0, 'creature', false, 0, 7]);
    h.step(120, null, 0.1, true, false, look);
    expect(h.read(130)).toEqual([10, 'creature', true, 0, 7]);
    expect(seen).toEqual([DRUDGE, DRUDGE]);
    h.step(200, null, 0, false, false, look); // a free step
    expect(h.read(200)![0]).toBe(80);
    h.step(300, null, 0.1, false, false, look);
    expect(h.read(300)).toEqual([0, 'terrain', false, null, null]);
    h.step(400, null, 0.1, false, true, look);
    expect(h.read(400)![1]).toBe('cell');
    h.step(500, 0x01aa0105, 0.1, false, true, look);
    expect(h.read(500)![1]).toBe('cell');
    h.step(600, `creature:9:p0`, 0.1, false, true, () => null); // gone from the object table
    expect(h.read(600)).toEqual([0, 'object', false, null, null]);
    expect(h.read(20_000)).toBeNull();
    expect(guidOfBlockerKey('cs:12:0:c0')).toBeNull();
  });

  it('the real collider names what stopped the step, and another mover\'s test leaves the name alone', () => {
    const c = new DungeonCollision();
    c.addCylinderObstacle(`creature:${DRUDGE}:c0`, 1, 0, 0.5, 0, 2);
    c.addSphereObstacle(collisionKey.scenery(HILL, 0, 's', 0), -1, 0.5, 0, 0.5);
    const from = new THREE.Vector3(0, 0, 0);
    expect(c.blockedBy).toBeNull();
    c.getAdjustedMovement(from, 0, 0.1);
    expect(c.blockedBy).toBeNull();
    c.getAdjustedMovement(from, 0.2, 0);
    expect(c.blockedBy).toBe(`creature:${DRUDGE}:c0`);
    c.withMoveState({ lastStepUp: 0, collisionNormal: null, lastShellCell: 0 }, () => c.getAdjustedMovement(from, -0.2, 0));
    c.withBody({ radius: 0.5, height: 1, stepUpHeight: 0.1, sphereRadius: 0.48, sphereHeights: [0.475, 1.35], cell: 0 } as never, () => c.getAdjustedMovement(from, -0.2, 0));
    expect(c.blockedBy).toBe(`creature:${DRUDGE}:c0`);
    c.getAdjustedMovement(from, -0.2, 0);
    expect(c.blockedBy).toBe(collisionKey.scenery(HILL, 0, 's', 0));
  });
});

/**
 * TELEM.unasked-move-landing (2026-12-25) — `land`, `sentNearMs`, `sentNearDist`: where the server put the player and
 * when we had last sent a position there. Prod, a GDL-family Dark Majesty server, dungeon block 0x0283: PlayerTeleports
 * 1-8 m straight back in the same cell, from a fixed destination or from the server putting the player back.
 */
describe('portal_unasked_move — land, sentNearMs, sentNearDist', () => {
  const ROOM = 0x02830108, NEXT_ROOM = 0x02830131;
  const run = (era = 'classic-dereth-1-0') => {
    const x = rig(era);
    const sent = (cell: number, px: number, py: number, pz: number, kind: 'ap' | 'mts' = 'ap'): void =>
      x.r.positionSent(serverFramePoint(cell, px, py, pz), { cell, kind, contact: true });
    const last = (): PortalUnaskedMoveEvent => JSON.parse(x.bodies[x.bodies.length - 1]) as PortalUnaskedMoveEvent;
    const place = (via: 'tp' | 'blip' | 'recreate', cell: number, px: number, py: number, pz: number): PortalUnaskedMoveEvent => {
      const n = x.bodies.length;
      if (via === 'tp') x.r.teleported();
      x.r.serverMoved(via, serverFramePoint(cell, px, py, pz), { indoors: true, cell });
      expect(x.bodies.length).toBe(n + 1);
      return last();
    };
    /** Six positions 200 ms apart, 1.5 m apart, running south from y -80 (a dungeon's local y is negative). */
    const south = (): void => { for (let i = 0; i < 6; i++) { sent(ROOM, 40, -80 - 1.5 * i, -6, i % 2 ? 'mts' : 'ap'); x.clock.t += 200; } };
    return { ...x, sent, place, south };
  };

  it('a landing on a spot sent 600 ms earlier: its age and distance, every via and every era', () => {
    for (const era of ['eor', 'classic-dereth-1-0', 'ac1999-retail']) {
      for (const via of ['tp', 'blip', 'recreate'] as const) {
        const x = run(era);
        x.south();
        const e = x.place(via, ROOM, 40, -84.7, -6); // the 4th send, y -84.5, 600 ms ago
        expect(e, `${era} ${via}`).toMatchObject({ via, cell: '02830108', land: [40, -84.7, -6], sentNearMs: 600, sentNearDist: 0.2 });
        expect(sanitizeClientPortal(e)).toMatchObject({ land: [40, -84.7, -6], sentNearMs: 600, sentNearDist: 0.2 });
      }
    }
  });

  it('a landing nowhere we were: null, with the landing still said; just inside and just outside 1 m', () => {
    const x = run();
    x.south();
    expect(x.place('blip', ROOM, 43, -84.5, -4.7)).toMatchObject({ land: [43, -84.5, -4.7], sentNearMs: null, sentNearDist: null });
    expect(x.place('blip', ROOM, 40, -79.05, -6)).toMatchObject({ sentNearMs: 1200, sentNearDist: 1 });
    expect(x.place('blip', ROOM, 40, -78.95, -6)).toMatchObject({ sentNearMs: null, sentNearDist: null });
    expect(x.place('blip', ROOM, 40, -84.5, -4.9)).toMatchObject({ sentNearMs: null }); // a floor up counts
  });

  it('the latest of several visits, across a cell and a landblock border', () => {
    const x = run();
    x.sent(ROOM, 40, -80, -6); x.clock.t += 1000;
    x.sent(NEXT_ROOM, 40.4, -80, -6); x.clock.t += 1000;
    x.sent(NEXT_ROOM, 50, -80, -6); x.clock.t += 100;
    expect(x.place('tp', ROOM, 40, -80, -6)).toMatchObject({ fromCell: '02830131', sentNearMs: 1100, sentNearDist: 0.4 });
    const y = run();
    y.sent(0xc98c0039, 191.8, 60, 20); y.clock.t += 300;
    expect(y.place('blip', 0xca8c0001, 0.1, 60, 20)).toMatchObject({ land: [0.1, 60, 20], sentNearMs: 300, sentNearDist: 0.3 });
  });

  it('5 s of sends are kept, up to the last one; a long stand after it does not lose it', () => {
    const x = run();
    x.sent(ROOM, 40, -80, -6); x.clock.t += 5001;
    x.sent(ROOM, 40, -90, -6); x.clock.t += 60_000;
    expect(x.place('blip', ROOM, 40, -80, -6)).toMatchObject({ sentNearMs: null });
    expect(x.place('blip', ROOM, 40, -90, -6)).toMatchObject({ sentNearMs: 60_000, sentNearDist: 0 });
    // A burst stays bounded and still finds the right send's time.
    const y = run();
    for (let i = 0; i < 400; i++) { y.sent(ROOM, 40, -80 - 2 * i, -6, 'mts'); y.clock.t += 10; }
    expect(y.place('blip', ROOM, 40, -80 - 2 * 390, -6)).toMatchObject({ sentNearMs: 100, sentNearDist: 0 });
    expect(y.place('blip', ROOM, 40, -80, -6)).toMatchObject({ sentNearMs: null });
  });

  it('an arrival, a world exit and an entry clear it; a forced position keeps it, as the contact fields', () => {
    const x = run();
    x.south();
    x.r.positionPlaced(serverFramePoint(ROOM, 40, -84.5, -6));
    expect(x.place('blip', ROOM, 40, -84.5, -6)).toMatchObject({ sentNearMs: 600 });
    x.r.teleportArrived();
    expect(x.place('blip', ROOM, 40, -84.5, -6)).toMatchObject({ sentNearMs: null, sentNearDist: null });
    x.south();
    x.r.worldLeft();
    x.r.reset();
    expect(x.place('blip', ROOM, 40, -84.5, -6)).toMatchObject({ sentNearMs: null, sentNearDist: null });
    x.south();
    x.r.reset();
    expect(x.place('blip', ROOM, 40, -84.5, -6)).toMatchObject({ sentNearMs: null, sentNearDist: null });
  });

  it('the bridge: junk is nulled, an older page still validates, no cell means no landing', () => {
    const x = run();
    x.south();
    const sent = x.place('blip', ROOM, 40, -84.5, -6) as unknown as Record<string, unknown>;
    const none = { land: null, sentNearMs: null, sentNearDist: null };
    for (const land of ['Bob', [1, 2], [1, 2, 3, 4], [1, 'x', 3], [1, 2, 1e9], { x: 1 }]) {
      expect(sanitizeClientPortal({ ...sent, land, sentNearMs: -1, sentNearDist: 40 }), JSON.stringify(land)).toMatchObject(none);
    }
    const old = { ...sent }; for (const k of Object.keys(none)) delete old[k];
    expect(sanitizeClientPortal(old)).toMatchObject({ outcome: 'portal_unasked_move', cell: '02830108', ...none });
    x.r.serverMoved('blip', serverFramePoint(ROOM, 40, -84.5, -6), { indoors: true });
    expect(JSON.parse(x.bodies[x.bodies.length - 1])).toMatchObject({ cell: null, land: null, sentNearMs: 600 });
    expect(JSON.stringify(sent).length).toBeLessThan(CLIENT_PREWORLD_MAX_BODY / 2);
    // Beside the cell, so the monitor's 700-character line keeps them.
    const keys = Object.keys(sanitizeClientPortal(sent)!);
    expect(keys.slice(keys.indexOf('cell'), keys.indexOf('cell') + 5)).toEqual(['cell', 'fromCell', 'land', 'sentNearMs', 'sentNearDist']);
  });
});

/**
 * TELEM.unasked-move-sent-path (2026-12-31) — `sent`: the last positions sent with the cell each named. Prod: a hut's room
 * (0xB59D0103, 7 m across) named from 10.9 m away; the distances alone could not be replayed.
 */
describe('portal_unasked_move — sent', () => {
  const HUT = 0xb59d0103, LAND = 0xb59d001e;
  const send = (x: ReturnType<typeof rig>, cell: number, px: number, py: number, pz: number): void =>
    x.r.positionSent(serverFramePoint(cell, px, py, pz), { cell, kind: 'ap', contact: true });
  const blip = (x: ReturnType<typeof rig>): PortalUnaskedMoveEvent => {
    x.r.serverMoved('blip', serverFramePoint(LAND, 83.4, 134.1, 56.1), { indoors: false, cell: LAND });
    return JSON.parse(x.bodies[x.bodies.length - 1]) as PortalUnaskedMoveEvent;
  };

  it('names each cell and place, oldest first, in every era, and the bridge keeps them', () => {
    for (const era of ['eor', 'classic-dereth-1-0', 'ac1999-retail']) {
      const x = rig(era);
      send(x, LAND, 91.5, 132, 56); x.clock.t += 1000;
      send(x, LAND, 83.4, 134.1, 56.1); x.clock.t += 960;
      send(x, HUT, 72.9, 137, 56); x.clock.t += 70;
      const want = [[2030, 0x1e, 91.5, 132, 56], [1030, 0x1e, 83.4, 134.1, 56.1], [70, 0x103, 72.9, 137, 56]];
      const e = blip(x);
      expect(e.sent, era).toEqual(want);
      expect(sanitizeClientPortal(e)).toMatchObject({ sent: want });
    }
  });

  it('keeps the last six, of the last 5 s', () => {
    const x = rig('eor');
    send(x, LAND, 10, 10, 56); x.clock.t += 6000;
    for (let i = 0; i < 8; i++) { send(x, LAND, 80 + i, 130, 56); x.clock.t += 100; }
    expect(blip(x).sent.map((q) => q[2])).toEqual([82, 83, 84, 85, 86, 87]);
    const y = rig('eor');
    send(y, LAND, 10, 10, 56); y.clock.t += 6000; send(y, LAND, 80, 130, 56);
    expect(blip(y).sent.map((q) => q[2])).toEqual([80]);
  });

  it('the bridge drops bad rows and a non-array', () => {
    const x = rig('eor'); send(x, LAND, 80, 130, 56);
    const e = blip(x);
    const kept = (sent: unknown): unknown => (sanitizeClientPortal({ ...e, sent } as never) as { sent: unknown }).sent;
    expect(kept([[1, 2, 3, 4], [5, null, 1, 2, 3], ['x', 1, 1, 1, 1], [7, 1, 'a', 1, 1]])).toEqual([[5, null, 1, 2, 3]]);
    expect(kept('x')).toBeNull();
  });
});
