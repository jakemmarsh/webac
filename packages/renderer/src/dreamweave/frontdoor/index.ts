/**
 * DreamWeave front door: the real wiring (GameFilesClient, the headless list session, the stored account) and the
 * public surface. bootEntry.ts mounts it in the DreamWeave edition in place of the first-run screen.
 */
import { edition } from '../edition.js';
import { GameFilesClient, pickGameFiles } from '../files/GameFilesClient.js';
import { forgetSignedInAccount, getAccount, saveSignedInAccount } from '../onboarding/accountStore.js';
import { fetchCatalog } from '../onboarding/catalog.js';
import { listCharactersHeadless } from '../onboarding/headlessSession.js';
import { createCharacterPreview, createLocalPortal, createLookPreview } from './preview/index.js';
import { createForSession } from './creator/create.js';
import { createFrontDoor, type FrontDoor, type FrontDoorDeps } from './frontDoor.js';
import type { FilesClientLike } from './filesFlow.js';

export { createFrontDoor, FRONT_DOOR_Z } from './frontDoor.js';
export type { FrontDoor, FrontDoorDeps, ViewContext, ViewFactory, ViewHandle } from './frontDoor.js';
export { createCreatorView } from './creator/creatorView.js';
export { createSelectView } from './select/index.js';
export type { FrontDoorState, ViewId, Session, FilesState, AccountForm, AccountResult, CharacterSlot, PlayState } from './state.js';

export interface MountOptions {
  bridgeUrl: string;
  /** The files client (the boot gate's, or a new one). */
  client?: () => FilesClientLike;
  doc?: Document;
  /**
   * The creator's catalog URL (runtime config `chargenCatalogUrl`). Absent = the front door has no creator.
   */
  catalogUrl?: string | null;
  /**
   * Where the hosted character-creation set is served (runtime config `chargenSetUrl`, the `.../chargen/v1/`
   * directory). Absent = same origin, `/chargen/v1/`.
   */
  chargenSetUrl?: string | null;
  /**
   * The hand-off seam: Play on the select screen calls this once with the chosen slot and the signed-in session, as
   * soon as the game files are ready. The door does not enter the world; the caller does.
   */
  onPlay?: FrontDoorDeps['onPlay'];
  /** Test seams; the defaults are the real ones. */
  overrides?: Partial<Pick<FrontDoorDeps, 'account' | 'files' | 'prefill' | 'creator' | 'selectPreview' | 'selection'>>;
}

/** The preview kit's `baseUrl` (where `chargen/v1/` lives) from the runtime config's `chargenSetUrl`; same origin when absent. */
export function chargenBaseUrl(setUrl: string | null | undefined): string {
  const m = typeof setUrl === 'string' ? /^(.*\/)chargen\/v1\/?$/.exec(setUrl) : null;
  return m ? m[1] : '/';
}

/** Mount the front door over the page and return its API. */
export function mountFrontDoor(o: MountOptions): FrontDoor {
  const server = edition();
  let own: GameFilesClient | null = null;
  const client = o.client ?? ((): FilesClientLike => (own ??= new GameFilesClient()));
  return createFrontDoor({
    doc: o.doc,
    account: { server, bridgeUrl: o.bridgeUrl, list: listCharactersHeadless, save: saveSignedInAccount, forget: forgetSignedInAccount, getStored: getAccount, ...o.overrides?.account },
    files: { client, pick: () => pickGameFiles(), ...o.overrides?.files },
    creator: o.overrides?.creator ?? (o.catalogUrl ? {
      loadCatalog: () => fetchCatalog(o.catalogUrl!),
      create: (c, who) => createForSession(c, who, { server, bridgeUrl: o.bridgeUrl }),
      createPreview: (canvas) => createCharacterPreview(canvas, { baseUrl: chargenBaseUrl(o.chargenSetUrl) }),
    } : undefined),
    // The select screen's doll needs the hosted set: offered whenever the creator is (same runtime config). Only this
    // doll also reads worn gear the set lacks from the player's own portal.dat, once their game files are ready.
    selectPreview: o.overrides?.selectPreview ?? (o.catalogUrl || o.chargenSetUrl ? (canvas) => createLookPreview(canvas, { baseUrl: chargenBaseUrl(o.chargenSetUrl), localPortal: createLocalPortal() }) : undefined),
    selection: o.overrides?.selection,
    onPlay: o.onPlay,
    prefill: o.overrides?.prefill ?? (async () => {
      const r = await getAccount(server);
      return r ? { username: r.username, password: r.password } : null;
    }),
  });
}
