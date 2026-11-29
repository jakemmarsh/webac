/**
 * DreamWeave onboarding (plan r2 step 8): where the creator joins the boot.
 *
 *  - On F3's first-run screen, while the player consents or the files download: a "Create your character while you
 *    wait" button opens the creator over it. The first-run screen does not leave while the creator is open.
 *  - Files already ready and no account in this browser: the creator is offered on its own, with Skip. A skip is
 *    remembered in this browser (a per-viewer convenience; the account record itself is never written by a skip).
 * After either, the boot continues to webAC's normal launcher (step 9 logs in with the stored record).
 *
 * Nothing here runs in the upstream edition: bootEntry.ts calls it only in the DreamWeave edition, and only
 * when the edition config names a catalog URL.
 */
import type { RuntimeConfig } from '../../config/RuntimeConfig.js';
import { edition } from '../edition.js';
import { CREATOR_COPY } from './copy.js';
import { getAccount } from './accountStore.js';
import { showCreatorScreen, type CreatorScreenOptions, type CreatorScreenResult } from './creatorUi.js';

export const CREATOR_SKIPPED_KEY = 'dreamweave.creator.skipped';

/** What the first-run screen needs to offer the creator. */
export interface FirstRunCreatorEntry {
  label: string;
  /** Open the creator; resolves when it closes. */
  open(): Promise<CreatorScreenResult>;
}

export interface OnboardingDeps {
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  showCreator?: (opts: CreatorScreenOptions) => Promise<CreatorScreenResult>;
  doc?: Document;
}

export interface Onboarding {
  /** True when this browser holds no account with a character yet (the creator is worth offering). */
  needsCharacter(): Promise<boolean>;
  firstRunEntry(): FirstRunCreatorEntry;
  /** The files are ready: offer the creator on its own unless an account exists or the player skipped it before. */
  offerStandalone(): Promise<void>;
}

function localStore(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

export function makeOnboarding(cfg: Pick<RuntimeConfig, 'bridgeUrl' | 'chargenCatalogUrl'>, deps: OnboardingDeps = {}): Onboarding | null {
  if (!cfg.chargenCatalogUrl) return null;
  const storage = deps.storage === undefined ? localStore() : deps.storage;
  const show = deps.showCreator ?? showCreatorScreen;
  const screen = (standalone: boolean): Promise<CreatorScreenResult> => show({
    doc: deps.doc, catalogUrl: cfg.chargenCatalogUrl ?? null, standalone,
    submit: { server: edition(), bridgeUrl: cfg.bridgeUrl },
  });
  const remember = (): void => { try { storage?.setItem(CREATOR_SKIPPED_KEY, '1'); } catch { /* not remembered */ } };
  const needsCharacter = async (): Promise<boolean> => {
    const r = await getAccount(edition());
    return !r || r.characters.length === 0;
  };
  return {
    needsCharacter,
    firstRunEntry: () => ({
      label: CREATOR_COPY.entryButton,
      // Back from the first-run creator is a skip too: the files-ready offer does not re-open it.
      open: async () => { const r = await screen(false); if (r === 'closed') remember(); return r; },
    }),
    async offerStandalone() {
      if (!(await needsCharacter())) return;
      try { if (storage?.getItem(CREATOR_SKIPPED_KEY) === '1') return; } catch { /* storage blocked: offer it */ }
      const r = await screen(true);
      if (r === 'closed') remember();
    },
  };
}
