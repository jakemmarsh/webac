/**
 * DreamWeave front door: the shell (responsive DOM page, header, the current view) and its small router/state API.
 *
 * Later steps plug in through three things:
 *  - `frontDoor.show('start' | 'character')`: change the view;
 *  - `frontDoor.state()` / `subscribe`: the current account form, `session` (account name + the character slots the
 *    CharacterList returned + the credential, in memory), and `files` (the game-file state);
 *  - `frontDoor.setView(id, factory)`: replace a view (step 4-5 swap the temporary `character` view).
 * See README.md in this folder.
 */
import { fmtEta } from './copy.js';
import { FRONT_DOOR_ROOT_ID, ICONS, header, h, installKit, type HeaderModel } from './kit.js';
import { createStore, initialState, type FrontDoorState, type Store, type ViewId } from './state.js';
import { AccountFlow, type AccountFlowDeps } from './accountFlow.js';
import { FilesFlow, type FilesFlowDeps } from './filesFlow.js';
import { createStartView } from './start.js';
import { createCharacterPlaceholderView } from './character.js';
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import { setFrontDoorActive } from '../return/wiring.js';

/** A rendered view: its element, and `update` which patches it from the state (called on every state change). */
export interface ViewHandle {
  el: HTMLElement;
  update(state: Readonly<FrontDoorState>): void;
  dispose?(): void;
}
export interface ViewContext {
  doc: Document;
  state(): Readonly<FrontDoorState>;
  show(view: ViewId): void;
  signOut(): void;
}
export type ViewFactory = (ctx: ViewContext) => ViewHandle;

export interface FrontDoor {
  readonly root: HTMLElement;
  state(): Readonly<FrontDoorState>;
  subscribe(fn: (s: Readonly<FrontDoorState>) => void): () => void;
  show(view: ViewId): void;
  signOut(): void;
  /** Replace the renderer of a view (the view currently showing is rebuilt). */
  setView(id: ViewId, factory: ViewFactory): void;
  /** Resolves once the game files are ready (now, when they already are). */
  whenFilesReady(): Promise<void>;
  /** The boot gate found the files ready before any screen was shown. */
  markFilesReady(): void;
  /** The boot gate re-checked and the files are NOT usable: back to the choice if the card said ready. */
  needFiles(): void;
  dispose(): void;
}

export interface FrontDoorDeps {
  doc?: Document;
  account: Omit<AccountFlowDeps, 'show'>;
  files: FilesFlowDeps;
  /** The stored account to prefill the form with (Remember me), or null. Read once at mount. */
  prefill?: () => Promise<{ username: string; password: string } | null>;
}

/**
 * Above the engine's pre-world screens. The boot loading overlay (#loading-overlay) is ZLayer.DEBUG_OVERLAY (9999)
 * and is opaque and still up while the boot gate waits, so the front door needs the BOOT_NOTICE tier (10000) to be
 * seen at all; no integer tier sits between them, so it shares BOOT_NOTICE's tier. The root is the FIRST child of
 * <body>, so a boot notice shown later on the same tier paints over it (DOM order breaks the tie). The MODAL tiers
 * (8000/8500) sit under the overlay, so they are under the front door too.
 */
export const FRONT_DOOR_Z = ZLayer.BOOT_NOTICE;

export function createFrontDoor(deps: FrontDoorDeps): FrontDoor {
  const doc = deps.doc ?? document;
  installKit(doc);
  const store: Store = createStore(initialState());
  const files = new FilesFlow(store, deps.files);
  const show = (view: ViewId): void => { store.update((s) => ({ ...s, view })); };
  const account = new AccountFlow(store, { ...deps.account, show });

  const root = doc.createElement('div');
  root.id = FRONT_DOOR_ROOT_ID;
  root.style.zIndex = zLayer(FRONT_DOOR_Z);
  // The page is a form: keys typed into it must not reach the game's document-level hotkeys.
  for (const t of ['keydown', 'keyup', 'keypress'] as const) root.addEventListener(t, (e) => e.stopPropagation());
  const page = h(doc, 'div', 'dwfd-page');
  const waves = ICONS.waves(doc);
  const headerSlot = h(doc, 'div');
  const main = h(doc, 'main', 'dwfd-main');
  page.append(waves, headerSlot, main);
  root.append(page);

  const ctx: ViewContext = { doc, state: () => store.get(), show, signOut: () => account.signOut() };
  const factories: Record<ViewId, ViewFactory> = {
    start: () => createStartView({ doc, account, files }),
    character: () => createCharacterPlaceholderView(doc),
  };
  let handle: ViewHandle | null = null;
  let handleFor: ViewId | null = null;
  let headerKey = '';

  const headerModel = (s: Readonly<FrontDoorState>): HeaderModel => {
    if (s.view === 'start') return { variant: 'start' };
    const f = s.files;
    return {
      variant: 'app',
      files: f.kind === 'downloading' ? { kind: 'downloading', pct: f.pct, etaText: f.etaSeconds === null ? null : fmtEta(f.etaSeconds) } : f.kind === 'ready' ? { kind: 'ready' } : { kind: 'idle' },
      signedIn: s.session ? { account: s.session.username, onSignOut: () => account.signOut() } : null,
    };
  };

  const render = (s: Readonly<FrontDoorState>): void => {
    root.dataset.view = s.view;
    if (handleFor !== s.view) {
      handle?.dispose?.();
      handle = factories[s.view](ctx);
      handleFor = s.view;
      main.replaceChildren(handle.el);
    }
    handle!.update(s);
    const m = headerModel(s);
    const key = JSON.stringify([m.variant, m.files, m.signedIn?.account ?? null]);
    if (key !== headerKey) { headerKey = key; headerSlot.replaceChildren(header(doc, m)); }
  };
  const unsub = store.subscribe(render);
  try {
    doc.body.prepend(root);
    render(store.get());
    try { doc.getElementById('dwfd-acct')?.focus(); } catch { /* a detached or headless document */ }
    // Mounted: the old stored-login return stays off while the door is up (README: the hand-off step clears it).
    setFrontDoorActive(true);
  } catch (e) {
    // A first render that throws must not leave a dead door covering the page or the old auto-login suppressed.
    unsub();
    files.dispose();
    try { (handle as ViewHandle | null)?.dispose?.(); } catch { /* already broken */ }
    root.remove();
    setFrontDoorActive(false);
    throw e;
  }

  // Remember me: prefill from the stored account (only while the form is still empty).
  void deps.prefill?.().then((p) => {
    if (!p) return;
    store.update((s) => (s.account.name === '' && s.account.password === '' ? { ...s, account: { ...s.account, name: p.username, password: p.password, remember: true } } : s));
  }, () => undefined);

  return {
    root,
    state: () => store.get(),
    subscribe: (fn) => store.subscribe(fn),
    show,
    signOut: () => account.signOut(),
    setView(id, factory) {
      factories[id] = factory;
      if (handleFor === id) { handleFor = null; render(store.get()); }
    },
    whenFilesReady: () => files.whenReady(),
    markFilesReady: () => files.markReady(),
    needFiles: () => { if (store.get().files.kind === 'ready') files.reset(); },
    dispose() { unsub(); files.dispose(); handle?.dispose?.(); root.remove(); setFrontDoorActive(false); },
  };
}

