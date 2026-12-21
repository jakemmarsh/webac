/**
 * BUG.portal-space-body-not-held — the body waits where the server has it until the server answers LoginComplete.
 *
 * Local ACE, end of retail (2026-12-20): with the portal-space tunnel's renderer unable to start, LoginComplete
 * went out 7.1 s after a teleport and a W held meanwhile walked the body 5.3 m through a portal's centre. ACE had
 * the player Teleporting the whole time (Player_Location.cs:679 → :760 on our LoginComplete), dropped every
 * position (Player_Tick.cs:417) and its portal refuses a Teleporting player silently (Portal.cs:127): no teleport,
 * no refusal. Prod the same day: 44.5 m walked with no position echo, portals dead until a relog.
 *
 * Retail's body cannot do that: CPhysicsObj::UpdatePositionInternal @ 0x00512c30 skips CPartArray::Update (the
 * sequence: the walk, the run, the turn) and UpdatePhysicsInternal (velocity, gravity) while the object's
 * PhysicsState has Hidden (0x4000), and every server holds the player Hidden from the PlayerTeleport (and from the
 * login's CreateObject) until LoginComplete arrives (ACE Player_Location.cs:724 / :759, Player.cs:134; GDLE and the
 * AC1999 server CPhysicsObj::EnterPortal / ExitPortal). Ours ran the player's physics as soon as the arrival was
 * placed. Now the frame loop's steps (smartBoxPhysicsSteps) are empty while our own state has Hidden.
 *
 * And the tunnel's animation frame, which times TAS_TUNNEL_CONTINUE's release (gmSmartBoxUI::UseTime
 * @ 0x004d6e30), read 0 without a renderer, so CONTINUE always ran its 5 s maximum; it now runs off the clock.
 *
 * These drive the shipped modules on a fake clock: smartBoxPhysicsSteps, CameraController, GameUI's teleport
 * loop (happy-dom, renderer forced to fail), LoginCompleteNotifier, TeleportLedger / PortalUseReporter and the
 * bridge's sanitizer. The server is a stub that does what all three servers do: Hidden with the teleport,
 * un-Hidden when LoginComplete arrives.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as THREE from 'three';
import { smartBoxPhysicsSteps, physicsQuantumSteps, PhysicsState } from '@ac/shared';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { LoginCompleteNotifier, LOGIN_COMPLETE_VIAS, type LoginCompleteVia } from '../packages/renderer/src/network/LoginCompleteNotifier.js';
import {
  TeleportAnimation, TeleportAnimState, TELEPORT_ANIM_FRAMES, TELEPORT_ANIM_FADE_TIME,
  TELEPORT_ANIM_MIN_CONTINUE_TIME, TELEPORT_ANIM_MAX_CONTINUE_TIME,
} from '../packages/renderer/src/effects/PortalSpaceModel.js';
import { portalAnimFrame } from '../packages/renderer/src/effects/PortalSpaceRenderer.js';
import { TeleportLedger, TELEPORT_LC_VIAS, TELEPORT_COUNT_MAX } from '../packages/renderer/src/telemetry/TeleportLedger.js';
import { PortalUseReporter, PORTAL_REPLY_MS, type PortalSnapshot } from '../packages/renderer/src/telemetry/PortalUseReporter.js';
import { hiddenEdgeScript, PHYSICS_STATE_CTOR_DEFAULT } from '../packages/renderer/src/effects/HiddenStateScripts.js';
import { sanitizeClientPortal, PORTAL_LC_VIAS } from '../services/ws-tcp-bridge/src/clientWorld.js';

/** The states the servers put on the player (the bits that matter here). */
const ACE_TELEPORTING = PhysicsState.Hidden | PhysicsState.IgnoreCollisions | PhysicsState.Gravity | PhysicsState.EdgeSlide; // Player_Location.cs:724
const ACE_MATERIALIZED = PhysicsState.ReportCollisions | PhysicsState.Gravity | PhysicsState.EdgeSlide;                     // :759
const GDLE_ENTER_PORTAL = PhysicsState.Hidden | PhysicsState.IgnoreCollisions | PhysicsState.EdgeSlide | PhysicsState.Gravity; // CPhysicsObj::EnterPortal
const GDLE_EXIT_PORTAL = PhysicsState.ReportCollisions | PhysicsState.EdgeSlide | PhysicsState.Gravity;                         // CPhysicsObj::ExitPortal
const hidden = (state: number): boolean => (state & PhysicsState.Hidden) !== 0;

