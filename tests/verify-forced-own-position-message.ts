/**
 * acDebug.forceOwnPosition (dev tooling for BUG.forced-position-tunnel-in-buildings, 2026-12-20): the message it
 * builds is a server's forced position. Its bytes go through the real ServerMessageHandler (the entry the network
 * feeds), and what comes out is judged by the self-position gate's own rule (isSequenceNewer on the
 * ObjectForcePosition stamp, SmartBox::HandleReceivedPosition @ 0x00453fd0).
 * main.ts's own handler body is inside the page and not reachable from a test.
 */
import { describe, it, expect } from 'vitest';
import { GameMessageOpcode } from '@ac/network';
import { buildForcedOwnPositionMessage, nextForcePositionSequence } from '../packages/renderer/src/network/ForcedOwnPosition';
import { ServerMessageHandler, type UpdatePositionData } from '../packages/renderer/src/network/ServerMessageHandler';
import { isSequenceNewer } from '../packages/renderer/src/world/ServerObjectManager';

const ME = 0x50000001;
const ROOM = 0xc98c010d;

function feed(stamps: { instanceSequence: number; teleportSequence: number; forcePositionSequence: number }, pos = { cell: ROOM, x: 84.25, y: 131.5, z: 66.005 }): UpdatePositionData {
  const got: UpdatePositionData[] = [];
  const h = new ServerMessageHandler();
  h.setHandlers({ onUpdatePosition: (d) => { got.push(d); } });
  h.handleMessage(buildForcedOwnPositionMessage(ME, pos, stamps));
  expect(got).toHaveLength(1);
  return got[0];
}

describe('the forced own position a dev probe feeds the client', () => {
  it('parses through the real handler as an UpdatePosition for the player at that spot', () => {
    const msg = buildForcedOwnPositionMessage(ME, { cell: ROOM, x: 1, y: 2, z: 3 }, { instanceSequence: 7, teleportSequence: 3, forcePositionSequence: 11 });
    expect(msg.type).toBe('direct');
    expect(msg.opcode).toBe(GameMessageOpcode.UpdatePosition);
    const d = feed({ instanceSequence: 7, teleportSequence: 3, forcePositionSequence: 11 });
    expect(d.guid).toBe(ME);
    expect(d.landblock >>> 0).toBe(ROOM);
    expect(d.x).toBeCloseTo(84.25, 4);
    expect(d.y).toBeCloseTo(131.5, 4);
    expect(d.z).toBeCloseTo(66.005, 4);
    expect([d.rw, d.rx, d.ry, d.rz]).toEqual([1, 0, 0, 0]);
    expect(d.velocityX).toBeUndefined();
    expect(d.placementId).toBe(0);
  });

  it('only the force-position stamp is newer: a forced position, not a teleport or a new instance', () => {
    const held = { instanceSequence: 7, teleportSequence: 3, forcePositionSequence: 11 };
    const d = feed(held);
    expect(isSequenceNewer(d.forcePositionSequence, held.forcePositionSequence)).toBe(true);
    expect(isSequenceNewer(d.teleportSequence, held.teleportSequence)).toBe(false);
    expect(d.instanceSequence).toBe(7);
    // Fed again with the stamps the handler would now hold, it is forced again (each call is one more).
    const again = feed({ ...held, forcePositionSequence: d.forcePositionSequence });
    expect(isSequenceNewer(again.forcePositionSequence, d.forcePositionSequence)).toBe(true);
  });

  it('the ushort stamp wraps and is still newer', () => {
    expect(nextForcePositionSequence(0xffff)).toBe(0);
    const d = feed({ instanceSequence: 0xffff, teleportSequence: 0xffff, forcePositionSequence: 0xffff });
    expect(d.forcePositionSequence).toBe(0);
    expect(isSequenceNewer(d.forcePositionSequence, 0xffff)).toBe(true);
    expect(d.instanceSequence).toBe(0xffff);
    expect(isSequenceNewer(d.teleportSequence, 0xffff)).toBe(false);
  });

  it('a heading given is carried', () => {
    const d = feed({ instanceSequence: 1, teleportSequence: 1, forcePositionSequence: 1 }, { cell: ROOM, x: 0, y: 0, z: 0, rw: 0.5, rx: 0, ry: 0, rz: -0.5 } as never);
    expect([d.rw, d.rz]).toEqual([0.5, -0.5]);
  });
});
