/** DreamWeave boot entry (plan r2 step 6): main.ts's one call before patch_check. */
import { runBootGate, type BootGateDeps } from './bootGate.js';
import { GameFilesClient } from './GameFilesClient.js';
import { showFirstRunScreen } from './firstRun.js';
import { damagedLocalFiles } from './localSource.js';

export interface BootEntryDeps {
  makeClient?: () => Pick<GameFilesClient, 'sweep' | 'readState' | 'dispose'> & Partial<GameFilesClient>;
  verifyFiles?: BootGateDeps['verifyFiles'];
  showFirstRun?: (client: GameFilesClient) => Promise<void>;
}

/** Resolves once the player's game files are ready in OPFS, showing the first-run screen when they are not. */
export async function dreamweaveBootGate(deps: BootEntryDeps = {}): Promise<{ firstRun: boolean }> {
  const client = (deps.makeClient ?? (() => new GameFilesClient()))();
  try {
    return await runBootGate({
      sweep: () => client.sweep(),
      readState: () => client.readState(),
      verifyFiles: deps.verifyFiles ?? ((state) => damagedLocalFiles(state)),
      showFirstRun: () => (deps.showFirstRun ?? ((c) => showFirstRunScreen(c)))(client as GameFilesClient),
    });
  } finally {
    client.dispose();
  }
}
