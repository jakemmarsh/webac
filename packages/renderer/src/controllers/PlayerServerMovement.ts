/**
 * The server moving our own character: what a non-autonomous movement (0xF74C) does to the player's MoveToManager,
 * its sticky target and the keys, in retail's order. main.ts binds it to ServerObjectManager's two callbacks.
 *
 * Retail: CPhysics::SetObjectMovement @ 0x00509690 hands every non-autonomous movement of the player to
 * MovementManager::unpack_movement @ 0x00524440, whatever its type. That first runs CPhysicsObj::cancel_moveto
 * (@ 0x005101f0 → MoveToManager::CancelMoveTo @ 0x00529930) and unstick_from_object, then reads the type. The
 * dispatcher (0xF74C) calls CommandInterpreter::LoseControlToServer @ 0x006b3170 last. AC1999 the same: 0x00443f30 →
 * 0x004829b0 (0x00433260 → 0x00482cc0 → CancelMoveTo @ 0x004a3710, then unstick).
 */
import { performServerMovement, serverMovementStarts, serverMovementTarget, type MoveToManager } from './MoveToManager.js';
import type { SeqV3 } from '../animation/SequenceFrame.js';
import type { ServerObjectManager } from '../world/ServerObjectManager.js';

type ServerMotionNote = Parameters<NonNullable<ServerObjectManager['onLocalPlayerServerMotion']>>[0];

export interface PlayerServerMovementHost {
  /** The player's MoveToManager (made on first use). */
  moveTo(): MoveToManager;
  /** End the running MoveTo / TurnTo, if any: called for every movement. */
  cancelMoveTo(): void;
  /** CPhysicsObj::unstick_from_object. */
  unstick(): void;
  /** The posture the player holds (Sit, Crouch, …) gives way to the server's state (CharacterAnimController.serverMotion). */
  endPosture(movementType: number, forwardCommand: number): void;
  /** CommandInterpreter::LoseControlToServer. */
  loseControl(): void;
  target(id: number): { pos: SeqV3 } | null;
  /** Telemetry: every movement, before it is applied. */
  seen?(note: ServerMotionNote): void;
  /** Telemetry: a MoveTo / TurnTo is about to start (`started` false: it carries no data). */
  starting?(type: number, start: { started: boolean; target: SeqV3 | null }): void;
}

export function bindPlayerServerMovement(
  world: Pick<ServerObjectManager, 'onLocalPlayerServerMotion' | 'onLocalPlayerMovement'>, host: PlayerServerMovementHost,
): void {
  world.onLocalPlayerServerMotion = (note) => {
    host.seen?.(note);
    // BUG.charge-ignores-server-stop — whatever its type: a type 0 stop, a swing and a stance change end a running
    // charge or walk too. Only a new MoveTo did, so a stop that came with the player's key already down (no key-down
    // left to take control back) was ignored and the body ran the whole charge alone.
    host.cancelMoveTo();
    host.unstick();
    host.endPosture(note.movementType, note.forwardCommand);
    host.loseControl();
  };
  world.onLocalPlayerMovement = (type, move) => {
    const mgr = host.moveTo();
    host.starting?.(type, { started: serverMovementStarts(type, move), target: serverMovementTarget(type, move, (id) => host.target(id)) });
    performServerMovement(mgr, type, move, (id) => !!host.target(id));
  };
}
