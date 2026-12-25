/**
 * BUG.step-up-needs-long-frame — whether the body climbs a ledge must not depend on the display's frame rate.
 *
 * Retail moves the player once 1/30 s or more has built up (CPhysics::UseTime @ 00509950, update_object @ 00515d10) as
 * one transition, and a step up needs that transition to reach far enough over the ledge. We move every frame, so on a
 * fast display the body stood before ledges retail climbs. player/RetailQuantum.ts tries a held update again whole.
 * BUG.leaning-wall-slide-stalls and BUG.walk-off-speed-by-frame-rate came out of the same comparison.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { DAT_PATHS } from './_harness/dat.js';
import type { DungeonNav } from './_harness/dungeonNav.js';
import { moveInQuantum, newQuantum, type QuantumState } from '../packages/renderer/src/player/RetailQuantum.js';
import { jumpLaunchVelocity, walkOffVelocity } from '../packages/renderer/src/player/JumpLaunch.js';
import { probeWalk, pressOn } from '../packages/renderer/src/agent/probeWalk.js';

/** A ledge at x = 1 that only a step of `need` m or more gets over; a wall at x = 3. */
function ledge(need: number) {
  const marks = { lastStepUp: 0, collisionNormal: null as { x: number; z: number } | null };
  const slide = { slidingNormal: null as { x: number; z: number } | null };
  let calls = 0;
  const move = (from: { x: number; z: number }, dx: number, dz: number) => {
    calls++;
    marks.lastStepUp = 0; marks.collisionNormal = null;
    const to = from.x + dx;
    if (from.x < 1 && to >= 1) {
      if (dx < need) { marks.collisionNormal = { x: -1, z: 0 }; slide.slidingNormal = { x: -1, z: 0 }; return { x: from.x, z: from.z + dz }; }
      marks.lastStepUp = 0.5;
    }
    if (to > 3) { marks.collisionNormal = { x: -1, z: 0 }; return { x: from.x, z: from.z + dz }; }
    return { x: to, z: from.z + dz };
  };
  return { marks, slide, move, calls: () => calls };
}

describe('moveInQuantum', () => {
  const run = (frames: number[], speed: number, need: number, seconds: number) => {
    const w = ledge(need), q: QuantumState = newQuantum();
    let p = { x: 0.9, z: 0 }, t = 0, i = 0;
    while (t < seconds - 1e-9) {
      const dt = frames[i++ % frames.length]!;
      const before = p.x;
      p = moveInQuantum(q, w.slide, w.marks, { ...p, floorY: 0, inDungeon: false }, speed * dt, 0, dt, (f, dx, dz) => w.move(f, dx, dz));
      t += dt;
      expect(p.x - 0.9, 'never farther than asked for').toBeLessThanOrEqual(speed * t + 1e-9);
      expect(p.x, 'never back').toBeGreaterThanOrEqual(before);
    }
    return { ...p, ...w };
  };

  it.each([30, 60, 120, 144, 240])('a ledge a 1/30 s step climbs is climbed at %i Hz', (hz) => {
    expect(run([1 / hz], 8, 0.2, 0.2).x).toBeGreaterThan(1);
  });

  it.each([30, 60, 120, 144, 240])('a ledge a 1/30 s step does not climb stays unclimbed at %i Hz', (hz) => {
    expect(run([1 / hz], 4, 0.3, 1).x).toBeLessThan(1);
  });

  it('a wall is no step up: the update is not repeated through it, and the frame\'s own marks stay', () => {
    const w = ledge(0.01), q = newQuantum();
    w.slide.slidingNormal = null;
    let p = { x: 2.95, z: 0 };
    for (let i = 0; i < 8; i++) p = moveInQuantum(q, w.slide, w.marks, { ...p, floorY: 0, inDungeon: false }, 0.07, 0.01, 1 / 120, (f, dx, dz) => w.move(f, dx, dz));
    expect(p.x).toBe(2.95);
    expect(p.z).toBeCloseTo(0.08, 9);
    expect(w.marks.collisionNormal).toEqual({ x: -1, z: 0 });
    expect(w.marks.lastStepUp).toBe(0);
  });

  it('a longer step that only gets past something, without stepping up, is not kept', () => {
    // Held under 0.1 m, through at 0.2: a corner a long step would skip.
    const marks = { lastStepUp: 0.5, collisionNormal: null }, slide = { slidingNormal: null }, q = newQuantum();
    const move = (from: { x: number; z: number }, dx: number) => ({ x: dx < 0.1 ? from.x : from.x + dx, z: from.z });
    let p = { x: 0, z: 0 };
    for (let i = 0; i < 12; i++) p = moveInQuantum(q, slide, marks, { ...p, floorY: 0, inDungeon: false }, 0.05, 0, 1 / 120, move);
    expect(p.x).toBe(0);
  });

  it('an unheld move is one transition a frame, exactly as asked', () => {
    const w = ledge(0), q = newQuantum();
    let p = { x: -5, z: 0 };
    for (let i = 0; i < 12; i++) p = moveInQuantum(q, w.slide, w.marks, { ...p, floorY: 0, inDungeon: false }, 0.05, 0.02, 1 / 120, (f, dx, dz) => w.move(f, dx, dz));
    expect(w.calls()).toBe(12);
    expect(p.x).toBeCloseTo(-4.4, 9);
  });

  it('a body something else moved begins a new update: it is never put back where the old one began', () => {
    const w = ledge(0.2), q = newQuantum();
    const at = (x: number, z: number) => ({ x, z, floorY: 0, inDungeon: false });
    moveInQuantum(q, w.slide, w.marks, at(0.9, 0), 0.12, 0, 1 / 60, (f, dx, dz) => w.move(f, dx, dz));
    const r = moveInQuantum(q, w.slide, w.marks, at(0.9, 50), 0.12, 0, 1 / 60, (f, dx, dz) => w.move(f, dx, dz));
    expect(r).toEqual({ x: 0.9, z: 50 });
  });
});

