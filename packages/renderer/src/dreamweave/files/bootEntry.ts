/** DreamWeave boot entry (plan r2 step 6): main.ts's one call before patch_check. */
import { runBootGate, type BootGateDeps } from './bootGate.js';
import { GameFilesClient } from './GameFilesClient.js';
import { showFirstRunScreen, type FirstRunOptions } from './firstRun.js';
import { damagedLocalFiles } from './localSource.js';
import { folderFilesReady } from './datSource.js';
import type { RuntimeConfig } from '../../config/RuntimeConfig.js';
import type { Onboarding } from '../onboarding/entry.js';
import { mountFrontDoor, type FrontDoor, type MountOptions } from '../frontdoor/index.js';
import { frontDoorHandoff, type FrontDoorHandoff } from '../frontdoor/handoff.js';

export interface BootEntryDeps {
  makeClient?: () => Pick<GameFilesClient, 'sweep' | 'readState' | 'dispose'> & Partial<GameFilesClient>;
  verifyFiles?: BootGateDeps['verifyFiles'];
  /** Whether a bound game folder is usable (default datSource.folderFilesReady). */
  folderReady?: BootGateDeps['folderReady'];
  showFirstRun?: (client: GameFilesClient, opts?: FirstRunOptions) => Promise<void>;
  /**
   * Step 8: the runtime config. With a `chargenCatalogUrl` the character creator is offered on the first-run
   * screen, and on its own once the files are ready when this browser holds no account.
   */
  runtimeConfig?: Pick<RuntimeConfig, 'bridgeUrl' | 'chargenCatalogUrl' | 'frontDoor' | 'chargenSetUrl'>;
  /** Test seam for step 8's onboarding (default: onboarding/entry.ts makeOnboarding over runtimeConfig). */
  onboarding?: Onboarding | null;
  /**
   * The front door (dreamweave/frontdoor) replaces the first-run screen and the creator offer. Used only when
   * runtimeConfig.frontDoor is true (config.json `"frontDoor": true`; default off) or this seam is given, and
   * `showFirstRun` is not overridden; `null` turns it off. A throw while mounting it falls back to the first-run screen.
   */
  frontDoor?: ((o: MountOptions) => FrontDoor) | null;
  /** The hand-off seam: passed to the front door as its `onPlay` (Play on the select screen; see frontdoor/README.md). */
  onPlay?: MountOptions['onPlay'];
  /**
   * The engine hand-off (frontdoor/handoff.ts) the mounted door is attached to; its `onPlay` is the door's unless
   * `onPlay` is given. Default: the page's `frontDoorHandoff`; `null` attaches nothing (the door is not handed to the engine).
   */
  handoff?: Pick<FrontDoorHandoff, 'attach' | 'onPlay'> | null;
}

/** Resolves once the player's game files are ready (in OPFS, or in a usable bound folder), showing the first-run screen when they are not. */
export async function dreamweaveBootGate(deps: BootEntryDeps = {}): Promise<{ firstRun: boolean }> {
  const useFrontDoor = deps.frontDoor !== null && deps.showFirstRun === undefined && (deps.frontDoor !== undefined || deps.runtimeConfig?.frontDoor === true);
  const buildOnboarding = async (): Promise<Onboarding | null> => deps.onboarding !== undefined ? deps.onboarding
    : deps.runtimeConfig?.chargenCatalogUrl ? (await import('../onboarding/entry.js')).makeOnboarding(deps.runtimeConfig) : null;
  // The front door has its own account step; the old creator offer is not made while it is active, and is built
  // only if the door fails to start (the fallback keeps the old creator offer).
  let onboarding = useFrontDoor ? null : await buildOnboarding();
  const client = (deps.makeClient ?? (() => new GameFilesClient()))();
  let door: FrontDoor | null = null;
  let doorFailed = false;
  const handoff = deps.handoff === undefined ? frontDoorHandoff : deps.handoff;
  /** The door, mounted once; null when it threw (logged), and the old first-run screen takes over. */
  const mount = (): FrontDoor | null => {
    if (door || doorFailed) return door;
    try {
      door = (deps.frontDoor ?? mountFrontDoor)({
        bridgeUrl: deps.runtimeConfig?.bridgeUrl ?? '',
        catalogUrl: deps.runtimeConfig?.chargenCatalogUrl ?? null,
        chargenSetUrl: deps.runtimeConfig?.chargenSetUrl ?? null,
        onPlay: deps.onPlay ?? handoff?.onPlay,
        // The gate disposes this client when it resolves; the next call respawns its worker, so the door keeps using it.
        client: () => client as GameFilesClient,
      });
      // From here the door, not the launcher, signs the player in (main.ts asks frontDoorHandoff).
      handoff?.attach(door);
    } catch (e) {
      doorFailed = true;
      console.error('[DreamWeave] the front door failed to start; using the first-run screen', e);
    }
    return door;
  };
  let result: { firstRun: boolean };
  try {
    result = await runBootGate({
      sweep: () => client.sweep(),
      readState: () => client.readState(),
      verifyFiles: deps.verifyFiles ?? ((state) => damagedLocalFiles(state)),
      folderReady: deps.folderReady ?? (() => folderFilesReady({ warn: true })),
      showFirstRun: async () => {
        if (useFrontDoor) {
          const d = mount();
          if (d) { d.needFiles(); await d.whenFilesReady(); return; }
        }
        if (useFrontDoor && doorFailed) onboarding = await buildOnboarding();
        const creator = onboarding && (await onboarding.needsCharacter().catch(() => false)) ? onboarding.firstRunEntry() : null;
        await (deps.showFirstRun ?? ((c, o) => showFirstRunScreen(c, o)))(client as GameFilesClient, { creator });
      },
    });
  } finally {
    client.dispose();
  }
  // Files ready at boot: no screen was needed, but the front door still stands in front of the game (it stays up
  // after the gate until Play hands over to the engine: frontdoor/handoff.ts).
  if (useFrontDoor && !door) {
    const d = mount();
    if (d) d.markFilesReady();
    else onboarding = await buildOnboarding(); // the door failed: the old standalone creator offer below
  }
  // Files ready and no account here yet: offer the creator on its own (Skip is remembered). Never blocks the boot on failure.
  if (onboarding) { try { await onboarding.offerStandalone(); } catch { /* the launcher still works without it */ } }
  return result;
}
