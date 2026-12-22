/**
 * BUG.wire-origin-rest-height — positions go out at the body origin's height, where retail's body stands.
 *
 * Retail rests the feet sphere its full radius off the floor (CPolygon::adjust_sphere_to_plane @ 0x00538210), and a
 * player Setup's feet sphere is centred a little less than its radius above the origin (0x02000001: radius 0.48,
 * centre z 0.475), so a standing retail body's origin is 5 mm above the floor and that is the z it reports. Ours
 * reported the floor's own height. The AC1999 server tests every position against its own collision: its local log
 * (2026-12-22) has each MoveToState of a standing body 0.005 m from its copy and the sweep to it refused.
 *
 * The lift comes from the player's Setup and scale (DungeonCollision.originRestHeight), in every era; a
 * MovementSync nobody has given one sends the feet height as before.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import { deserializeMessage, parseAutonomousPositionPayload, GameActionType } from '@ac/network';
import { MovementSync, type PlayerPosition, type MovementState } from '../packages/renderer/src/network/MovementSync.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { ac1999Dats } from './_harness/dungeonNav.js';

const IDLE: MovementState = { forward: false, backward: false, turnLeft: false, turnRight: false, strafeLeft: false, strafeRight: false, running: true };
const RUN: MovementState = { ...IDLE, forward: true };
// A dungeon floor at z = -6 (the AC1999 Lair of Death junction 0x01AA01D2).
const STAND: PlayerPosition = { worldX: 1 * 192 + 40.4, worldZ: 0xaa * 192 - 86.8, groundY: -6, playerYaw: 0, landblock: 0x01aa01d2, localX: 0, localY: 0, localZ: 0, inDungeon: true, onGround: true };
// The retail human Setup's two body spheres (0x02000001), as the DAT has them.
const HUMAN = { radius: 0.6788, height: 1.835, stepUpHeight: 0.4, spheres: [{ origin: { z: 0.475 }, radius: 0.48 }, { origin: { z: 1.35 }, radius: 0.48 }] };

function harness() {
  const sent: Array<{ type: number; payload: Uint8Array }> = [];
  const conn = {
    sendMessage: (bytes: Uint8Array) => {
      const m = deserializeMessage(bytes);
      if (m.type !== 'action') throw new Error('expected a GameAction');
      sent.push({ type: m.actionType, payload: m.payload });
    },
  };
  let seq = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sync = new MovementSync(conn as any, () => ++seq);
  const frames: Array<{ z: number; kind: string }> = [];
  sync.onPositionSent = (f) => { frames.push({ z: f.z, kind: f.kind }); };
  const aps = () => sent.filter((m) => m.type === GameActionType.AutonomousPosition).map((m) => parseAutonomousPositionPayload(m.payload));
  return { sync, aps, frames };
}

describe('BUG.wire-origin-rest-height', () => {
  it('a player Setup stands its origin radius − sphere height above the floor, scaled', () => {
    const dc = new DungeonCollision();
    dc.setPlayerDimensions(HUMAN, 1);
    expect(dc.originRestHeight).toBeCloseTo(0.005, 6);
    dc.setPlayerDimensions(HUMAN, 1.1);
    expect(dc.originRestHeight).toBeCloseTo(0.0055, 6);
    // A Setup whose feet sphere is centred at or above its radius rests on the origin: never a negative lift.
    dc.setPlayerDimensions({ ...HUMAN, spheres: [{ origin: { z: 0.5 }, radius: 0.48 }, { origin: { z: 1.35 }, radius: 0.48 }] }, 1);
    expect(dc.originRestHeight).toBe(0);
  });

  it('every position sent is the origin: an AutonomousPosition, a MoveToState, an event-driven send and peekFrame', () => {
    const dc = new DungeonCollision();
    dc.setPlayerDimensions(HUMAN, 1);
    const { sync, aps, frames } = harness();
    sync.originRest = () => dc.originRestHeight;

    sync.update(IDLE, STAND, 0);
    expect(aps()).toHaveLength(1);
    expect(aps()[0].z).toBeCloseTo(-5.995, 5);
    expect(aps()[0].landblockId).toBe(0x01aa01d2);

    sync.update(RUN, { ...STAND, worldX: STAND.worldX + 0.1 }, 100); // the key going down: a MoveToState
    sync.sendMovementEventNow(IDLE, STAND, 200);
    sync.sendAutonomousPositionNow({ ...STAND, groundY: -6.6 }); // a step lower
    expect(frames.length).toBeGreaterThanOrEqual(4);
    expect(frames.some((f) => f.kind === 'mts')).toBe(true);
    for (const f of frames.slice(0, -1)) expect(f.z).toBeCloseTo(-5.995, 5);
    expect(frames[frames.length - 1].z).toBeCloseTo(-6.595, 5);

    expect(sync.peekFrame(STAND).z).toBeCloseTo(-5.995, 5);
    // The last position remembered is the one sent, so a standing body sends nothing more.
    expect(sync.lastSentPositionEvent!.z).toBeCloseTo(-6.595, 5);
  });

  it('a standing body still sends one position and then nothing (the lift is not a frame change)', () => {
    const dc = new DungeonCollision();
    dc.setPlayerDimensions(HUMAN, 1);
    const { sync, aps } = harness();
    sync.originRest = () => dc.originRestHeight;
    for (let t = 0; t < 19_000; t += 250) sync.update(IDLE, STAND, t);
    expect(aps()).toHaveLength(1);
  });

  it('with no lift given, the feet height goes out unchanged', () => {
    const { sync, aps } = harness();
    sync.update(IDLE, STAND, 0);
    expect(aps()[0].z).toBe(-6);
    expect(sync.peekFrame(STAND).z).toBe(-6);
  });

  describe.skipIf(!existsSync(DAT_PATHS.portal))('end of retail and Dark Majesty DATs (the same human Setup)', () => {
    let rest = 0;
    beforeAll(() => {
      const setup = new SetupModel(new DatReader(openDat(DAT_PATHS.portal).getFileData(0x02000001)!));
      const dc = new DungeonCollision();
      dc.setPlayerDimensions(setup, 1);
      rest = dc.originRestHeight;
    });
    it('the human Setup 0x02000001 rests 5 mm up', () => { expect(rest).toBeCloseTo(0.005, 5); });
  });

  describe.skipIf(!ac1999Dats())('AC1999 DATs', () => {
    let rest = 0;
    beforeAll(() => {
      const setup = new SetupModel(new DatReader(ac1999Dats()!.portal.getFileData(0x02000001)!));
      const dc = new DungeonCollision();
      dc.setPlayerDimensions(setup, 1);
      rest = dc.originRestHeight;
    });
    it('the human Setup 0x02000001 rests 5 mm up', () => { expect(rest).toBeCloseTo(0.005, 5); });
  });
});
