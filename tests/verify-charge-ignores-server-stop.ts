/**
 * BUG.charge-ignores-server-stop (2026-12-23) — a server's stop ends the charge or walk it had started for us.
 *
 * Live (local GDL Dark Majesty server, ~90 ms round trip): attack, a turn key before the server's MoveToObject arrives,
 * our CancelAttack, the server's type 0 stop ~70 ms after the MoveTo: our body ran the whole 13-14 m alone.
 * Retail: MovementManager::unpack_movement @ 0x00524440 runs cancel_moveto for EVERY movement before it reads the
 * type, for the player too unless the movement is autonomous (CPhysics::SetObjectMovement @ 0x00509690).
 * AC1999: 0x00443f30, 0x004829b0, 0x004a3710.
 *
 * Real bytes through ServerObjectManager, bindPlayerServerMovement (main.ts's binding), MoveToManager and
 * CameraController, stepped at 60 fps the way main.ts's frame does.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { RUN_ANIM_SPEED, WALK_ANIM_SPEED } from '@ac/shared';
import { MotionCommand } from '../packages/renderer/src/animation/MotionCommands';
import { bindPlayerServerMovement } from '../packages/renderer/src/controllers/PlayerServerMovement';
import { MoveToManager, PLAYER_TURN_OMEGA, type MoveToHost } from '../packages/renderer/src/controllers/MoveToManager';
import { CameraController } from '../packages/renderer/src/scene/CameraController';
import { headingForYaw, yawForHeading } from '../packages/renderer/src/world/Heading';
import { HoldKey, adjustMotion, applyInterpretedMotion, readyMotion, removeInterpretedMotion } from '../packages/renderer/src/world/RemoteMotion';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager';

const ME = 0x50000001;
const MONSTER = 0x80001234;
const COMBAT = 0x3c;
const READY = 0x03;
const SWING = 0x58;
/** The target stands 16 m north. */
const FAR = 16;

function bytes(): { b: number[]; u16(v: number): void; u32(v: number): void; f32(...v: number[]): void } {
  const b: number[] = [];
  const u16 = (v: number): void => { b.push(v & 0xff, (v >>> 8) & 0xff); };
  return {
    b, u16, u32: (v) => { u16(v & 0xffff); u16(v >>> 16); },
    f32: (...v) => { b.push(...new Uint8Array(new Float32Array(v).buffer)); },
  };
}
function header(type: number, o: { autonomous?: boolean; style?: number } = {}): ReturnType<typeof bytes> {
  const w = bytes();
  w.u16(1); w.u16(1); w.b.push(o.autonomous ? 1 : 0, 0, type, 0);
  w.u16(o.style ?? COMBAT);
  return w;
}
/** A type 0 state. `forward` undefined: left out, which means Ready. */
function state(o: { forward?: number; autonomous?: boolean; style?: number } = {}): Uint8Array {
  const w = header(0, o);
  w.u32(0x1 | (o.forward === undefined ? 0 : 0x2));
  w.u16(o.style ?? COMBAT);
  if (o.forward !== undefined) w.u16(o.forward);
  while (w.b.length % 4 !== 2) w.b.push(0);
  return new Uint8Array(w.b);
}
/** MoveToObject (6) / MoveToPosition (7), a charge: CanCharge, MoveTowards, UseSpheres. */
function moveTo(type: 6 | 7 = 6, distance = 0.6): Uint8Array {
  const w = header(type);
  if (type === 6) w.u32(MONSTER);
  w.u32(0x00000001); w.f32(0, FAR, 0);
  w.u32(0x10 | 0x200 | 0x400 | 0x2 | 0x1);
  w.f32(distance, 0, 1000, 1, 15, 0, 1.5);
  return new Uint8Array(w.b);
}
/** TurnToHeading (9). */
function turnTo(heading: number): Uint8Array {
  const w = header(9);
  w.u32(0); w.f32(1, heading);
  return new Uint8Array(w.b);
}

type Step = [ms: number, act: (r: Rig) => void];
type Rig = ReturnType<typeof rig>;