const FRAME = 1 / 60;

describe('smartBoxPhysicsSteps: a Hidden body integrates nothing (UpdatePositionInternal @ 0x00512c30)', () => {
  it('no steps while the player is Hidden, whatever the frame', () => {
    for (const dt of [FRAME, 0.15, 0.7, 2.5]) expect(smartBoxPhysicsSteps(dt, false, true)).toEqual([]);
    expect(smartBoxPhysicsSteps(FRAME, true, true)).toEqual([]);
  });

  it('a body that is not Hidden steps exactly as before (the argument defaults to not Hidden)', () => {
    for (const dt of [FRAME, 0.15, 0.7, 2.5, 0]) {
      expect(smartBoxPhysicsSteps(dt, false, false)).toEqual(physicsQuantumSteps(dt));
      expect(smartBoxPhysicsSteps(dt, false)).toEqual(physicsQuantumSteps(dt));
    }
    expect(smartBoxPhysicsSteps(FRAME, true)).toEqual([]); // the cell gate's hold, unchanged
  });
});

/** A player whose W (and optionally A) is down; `seq` counts the sequence advances. */
function body() {
  const cam = new CameraController(new THREE.PerspectiveCamera());
  const seq = { steps: 0 };
  cam.sequenceStep = (dt) => { seq.steps++; return { x: 0, y: cam.isMovingForward ? 3 * dt : 0 }; }; // 3 m/s ahead while W is down
  const at = () => ({ x: cam.camera.position.x, z: cam.camera.position.z });
  const dist = (from: { x: number; z: number }) => Math.hypot(cam.camera.position.x - from.x, cam.camera.position.z - from.z);
  return { cam, seq, at, dist };
}

/** One frame of main.ts's loop for the body: the look-only pass behind a Hidden body, else the quantum steps. */
function frame(cam: CameraController, dt: number, state: number, cellsHold = false): number {
  const steps = smartBoxPhysicsSteps(dt, cellsHold, hidden(state));
  if (hidden(state) && !cellsHold) cam.update(dt, true);
  for (const s of steps) cam.update(s);
  return steps.length;
}

describe('CameraController.update(dt, bodyHeld): the held body neither moves nor turns, the camera still looks', () => {
  it('W and A held behind a Hidden body: no sequence advance, no offset, no turn', () => {
    const { cam, seq, at, dist } = body();
    cam.handleKeyDown('KeyW');
    cam.handleKeyDown('KeyA');
    const start = at();
    const yaw = cam.playerYaw;
    for (let i = 0; i < 300; i++) cam.update(FRAME, true);
    expect(dist(start)).toBe(0);
    expect(cam.playerYaw).toBe(yaw);
    expect(seq.steps).toBe(0);
    expect(cam.isMovingForward).toBe(true); // the key is still held: the motion is wanted, the body waits
  });

  it('the same keys move and turn the body once it is free', () => {
    const { cam, seq, at, dist } = body();
    cam.handleKeyDown('KeyW');
    cam.handleKeyDown('KeyA');
    const start = at();
    const yaw = cam.playerYaw;
    for (let i = 0; i < 60; i++) cam.update(FRAME);
    expect(dist(start)).toBeGreaterThan(2);
    expect(cam.playerYaw).not.toBe(yaw);
    expect(seq.steps).toBe(60);
  });

  it('a held pass still applies the view (pitch and heading) to the camera', () => {
    const { cam } = body();
    cam.update(FRAME, true);
    expect(cam.camera.rotation.order).toBe('YXZ');
    expect(cam.camera.rotation.y).toBeCloseTo(cam.yaw, 9);
  });
});

