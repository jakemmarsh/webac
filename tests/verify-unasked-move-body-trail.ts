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
