/**
 * OBS.mouse-look-toggle-source — production 2026-12-09 20:12Z (EoR, build 76a6c945d3e1, agent=false, 144 fps): a
 * `repeat` move_limiter whose last five movement-event sources were `mouse_look`, after turn-key presses.
 *
 * `mouse_look` is raised in one place: CameraController.setMouseLook, on a real change of mouse-look, with Use Mouse
 * Turning on. Retail does the same: CameraSet::ToggleMouseLook @ 00457490 returns when the state is unchanged and, with
 * Use Mouse Turning (s_cidm[0x22]), MovePlayer(0xc0000c1) and sends one movement event (cmdinterp +0x4c) per toggle. So
 * the event means five toggles inside MovementSync.MOVE_TO_STATE_REPEAT_MS with nothing else changing: this file drives
 * that through the real DOM listeners → CameraController → MovementSync → MoveLimiterReporter at 144 fps, pins the send
 * per toggle (retail's), and pins the names that now say WHAT toggled it (a button, a key, the browser dropping
 * pointer lock, the window losing focus), which the first event could not.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { CameraController, MOVEMENT_EVENT_SOURCES } from '../packages/renderer/src/scene/CameraController.js';
import { MovementSync, type MovementState, type PlayerPosition } from '../packages/renderer/src/network/MovementSync.js';
import { MoveLimiterReporter, type MoveLimiterEvent } from '../packages/renderer/src/telemetry/MoveLimiterReporter.ts';
import { sanitizeClientMoveLimiter, MOVEMENT_EVENT_SOURCES as BRIDGE_MOVEMENT_EVENT_SOURCES } from '../services/ws-tcp-bridge/src/clientWorld.ts';
import { GameActionType } from '@ac/network';
import { loadDomWindow, restoreDomGlobals } from './_harness/dom.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });

const POS: PlayerPosition = { worldX: 85 + 169 * 192, worldZ: 20.5 + 180 * 192, groundY: 94, playerYaw: 0, landblock: 0, localX: 0, localY: 0, localZ: 0, inDungeon: false, onGround: true };
const FRAME_MS = 1000 / 144;

describe('OBS.mouse-look-toggle-source', () => {
  const saved: Record<string, unknown> = {};
  const GLOBALS = ['window', 'document', 'HTMLElement', 'Event'] as const;
  let c: CameraController;
  let canvas: HTMLElement;
  let sync: MovementSync;
  let sent: Uint8Array[];
  let posted: MoveLimiterEvent[];
  let clock: number;
  /** The fake browser's pointer lock: the element holding it, and exits asked for that have not landed yet. */
  let lockElement: unknown;
  let exitsPending: number;

  const stateOf = (): MovementState => ({
    forward: c.isMovingForward, backward: c.isMovingBackward, turnLeft: c.isTurningLeft, turnRight: c.isTurningRight,
    strafeLeft: c.isStrafingLeft, strafeRight: c.isStrafingRight, running: c.isRunning, forwardHoldRun: c.rawForwardHoldRun,
    runToggle: c.runToggle, serverControlled: c.controlledByServer, movementEvent: c.movementEvents,
  });
  /** Frames at 144 fps, as main.ts's loop: the camera's update, then MovementSync's. */
  const frames = (ms: number) => {
    for (let t = 0; t < ms; t += FRAME_MS) { clock += FRAME_MS; c.update(FRAME_MS / 1000); sync.update(stateOf(), POS, clock); }
  };
  const mouse = (type: 'mousedown' | 'mouseup', button: number) =>
    canvas.dispatchEvent(new domWindow.MouseEvent(type, { button, bubbles: true, cancelable: true }));
  const moveToStates = () => sent.filter((m) => new DataView(m.buffer, m.byteOffset).getUint32(8, true) === GameActionType.MoveToState).length;
  /** The browser's pending pointer-lock exit lands. */
  const exitLands = () => { exitsPending--; lockElement = null; domWindow.document.dispatchEvent(new domWindow.Event('pointerlockchange')); };

  afterAll(() => restoreDomGlobals(GLOBALS, saved));
  afterEach(() => { CameraController.setUseMouseTurning(false); });
  beforeEach(() => {
    const g = globalThis as Record<string, unknown>;
    for (const key of GLOBALS) { if (!(key in saved)) saved[key] = g[key]; g[key] = key === 'window' ? domWindow : domWindow[key]; }
    domWindow.document.body.innerHTML = '<div id="root"><canvas></canvas></div>';
    const root = domWindow.document.getElementById('root');
    canvas = domWindow.document.querySelector('canvas');
    lockElement = null;
    exitsPending = 0;
    Object.defineProperty(domWindow.document, 'pointerLockElement', { configurable: true, get: () => lockElement });
    domWindow.document.exitPointerLock = () => { exitsPending++; };
    root.requestPointerLock = () => { lockElement = root; };
    clock = 1000;
    c = new CameraController(new THREE.PerspectiveCamera());
    c.clock = () => clock / 1000;
    c.bind(root);
    sent = [];
    posted = [];
    let seq = 0;
    sync = new MovementSync({ sendMessage: (b: Uint8Array) => { sent.push(b); } } as never, () => ++seq, () => seq);
    c.onMovementEvent = () => sync.sendMovementEventNow(stateOf(), POS, clock);
    const reporter = new MoveLimiterReporter({
      endpoint: 'https://bridge.example/__client', build: 'test', trace: 'abcdef0123456789', era: () => 'eor', server: () => null,
      context: () => ({ sources: c.recentMovementEventSources, fps: 144, routine: null, txPaced: 0, agent: false }),
      now: () => clock,
      send: (_url, body) => { posted.push(JSON.parse(body) as MoveLimiterEvent); },
    });
    sync.onLimiter = (kind, snap) => { reporter.engage(kind, snap); };
    frames(3000); // standing in the world a while: the baseline and the first position events are behind
  });

  it('the 2026-12-09 shape: a turn key, then five mouse-look toggles inside 250 ms: clicks by hand all go (BUG.move-limiter-holds-players); a flood engages the cap with mouse_look sources', () => {
    CameraController.setUseMouseTurning(true);
    c.simulateKeyDown('KeyA'); frames(40); c.simulateKeyUp('KeyA'); frames(60);
    c.simulateKeyDown('KeyA'); frames(300); c.simulateKeyUp('KeyA');
    frames(1500);
    const before = moveToStates();
    // The right button holds mouse-look under Use Mouse Turning: press, release, press, release, press, 40 ms apart.
    const steps: Array<['mousedown' | 'mouseup', number]> = [['mousedown', 2], ['mouseup', 2], ['mousedown', 2], ['mouseup', 2], ['mousedown', 2]];
    for (const [type, button] of steps) { mouse(type, button); frames(40); }
    // One MoveToState per toggle (retail's ToggleMouseLook), all byte-identical, none held back.
    expect(moveToStates() - before).toBe(5);
    expect(posted).toEqual([]);
    expect(c.isMouseLookActive).toBe(true);
    frames(1500);
    // Toggles no hand makes (1 ms apart) still stop at the cap.
    const flood = moveToStates();
    for (let i = 0; i < 2 + MovementSync.MOVE_TO_STATE_REPEATS; i++) { mouse(i % 2 === 0 ? 'mouseup' : 'mousedown', 2); clock += 1; }
    expect(moveToStates() - flood).toBe(1 + MovementSync.MOVE_TO_STATE_REPEATS);
    expect(sync.moveToStateRepeatsDropped).toBe(1);
    expect(posted).toHaveLength(1);
    const ev = posted[0];
    expect(ev).toMatchObject({ outcome: 'move_limiter', limiter: 'repeat', era: 'eor', fps: 144, agent: false });
    expect(new Set(ev.origins)).toEqual(new Set(['event']));
    expect(new Set(ev.sources)).toEqual(new Set(['mouse_look']));
    // The dropped copy carried nothing: mouse-look is on locally, and the server has the standing state it already had.
    expect(c.isMouseLookActive).toBe(true);
  });

  it('the same toggles at a hand\'s pace send one MoveToState each and engage nothing', () => {
    CameraController.setUseMouseTurning(true);
    const before = moveToStates();
    for (let i = 0; i < 6; i++) { mouse(i % 2 === 0 ? 'mousedown' : 'mouseup', 2); frames(90); }
    expect(moveToStates() - before).toBe(6);
    expect(posted).toEqual([]);
    expect(sync.moveToStateRepeatsDropped).toBe(0);
  });

  it('a toggle that changes the state is never a repeat: a held turn key becomes a sidestep and back on every toggle', () => {
    CameraController.setUseMouseTurning(true);
    c.simulateKeyDown('KeyA');
    frames(500);
    const before = moveToStates();
    for (let i = 0; i < 8; i++) { mouse(i % 2 === 0 ? 'mousedown' : 'mouseup', 2); frames(20); }
    expect(moveToStates() - before).toBe(8);
    expect(posted).toEqual([]);
  });

  it('without Use Mouse Turning no toggle sends anything, whatever made it (retail: ToggleMouseLook sends only with it)', () => {
    const before = moveToStates();
    for (let i = 0; i < 8; i++) { mouse(i % 2 === 0 ? 'mousedown' : 'mouseup', 1); frames(20); }
    c.setMouseLook(true, 'key'); c.setMouseLook(false, 'blur');
    expect(moveToStates() - before).toBe(0);
    expect(c.movementEvents).toBe(0);
  });

  it('each toggle is named by what made it: a mouse button, a key, the browser dropping pointer lock, the window losing focus', () => {
    CameraController.setUseMouseTurning(true);
    mouse('mousedown', 2); frames(300);
    mouse('mouseup', 2); frames(300); // the release asks the browser to drop the lock
    expect(exitsPending).toBe(1);
    exitLands(); // landing with mouse-look already off: no toggle
    c.setMouseLook(true, 'key'); frames(300); // main.ts mouseLookDown / altCameraDown
    c.setMouseLook(false, 'key'); frames(300); exitLands();
    mouse('mousedown', 2); frames(300);
    // Esc: the browser drops the lock while the button is held.
    lockElement = null;
    domWindow.document.dispatchEvent(new domWindow.Event('pointerlockchange'));
    expect(c.isMouseLookActive).toBe(false);
    frames(300);
    c.setMouseLook(true); frames(300); // the default stays a mouse button
    c.setMouseLook(false, 'blur'); // main.ts's window blur
    expect(c.recentMovementEventSources).toEqual([
      'mouse_look', 'mouse_look', 'mouse_look_key', 'mouse_look_key', 'mouse_look', 'mouse_look_unlock', 'mouse_look', 'mouse_look_blur',
    ]);
    expect(posted).toEqual([]);
  });

  it('the bridge keeps the new names', () => {
    expect([...BRIDGE_MOVEMENT_EVENT_SOURCES]).toEqual([...MOVEMENT_EVENT_SOURCES]);
    const names = ['mouse_look', 'mouse_look_key', 'mouse_look_unlock', 'mouse_look_blur'];
    expect(sanitizeClientMoveLimiter({ outcome: 'move_limiter', sources: names })!.sources).toEqual(names);
  });
});
