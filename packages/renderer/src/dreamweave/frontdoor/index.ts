/**
 * DreamWeave front door: the real wiring (GameFilesClient, the headless list session, the stored account) and the
 * public surface. bootEntry.ts mounts it in the DreamWeave edition in place of the first-run screen.
 */
import { edition } from '../edition.js';
import { GameFilesClient, pickGameFiles } from '../files/GameFilesClient.js';
import { forgetSignedInAccount, getAccount, saveSignedInAccount } from '../onboarding/accountStore.js';
import { listCharactersHeadless } from '../onboarding/headlessSession.js';
import { createFrontDoor, type FrontDoor, type FrontDoorDeps } from './frontDoor.js';
import type { FilesClientLike } from './filesFlow.js';

export { createFrontDoor, FRONT_DOOR_Z } from './frontDoor.js';
export type { FrontDoor, FrontDoorDeps, ViewContext, ViewFactory, ViewHandle } from './frontDoor.js';
export type { FrontDoorState, ViewId, Session, FilesState, AccountForm, AccountResult, CharacterSlot } from './state.js';

export interface MountOptions {
  bridgeUrl: string;
  /** The files client (the boot gate's, or a new one). */
  client?: () => FilesClientLike;
  doc?: Document;
  /** Test seams; the defaults are the real ones. */
  overrides?: Partial<Pick<FrontDoorDeps, 'account' | 'files' | 'prefill'>>;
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
    prefill: o.overrides?.prefill ?? (async () => {
      const r = await getAccount(server);
      return r ? { username: r.username, password: r.password } : null;
    }),
  });
}