/**
 * A whole teleport on a fake clock: the stub server, the shipped animation, notifier, ledger and body.
 * `frameAt(sinceTunnel)` is the tunnel animation's frame (the renderer's, or the clock's when it failed).
 */
function teleport(opts: {
  contained?: number[];          // inventory guids the PlayerDescription lists
  arriveLate?: { guid: number; at: number } | null; // a contained object's CreateObject, s after the teleport
  valveAt?: number | null;       // when main.ts's safety valve fires, s after the animation's end (null: never)
  rtt?: number;                  // LoginComplete → the server's un-hiding SetState, s
  arrival?: number;              // the arrival position applied, s after the PlayerTeleport
  wFrom?: number; wTo?: number;  // W held over this span, s after the teleport
  until?: number;
  unhides?: boolean;             // the server answers LoginComplete (false: it never does)
}) {
  const rtt = opts.rtt ?? 0.15;
  const arrival = opts.arrival ?? 0.3;
  const { cam, at, dist } = body();
  const ledger = new TeleportLedger();
  ledger.entered();
  ledger.loginCompleteSent(0, 'anim'); // the login's
  let state = ACE_MATERIALIZED;
  let lcAt: number | null = null;
  let via: LoginCompleteVia | null = null;
  let unhideAt: number | null = null;
  const notifier = new LoginCompleteNotifier({
    send: (v) => { lcAt = t; via = v; ledger.loginCompleteSent(t * 1000, v); if (opts.unhides !== false) unhideAt = t + rtt; },
  });
  notifier.notePlayerCreated();
  notifier.notePlayerDescription(opts.contained ?? []);
  const anim = new TeleportAnimation(() => 0.5);
  let t = 0;
  // PlayerTeleport, with the server's Hidden SetState in the same tick.
  ledger.teleportReceived(0, 'other');
  state = ACE_TELEPORTING;
  ledger.ownHidden(true);
  const start = at();
  let movedWhileHidden = 0;
  let animEndAt: number | null = null;
  let tunnelAt: number | null = null;
  let begun = false;
  let wDown = false;
  for (let i = 0; t <= (opts.until ?? 30); i++) {
    t = i * FRAME;
    if (!begun && t >= arrival) { // the arrival: BeginTeleportAnimation + EndTeleportAnimation (handleTeleportToPosition)
      begun = true; anim.begin(TeleportAnimState.Tunnel, t); anim.end(t); ledger.arrivalPlaced(t * 1000);
    }
    if (opts.arriveLate && t >= opts.arriveLate.at) { notifier.noteObjectCreated(opts.arriveLate.guid); opts.arriveLate = null; }
    if (unhideAt !== null && t >= unhideAt) { state = ACE_MATERIALIZED; ledger.ownHidden(false); unhideAt = null; }
    const want = opts.wFrom !== undefined && t >= opts.wFrom && t < (opts.wTo ?? Infinity);
    if (want !== wDown) { wDown = want; if (want) cam.handleKeyDown('KeyW'); else cam.handleKeyUp('KeyW'); }
    const before = at();
    frame(cam, FRAME, state);
    if (dist(before) > 0) { ledger.bodyMoved(); if (hidden(state)) movedWhileHidden++; }
    if (begun) {
      const f = anim.update(t, tunnelAt === null ? 0 : portalAnimFrame(t - tunnelAt, TELEPORT_ANIM_FRAMES));
      if (f.tunnelShown) tunnelAt = t;
      if (f.finished) { animEndAt = t; notifier.sendLoginCompleteNotification(); }
    }
    if (animEndAt !== null && opts.valveAt != null && t >= animEndAt + opts.valveAt) { notifier.forceSendIfPending(); opts.valveAt = null; }
  }
  return { cam, ledger, moved: dist(start), movedWhileHidden, lcAt: lcAt as number | null, via: via as LoginCompleteVia | null, animEndAt, state: () => state, t: () => t };
}

