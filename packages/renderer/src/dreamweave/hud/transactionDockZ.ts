/**
 * DreamWeave fork: the z tier of the bottom transaction dock (ui/TransactionDock.ts).
 *
 * Upstream keeps retail's paint order: the combat window (ZLayer.HUD_COMBAT_BAR) draws OVER the dock
 * (ZLayer.HUD_BOTTOM_BAR), see VISUAL.melee-bar-under-transaction-dock. The two windows overlap in their
 * default places, so a player who opens a corpse while in melee, missile or magic combat mode got the
 * loot strip behind the combat bar and could not click its items (owner report, 2026-12-01).
 *
 * In the DreamWeave edition every dock panel (container, vendor, trade, salvage, slumlord) draws above
 * the combat window instead (owner ruling 2026-12-01: all dock panels). The dock stays under the
 * floating panels (PANEL_BASE), so the inventory a player drags items into still covers it. The
 * upstream edition keeps the retail tier.
 */
import { ZLayer } from '../../ui/ZIndexRegistry.js';

/** Above the combat window, below the floating panels. */
export const DW_DOCK_Z = ZLayer.HUD_COMBAT_BAR + 10;

export function transactionDockZ(dreamWeave: boolean): number {
  return dreamWeave ? DW_DOCK_Z : ZLayer.HUD_BOTTOM_BAR;
}
