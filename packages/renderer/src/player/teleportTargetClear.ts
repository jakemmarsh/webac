/**
 * FAITHFUL.461 / FAITHFUL.463 — what a server teleport (lifestone recall,
 * /house, portal traversal: ACE PlayerTeleport) drops on the client side.
 * Every case moves the player well outside the previous target's range, so
 * the selection, its lighting, the HUD target panel, the melee approach /
 * auto-attack chain and any server MoveTo all end (the same chain as the
 * death and respawn paths, FAITHFUL.459 / .460).
 *
 * BUG.teleport-drops-own-item-selection — a selected item of ours (pack, worn) or the player itself comes
 * along: retail deselects only what leaves range (CPlayerSystem::OnObjectRangeExit @ 00560870), and
 * RecvNotice_SelectionChanged registers no range check for what the player owns.
 */
export interface SelectionClearTargets {
  /** The selection is the player or something the player carries. */
  selectionIsOwn: boolean;
  clearCurrentTarget(): void;
  selectionLighting: { clear(): void };
  hudState: { target: unknown };
}

export interface TeleportClearTargets extends SelectionClearTargets {
  /** clearAutoAttackChain(combatController); main stores the returned melee target. */
  clearAutoAttackChain(): void;
  cancelMoveTo?(): void;
}

/** The selection half, shared with the player's death (main.ts checkPlayerDeath). */
export function clearWorldSelection(t: SelectionClearTargets): void {
  if (t.selectionIsOwn) return;
  t.clearCurrentTarget();
  t.selectionLighting.clear();
  t.hudState.target = null;
}

export function clearTargetOnTeleport(t: TeleportClearTargets): void {
  clearWorldSelection(t);
  t.clearAutoAttackChain();
  t.cancelMoveTo?.();
}