describe('a teleport, end to end: W held in portal space does not move the body until the server un-hides it', () => {
  it("the lead's probe: W down 3 s after the teleport, held: nothing moves while LoginComplete is owed", () => {
    const r = teleport({ wFrom: 3, until: 6.8 }); // LoginComplete is ~7 s after the arrival at the latest
    expect(r.lcAt === null || r.lcAt > 4).toBe(true);
    if (r.lcAt === null) expect(r.moved).toBe(0);
    expect(r.movedWhileHidden).toBe(0);
    expect(r.ledger.state(r.t() * 1000, null).moveOwed).toBe(0);
  });

  it('the body starts moving only once the un-hiding SetState is in, and then at once', () => {
    const r = teleport({ wFrom: 3, rtt: 0.4, until: 12 });
    expect(r.via).toBe('anim');
    expect(r.lcAt).not.toBeNull();
    expect(r.movedWhileHidden).toBe(0);
    // 3 m/s from lcAt + rtt to the end of the run, to the frame.
    const free = 12 - (r.lcAt! + 0.4);
    expect(r.moved).toBeGreaterThan(3 * free - 0.2);
    expect(r.moved).toBeLessThan(3 * free + 0.2);
    const s = r.ledger.state(12_000, null);
    expect(s).toMatchObject({ lcOwed: false, hidden: false, moveOwed: 0, lcVia: 'anim' });
  });

  it('W let go before the server un-hides: the body is exactly where the teleport put it', () => {
    const r = teleport({ wFrom: 3, wTo: 5.5, until: 12 });
    expect(r.moved).toBe(0);
  });

  it('LoginComplete follows the arrival by CONTINUE (2 to 5 s) and the two fades, with or without a tunnel renderer', () => {
    for (const arrival of [0.1, 0.3, 0.9, 1.7, 2.4, 2.95]) {
      const r = teleport({ arrival, until: 14 });
      const after = r.lcAt! - arrival;
      expect(after).toBeGreaterThanOrEqual(TELEPORT_ANIM_MIN_CONTINUE_TIME + 2 * TELEPORT_ANIM_FADE_TIME - 1e-9);
      expect(after).toBeLessThanOrEqual(TELEPORT_ANIM_MAX_CONTINUE_TIME + 2 * TELEPORT_ANIM_FADE_TIME + 2 * FRAME);
    }
  });

  it('a contained object still missing at the animation end: held on, sent when it arrives (contents), then free', () => {
    const r = teleport({ contained: [0x80000123], arriveLate: { guid: 0x80000123, at: 9 }, wFrom: 3, until: 12 });
    expect(r.animEndAt!).toBeLessThan(9);
    expect(r.lcAt!).toBeGreaterThanOrEqual(9);
    expect(r.via).toBe('contents');
    expect(r.movedWhileHidden).toBe(0);
    expect(r.moved).toBeGreaterThan(3 * (12 - 9 - 0.15) - 0.3);
    expect(r.ledger.state(12_000, null)).toMatchObject({ lcVia: 'contents', moveOwed: 0, hidden: false });
  });

  it('the safety valve: an object that never arrives does not hold the body forever', () => {
    const r = teleport({ contained: [0x80000123], valveAt: 15, wFrom: 3, until: 30 });
    expect(r.via).toBe('valve');
    expect(r.lcAt!).toBeGreaterThanOrEqual(r.animEndAt! + 15 - 1e-9);
    expect(r.lcAt!).toBeLessThan(r.animEndAt! + 15 + 2 * FRAME);
    expect(r.movedWhileHidden).toBe(0);
    expect(hidden(r.state())).toBe(false);
    expect(r.moved).toBeGreaterThan(3 * (30 - r.lcAt! - 0.15) - 0.3); // free from the valve's send + the reply
    expect(r.ledger.state(30_000, null)).toMatchObject({ lcVia: 'valve', lcOwed: false, hidden: false, moveOwed: 0 });
  });

  it('with no valve and no object the hold is unbroken, and the ledger says why', () => {
    const r = teleport({ contained: [0x80000123], valveAt: null, wFrom: 3, until: 30 });
    expect(r.lcAt).toBeNull();
    expect(r.moved).toBe(0);
    expect(r.ledger.state(30_000, null)).toMatchObject({ lcOwed: true, hidden: true, moveOwed: 0 });
  });

  it('a server that never answers LoginComplete: the body stays held, and the ledger shows hidden with nothing owed', () => {
    const r = teleport({ wFrom: 3, until: 20, unhides: false });
    expect(r.lcAt).not.toBeNull();
    expect(r.moved).toBe(0);
    const s = r.ledger.state(20_000, null);
    expect(s).toMatchObject({ lcOwed: false, hidden: true, moveOwed: 0 });
    expect(s.lcMs!).toBeGreaterThan(10_000);
  });
});

