/**
 * Dev tooling (acDebug.forceOwnPosition, BUG.forced-position-tunnel-in-buildings): the UpdatePosition message a
 * server sends when it forces the player's position, as bytes, so a probe can feed it to the client's own message
 * handler without a server that does it.
 *
 * ACE Player_Tick.cs sets Location, takes GetNextSequence(ObjectForcePosition) and sends UpdatePosition; the client
 * applies a position to its own player only when that stamp is newer (SmartBox::HandleReceivedPosition @ 0x00453fd0),
 * then BlipPlayer @ 0x00453940. The instance and teleport stamps are the session's own, unchanged, so this is a forced
 * position and nothing else. Layout: ServerMessageHandler.handleUpdatePosition (ACE PositionPack).
 */
import { BinaryWriter, GameMessageOpcode } from '@ac/network';
import type { DirectMessage } from '@ac/network';

export interface ForcedOwnPosition {
  /** The full cell id (landblock + cell). */
  cell: number;
  x: number;
  y: number;
  z: number;
  /** Heading quaternion; identity when left out (the client keeps its own heading on a blip). */
  rw?: number; rx?: number; ry?: number; rz?: number;
}

/** The stamps the session holds now (MovementSync's). */
export interface OwnPositionStamps {
  instanceSequence: number;
  teleportSequence: number;
  forcePositionSequence: number;
}

/** The ObjectForcePosition stamp after one more forced position (a ushort: 0xFFFF wraps to 0). */
export function nextForcePositionSequence(current: number): number {
  return (current + 1) & 0xffff;
}

export function buildForcedOwnPositionMessage(guid: number, pos: ForcedOwnPosition, stamps: OwnPositionStamps): DirectMessage {
  const w = new BinaryWriter(48);
  w.writeUInt32(guid >>> 0);
  w.writeUInt32(0); // PositionFlags: the whole quaternion, no velocity, no placement
  w.writeUInt32(pos.cell >>> 0);
  w.writeFloat32(pos.x);
  w.writeFloat32(pos.y);
  w.writeFloat32(pos.z);
  w.writeFloat32(pos.rw ?? 1);
  w.writeFloat32(pos.rx ?? 0);
  w.writeFloat32(pos.ry ?? 0);
  w.writeFloat32(pos.rz ?? 0);
  w.writeUInt16(stamps.instanceSequence & 0xffff);
  w.writeUInt16(0); // ObjectPosition: not read for the player's own object
  w.writeUInt16(stamps.teleportSequence & 0xffff);
  w.writeUInt16(nextForcePositionSequence(stamps.forcePositionSequence));
  return { type: 'direct', opcode: GameMessageOpcode.UpdatePosition, payload: w.toBuffer() };
}
