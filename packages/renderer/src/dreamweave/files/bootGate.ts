/**
 * DreamWeave boot gate (plan r2 step 6): before webAC's patch_check, decide whether the player's game
 * files are ready. Never decides from file presence: a file can exist while incomplete or after a failed
 * hash (invariant 3), so the verdict is bootReadiness() over the validated state.json, AND then each
 * required file (and highres when recorded complete) must exist on disk at the size state.json recorded.
 *
 * Order is fixed: sweep (clean stale spools and leftover import copies), read state, readiness, disk check.
 * Not ready: the first-run screen runs until it reports done, then the whole check runs AGAIN (a screen
 * that claims success without the state and disk agreeing does not let the boot through). A readState
 * or disk-check failure is "not ready", never a boot crash.
 *
 * A usable game folder the player bound (datSource.ts) makes the files ready on its own, before state.json is read;
 * a folder that is not usable leaves the decision to OPFS exactly as before.
 */
import { bootReadiness, type DatStateV1 } from './state.js';
import type { DatRole } from './pins.js';
import type { CommandResult } from './types.js';

export interface BootGateDeps {
  sweep(): Promise<CommandResult>;
  readState(): Promise<DatStateV1 | null>;
  /** Roles whose file on disk is absent or not the recorded size (localSource.damagedLocalFiles). */
  verifyFiles(state: DatStateV1): Promise<DatRole[]>;
  /** Show the first-run screen; resolves when the player finished getting the files. */
  showFirstRun(): Promise<void>;
  /** A bound game folder is usable (datSource.folderFilesReady). Absent, or false: OPFS decides. */
  folderReady?(): Promise<boolean>;
}

async function isReady(deps: BootGateDeps): Promise<boolean> {
  if (deps.folderReady) {
    try { if (await deps.folderReady()) return true; } catch { /* a failed folder check leaves it to OPFS */ }
  }
  let state: DatStateV1 | null;
  try { state = await deps.readState(); } catch { return false; }
  if (!bootReadiness(state).ready) return false;
  try { return (await deps.verifyFiles(state!)).length === 0; } catch { return false; }
}

/** Resolves once the required game files are ready. Returns whether the first-run screen was shown. */
export async function runBootGate(deps: BootGateDeps): Promise<{ firstRun: boolean }> {
  try { await deps.sweep(); } catch { /* a failed sweep only leaves scratch files; readiness decides */ }
  if (await isReady(deps)) return { firstRun: false };
  for (;;) {
    await deps.showFirstRun();
    if (await isReady(deps)) return { firstRun: true };
    // A screen that reports done without the files being ready must not spin the event loop.
    await new Promise((r) => setTimeout(r, 0));
  }
}
