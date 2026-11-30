/**
 * BUG.drag-swallows-key-release (DreamWeave owner, 2026-11-29):
 *  1. "If I pick up an item while turning, it does not register the turn key up (in this case, 'a') and stop the
 *     turning. Turning only stops when I repeat the 'a' key so it registers the key up."
 *  2. "If I have clicked to pick up an item, I cannot also move the character around using wasd."
 *
 * The pickup drag is a native HTML drag, and the HTML drag-and-drop processing model suppresses keyboard events
 * from the drag's start to its end, so a key released mid-drag never delivers its keyup: CameraController kept it
 * held, the turn went on, and a fresh press of that key was dropped as an OS repeat of a held key. The fix
 * (input/HeldInputRelease.ts) releases held keys when the drag ends, as window blur already did, and the release
 * now tells the server (CameraController.releaseAllKeys raises one movement event).
 *
 * BEHAVIORAL: the real CameraController.bind() listeners and MovementSync, wired as main.ts wires them, driven by
 * DOM-shaped events on Node EventTargets. A suppressed keyup is modelled by not dispatching it, which is what the
 * browser does.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as THREE from 'three';
import { Window } from 'happy-dom';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { MovementSync, type MovementState, type PlayerPosition } from '../packages/renderer/src/network/MovementSync.js';
import { bindHeldInputRelease } from '../packages/renderer/src/input/HeldInputRelease.js';

const g = globalThis as unknown as { document?: unknown };
let savedDocument: unknown;
beforeAll(() => { savedDocument = g.document; g.document = { activeElement: null }; });
afterAll(() => { g.document = savedDocument; });

const POS: PlayerPosition = { worldX: 85 + 169 * 192, worldZ: 20.5 + 180 * 192, groundY: 94, playerYaw: 0, landblock: 0, localX: 0, localY: 0, localZ: 0, inDungeon: false, onGround: true };
const stateOf = (c: CameraController): MovementState => ({
  forward: c.isMovingForward, backward: c.isMovingBackward, turnLeft: c.isTurningLeft, turnRight: c.isTurningRight,
  strafeLeft: c.isStrafingLeft, strafeRight: c.isStrafingRight, running: c.isRunning, forwardHoldRun: c.rawForwardHoldRun,
  runToggle: c.runToggle, serverControlled: c.controlledByServer || c.consumeSilentTakeBack(), movementEvent: c.movementEvents,
});

function key(type: 'keydown' | 'keyup', code: string): Event {
  const e = new Event(type);
  Object.assign(e, { code, repeat: false, altKey: false });
  return e;
}

type Sent = { what: 'moveToState'; state: MovementState } | { what: 'pickup' };

/** The client as main.ts wires it: bind() on the page, key events send at once, frames run useTime + update. */
function client(targets?: { window: EventTarget; document: EventTarget & { visibilityState?: string } }) {
  const c = new CameraController(new THREE.PerspectiveCamera(75, 1, 0.1, 1000));
  const el = new EventTarget();
  c.bind(el as unknown as HTMLElement);
  // The retail default keymap's movement keys are their own canonical codes.
  c.keyTranslator = (code) => code;
  const log: Sent[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sync = new MovementSync({ sendMessage: () => {} } as any, () => 1);
  sync.onMoveToStateSent = () => { log.push({ what: 'moveToState', state: stateOf(c) }); };
  c.onMovementEvent = () => sync.sendMovementEventNow(stateOf(c), POS);
  let takenBack = 0;
  c.onTakeControlFromServer = () => { takenBack++; };
  const win = targets?.window ?? new EventTarget();
  const doc = targets?.document ?? Object.assign(new EventTarget(), { visibilityState: 'visible' });
  // main.ts's release callback (the movement half of it).
  bindHeldInputRelease({ window: win, document: doc }, () => { c.releaseAllKeys(); c.stopHeldActions(); });
  let t = 0;
  const frames = (n: number, movingTo: boolean): void => {
    for (let i = 0; i < n; i++) { c.useTime(false, movingTo); t += 16; sync.update(stateOf(c), POS, t); }
  };
  sync.update(stateOf(c), POS, 0);
  const moveToStates = () => log.filter((s) => s.what === 'moveToState') as { what: 'moveToState'; state: MovementState }[];
  return { c, el, win, doc, log, frames, moveToStates, takenBack: () => takenBack };
}

describe('a key released during a native drag (its keyup suppressed) stops when the drag ends', () => {
  it('turn left held, pickup drag, A released mid-drag: the turn stops at the drop and the server is told first', () => {
    // A real DOM, so the drop's capture-before-target order is the browser's, not the test's.
    const w = new Window();
    const k = client({ window: w as unknown as EventTarget, document: w.document as unknown as EventTarget });
    const pack = w.document.createElement('div');
    w.document.body.appendChild(pack);
    // The pack cell's drop handler is what sends PutItemInContainer.
    pack.addEventListener('drop', () => { k.log.push({ what: 'pickup' }); });

    k.el.dispatchEvent(key('keydown', 'KeyA'));
    expect(k.c.isTurningLeft).toBe(true);
    k.frames(10, false);
    const before = k.moveToStates().length;
    const mark = k.log.length;
    pack.dispatchEvent(new w.Event('dragstart', { bubbles: true }));
    // The player lets go of A here; the browser delivers no keyup during the drag.
    k.frames(10, false);
    pack.dispatchEvent(new w.Event('drop', { bubbles: true }));
    pack.dispatchEvent(new w.Event('dragend', { bubbles: true }));
    expect(k.c.isTurningLeft).toBe(false);
    // One stop went out, and it went out BEFORE the pickup (ACE cancels a pickup's walk on a later MoveToState).
    expect(k.log.slice(mark)).toMatchObject([{ what: 'moveToState', state: { turnLeft: false } }, { what: 'pickup' }]);
    // The dragend after the drop found nothing held: no second MoveToState.
    k.frames(10, false);
    expect(k.moveToStates().length).toBe(before + 1);
  });

  it('a drag that ends with no drop (outside the page, Escape) releases on the dragend alone', () => {
    const k = client();
    k.el.dispatchEvent(key('keydown', 'KeyA'));
    k.frames(5, false);
    const before = k.moveToStates().length;
    k.win.dispatchEvent(new Event('dragstart'));
    // A released mid-drag (no keyup); the drag is cancelled: no drop event, only dragend.
    k.win.dispatchEvent(new Event('dragend'));
    expect(k.c.isTurningLeft).toBe(false);
    expect(k.moveToStates().length).toBe(before + 1);
    expect(k.log.at(-1)).toMatchObject({ what: 'moveToState', state: { turnLeft: false } });
  });

  it('a key released mid-drag no longer swallows its own next press: W after the drop moves and cancels the walk', () => {
    const k = client();
    k.el.dispatchEvent(key('keydown', 'KeyW'));
    k.win.dispatchEvent(new Event('dragstart'));
    // W released mid-drag (no keyup), then the drop and the drag's end.
    k.win.dispatchEvent(new Event('drop'));
    k.log.push({ what: 'pickup' });
    k.win.dispatchEvent(new Event('dragend'));
    // What the fix changes: W is no longer held (before it, it stayed held and the run went on).
    expect(k.c.movementInputHeld).toBe(false);
    expect(k.c.isMovingForward).toBe(false);
    // ACE's MoveToObject for the pickup arrives, and the walk runs with nothing held.
    k.c.loseControlToServer();
    k.frames(30, true);
    expect(k.c.controlledByServer).toBe(true);
    const sentBefore = k.moveToStates().length;
    // The player presses W again: before the fix pressKey dropped it as a repeat of the stuck W.
    k.el.dispatchEvent(key('keydown', 'KeyW'));
    expect(k.c.controlledByServer).toBe(false);
    expect(k.takenBack()).toBe(1); // main.ts: stopPlayerMoveTo('input') + StopCompletely
    expect(k.c.isMovingForward).toBe(true);
    expect(k.moveToStates().length).toBe(sentBefore + 1);
    expect(k.log.at(-1)).toMatchObject({ what: 'moveToState', state: { forward: true } });
  });

  it('a key held THROUGH the drop is released, then its OS auto-repeat presses it again and cancels the walk', () => {
    const k = client();
    k.el.dispatchEvent(key('keydown', 'KeyW'));
    k.win.dispatchEvent(new Event('dragstart'));
    const mark = k.log.length;
    k.win.dispatchEvent(new Event('drop'));
    k.log.push({ what: 'pickup' });
    k.win.dispatchEvent(new Event('dragend'));
    // The release's stop went out before the pickup.
    expect(k.log.slice(mark)).toMatchObject([{ what: 'moveToState', state: { forward: false } }, { what: 'pickup' }]);
    k.c.loseControlToServer();
    k.frames(5, true);
    // W is still physically down: the next OS auto-repeat keydown arrives.
    const repeat = key('keydown', 'KeyW');
    Object.assign(repeat, { repeat: true });
    k.el.dispatchEvent(repeat);
    expect(k.c.isMovingForward).toBe(true);
    expect(k.c.controlledByServer).toBe(false);
    // A MoveToState AFTER the pickup: ACE's StopExistingMoveToChains cancels the walk, as retail's would.
    expect(k.log.at(-1)).toMatchObject({ what: 'moveToState', state: { forward: true } });
    expect(k.log.findIndex((s) => s.what === 'pickup')).toBeLessThan(k.log.length - 1);
  });

  it('control: with no drag in the way, W during the pickup walk cancels it as retail does', () => {
    const k = client();
    k.log.push({ what: 'pickup' });
    k.c.loseControlToServer();
    k.frames(30, true);
    k.el.dispatchEvent(key('keydown', 'KeyW'));
    expect(k.c.controlledByServer).toBe(false);
    expect(k.c.isMovingForward).toBe(true);
    expect(k.log.at(-1)).toMatchObject({ what: 'moveToState', state: { forward: true } });
  });

  it('a plain left press in the world (a drag source) leaves nothing to send when the drag ends', () => {
    const k = client();
    k.c.mouseLeftButton(true); // the press that became the drag; its mouseup is suppressed too
    k.frames(5, false);
    const before = k.moveToStates().length;
    k.win.dispatchEvent(new Event('drop'));
    k.win.dispatchEvent(new Event('dragend'));
    expect(k.moveToStates().length).toBe(before);
  });
});

describe('focus loss releases held keys and tells the server', () => {
  it('window blur: the held turn stops and a stop MoveToState goes out', () => {
    const k = client();
    k.el.dispatchEvent(key('keydown', 'KeyA'));
    const before = k.moveToStates().length;
    k.win.dispatchEvent(new Event('blur'));
    expect(k.c.isTurningLeft).toBe(false);
    expect(k.moveToStates().length).toBe(before + 1);
    expect(k.log.at(-1)).toMatchObject({ what: 'moveToState', state: { turnLeft: false } });
    // Pressing A again turns again (it is no longer taken for an OS repeat of a held key).
    k.el.dispatchEvent(key('keydown', 'KeyA'));
    expect(k.c.isTurningLeft).toBe(true);
  });

  it('the page going hidden releases held keys; becoming visible does not', () => {
    const k = client();
    const doc = k.doc as EventTarget & { visibilityState: string };
    k.el.dispatchEvent(key('keydown', 'KeyD'));
    doc.dispatchEvent(new Event('visibilitychange')); // still visible
    expect(k.c.isTurningRight).toBe(true);
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(k.c.isTurningRight).toBe(false);
  });

  it('macOS Cmd coming up (MetaLeft keyup) with a movement key held stops it and sends a stop', () => {
    const k = client();
    k.el.dispatchEvent(key('keydown', 'KeyA'));
    const before = k.moveToStates().length;
    k.el.dispatchEvent(key('keyup', 'MetaLeft'));
    expect(k.c.isTurningLeft).toBe(false);
    expect(k.moveToStates().length).toBe(before + 1);
    expect(k.log.at(-1)).toMatchObject({ what: 'moveToState', state: { turnLeft: false } });
  });

  it('under server control the release only empties the lists (a key-up there sends nothing)', () => {
    const k = client();
    k.el.dispatchEvent(key('keydown', 'KeyA'));
    k.c.loseControlToServer();
    const before = k.moveToStates().length;
    k.win.dispatchEvent(new Event('blur'));
    expect(k.moveToStates().length).toBe(before);
    expect(k.c.movementInputHeld).toBe(false);
  });
});
