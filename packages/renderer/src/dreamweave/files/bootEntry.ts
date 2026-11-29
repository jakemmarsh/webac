/** DreamWeave boot entry (plan r2 step 6): main.ts's one call before patch_check. */
import { runBootGate, type BootGateDeps } from './bootGate.js';
import { GameFilesClient } from './GameFilesClient.js';
import { showFirstRunScreen, type FirstRunOptions } from './firstRun.js';
import { damagedLocalFiles } from './localSource.js';
import type { RuntimeConfig } from '../../config/RuntimeConfig.js';
import type { Onboarding } from '../onboarding/entry.js';

export interface BootEntryDeps {
  makeClient?: () => Pick<GameFilesClient, 'sweep' | 'readState' | 'dispose'> & Partial<GameFilesClient>;
  verifyFiles?: BootGateDeps['verifyFiles'];
  showFirstRun?: (client: GameFilesClient, opts?: FirstRunOptions) => Promise<void>;
  /**
   * Step 8: the runtime config. With a `chargenCatalogUrl` the character creator is offered on the first-run
   * screen, and on its own once the files are ready when this browser holds no account.
   */
  runtimeConfig?: Pick<RuntimeConfig, 'bridgeUrl' | 'chargenCatalogUrl'>;
  /** Test seam for step 8's onboarding (default: onboarding/entry.ts makeOnboarding over runtimeConfig). */
  onboarding?: Onboarding | null;
}

/** Resolves once the player's game files are ready in OPFS, showing the first-run screen when they are not. */
export async function dreamweaveBootGate(deps: BootEntryDeps = {}): Promise<{ firstRun: boolean }> {
  const onboarding = deps.onboarding !== undefined ? deps.onboarding
    : deps.runtimeConfig?.chargenCatalogUrl ? (await import('../onboarding/entry.js')).makeOnboarding(deps.runtimeConfig) : null;
  const client = (deps.makeClient ?? (() => new GameFilesClient()))();
  let result: { firstRun: boolean };
  try {
    result = await runBootGate({
      sweep: () => client.sweep(),
      readState: () => client.readState(),
      verifyFiles: deps.verifyFiles ?? ((state) => damagedLocalFiles(state)),
      showFirstRun: async () => {
        const creator = onboarding && (await onboarding.needsCharacter().catch(() => false)) ? onboarding.firstRunEntry() : null;
        await (deps.showFirstRun ?? ((c, o) => showFirstRunScreen(c, o)))(client as GameFilesClient, { creator });
      },
    });
  } finally {
    client.dispose();
  }
  // Files ready and no account here yet: offer the creator on its own (Skip is remembered). Never blocks the boot on failure.
  if (onboarding) { try { await onboarding.offerStandalone(); } catch { /* the launcher still works without it */ } }
  return result;
}
