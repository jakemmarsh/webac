/**
 * BUG.server-runs-through-what-holds-us — on the GDL family the server runs the player's body itself from the last
 * MoveToState and has no trees, so a body a tree holds is pulled through it once the copy is 10 m ahead. Drives the
 * real MovementSync against a model of that server: the copy runs at the sent commands' velocity, a message puts it
 * back on the reported position when it is under 10 m away and forces the player otherwise (Seedsow ClientEvents.cpp
 * 3062, 3216; ClassicDereth 3977; AC1999 4737).
 */
import { beforeAll, describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { smartBoxPhysicsSteps } from '@ac/shared';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { MotionManager } from '../packages/renderer/src/animation/MotionManager.js';
import { CharacterAnimController } from '../packages/renderer/src/animation/CharacterAnimController.js';
import { localSequenceStep } from '../packages/renderer/src/player/LocalSequenceStep.js';
import { sequenceRootVelocity } from '../packages/renderer/src/world/RemoteMotion.js';
import { MovementSync, type MovementState, type PlayerPosition } from '../packages/renderer/src/network/MovementSync.js';
import { ServerCopyLead, SERVER_COPY_LEAD_M, BLOCK_EDGE_STALL_MS } from '../packages/renderer/src/network/ServerCopyLead.js';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';

type Vel = { side: number; forward: number };
const STILL: Vel = { side: 0, forward: 0 };
/** What the player's keys are and what the body does with them, over time (ms). */
interface Step { until: number; keys?: Partial<MovementState>; cmd?: Vel; body?: Vel; turnRate?: number; onGround?: boolean; waiting?: boolean; /** Face this way at once, with no turn command (mouse-look, an agent's walk). */ face?: number }
interface Run { sim?: boolean; /** The copy drops a heading sent from the place it stands on (BUG.server-copy-keeps-old-heading). */ drops?: boolean; /** Put into another landblock, the copy stands for this long (BUG.server-copy-stalls-at-block-edge). */ stall?: number; hz?: number; dts?: number[]; latency?: number | ((n: number) => number); steps: Step[] }

const world = (v: Vel, yaw: number) => ({
  x: -Math.sin(yaw) * v.forward - Math.cos(yaw) * v.side, z: -Math.cos(yaw) * v.forward + Math.sin(yaw) * v.side,
});

function play({ sim = true, drops = true, stall = 0, hz = 60, dts, latency = 50, steps }: Run) {
  let seq = 0;
  let cmd: Vel = STILL;
  let omega = 0; // the turn command's rate, rad/s
  const sync = new MovementSync({ sendMessage: () => {} } as never, () => ++seq, () => seq);
  sync.commandVelocity = () => (sim ? cmd : null);
  const wire: Array<{ at: number; kind: 'ap' | 'mts'; x: number; z: number; yaw: number; cmd: Vel; omega: number }> = [];
  const body = { x: 100, z: 100 };
  let yaw = 0, t = 0, n = 0;
  const sent = { ap: 0, mts: 0, lead: 0 };
  sync.onPositionSent = (f) => {
    sent[f.kind]++;
    if (f.copyLead) sent.lead++;
    const at = t + (typeof latency === 'number' ? latency : latency(n++));
    wire.push({ at: Math.max(at, wire.at(-1)?.at ?? 0), kind: f.kind, x: body.x, z: body.z, yaw, cmd, omega }); // ordered delivery
  };
  // The server's copy.
  const copy = { x: 100, z: 100, yaw: 0, cmd: STILL, omega: 0 };
  let forces = 0, worst = 0, stalledTill = 0, copyBlock = '0,0';
  const block = (p: { x: number; z: number }) => `${Math.floor(p.x / 192)},${Math.floor(p.z / 192)}`;
  const keys0: MovementState = { forward: false, backward: false, turnLeft: false, turnRight: false, strafeLeft: false, strafeRight: false, running: true };
  const pos = (s: Step): PlayerPosition => ({
    worldX: body.x, worldZ: body.z, groundY: 10, playerYaw: yaw, landblock: 0, localX: 0, localY: 0, localZ: 0,
    inDungeon: false, onGround: s.onGround !== false, waiting: s.waiting,
  });
  let i = 0;
  for (const s of steps) {
    if (s.face !== undefined) yaw = s.face;
    while (t < s.until) {
      const dt = dts ? dts[i++ % dts.length] : 1000 / hz;
      // The server runs on in 5 ms steps, taking messages as they land.
      for (let u = 0; u < dt; u += 5) {
        const h = Math.min(5, dt - u);
        while (wire.length && wire[0].at <= t + u) {
          const m = wire.shift()!;
          const d = Math.hypot(copy.x - m.x, copy.z - m.z);
          worst = Math.max(worst, d);
          if (d >= 10) forces++;
          if (!drops || d >= 0.0002) copy.yaw = m.yaw;
          copy.x = m.x; copy.z = m.z; // (a force moves the player instead: they agree again either way)
          if (m.kind === 'mts') { copy.cmd = m.cmd; copy.omega = m.omega; }
        }
        copy.yaw += copy.omega * h / 1000;
        const v = s.onGround === false || t + u < stalledTill ? { x: 0, z: 0 } : world(copy.cmd, copy.yaw);
        copy.x += v.x * h / 1000; copy.z += v.z * h / 1000;
        if (block(copy) !== copyBlock) { copyBlock = block(copy); stalledTill = t + u + stall; }
      }
      t += dt;
      omega = s.turnRate ?? 0;
      yaw += omega * dt / 1000;
      const b = world(s.body ?? s.cmd ?? STILL, yaw);
      body.x += b.x * dt / 1000; body.z += b.z * dt / 1000;
      cmd = s.cmd ?? STILL;
      sync.update({ ...keys0, ...s.keys }, pos(s), t);
    }
  }
  return { forces, worst, ...sent, perMin: Math.round((sent.ap + sent.mts) / (t / 60_000)) };
}

const W = { forward: true };
const run = (speed: number): Vel => ({ side: 0, forward: speed });
/** Run a second, `held` 5 s with `body` for a velocity, let go. */
const heldRun = (speed: number, body: Vel): Step[] => [
  { until: 1000, keys: W, cmd: run(speed) },
  { until: 6000, keys: W, cmd: run(speed), body },
  { until: 8000, keys: {}, cmd: STILL },
];
const UNEVEN = [16, 33, 7, 50, 16, 100, 8, 16, 120, 33];

describe('BUG.server-runs-through-what-holds-us: the server never gets 10 m ahead of a held body', () => {
  for (const speed of [4, 8, 18]) {
    for (const [name, clock] of [['30 Hz', { hz: 30 }], ['60 Hz', { hz: 60 }], ['144 Hz', { hz: 144 }], ['uneven frames', { dts: UNEVEN }]] as const) {
      for (const latency of [50, 200, 400]) {
        it(`held still at ${speed} m/s, ${name}, ${latency} ms`, () => {
          const r = play({ ...clock, latency, steps: heldRun(speed, STILL) });
          expect(r.forces).toBe(0);
          expect(r.worst).toBeLessThan(8);
          expect(r.lead).toBeGreaterThan(0);
          // Bounded by speed / 4 m, and only while held.
          expect(r.lead).toBeLessThanOrEqual(Math.ceil(5 * speed / SERVER_COPY_LEAD_M));
        });
      }
    }
  }

  it('is forced without it (the bug)', () => {
    const r = play({ sim: false, steps: heldRun(8, STILL) });
    expect(r.forces).toBeGreaterThan(0);
    expect(r.worst).toBeGreaterThan(30);
    expect(r.lead).toBe(0);
  });

  it('a slow slide along a wall at 18 m/s: 1 s of it is already past 10 m', () => {
    const slide = { side: 0.6, forward: 0.3 };
    expect(play({ sim: false, steps: heldRun(18, slide) }).forces).toBeGreaterThan(0);
    const r = play({ steps: heldRun(18, slide) });
    expect(r.forces).toBe(0);
    expect(r.worst).toBeLessThan(8);
  });

  it('100 ms of latency jitter at 18 m/s still leaves no force', () => {
    const r = play({ latency: (n) => 60 + (n * 37) % 100, steps: heldRun(18, STILL) });
    expect(r.forces).toBe(0);
  });

  it('a stand with no motion mid-run (BUG.forward-held-body-stands), then running on', () => {
    const steps: Step[] = [
      { until: 2000, keys: W, cmd: run(9) }, { until: 5500, keys: W, cmd: run(9), body: STILL },
      { until: 8000, keys: W, cmd: run(9) }, { until: 9000, keys: {}, cmd: STILL },
    ];
    expect(play({ sim: false, steps }).forces).toBeGreaterThan(0);
    expect(play({ steps }).forces).toBe(0);
  });

  it('backing and strafing into something', () => {
    for (const [keys, cmd] of [[{ backward: true }, { side: 0, forward: -5 }], [{ strafeLeft: true }, { side: -4, forward: 0 }]] as const) {
      const r = play({ steps: [{ until: 6000, keys, cmd, body: STILL }, { until: 7000, keys: {}, cmd: STILL }] });
      expect(r.forces).toBe(0);
      expect(r.lead).toBeGreaterThan(0);
    }
  });
});

describe('BUG.server-copy-keeps-old-heading: stand, face elsewhere, run', () => {
  /** The key press sends from where we stand, before the first step. */
  const press = (speed: number, until: number): Step => ({ until, keys: W, cmd: run(speed), body: STILL });
  /** Run north-south first, so the copy has a heading; then the prod shape: a second's run another way, and stop. */
  const turnAndRun = (face: number, speed = 9, wait = 300): Step[] => [
    { until: 1000, keys: W, cmd: run(speed) }, { until: 4000 },
    { until: 4000 + wait, face }, press(speed, 4020 + wait), { until: 5000 + wait, keys: W, cmd: run(speed) }, { until: 7000 + wait },
  ];

  it('is forced when only the sent heading is followed (the bug), and not on a server that takes the heading', () => {
    expect(play({ sim: false, steps: turnAndRun(Math.PI) }).forces).toBeGreaterThan(0);
    expect(play({ sim: false, drops: false, steps: turnAndRun(Math.PI) }).forces).toBe(0);
  });

  it.each([1, 1.6, 2.4, Math.PI, -2])('faced %s rad away: one position early in the run, no force', (face) => {
    for (const speed of [4.5, 9, 18]) for (const latency of [50, 200]) {
      const r = play({ latency, steps: turnAndRun(face, speed) });
      expect(r.forces).toBe(0);
      expect(r.worst).toBeLessThan(8);
      expect(r.lead).toBeLessThanOrEqual(1);
    }
    expect(play({ steps: turnAndRun(face) }).lead).toBe(1);
  });

  it('a heading faced and reported before the last one counts too (either may have been dropped)', () => {
    const steps: Step[] = [
      { until: 1000, keys: W, cmd: run(9) }, { until: 4000 }, { until: 7000, face: Math.PI }, { until: 7200, face: 0.05 }, press(9, 7220),
      { until: 8200, keys: W, cmd: run(9) }, { until: 9000 },
    ];
    const r = play({ steps });
    expect(r.forces).toBe(0);
    expect(r.lead).toBe(1);
  });

  it('turned with the keys, the copy turned too: nothing extra', () => {
    const r = play({ steps: [
      { until: 1000, keys: W, cmd: run(9) }, { until: 3000 }, { until: 4000, keys: { turnRight: true }, turnRate: -2.4 },
      { until: 6000, keys: W, cmd: run(9) }, { until: 7000 },
    ] });
    expect(r.forces).toBe(0);
    expect(r.lead).toBe(0);
  });

  it('turned by mouse while running, the next position settles it: nothing extra after the first', () => {
    const steps: Step[] = [{ until: 2000, keys: W, cmd: run(9) }];
    for (let k = 1; k <= 10; k++) steps.push({ until: 2000 + k * 1000, keys: W, cmd: run(9), face: k * 0.3 });
    expect(play({ steps }).forces).toBe(0);
  });
});

describe('BUG.server-copy-stalls-at-block-edge: running over a landblock edge', () => {
  const over = (speed: number): Step[] => [{ until: 25_000, keys: W, cmd: run(speed) }, { until: 27_000 }];

  it('is forced at a fast run without it (the bug)', () => {
    expect(play({ sim: false, stall: 1700, steps: over(13) }).forces).toBeGreaterThan(0);
    expect(play({ sim: false, steps: over(13) }).forces).toBe(0);
  });

  it.each([4.5, 9, 13, 18])('at %s m/s: no force, extra positions only after an edge', (speed) => {
    const r = play({ stall: 1700, steps: over(speed) });
    expect(r.forces).toBe(0);
    expect(r.worst).toBeLessThan(8);
    expect(r.lead).toBeGreaterThan(0);
  });

  it('inside one block nothing extra goes out', () => {
    expect(play({ stall: 1700, steps: [{ until: 7000, keys: W, cmd: run(13) }, { until: 9000 }] }).lead).toBe(0);
  });
});

describe('BUG.server-runs-through-what-holds-us: nothing else changes', () => {
  const normal: Record<string, Step[]> = {
    'run 18 m/s': [{ until: 60_000, keys: W, cmd: run(18) }],
    'walk 2.6 m/s': [{ until: 60_000, keys: { ...W, running: false }, cmd: run(2.6) }],
    'back': [{ until: 60_000, keys: { backward: true }, cmd: { side: 0, forward: -4 } }],
    'strafe + forward': [{ until: 60_000, keys: { ...W, strafeRight: true }, cmd: { side: 4, forward: 9 } }],
    'circles, turn key held': [{ until: 60_000, keys: { ...W, turnRight: true }, cmd: run(12), turnRate: -2.4 }],
    'start and stop each second': Array.from({ length: 60 }, (_, k): Step => ({ until: (k + 1) * 1000, ...(k % 2 ? {} : { keys: W, cmd: run(10) }) })),
    'standing': [{ until: 60_000 }],
  };
  for (const [name, steps] of Object.entries(normal)) {
    it(`${name}: the same messages per minute`, () => {
      const before = play({ sim: false, steps }), after = play({ steps });
      // Only the seconds after a landblock edge may carry more (BUG.server-copy-stalls-at-block-edge).
      const v = steps.reduce((x, s) => Math.max(x, Math.hypot(s.cmd?.side ?? 0, s.cmd?.forward ?? 0)), 0);
      const edges = name.startsWith('circles') ? 0 : 2 * Math.ceil(v * 60 / 192);
      expect(after.lead).toBeLessThanOrEqual(edges * Math.ceil(v * BLOCK_EDGE_STALL_MS / 1000 / SERVER_COPY_LEAD_M));
      if (after.lead === 0) expect({ ap: after.ap, mts: after.mts }).toEqual({ ap: before.ap, mts: before.mts });
      expect(after.mts).toBe(before.mts);
      expect(after.forces).toBe(0);
    });
  }

  it('ACE / ClassicACE (no command velocity): held sends what retail sends', () => {
    const r = play({ sim: false, steps: heldRun(8, STILL) });
    expect(r.lead).toBe(0);
    expect(r.mts).toBe(2);
    expect(r.ap).toBeLessThanOrEqual(3); // the first frame, the 1 s of running, where it stopped
  });

  it('nothing goes out for it while airborne, in portal space or dead, under server control, or with a soul emote sent', () => {
    for (const held of [{ onGround: false }, { waiting: true }]) {
      const r = play({ steps: [{ until: 1000, keys: W, cmd: run(9) }, { until: 6000, keys: W, cmd: run(9), body: STILL, ...held }] });
      expect(r.lead).toBe(0);
    }
    const r = play({ steps: [{ until: 1000, keys: W, cmd: run(9) }, { until: 6000, keys: { ...W, serverControlled: true }, cmd: run(9), body: STILL }] });
    expect(r.lead).toBe(0);
  });

  it('a body ahead of its commands (a push, a fast slide) sends nothing extra', () => {
    const lead = new ServerCopyLead();
    lead.commandsSent({ side: 0, forward: 5 }, false, { worldX: 0, worldZ: 0, playerYaw: 0 }, 0);
    expect(lead.step({ worldX: 0, worldZ: -20, playerYaw: 0 }, 1000)).toBe(false);
    expect(lead.step({ worldX: 0, worldZ: -4, playerYaw: 0 }, 2000)).toBe(true);
  });

  it('runs the way CameraController.localToWorld does', () => {
    const c = CameraController.prototype.localToWorld;
    for (const yaw of [0, 0.7, 2, -2.4]) {
      const v = c.call({ playerYaw: yaw } as CameraController, 3, 9);
      const lead = new ServerCopyLead();
      lead.commandsSent({ side: 3, forward: 9 }, false, { worldX: 0, worldZ: 0, playerYaw: yaw }, 0);
      expect(lead.step({ worldX: v.x * 5, worldZ: v.z * 5, playerYaw: yaw }, 5000)).toBe(false);
      expect(lead.step({ worldX: v.x * 5 - v.x, worldZ: v.z * 5 - v.z, playerYaw: yaw }, 5000)).toBe(true);
    }
  });
});

/** The shipped player stack on the real human motion table: start / stop links and all, against the commands' average speed. */
for (const { era, portal } of [
  { era: 'Dark Majesty', portal: 'dat-sets/classic-dereth-1.0/client_portal.dat' },
  { era: 'AC1999', portal: 'dat-sets/ac1999-retail/portal.dat' },
  { era: 'end of retail (GDLE)', portal: DAT_PATHS.portal },
]) {
  describe.skipIf(!existsSync(portal))(`real motions, normal play: ${era}`, () => {
    let dat: ReturnType<typeof openDat>;
    beforeAll(() => { dat = openDat(portal); });

    /** Hold `codes` for `on` ms and release for `off`, `times` times; the messages sent. */
    function session(sim: boolean, runRate: number, codes: string[], on: number, off: number, times: number, held = false) {
      const mm = new MotionManager(dat);
      mm.loadMotionTable(0x09000001);
      mm.setDefaultStance(1);
      const anim = new CharacterAnimController(mm);
      anim.runRate = runRate;
      anim.setStance(0x8000003d);
      const cam = new CameraController(new THREE.PerspectiveCamera());
      cam.runRate = runRate;
      cam.sequenceStep = (dt, st) => localSequenceStep({ motionManager: mm, update: (d, m) => mm.update(d, m) }, dt, st);
      cam.rootMotion = (st) => sequenceRootVelocity(mm.activeMotionTable!, mm.currentStyleId, st, (id) => mm.loadAnimation(id));
      let seq = 0, t = 0;
      const sync = new MovementSync({ sendMessage: () => {} } as never, () => ++seq, () => seq);
      sync.commandVelocity = () => (sim ? cam.motionVelocity() : null);
      const stuck = { x: 0, z: 0 };
      const go = (ms: number): void => {
        for (const end = t + ms; t < end - 1e-6; t += 1000 / 60) {
          const b = cam.camera.position.clone();
          for (const s of smartBoxPhysicsSteps(1 / 60, false, false)) cam.update(s);
          if (held) { stuck.x += cam.camera.position.x - b.x; stuck.z += cam.camera.position.z - b.z; }
          cam.useTime(anim.motionsPending, false);
          anim.update(1 / 60, cam);
          sync.update({
            forward: cam.isMovingForward, backward: cam.isMovingBackward, turnLeft: cam.isTurningLeft, turnRight: cam.isTurningRight,
            strafeLeft: cam.isStrafingLeft, strafeRight: cam.isStrafingRight, running: cam.isRunning, runToggle: cam.runToggle,
            serverControlled: cam.controlledByServer, movementEvent: cam.movementEvents,
          }, {
            worldX: cam.camera.position.x - stuck.x + 90, worldZ: cam.camera.position.z - stuck.z + (codes.includes('KeyS') ? 20 : 170) /* clear of a landblock edge */, groundY: 10, playerYaw: cam.playerYaw,
            landblock: 0, localX: 0, localY: 0, localZ: 0, inDungeon: false, onGround: true,
          }, t);
        }
      };
      go(500);
      for (let i = 0; i < times; i++) { for (const c of codes) cam.handleKeyDown(c); go(on); for (const c of codes) cam.handleKeyUp(c); go(off); }
      return { mts: sync.moveToStatesSent, ap: sync.autonomousPositionsSent, lead: sync.copyLeadPositionsSent };
    }

    for (const rate of [1, 2.15, 4.5]) {
      it.each([
        ['forward', ['KeyW']], ['back', ['KeyS']], ['strafe', ['KeyC']], ['forward + strafe', ['KeyW', 'KeyC']], ['forward + turn', ['KeyW', 'KeyD']],
      ])(`run rate ${rate}, %s: no extra position, long holds or taps`, (_n, codes) => {
        for (const [on, off, times] of [[8000, 1000, 1], [700, 400, 8], [150, 150, 10]] as const) {
          const before = session(false, rate, codes, on, off, times), after = session(true, rate, codes, on, off, times);
          expect(after).toEqual(before);
        }
      });
      it(`run rate ${rate}: held, the positions go out`, () => {
        expect(session(false, rate, ['KeyW'], 5000, 500, 1, true).lead).toBe(0);
        const n = session(true, rate, ['KeyW'], 5000, 500, 1, true).lead;
        expect(n).toBeGreaterThanOrEqual(Math.floor(5 * 4 * rate / SERVER_COPY_LEAD_M) - 2);
        expect(n).toBeLessThanOrEqual(5 * 4 * rate / SERVER_COPY_LEAD_M);
      });
    }
  });
}
