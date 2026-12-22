/**
 * What a teleport's arrival does to the player's movement commands (EoL
 * acclient.exe; the 1999 client keeps the same shape).
 *
 * SmartBox::TeleportPlayer @ 00453910 places the body (SetPositionSimple)
 * and calls PlayerPositionUpdated(1) @ 00453870: CPhysicsObj::teleport_hook
 * (a server MoveTo is cancelled, the PositionManager and TargetManager let
 * go), then CommandInterpreter::PlayerTeleported @ 006b32b0 (cmdinterp
 * vtable +0x74):
 *
 *  1. SetAutoRun(0, 1) @ 006b4850 (+0xcc): autorun ends, with its
 *     "AutoRun OFF" line when it was on.
 *  2. SendMovementEvent @ 006b4680 (+0x4c): a MoveToState from the arrival.
 *
 * Nothing else: the Substate, Turn and Sidestep CommandLists are NOT
 * cleared (ClearAllCommands @ 006b31a0 is StopCompletely's, not this path's)
 * and the raw motion state is not reset. A movement key held through the
 * portal is still the head of its list, so that MoveToState carries the
 * held command (forward, hold-run) and the body performs it as soon as the
 * server un-hides it (CPhysicsObj::UpdatePositionInternal @ 00512c30 holds a
 * Hidden body): a player who holds forward into a portal runs out of it.
 * Only autorun stops at a portal.
 *
 * A forced position that is not a teleport (SmartBox::BlipPlayer @ 00453940
 * → PlayerPositionUpdated(0)) runs none of this: autorun and the held keys
 * go on and no MoveToState is sent for it.
 */
export interface PlayerTeleportedDeps {
  /** CommandInterpreter::SetAutoRun(0, 1): autorun off (a no-op when it was off). */
  setAutoRunOff(): void;
  /** CommandInterpreter::SendMovementEvent: the MoveToState with the commands still held. */
  sendMovementEvent(): void;
}

export function playerTeleported(d: PlayerTeleportedDeps): void {
  d.setAutoRunOff();
  d.sendMovementEvent();
}