describe('the hold is the server\'s own Hidden bit, in every era', () => {
  it('ACE (end of retail, Dark Majesty on ClassicACE): Hidden with the teleport, clear on LoginComplete', () => {
    expect(hidden(ACE_TELEPORTING)).toBe(true);
    expect(hidden(ACE_MATERIALIZED)).toBe(false);
    expect(smartBoxPhysicsSteps(FRAME, false, hidden(ACE_TELEPORTING))).toEqual([]);
    expect(smartBoxPhysicsSteps(FRAME, false, hidden(ACE_MATERIALIZED))).toEqual([FRAME]);
  });

  it('GDLE and the AC1999 server: EnterPortal hides, ExitPortal (LOGIN_COMPLETE) un-hides', () => {
    expect(smartBoxPhysicsSteps(FRAME, false, hidden(GDLE_ENTER_PORTAL))).toEqual([]);
    expect(smartBoxPhysicsSteps(FRAME, false, hidden(GDLE_EXIT_PORTAL))).toEqual([FRAME]);
  });

  it('a login: the CreateObject arrives Hidden against the constructor default, so the body is held from the start', () => {
    expect(hidden(PHYSICS_STATE_CTOR_DEFAULT)).toBe(false);
    expect(hiddenEdgeScript(PHYSICS_STATE_CTOR_DEFAULT, ACE_TELEPORTING)).not.toBeNull();
    const { cam, at, dist } = body();
    cam.handleKeyDown('KeyW');
    const start = at();
    for (let i = 0; i < 120; i++) frame(cam, FRAME, ACE_TELEPORTING);
    expect(dist(start)).toBe(0);
    for (let i = 0; i < 60; i++) frame(cam, FRAME, ACE_MATERIALIZED);
    expect(dist(start)).toBeGreaterThan(2.9);
  });

  it('a server that never hides the player holds nothing: movement is unchanged', () => {
    const { cam, at, dist } = body();
    cam.handleKeyDown('KeyW');
    const start = at();
    for (let i = 0; i < 60; i++) expect(frame(cam, FRAME, PHYSICS_STATE_CTOR_DEFAULT)).toBe(1);
    expect(dist(start)).toBeCloseTo(3, 1);
  });

  it('the cell gate still holds everything, the camera included, Hidden or not', () => {
    const { cam, seq } = body();
    cam.handleKeyDown('KeyW');
    const rot = cam.camera.rotation.y;
    expect(frame(cam, FRAME, ACE_TELEPORTING, true)).toBe(0);
    expect(frame(cam, FRAME, ACE_MATERIALIZED, true)).toBe(0);
    expect(seq.steps).toBe(0);
    expect(cam.camera.rotation.y).toBe(rot);
  });
});