describe('walkOffVelocity (get_leave_ground_velocity @ 005280c0 without a jump)', () => {
  const input = (side: number, forward: number) => ({ stateVelocity: () => ({ side, forward }), localToWorld: (s: number, f: number) => ({ x: s, z: f }) });
  it('is the commands\' velocity, a jump\'s without the lift, whatever the frame moved', () => {
    expect(walkOffVelocity(input(1, 8), null, { x: 3, z: 3 })).toEqual({ x: 1, z: 8 });
    expect(walkOffVelocity(input(1, 8), null, null)).toEqual(jumpLaunchVelocity(input(1, 8), 0).world);
  });
  it('is the server MoveTo\'s motion while one moves the body', () => {
    expect(walkOffVelocity(input(0, 0), { x: 0, y: 4.5 }, null)).toEqual({ x: 0, z: 4.5 });
  });
  it('with no command, the body\'s own (a landing\'s coast), else none', () => {
    expect(walkOffVelocity(input(0, 0), null, { x: 3, z: -2 })).toEqual({ x: 3, z: -2 });
    expect(walkOffVelocity(input(0, 0), null, null)).toEqual({ x: 0, z: 0 });
  });
});

describe('the walk\'s probe', () => {
  it('climbs what the body climbs, and ends at a wall and at a drop', () => {
    const w = ledge(0.2);
    const body = {
      step: (x: number, z: number, floorY: number, dx: number, dz: number, dt: number, quantum: QuantumState) =>
        moveInQuantum(quantum, w.slide, w.marks, { x, z, floorY, inDungeon: false }, dx, dz, dt, (f, mx, mz) => w.move(f, mx, mz)),
      ground: (_x: number, _z: number, x: number) => (x < -4 ? -9 : 0),
      stepDown: 0.6,
    };
    expect(probeWalk(body, { x: 0.5, z: 0 }, { x: 2, z: 0 }, 0, 8 / 60, 8).x).toBeCloseTo(2, 1);
    expect(probeWalk(body, { x: 2, z: 0 }, { x: 9, z: 0 }, 0, 8 / 60, 8).x).toBeLessThanOrEqual(3);
    expect(probeWalk(body, { x: -3, z: 0 }, { x: -9, z: 0 }, 0, 8 / 60, 8).x).toBeGreaterThanOrEqual(-4);
    // At a walk the same ledge holds it, as it holds the body.
    expect(probeWalk(body, { x: 0.5, z: 0 }, { x: 2, z: 0 }, 0, 3 / 60, 3).x).toBeLessThan(1);
  });

  it('pressOn creeps on where one probe ends; stops when nothing moves, and on another floor', () => {
    const creep = (from: { x: number; y: number; z: number }) => ({ x: from.x + 0.05, y: from.y, z: from.z });
    const at = { x: 0, y: 0, z: 0 };
    expect(pressOn(creep, at, () => ({ x: 9, y: 0 }), (p) => p.x > 0.6)!.x).toBeCloseTo(0.65, 6);
    expect(pressOn((f) => f, at, () => ({ x: 9, y: 0 }), (p) => p.x > 0.6)).toBeNull();
    expect(pressOn((f) => ({ ...creep(f), z: 3 }), at, () => ({ x: 9, y: 0 }), () => true)).toBeNull();
  });
});

describe.skipIf(!existsSync(DAT_PATHS.cell) || !existsSync(DAT_PATHS.portal))('real cells: the end of a run does not depend on the frame rate', () => {
  let nav: DungeonNav;
  beforeAll(async () => {
    const { dungeonNav } = await import('./_harness/dungeonNav.js');
    nav = await dungeonNav(0xa9b30000, { statics: true, surface: true, bodySpeed: 8 });
  }, 120_000);

  /** 0.75 s of an 8 m/s run on compass `deg`, the body moved by whole animation frames as live. */
  const run = (x: number, y: number, z: number, deg: number, hz: number) => {
    const bx = 0xa9 * 192, by = 0xb3 * 192, a = (deg * Math.PI) / 180, C = 4 / 30;
    const slide = { slidingNormal: null, quantum: newQuantum() };
    let p = { x: bx + x, y: by + y, z }, done = 0;
    for (let i = 1; i <= Math.round(hz * 0.75); i++) {
      const owed = Math.floor((i / hz) * 60 + 1e-6), m = (owed - done) * C; done = owed;
      p = nav.stepBody(p, Math.sin(a) * m, Math.cos(a) * m, 1 / hz, slide);
    }
    return { x: p.x - bx, y: p.y - by, z: p.z };
  };

  it.each([60, 120, 144, 240])('over the scriveners\' 0.8 m plinth at %i Hz', (hz) => {
    // From clear floor: retail's port crosses it with every 1/30 and 1/20 s step.
    const e = run(180.7, 88, 116, 180, hz);
    expect(e.y).toBeLessThan(87);
  });
});