function rig() {
  const cam = new CameraController(new THREE.PerspectiveCamera());
  const som = new ServerObjectManager({} as never, {} as never, { add: () => {}, remove: () => {} } as never);
  const played: string[] = [];
  som.registerAnimatedEntity(ME, { motionManager: {
    queueAction: () => { played.push('action'); }, setForwardMotion: () => true, setStanceFromId: () => true, changeStyle: () => true,
    isPlayingAction: false, currentStyleId: 0x8000003c, motion: 0,
  } } as never, true);
  const s = { x: 0, y: 0, now: 0, st: readyMotion(), unstuck: 0, ends: [] as number[] };
  cam.playerYaw = yawForHeading(0);
  const adjusted = (cmd: number, speed: number, hold: number) => adjustMotion(cmd, speed, hold, HoldKey.Run, 1.5);
  const target = (id: number) => (id === MONSTER ? { pos: { x: 0, y: FAR, z: 0 }, radius: 0.5, height: 1 } : null);
  const host: MoveToHost = {
    position: () => ({ x: s.x, y: s.y, z: 0 }), heading: () => headingForYaw(cam.playerYaw), setHeading: (h) => { cam.playerYaw = yawForHeading(h); },
    radius: () => 0.5, height: () => 1.8,
    doMotion: (c, v, h) => { const a = adjusted(c, v, h); applyInterpretedMotion(s.st, a.motion, a.speed); return 0; },
    stopMotion: (c, v, h) => { removeInterpretedMotion(s.st, adjusted(c, v, h).motion); return 0; },
    stopCompletely: () => { Object.assign(s.st, readyMotion()); },
    motionsPending: () => false, hasContact: () => true, target, onComplete: (status) => { s.ends.push(status); }, now: () => s.now / 1000,
  };
  const mgr = new MoveToManager(host);
  cam.onTakeControlFromServer = () => mgr.cancelMoveTo(); // main.ts: stopPlayerMoveTo('input')
  bindPlayerServerMovement(som, {
    moveTo: () => mgr, cancelMoveTo: () => mgr.cancelMoveTo(), unstick: () => { s.unstuck++; }, endPosture: () => {},
    loseControl: () => cam.loseControlToServer(), target,
  });
  return { cam, mgr, s, played, server: (b: Uint8Array) => som.handleMovementEvent({ guid: ME, movementData: b } as never) };
}

function play(steps: Step[], untilMs = 5000): Rig {
  const r = rig();
  const queue = [...steps].sort((a, b) => a[0] - b[0]);
  const dt = 1 / 60;
  while (r.s.now < untilMs) {
    while (queue.length && queue[0][0] <= r.s.now) queue.shift()![1](r);
    r.cam.useTime(false, r.mgr.isMovingTo());
    if (r.mgr.isMovingTo()) {
      r.mgr.useTime();
      const { st } = r.s;
      if (st.turn) r.cam.playerYaw += PLAYER_TURN_OMEGA * st.turnSpeed * dt;
      const v = st.forward === MotionCommand.RunForward ? RUN_ANIM_SPEED : st.forward === MotionCommand.WalkForward ? WALK_ANIM_SPEED : 0;
      const h = (headingForYaw(r.cam.playerYaw) * Math.PI) / 180;
      r.s.x += Math.sin(h) * v * st.forwardSpeed * dt;
      r.s.y += Math.cos(h) * v * st.forwardSpeed * dt;
    }
    r.s.now += dt * 1000;
  }
  return r;
}
const ran = (r: Rig): number => Math.hypot(r.s.x, r.s.y);
const down = (k: string): ((r: Rig) => void) => (r) => r.cam.handleKeyDown(k);
const up = (k: string): ((r: Rig) => void) => (r) => r.cam.handleKeyUp(k);
const send = (b: Uint8Array): ((r: Rig) => void) => (r) => r.server(b);

/** How each server writes the stop. ACE names Ready; GDL and AC1999 leave a Ready forward out. The AC1999 codec passes 0xF74C through. */
const STOPS: [era: string, stop: Uint8Array][] = [
  ['end of retail (ACE)', state({ forward: READY })],
  ['ClassicACE', state({ forward: READY })],
  ['Dark Majesty (GDL)', state()],
  ['AC1999', state()],
];

