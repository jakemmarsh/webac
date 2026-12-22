/**
 * BUG.outdoor-arrival-stale-feet-height — a position sent between a server placement and the first frame that
 * finds ground under it reports the placement's own height.
 *
 * Prod, AC1999, 2026-12-22 13:02:13Z: 67 ms after a portal arrival was placed, an input's MoveToState (the player
 * held forward) carried a position 22 m below the arrival at the same x / y, and the server (a MoveToState 10 m or
 * more from its copy forces the position) snapped the player: `portal_unasked_move via=blip mtsDist=22 mtsDz=-22
 * mtsVia=event mtsFirst=true`. The outdoor arrival left the floor height of the place the player came from.
 *
 * The body below keeps main.ts's height state and runs its three steps (placement, input send, frame) through the
 * shipped functions: ArrivalFeet (what a send reports, what a placement seeds), outdoorGround.floorSearchFromY and
 * fallPhysics.losesContact (how a frame resolves an arrival), and the real MovementSync for the bytes.
 */
import { describe, it, expect } from 'vitest';
import { deserializeMessage } from '@ac/network';
import { MovementSync, type PlayerPosition, type MovementState } from '../packages/renderer/src/network/MovementSync.js';
import { currentFeetHeight, arrivalGroundSeed, pendingArrivalFor, frameGroundFallback, type FeetHeightState } from '../packages/renderer/src/world/ArrivalFeet.js';
import { floorSearchFromY } from '../packages/renderer/src/world/outdoorGround.js';
import { losesContact, PLAYER_STEP_DOWN_HEIGHT } from '../packages/renderer/src/world/fallPhysics.js';

const IDLE: MovementState = { forward: false, backward: false, turnLeft: false, turnRight: false, strafeLeft: false, strafeRight: false, running: true };
const RUN: MovementState = { ...IDLE, forward: true };
const REST = 0.005; // the human Setup's origin rest height (verify-wire-origin-rest-height.ts)

/** main.ts's height state and the steps that write it. `ground(fromY)` = the world's floor under the body, null = not loaded. */
function body(start: { groundY: number; inDungeon?: boolean }) {
  const s: FeetHeightState = { airborne: false, airborneBaseY: 0, offsetY: 0, lastGroundY: start.groundY, pendingArrivalZ: null };
  let inDungeon = start.inDungeon ?? false;
  let x = 100, zHoriz = 100;
  const sent: Array<{ z: number; kind: string }> = [];
  const conn = { sendMessage: (bytes: Uint8Array) => { if (deserializeMessage(bytes).type !== 'action') throw new Error('expected a GameAction'); } };
  let seq = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sync = new MovementSync(conn as any, () => ++seq);
  sync.originRest = () => REST;
  sync.onPositionSent = (f) => { sent.push({ z: f.z, kind: f.kind }); };
  const pos = (feetY = currentFeetHeight(s, REST)): PlayerPosition => ({
    worldX: x, worldZ: zHoriz, groundY: feetY, playerYaw: 0, landblock: inDungeon ? 0x01aa01d2 : 0,
    localX: 0, localY: 0, localZ: 0, inDungeon, onGround: !s.airborne,
  });
  return {
    s, sent,
    /** handleTeleportToPosition / startGame: an outdoor placement at server height z; `groundAtPlacement` null = terrain not loaded. */
    placeOutdoor(z: number, groundAtPlacement: number | null) {
      s.airborne = false; s.offsetY = 0; inDungeon = false;
      s.lastGroundY = arrivalGroundSeed(groundAtPlacement, z, REST);
      s.pendingArrivalZ = pendingArrivalFor(false, z);
    },
    /** handleTeleportToPosition's interior branch: the floor is the server's height. */
    placeInterior(z: number) {
      s.airborne = false; s.offsetY = 0; inDungeon = true;
      s.lastGroundY = z;
      s.pendingArrivalZ = pendingArrivalFor(true, z);
    },
    /** applyServerPositionCorrection's snap: the newer placement seeds the floor and ends a pending arrival. */
    snap(groundY: number) { s.airborne = false; s.offsetY = 0; s.lastGroundY = groundY; s.pendingArrivalZ = null; },
    /** cameraController.onMovementEvent: an input's MoveToState, outside the frame loop. */
    inputSend(state: MovementState = RUN) { sync.sendMovementEventNow(state, pos()); return sent[sent.length - 1].z; },
    /** HandleReceivedPosition's SendPositionEvent after a blip. */
    positionSend() { sync.sendAutonomousPositionNow(pos()); return sent[sent.length - 1].z; },
    /** One frame's ground step (main.ts frame loop): the floor search, the arrival's resolution, the floor kept. Returns where the search started. */
    frame(ground: (fromY: number) => number | null, move = 0) {
      x += move;
      const from = floorSearchFromY(inDungeon ? null : s.pendingArrivalZ, s.airborne ? s.airborneBaseY + s.offsetY : s.lastGroundY, 0);
      const found = ground(from);
      s.lastGroundY = found ?? frameGroundFallback(inDungeon ? null : s.pendingArrivalZ, REST);
      if (s.pendingArrivalZ !== null && found !== null && !inDungeon) {
        if (losesContact(s.pendingArrivalZ, found, PLAYER_STEP_DOWN_HEIGHT)) { s.airborne = true; s.airborneBaseY = s.pendingArrivalZ; s.offsetY = 0; }
        s.pendingArrivalZ = null;
      }
      return from;
    },
    fall(dy: number) { s.offsetY += dy; },
  };
}