describe('GameUI: a tunnel whose renderer cannot start keeps retail timing (happy-dom)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let H: any;
  const mounts: boolean[] = [];
  let finishes: number[] = [];
  let clock = 0;
  let errors: ReturnType<typeof vi.spyOn> | null = null;
  beforeAll(async () => {
    const { mountGameUI } = await import('./_harness/gameui.js');
    H = await mountGameUI({ callbacks: {
      onPortalTunnelMounted: (ok: boolean) => { mounts.push(ok); },
      onTeleportAnimationFinished: () => { finishes.push(clock); },
    } });
    H.ui.setUIHost({ gameFov: 90, setViewDistanceRatio: () => {} });
    H.ui.playUISound = () => {};
    H.ui.portalClock = () => clock;
    errors = vi.spyOn(console, 'error').mockImplementation(() => {}); // the forced failure's own line, once a mount
  });
  afterAll(() => { errors?.mockRestore(); H?.ui.hidePortalSpace(); H?.teardown(); });

  /** A teleport whose arrival is applied `arrival` s after the tunnel begins; returns when the animation finished. */
  function run(arrival: number): number {
    const ui = H.ui;
    finishes = [];
    const t0 = 5000;
    clock = t0;
    ui.portalClock = () => clock; // hidePortalSpace puts the live clock back
    ui.showPortalSpace();
    let ended = false;
    for (let i = 0; i < 60 * 20 && finishes.length === 0; i++) {
      clock = t0 + i * FRAME;
      if (!ended && clock - t0 >= arrival) { ended = true; ui.endPortalSpace(); }
      ui.teleportTick(clock);
    }
    expect(finishes.length).toBe(1);
    expect(ui.portalSpaceState).toBe(TeleportAnimState.Off);
    return finishes[0] - t0;
  }
  /** The same teleport through the bare state machine with the animation's real frame: retail's timing. */
  function retail(arrival: number): number {
    const anim = new TeleportAnimation(() => 0.5);
    anim.begin(TeleportAnimState.Tunnel, 0);
    let ended = false;
    for (let i = 0; i < 60 * 20; i++) {
      const t = i * FRAME;
      if (!ended && t >= arrival) { ended = true; anim.end(t); }
      if (anim.update(t, portalAnimFrame(t, TELEPORT_ANIM_FRAMES)).finished) return t;
    }
    throw new Error('never finished');
  }

  it('the forced failure is reported, the overlay still covers the world, and the animation finishes once', () => {
    const ui = H.ui;
    ui.forcePortalTunnelFailure = true;
    mounts.length = 0;
    clock = 100;
    ui.portalClock = () => clock;
    ui.showPortalSpace();
    ui.teleportTick(100);
    expect(mounts).toEqual([false]);
    expect(String(errors!.mock.calls.at(-1)?.[0])).toContain('Portal space renderer failed');
    expect(ui.portalSpaceCovering).toBe(true);
    expect(ui.worldHiddenByPortalSpace).toBe(true);
    expect(document.getElementById('portal-space-tunnel')).not.toBeNull();
    ui.hidePortalSpace();
    expect(document.getElementById('portal-space-tunnel')).toBeNull();
  });

  it('LoginComplete time matches the working tunnel\'s for every arrival phase (it was always arrival + 7 s)', () => {
    H.ui.forcePortalTunnelFailure = true;
    let early = 0;
    for (const arrival of [0, 0.3, 0.9, 1.4, 2.0, 2.6, 2.95]) {
      const got = run(arrival);
      expect(Math.abs(got - retail(arrival))).toBeLessThanOrEqual(2 * FRAME); // the same pass, to a frame boundary's rounding
      expect(got - arrival).toBeGreaterThanOrEqual(TELEPORT_ANIM_MIN_CONTINUE_TIME + 2 * TELEPORT_ANIM_FADE_TIME - 1e-6);
      expect(got - arrival).toBeLessThanOrEqual(TELEPORT_ANIM_MAX_CONTINUE_TIME + 2 * TELEPORT_ANIM_FADE_TIME + 2 * FRAME);
      if (got - arrival < TELEPORT_ANIM_MAX_CONTINUE_TIME + 2 * TELEPORT_ANIM_FADE_TIME - 0.5) early++;
    }
    expect(early).toBeGreaterThanOrEqual(5); // most arrivals leave CONTINUE at the animation's window, not the 5 s cap
  });

  it('a renderer that is playing the animation is still the one read', () => {
    const ui = H.ui;
    ui.forcePortalTunnelFailure = true;
    clock = 9000;
    ui.portalClock = () => clock;
    ui.showPortalSpace();
    ui.teleportTick(9000);
    // Stand a playing renderer in: its frame sits in the release window, the clock's does not.
    ui.portalSpaceRenderer = { animationPlaying: true, animFrame: 72, setView() {}, render() {}, dispose() {}, resize() {} };
    ui.endPortalSpace();
    clock = 9000 + TELEPORT_ANIM_MIN_CONTINUE_TIME + 0.2; // clock frame = 88: outside the window
    ui.teleportTick(clock);
    expect(ui.portalSpaceState).toBe(TeleportAnimState.TunnelFadeOut);
    ui.hidePortalSpace();
  });
});