describe.each(STOPS)('%s: the server stops the charge it started', (_era, stop) => {
  it.each([[525, 630, 631], [564, 615, 685], [609, 638, 729]])('the live order: D at %i, MoveTo at %i, stop at %i', (key, move, halt) => {
    const r = play([[key, down('KeyD')], [move, send(moveTo())], [halt, send(stop)], [halt, send(stop)], [2100, up('KeyD')]]);
    expect(ran(r)).toBeLessThan(1.5);
    expect(r.mgr.isMovingTo()).toBe(false);
  });

  it('D after the MoveTo: the key-down itself ends it, the stop changes nothing more', () => {
    const r = play([[638, send(moveTo())], [647, down('KeyD')], [744, send(stop)]]);
    expect(ran(r)).toBeLessThan(1.5);
  });

  it('a held key takes control back once the stopped body is free, silently', () => {
    const r = play([[525, down('KeyD')], [630, send(moveTo())], [700, send(stop)]], 900);
    expect(r.cam.controlledByServer).toBe(false);
    expect(r.cam.isTurningRight).toBe(true);
    expect(r.cam.consumeSilentTakeBack()).toBe(true);
  });

  it.each(['KeyW', 'KeyS', 'KeyA', 'KeyZ', 'KeyC'])('%s held from before the MoveTo', (key) => {
    expect(ran(play([[500, down(key)], [600, send(moveTo())], [670, send(stop)]]))).toBeLessThan(1.5);
  });

  it('nothing held (the key came up first), autorun, and a key released while the server moves us', () => {
    expect(ran(play([[500, down('KeyD')], [560, up('KeyD')], [600, send(moveTo())], [670, send(stop)]]))).toBeLessThan(1.5);
    expect(ran(play([[500, (r) => r.cam.toggleAutoRun()], [600, send(moveTo())], [670, send(stop)]]))).toBeLessThan(1.5);
    expect(ran(play([[500, down('KeyD')], [600, send(moveTo())], [640, up('KeyD')], [670, send(stop)]]))).toBeLessThan(1.5);
  });

  it('a walk to a position and a turn end the same way', () => {
    expect(ran(play([[600, send(moveTo(7))], [900, send(stop)]]))).toBeLessThan(2.5);
    const r = play([[600, send(turnTo(170))], [900, send(stop)]]);
    expect(headingForYaw(r.cam.playerYaw)).toBeGreaterThan(5);
    expect(headingForYaw(r.cam.playerYaw)).toBeLessThan(60);
  });

  it('two MoveTos then the stop; the stop first, then a MoveTo that is not stopped', () => {
    expect(ran(play([[600, send(moveTo())], [650, send(moveTo())], [700, send(stop)]]))).toBeLessThan(1.5);
    expect(ran(play([[500, down('KeyD')], [600, send(stop)], [601, send(moveTo())]]))).toBeGreaterThan(13);
  });
});

describe('what does not end a charge or a use-walk', () => {
  it('nothing else sent: it runs to the target and arrives, keys held from before or not', () => {
    for (const before of [[], [[500, down('KeyD')] as Step]]) {
      const r = play([...before, [600, send(moveTo())]]);
      expect(ran(r)).toBeGreaterThan(13);
      expect(r.s.ends).toEqual([0]);
    }
  });

  it('the echo of our own MoveToState (autonomous) is dropped whole, on every server', () => {
    for (const forward of [undefined, READY, 0x07]) {
      const r = play([[600, send(moveTo())], [700, send(state({ autonomous: true, forward }))]]);
      expect(ran(r)).toBeGreaterThan(13);
      expect(r.s.ends).toEqual([0]);
      expect(r.s.unstuck).toBe(1); // the MoveTo's own
    }
  });

  it('a stance change or a swing BEFORE the MoveTo leaves it alone', () => {
    const r = play([[500, send(state({ style: 0x3d }))], [550, send(state({ forward: SWING }))], [600, send(moveTo())]]);
    expect(ran(r)).toBeGreaterThan(13);
  });

  it('a repeat attack: the next MoveTo replaces the running one and is run to the end', () => {
    const r = play([[600, send(moveTo())], [1200, send(moveTo())]]);
    expect(ran(r)).toBeGreaterThan(13);
    expect(r.s.ends).toEqual([0x36, 0]);
  });
});

describe('a server motion in the middle of a move ends it, as retail (unpack_movement reads the type after cancel_moveto)', () => {
  it.each([['a swing', state({ forward: SWING })], ['a stance change', state({ style: 0x3d })], ['a turn', turnTo(0)]])('%s', (_what, b) => {
    const r = play([[600, send(moveTo())], [900, send(b)]]);
    expect(ran(r)).toBeLessThan(3);
    expect(r.s.ends[0]).toBe(0x36);
  });
});