describe('BUG.outdoor-arrival-stale-feet-height', () => {
  it('an outdoor arrival 22 m above where the player was: an input MoveToState before any frame sends the arrival height', () => {
    const b = body({ groundY: 10 });
    b.placeOutdoor(32.005, 32);
    expect(b.inputSend()).toBeCloseTo(32.005, 6);
    // ...and with the terrain not loaded at placement (no ground found): the server's own z, not the old 10.
    const c = body({ groundY: 10 });
    c.placeOutdoor(32.005, null);
    expect(c.inputSend()).toBeCloseTo(32.005, 6);
  });

  it('an outdoor arrival 22 m below where the player was sends the arrival height too', () => {
    const b = body({ groundY: 54 });
    b.placeOutdoor(32.005, null);
    expect(b.inputSend()).toBeCloseTo(32.005, 6);
    expect(b.s.lastGroundY).toBeCloseTo(32, 6); // the first frame's collision step stands here, not at 54
  });

  it('frames that find no ground under the arrival keep its height (not 0), and the search starts from it', () => {
    const b = body({ groundY: 10 });
    b.placeOutdoor(32.005, null);
    expect(b.frame(() => null)).toBeCloseTo(32.005, 6);
    expect(b.s.lastGroundY).toBeCloseTo(32, 6);
    expect(b.inputSend()).toBeCloseTo(32.005, 6);
    expect(b.s.pendingArrivalZ).toBe(32.005); // still unresolved
  });

  it('the first frame with ground ends the hold: later sends follow the real floor as the body moves', () => {
    const b = body({ groundY: 10 });
    b.placeOutdoor(32.005, 32);
    b.frame(() => 32);
    expect(b.s.pendingArrivalZ).toBeNull();
    expect(b.s.airborne).toBe(false);
    // Running downhill: each frame's floor is what goes out, never the arrival's height again.
    b.frame(() => 31.2, 3);
    expect(b.inputSend(IDLE)).toBeCloseTo(31.205, 6);
    b.frame(() => 29.9, 3);
    expect(b.positionSend()).toBeCloseTo(29.905, 6);
  });

  it('the ground a frame finds differs from the arrival z by a step: the found floor is sent, not the arrival', () => {
    const b = body({ groundY: 10 });
    b.placeOutdoor(32.005, null);
    b.frame(() => 31.4); // within StepDownHeight: contact kept
    expect(b.s.airborne).toBe(false);
    expect(b.inputSend()).toBeCloseTo(31.405, 6);
  });

  it('an arrival in the air (GAP.7) holds its height until the frame starts the fall from it, then falls', () => {
    const b = body({ groundY: 10 });
    b.placeOutdoor(60, 32); // ground found 28 m below at placement
    expect(b.inputSend()).toBeCloseTo(60, 6); // the arrival, not the ground far below it
    b.frame(() => 32);
    expect(b.s.airborne).toBe(true);
    expect(b.s.pendingArrivalZ).toBeNull();
    b.fall(-1.5);
    expect(b.inputSend()).toBeCloseTo(58.5 + REST, 6);
  });

  it('an interior arrival stays as it was: the server height is the floor, nothing pending', () => {
    const b = body({ groundY: 40 });
    b.placeInterior(-6);
    expect(b.s.pendingArrivalZ).toBeNull();
    expect(b.inputSend()).toBeCloseTo(-6 + REST, 6);
    b.frame(() => -6.75, 1); // down a stair
    expect(b.inputSend()).toBeCloseTo(-6.75 + REST, 6);
  });

  it('an interior arrival ends an outdoor one still pending (no height of the place left behind)', () => {
    const b = body({ groundY: 10 });
    b.placeOutdoor(32.005, null);
    b.placeInterior(-6);
    expect(b.inputSend()).toBeCloseTo(-6 + REST, 6);
    expect(b.frame(() => -6)).toBeCloseTo(-6, 6); // the floor search starts at the dungeon floor
  });

  it('a forced-position snap after an unresolved arrival reports the snap, and no fall starts from the old arrival', () => {
    const b = body({ groundY: 10 });
    b.placeOutdoor(60, null);
    b.snap(20);
    expect(b.positionSend()).toBeCloseTo(20 + REST, 6);
    b.frame(() => 20);
    expect(b.s.airborne).toBe(false);
  });

  it('in the air the height is the jump or fall, whatever is pending', () => {
    expect(currentFeetHeight({ airborne: true, airborneBaseY: 50, offsetY: 2, lastGroundY: 10, pendingArrivalZ: 32 }, REST)).toBe(52);
    // No arrival pending: the floor, as before.
    expect(currentFeetHeight({ airborne: false, airborneBaseY: 50, offsetY: 0, lastGroundY: 10, pendingArrivalZ: null }, REST)).toBe(10);
    expect(frameGroundFallback(null, REST)).toBe(0);
  });
});
