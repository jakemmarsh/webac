/**
 * OBS.ac1999-blips-after-portal — the motion state we report after an arrival is the one our body performs.
 *
 * Local repro (AC1999 server, VERBOSE, 2026-12-22): forward held through three @teleloc. Each arrival's
 * MoveToState said forward + hold-run; after the server un-hid the body the client sent nothing for 5 s while
 * the server ran its copy 39 m (ClientEvents.cpp: raw_state = the MoveToState's, apply_raw_movement), and the
 * next MoveToState, from the unmoved client origin, was 39 m from the copy: a forced position.
 *
 * Retail (EoL acclient; the 1999 client is judged the same way): SmartBox::TeleportPlayer @ 0x00453910 →
 * PlayerPositionUpdated(1) @ 0x00453870 → CommandInterpreter::PlayerTeleported @ 0x006b32b0 turns autorun off and
 * sends a MoveToState; the CommandLists are not cleared, so a held key is still held: that MoveToState carries it
 * and the body runs on once the server un-hides it (CPhysicsObj::UpdatePositionInternal @ 0x00512c30 holds a
 * Hidden body). So forward on the wire is right, and the body has to run.
 *
 * These drive the shipped interpreter, motion table, sequence step, physics-step rule and sync in main.ts's frame
 * order, and pin: the arrival's MoveToState and the body agree for every held command, positions flow again after
 * the un-hide, a release or a fresh press after the arrival sends the right state, autorun ends at a teleport,
 * and a focus loss (CommandInterpreter::LoseKeyboardFocus @ 0x006b31f0) tells the server the body stopped.
 * The stall itself does not reproduce in these modules; TELEM.unasked-move-stood-why (telemetry/StandLedger.ts)
 * names what holds the body the next time it does.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { smartBoxPhysicsSteps, MAX_QUANTUM } from '@ac/shared';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { MotionManager } from '../packages/renderer/src/animation/MotionManager.js';
import { CharacterAnimController } from '../packages/renderer/src/animation/CharacterAnimController.js';
import { MotionCommand } from '../packages/renderer/src/animation/MotionCommands.js';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { localSequenceStep } from '../packages/renderer/src/player/LocalSequenceStep.js';
import { MovementSync, type MovementState, type PlayerPosition } from '../packages/renderer/src/network/MovementSync.js';
import { playerTeleported } from '../packages/renderer/src/controllers/PlayerTeleported.js';
import { StandLedger, stoodCause, STOOD_CODE, STOOD_MIN_MS, type StoodFrame } from '../packages/renderer/src/telemetry/StandLedger.js';

const HUMAN = 0x09000001;
const FRAME = 1 / 60;
const HAVE_DAT = existsSync(DAT_PATHS.portal);

const stateOf = (c: CameraController): MovementState => ({
  forward: c.isMovingForward, backward: c.isMovingBackward, turnLeft: c.isTurningLeft, turnRight: c.isTurningRight,
  strafeLeft: c.isStrafingLeft, strafeRight: c.isStrafingRight, running: c.isRunning, forwardHoldRun: c.rawForwardHoldRun,
  runToggle: c.runToggle, serverControlled: c.controlledByServer || c.consumeSilentTakeBack(), movementEvent: c.movementEvents,
});

interface Sent { kind: 'ap' | 'mts'; motion?: string; origin?: string; x: number; y: number }

/** Our own player as main.ts runs it each frame: Hidden hold, physics steps, UseTime, the motion table, the sync. */
function player(portal: ReturnType<typeof openDat>, runRate = 1.5) {
  const mm = new MotionManager(portal);
  mm.loadMotionTable(HUMAN);
  mm.setDefaultStance(1);
  const anim = new CharacterAnimController(mm);
  anim.runRate = runRate;
  const cam = new CameraController(new THREE.PerspectiveCamera());
  cam.runRate = runRate;
  cam.sequenceStep = (dt, st) => localSequenceStep({ motionManager: mm, update: (d, m) => mm.update(d, m) }, dt, st);
  cam.onFinishJump = () => anim.cancelJumpCharge();
  const body = { x: 169 * 192 + 85, z: 180 * 192 + 20 };
  let hidden = false;
  let t = 0;
  const sent: Sent[] = [];
  const stand = new StandLedger();
  const pos = (): PlayerPosition => ({
    worldX: body.x, worldZ: body.z, groundY: 94, playerYaw: cam.playerYaw, landblock: 0, localX: 0, localY: 0, localZ: 0, inDungeon: false, onGround: true,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sync = new MovementSync({ sendMessage: () => {} } as any, () => 1);
  sync.onPositionSent = (f) => { sent.push({ kind: f.kind, motion: f.motion, origin: f.origin, x: f.x, y: f.y }); };
  cam.onMovementEvent = () => sync.sendMovementEventNow(stateOf(cam), pos(), t);
  sync.update(stateOf(cam), pos(), 0);

  const frames = (n: number, dt = FRAME): void => {
    for (let i = 0; i < n; i++) {
      const steps = smartBoxPhysicsSteps(dt, false, hidden);
      if (hidden) cam.update(Math.min(dt, MAX_QUANTUM), true);
      const before = { ...body };
      let inputMoved = false;
      for (const s of steps) {
        const px = cam.camera.position.x, pz = cam.camera.position.z;
        cam.update(s);
        if (cam.camera.position.x !== px || cam.camera.position.z !== pz) inputMoved = true;
        body.x += cam.camera.position.x - px;
        body.z += cam.camera.position.z - pz;
      }
      const asked = cam.interpretedMotion();
      const stood = (asked.forward !== MotionCommand.Ready || asked.sidestep !== 0) && body.x === before.x && body.z === before.z;
      t += dt * 1000;
      stand.frame(stood ? stoodCause({ hidden, gate: false, steps: steps.length, dead: false, airborne: false, moveTo: false, inputMoved }) : null, dt * 1000, t);
      cam.useTime(anim.motionsPending, false);
      anim.update(dt, cam);
      sync.update(stateOf(cam), pos(), t);
    }
  };
  /** main.ts's arrival: the body placed (handleTeleportToPosition), then CommandInterpreter::PlayerTeleported. */
  const arrive = (dx: number, dz: number): void => {
    anim.onLanded();
    body.x += dx;
    body.z += dz;
    playerTeleported({
      setAutoRunOff: () => cam.setAutoRun(false),
      sendMovementEvent: () => sync.sendMovementEventNow(stateOf(cam), pos(), t, 'arrival'),
    });
  };
  return {
    cam, anim, sync, body, sent, stand, frames, arrive,
    hide: (on: boolean) => { hidden = on; },
    at: () => ({ ...body }),
    now: () => t,
    lastMts: () => [...sent].reverse().find((s) => s.kind === 'mts')!,
  };
}
const dist = (a: { x: number; z: number }, b: { x: number; z: number }): number => Math.hypot(a.x - b.x, a.z - b.z);

/** Hold `keys`, teleport 500 m away through a 4 s Hidden hold, and come out. */
function throughPortal(p: ReturnType<typeof player>, hiddenFramesBeforeArrival = 20): { start: { x: number; z: number }; placed: { x: number; z: number } } {
  const start = p.at();
  p.hide(true); // PlayerTeleport: the server's Hidden SetState
  p.frames(hiddenFramesBeforeArrival);
  expect(dist(p.at(), start)).toBe(0);
  p.arrive(500, -300); // the UpdatePosition that ends the wait
  const placed = p.at();
  p.frames(240); // the tunnel, until LoginComplete is answered
  expect(dist(p.at(), placed)).toBe(0);
  p.hide(false); // the un-hiding SetState
  return { start, placed };
}

describe.skipIf(!HAVE_DAT)('a movement key held through a teleport (CommandInterpreter::PlayerTeleported @ 0x006b32b0)', () => {
  let portal: ReturnType<typeof openDat>;
  beforeAll(() => { portal = openDat(DAT_PATHS.portal); });

  it('forward: the arrival MoveToState says forward + run, and the body runs on as soon as it is un-hidden', () => {
    const p = player(portal);
    p.cam.handleKeyDown('KeyW');
    p.frames(60);
    expect(p.lastMts().motion).toBe('fr');
    const { placed } = throughPortal(p);
    const arrival = p.lastMts();
    expect(arrival).toMatchObject({ origin: 'arrival', motion: 'fr' });
    const sentBefore = p.sent.length;
    p.frames(120); // 2 s free
    expect(p.cam.interpretedMotion().forward).toBe(MotionCommand.RunForward);
    expect(dist(p.at(), placed)).toBeGreaterThan(8); // a 1.5 run rate: about 6 m/s
    // Positions flow again: the server's copy and ours stay together.
    const aps = p.sent.slice(sentBefore).filter((s) => s.kind === 'ap');
    expect(aps.length).toBeGreaterThanOrEqual(1);
    expect(p.lastMts()).toBe(arrival); // nothing else told the server anything: it still simulates forward, as we do
    expect(p.stand.read(p.now()).stood).toMatch(/^h\d+$/); // the only stand was the Hidden hold
    expect(p.stand.read(p.now()).stoodAgo).toBeGreaterThan(1900);
  });

  it('the first frames out of the hold already move (no wait for a new key event)', () => {
    for (const hold of [1, 20, 400]) {
      const p = player(portal);
      p.cam.handleKeyDown('KeyW');
      p.frames(hold);
      const { placed } = throughPortal(p, 5);
      p.frames(30);
      expect(dist(p.at(), placed), `held ${hold} frames before the portal`).toBeGreaterThan(1);
    }
  });

  it('backward, both sidesteps and walk (Shift): the wire names the command and the body performs it', () => {
    const cases: Array<{ keys: string[]; motion: string; min: number }> = [
      { keys: ['KeyS'], motion: 'br', min: 1.5 },
      { keys: ['KeyZ'], motion: 'sr', min: 1.5 },
      { keys: ['KeyC'], motion: 'sr', min: 1.5 },
      { keys: ['ShiftLeft', 'KeyW'], motion: 'f', min: 3 },
      { keys: ['KeyW', 'KeyC'], motion: 'fsr', min: 8 },
    ];
    for (const c of cases) {
      const p = player(portal);
      for (const k of c.keys) p.cam.handleKeyDown(k);
      p.frames(60);
      const { placed } = throughPortal(p);
      expect(p.lastMts(), c.keys.join('+')).toMatchObject({ origin: 'arrival', motion: c.motion });
      p.frames(120);
      expect(dist(p.at(), placed), c.keys.join('+')).toBeGreaterThan(c.min);
    }
  });

  it('a held turn: reported at the arrival, turns again after the un-hide and not during the hold', () => {
    const p = player(portal);
    p.cam.handleKeyDown('KeyD');
    p.frames(30);
    p.hide(true);
    const yawHeld = p.cam.playerYaw;
    p.frames(20);
    p.arrive(500, -300);
    p.frames(240);
    expect(p.cam.playerYaw).toBe(yawHeld);
    expect(p.lastMts()).toMatchObject({ origin: 'arrival', motion: 'tr' });
    p.hide(false);
    p.frames(30);
    expect(p.cam.playerYaw).not.toBe(yawHeld);
  });

  it('autorun ends at a teleport: the arrival says standing, the body stands, and a fresh press runs', () => {
    const p = player(portal);
    const notices: boolean[] = [];
    p.cam.onAutoRunChange = (on) => notices.push(on);
    p.cam.toggleAutoRun();
    p.frames(60);
    expect(p.lastMts().motion).toBe('fr');
    const { placed } = throughPortal(p);
    expect(notices).toEqual([true, false]); // "AutoRun OFF", once
    expect(p.cam.autoRun).toBe(false);
    expect(p.lastMts()).toMatchObject({ origin: 'arrival', motion: 'r' }); // Ready, the run hold key
    // The sequence stood still with the Hidden body, so the run's stop link plays out now: its coast, then nothing.
    p.frames(120);
    const rest = p.at();
    expect(dist(rest, placed)).toBeLessThan(1);
    p.frames(120);
    expect(dist(p.at(), rest)).toBe(0);
    expect(p.cam.interpretedMotion().forward).toBe(MotionCommand.Ready);
    p.cam.handleKeyDown('KeyW');
    expect(p.lastMts()).toMatchObject({ origin: 'event', motion: 'fr' });
    p.frames(60);
    expect(dist(p.at(), rest)).toBeGreaterThan(3);
  });

  it('nothing held: a standing arrival, and a press right after the un-hide moves the player', () => {
    const p = player(portal);
    p.frames(10);
    const { placed } = throughPortal(p);
    expect(p.lastMts()).toMatchObject({ origin: 'arrival', motion: 'r' });
    p.frames(60);
    expect(dist(p.at(), placed)).toBe(0);
    expect(p.stand.read(p.now()).stood).toBeNull(); // never asked to move
    p.cam.handleKeyDown('KeyW');
    p.frames(60);
    expect(p.lastMts().motion).toBe('fr');
    expect(dist(p.at(), placed)).toBeGreaterThan(3);
  });

  it('a key released in the tunnel: the stop goes out at once and the body stands when un-hidden', () => {
    const p = player(portal);
    p.cam.handleKeyDown('KeyW');
    p.frames(60);
    p.hide(true);
    p.frames(20);
    p.arrive(500, -300);
    const placed = p.at();
    p.frames(60);
    p.cam.handleKeyUp('KeyW');
    expect(p.lastMts()).toMatchObject({ origin: 'event', motion: 'r' });
    p.frames(180);
    p.hide(false);
    p.frames(120); // the stop link's coast, held with the body
    const rest = p.at();
    expect(dist(rest, placed)).toBeLessThan(1);
    p.frames(120);
    expect(dist(p.at(), rest)).toBe(0);
  });

  it('a release after the arrival stops both; the stop link coasts and then nothing moves', () => {
    const p = player(portal);
    p.cam.handleKeyDown('KeyW');
    p.frames(60);
    throughPortal(p);
    p.frames(60);
    p.cam.handleKeyUp('KeyW');
    expect(p.lastMts()).toMatchObject({ origin: 'event', motion: 'r' });
    p.frames(90);
    const rest = p.at();
    p.frames(90);
    expect(dist(p.at(), rest)).toBe(0);
  });

  it('a frame longer than 2 s integrates nothing: the body stands under a forward state, and the ledger says q', () => {
    // physicsQuantumSteps drops a frame over HugeQuantum (a stalled tab, a software renderer): candidate cause of
    // the repro's stand. The wire still says forward; TELEM.unasked-move-stood-why reports it.
    const p = player(portal);
    p.cam.handleKeyDown('KeyW');
    p.frames(60);
    const { placed } = throughPortal(p);
    p.frames(2, 2.5);
    expect(dist(p.at(), placed)).toBe(0);
    const r = p.stand.read(p.now());
    expect(r.stood).toMatch(/^q5000h\d+$/);
    expect(r.stoodAgo).toBe(0);
    p.frames(60);
    expect(dist(p.at(), placed)).toBeGreaterThan(3);
  });
});

describe.skipIf(!HAVE_DAT)('focus loss (CommandInterpreter::LoseKeyboardFocus @ 0x006b31f0): the stop is sent', () => {
  let portal: ReturnType<typeof openDat>;
  beforeAll(() => { portal = openDat(DAT_PATHS.portal); });

  it('keys held when the window blurs: one MoveToState with the standing state, and the body stops', () => {
    const p = player(portal);
    p.cam.handleKeyDown('KeyW');
    p.cam.handleKeyDown('KeyC');
    p.frames(60);
    expect(p.lastMts().motion).toBe('fsr');
    const mts = p.sent.filter((s) => s.kind === 'mts').length;
    p.cam.releaseAllKeys();
    expect(p.sent.filter((s) => s.kind === 'mts').length).toBe(mts + 1);
    expect(p.lastMts()).toMatchObject({ origin: 'event', motion: 'r' });
    expect(p.cam.recentMovementEventSources.at(-1)).toBe('focus_lost');
    p.frames(90);
    const rest = p.at();
    p.frames(60);
    expect(dist(p.at(), rest)).toBe(0);
    // The key is no longer down: its late key-up sends nothing more.
    p.cam.handleKeyUp('KeyW');
    expect(p.sent.filter((s) => s.kind === 'mts').length).toBe(mts + 1);
  });

  it('macOS Cmd coming up releases the same way', () => {
    const p = player(portal);
    p.cam.handleKeyDown('KeyW');
    p.frames(30);
    p.cam.handleKeyUp('MetaLeft');
    expect(p.lastMts().motion).toBe('r');
    expect(p.cam.isMovingForward).toBe(false);
  });

  it('nothing held, or only autorun: no MoveToState; autorun runs on', () => {
    const p = player(portal);
    p.frames(5);
    const n = p.sent.length;
    p.cam.releaseAllKeys();
    expect(p.sent.length).toBe(n);
    p.cam.toggleAutoRun();
    p.frames(30);
    const m = p.sent.filter((s) => s.kind === 'mts').length;
    const from = p.at();
    p.cam.releaseAllKeys();
    expect(p.sent.filter((s) => s.kind === 'mts').length).toBe(m);
    p.frames(60);
    expect(p.cam.autoRun).toBe(true);
    expect(dist(p.at(), from)).toBeGreaterThan(3);
    expect(p.lastMts().motion).toBe('fr');
  });

  it('under server control the lists empty and nothing is sent (the server moves the body)', () => {
    const p = player(portal);
    p.cam.handleKeyDown('KeyW');
    p.frames(10);
    p.cam.loseControlToServer();
    const n = p.sent.filter((s) => s.kind === 'mts').length;
    p.cam.releaseAllKeys();
    expect(p.sent.filter((s) => s.kind === 'mts').length).toBe(n);
    expect(p.cam.movementInputHeld).toBe(false);
  });

  it('a jump charge held at the blur is dropped (FinishJump), not jumped', () => {
    const p = player(portal);
    let finished = 0;
    p.cam.onFinishJump = () => { finished++; };
    p.cam.handleKeyDown('Space');
    expect(p.cam.isJumpHeld).toBe(true);
    p.cam.releaseAllKeys();
    expect(finished).toBe(1);
    expect(p.cam.isJumpHeld).toBe(false);
    p.cam.releaseAllKeys();
    expect(finished).toBe(1);
  });
});

describe('TELEM.unasked-move-stood-why: StandLedger', () => {
  const f = (o: Partial<StoodFrame>): StoodFrame => ({ hidden: false, gate: false, steps: 1, dead: false, airborne: false, moveTo: false, inputMoved: true, ...o });

  it('stoodCause names the first thing that holds the body', () => {
    expect(stoodCause(f({ hidden: true, gate: true, steps: 0 }))).toBe('h');
    expect(stoodCause(f({ gate: true, steps: 0 }))).toBe('g');
    expect(stoodCause(f({ steps: 0, airborne: true }))).toBe('q');
    expect(stoodCause(f({ dead: true, airborne: true }))).toBe('d');
    expect(stoodCause(f({ airborne: true, moveTo: true }))).toBe('a');
    expect(stoodCause(f({ moveTo: true, inputMoved: false }))).toBe('m');
    expect(stoodCause(f({ inputMoved: false }))).toBe('z');
    expect(stoodCause(f({}))).toBe('c');
  });

  it('keeps the last streak of 300 ms or more, largest cause first, with the ms since it ended', () => {
    const l = new StandLedger();
    expect(l.read(0)).toEqual({ stood: null, stoodMs: null, stoodAgo: null, stoodSeq: null, stoodSeqEnd: null });
    let t = 0;
    const run = (cause: Parameters<StandLedger['frame']>[0], n: number, dt = 16): void => { for (let i = 0; i < n; i++) { t += dt; l.frame(cause, dt, t); } };
    run('z', 5); // 80 ms: a key press's first frames
    expect(l.read(t).stood).toBeNull();
    run(null, 10);
    expect(l.read(t).stood).toBeNull();
    run('h', 250); // 4 s Hidden
    run('q', 2, 2500); // then two dropped frames
    expect(l.read(t)).toEqual({ stood: 'q5000h4000', stoodMs: 9000, stoodAgo: 0, stoodSeq: null, stoodSeqEnd: null });
    run(null, 1);
    run(null, 61);
    expect(l.read(t)).toEqual({ stood: 'q5000h4000', stoodMs: 9000, stoodAgo: 61 * 16, stoodSeq: null, stoodSeqEnd: null });
    run('c', 5); // a brush against a wall does not replace it
    expect(l.read(t).stood).toBe('q5000h4000');
    run('c', 20); // 400 ms against it does
    expect(l.read(t)).toEqual({ stood: 'c400', stoodMs: 400, stoodAgo: 0, stoodSeq: null, stoodSeqEnd: null });
    expect(STOOD_MIN_MS).toBe(300);
  });

  it('every reading fits the wire pattern; bad frame times are ignored', () => {
    const l = new StandLedger();
    l.frame('c', NaN, 1);
    l.frame('c', -5, 2);
    l.frame('c', 0, 3);
    expect(l.read(3).stood).toBeNull();
    let t = 0;
    for (const c of ['h', 'g', 'q', 'd', 'a', 'm', 'z', 'c'] as const) { t += 5_000_000; l.frame(c, 5_000_000, t); }
    const r = l.read(t);
    expect(r.stood).toMatch(STOOD_CODE);
    expect(r.stoodMs).toBe(999_999);
  });
});