describe('the teleport ledger (`tp`) says how the hold went', () => {
  it('hidden, moveOwed, lcVia, tunFailed / tunFails: values, resets and caps', () => {
    const l = new TeleportLedger();
    l.tunnelMounted(false);            // a login's tunnel can mount before the world entry
    l.ownHidden(true);                 // …and so can the player's CreateObject
    l.entered();
    expect(l.state(0, null)).toMatchObject({ hidden: true, moveOwed: 0, lcVia: null, tunFailed: true, tunFails: 1, lcOwed: true });
    l.bodyMoved();
    l.bodyMoved();
    expect(l.state(0, null).moveOwed).toBe(2);
    l.loginCompleteSent(10, 'valve');
    l.ownHidden(false);
    l.bodyMoved();                     // not owed: not counted
    l.tunnelMounted(true);
    expect(l.state(20, null)).toMatchObject({ hidden: false, moveOwed: 2, lcVia: 'valve', tunFailed: false, tunFails: 1, lcOwed: false });
    l.teleportReceived(30, 'portal');
    for (let i = 0; i < TELEPORT_COUNT_MAX + 50; i++) { l.bodyMoved(); l.tunnelMounted(false); }
    expect(l.state(40, null)).toMatchObject({ moveOwed: TELEPORT_COUNT_MAX, tunFails: TELEPORT_COUNT_MAX, tunFailed: true });
    l.loginCompleteSent(50, 'Bob the Player' as never);
    expect(l.state(60, null).lcVia).toBeNull();
    l.entered();
    expect(l.state(70, null)).toMatchObject({ moveOwed: 0, lcVia: null, tunFails: TELEPORT_COUNT_MAX });
  });

  it('the three lists of send paths agree (notifier, ledger, bridge)', () => {
    expect([...TELEPORT_LC_VIAS]).toEqual([...LOGIN_COMPLETE_VIAS]);
    expect([...PORTAL_LC_VIAS]).toEqual([...LOGIN_COMPLETE_VIAS]);
  });

  it('a silent portal failure carries them, and the bridge keeps them field by field', () => {
    const CELL = 0xa9b40021;
    const PORTAL = 0x7a1b2c3d;
    const snap = (): PortalSnapshot => ({
      wcid: 1307, itemType: 0x10000, descFlags: 262164, physicsState: 0x0c0c,
      useRadius: 0.75, reach: 1.92, rel: { dx: -0.3, dy: 0.2, dz: -0.1 },
      playerCell: CELL, portalCell: CELL,
    });
    const clock = { t: 1000 };
    const bodies: string[] = [];
    const r = new PortalUseReporter({
      endpoint: 'http://x/client-preworld', build: 'b1', trace: '0123456789abcdef',
      era: () => 'eor', server: () => 'coldeve', now: () => clock.t, snapshot: () => snap(),
      send: (_url, b) => { bodies.push(b); },
    });
    r.reset();
    r.tunnelMounted(false);
    r.ownHidden(true);
    r.loginCompleteSent('anim');
    r.teleported();
    r.bodyMoved();
    r.teleportArrived();
    r.loginCompleteSent('contents');
    expect(r.teleportState()).toMatchObject({ hidden: true, moveOwed: 1, lcVia: 'contents', tunFailed: true, tunFails: 1 });
    r.overlaps([]);
    r.overlaps([PORTAL]);
    for (let i = 0; i < (PORTAL_REPLY_MS + 100) / 100; i++) { clock.t += 100; r.tick({ serverWalking: false, playerMoving: false }); }
    const good = JSON.parse(bodies[bodies.length - 1]) as Record<string, unknown> & { tp: Record<string, unknown> };
    expect(good.outcome).toBe('portal_use_failed');
    expect(good.tp).toMatchObject({ hidden: true, moveOwed: 1, lcVia: 'contents', tunFailed: true, tunFails: 1 });
    const kept = sanitizeClientPortal(good) as unknown as { tp: Record<string, unknown> };
    expect(kept.tp).toEqual(good.tp);
    const junk = sanitizeClientPortal({ ...good, tp: { ...good.tp, hidden: 'yes', moveOwed: -3, lcVia: 'Bob the Player', tunFailed: 1, tunFails: 1e9 } }) as unknown as { tp: Record<string, unknown> };
    expect(junk.tp).toMatchObject({ hidden: null, moveOwed: null, lcVia: null, tunFailed: null, tunFails: null });
    // OBS.portal-own-physics-state — our own PhysicsState as the server last sent it: ACE's Player.Teleport
    // state (Hidden | IgnoreCollisions, ReportCollisions clear) against the materialized one (ReportCollisions set).
    expect(good.tp.ownState).toBeNull();           // this rig fed only ownHidden
    r.ownState(ACE_TELEPORTING);
    expect(r.teleportState()!.ownState).toBe(ACE_TELEPORTING >>> 0);
    expect((r.teleportState()!.ownState! & PhysicsState.ReportCollisions)).toBe(0);
    r.ownState(ACE_MATERIALIZED);
    expect((r.teleportState()!.ownState! & PhysicsState.ReportCollisions)).not.toBe(0);
    r.reset();                                     // a world entry keeps it, as `hidden` (the CreateObject can come first)
    expect(r.teleportState()!.ownState).toBe(ACE_MATERIALIZED >>> 0);
    const withState = { ...good, tp: { ...good.tp, ownState: ACE_MATERIALIZED >>> 0 } };
    expect((sanitizeClientPortal(withState) as unknown as { tp: Record<string, unknown> }).tp.ownState).toBe(ACE_MATERIALIZED >>> 0);
    for (const bad of [-1, 1.5, 2 ** 32, '3084', null]) {
      expect((sanitizeClientPortal({ ...good, tp: { ...good.tp, ownState: bad } }) as unknown as { tp: Record<string, unknown> }).tp.ownState).toBeNull();
    }
    const { ownState: _s, ...noState } = good.tp;
    expect('ownState' in (sanitizeClientPortal({ ...good, tp: noState }) as unknown as { tp: Record<string, unknown> }).tp).toBe(false);
    const { hidden: _a, moveOwed: _b, lcVia: _c, tunFailed: _d, tunFails: _e, ...olderTp } = good.tp;
    const older = sanitizeClientPortal({ ...good, tp: olderTp }) as unknown as { tp: Record<string, unknown> };
    for (const k of ['hidden', 'moveOwed', 'lcVia', 'tunFailed', 'tunFails']) expect(k in older.tp).toBe(false);
  });
});
