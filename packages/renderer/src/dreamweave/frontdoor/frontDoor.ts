/**
 * DreamWeave front door: the shell (responsive DOM page, header, the current view) and its small router/state API.
 *
 * Later steps plug in through these:
 *  - `frontDoor.show('start' | 'character' | 'creator')`: change the view;
 *  - `frontDoor.state()` / `subscribe`: the current account form, `session` (account name + the character slots the
 *    CharacterList returned + the credential, in memory), and `files` (the game-file state);
 *  - `frontDoor.setView(id, factory)`: replace a view;
 *  - `onPlay(slot, session)` in the deps: the hand-off seam. Play on the select screen calls it once, when the game
 *    files are ready (at once, or as soon as they finish). The door does NOT enter the world itself.
 * See README.md in this folder.
 */
import { fmtEta } from './copy.js';
import { FRONT_DOOR_ROOT_ID, ICONS, createHeader, headerShape, h, installKit, type HeaderHandle, type HeaderModel } from './kit.js';
import { createStore, initialState, type CharacterSlot, type FrontDoorState, type Session, type Store, type ViewId } from './state.js';
import { AccountFlow, type AccountFlowDeps } from './accountFlow.js';
import { FilesFlow, type FilesFlowDeps } from './filesFlow.js';
import { createStartView } from './start.js';
import { createFilesScreen, wrapTabFocus, type FilesScreen } from './filesScreen.js';
import { createSelectView, localSelectionMemory, type LookPreviewLike, type SelectionMemory } from './select/index.js';
import { createCreatorView, type CreatorViewDeps } from './creator/creatorView.js';
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import { setFrontDoorActive } from '../return/wiring.js';
import { ACE_RELEASE_MS } from './handoff.js';
import { CREATOR_COPY } from '../onboarding/copy.js';
import { notify as notifyTips } from '../tips/index.js';

/** A door session that has not ended after this long is given up (the queue moves on; the caller gets an error). */
export const SESSION_WATCHDOG_MS = 180_000;

/**
 * A clock whose sleep returns at once and moves its time forward by the wait: the ACE release gate never waits.
 * For dev pages over fake services, and tests that do not test the gate's timing.
 */
export function instantClock(): { now(): number; sleep(ms: number): Promise<void> } {
  let t = 0;
  return { now: () => t, sleep: async (ms) => { t += Math.max(0, ms); } };
}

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
  /**
   * The hand-off (handoff.ts): the world is up. The door is hidden, its view disposed (the select screen's preview
   * with it) and the old stored-login return no longer suppressed. The session stays in memory for `resume`.
   */
  suspend(): void;
  /**
   * Back from the engine (logout, Exit Game, a failed enter): shown again on the select screen of the same account
   * (Start when signed out), Play unlocked, `notice` as an error banner (null clears the line).
   */
  resume(o: { notice: string | null; engineEnded?: boolean }): void;
  /** List the signed-in account again (with summaries), as after the creator. */
  refresh(): Promise<void>;
  /**
   * Resolves when none of the door's headless sessions (sign-in, re-list, create) is running and the last one ended
   * ACE_RELEASE_MS ago: one ACE session at a time, and never inside ACE's termination window.
   */
  idle(): Promise<void>;
  dispose(): void;
}

export interface FrontDoorDeps {
  doc?: Document;
  account: Omit<AccountFlowDeps, 'show'>;
  files: FilesFlowDeps;
  /**
   * The one-screen creator's services (catalog, create, preview). Absent = no creator: an account with no characters
   * lands on the placeholder `character` view, which offers no way to create.
   */
  creator?: Pick<CreatorViewDeps, 'loadCatalog' | 'create' | 'createPreview' | 'random' | 'warn' | 'win'>;
  /** The select screen's paper doll on `canvas` (the preview kit's createLookPreview); absent = no doll. */
  selectPreview?: (canvas: HTMLCanvasElement) => LookPreviewLike | null;
  /** Where the last selected character is remembered per account (default: localStorage, guarded). */
  selection?: SelectionMemory;
  /**
   * The hand-off seam. Play on the select screen calls this ONCE with the chosen slot and the signed-in session
   * (credentials included), when the game files are ready: at once, or as soon as they finish if Play was pressed
   * earlier. The door itself does not enter the world. Absent = Play only marks the screen as handed off.
   */
  onPlay?: (slot: CharacterSlot, session: Readonly<Session>) => void;
  /**
   * The clock idle() waits on (ACE_RELEASE_MS after the door's last headless session). Default: Date.now and
   * setTimeout. Test seam.
   */
  clock?: { now(): number; sleep(ms: number): Promise<void> };
  /**
   * The per-session watchdog (SESSION_WATCHDOG_MS): `set(fn, ms)` arms it, `clear` disarms it when the session ends.
   * Default: setTimeout / clearTimeout. Test seam.
   */
  watchdog?: { set(fn: () => void, ms: number): unknown; clear(t: unknown): void };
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
  // -- the door's own headless ACE sessions (sign-in, re-list, create) -------------------------------------------
  // ACE keeps a session for 2 s after its connection ends, and refuses a second login of the account meanwhile ("two
  // accounts logged on"). So every session the door starts is serialized through `gated`: it starts only after the
  // previous one ended AND ACE_RELEASE_MS (handoff.ts) has passed since then, or since the engine's session ended
  // (resume() stamps that). Seen on stage before this: the re-list on the way back from the creator started while
  // the create's session was still closing. idle() (the engine hand-off) waits on the same clock.
  //
  // A session still queued when the player signs out (or the door is disposed) never runs: it would log in with the
  // credentials that just left. `epoch` moves on each sign-out / dispose; a session whose epoch is stale when it
  // reaches the front resolves with `skipped()` at once, and only a session that ran stamps lastSessionEndedAt. A
  // session that never ends is given up after SESSION_WATCHDOG_MS so the queue cannot wedge.
  const clock = deps.clock ?? { now: () => Date.now(), sleep: (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); }) };
  const watchdog = deps.watchdog ?? { set: (fn: () => void, ms: number) => setTimeout(fn, ms), clear: (t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>) };
  const busy = new Set<Promise<unknown>>();
  let lastSessionEndedAt = Number.NEGATIVE_INFINITY;
  let chain: Promise<unknown> = Promise.resolve();
  let epoch = 0;
  const released = async (): Promise<void> => {
    for (;;) {
      let wait = lastSessionEndedAt + ACE_RELEASE_MS - clock.now();
      if (wait <= 0) return;
      // More than one window to go means the wall clock stepped backwards: count the window from now, never longer.
      if (wait > ACE_RELEASE_MS) { lastSessionEndedAt = clock.now(); wait = ACE_RELEASE_MS; }
      await clock.sleep(wait);
    }
  };
  const gated = <T>(start: () => Promise<T>, skipped: () => T): Promise<T> => {
    const mine = epoch;
    const run = async (): Promise<T> => {
      if (mine !== epoch) return skipped();
      await released();
      if (mine !== epoch) return skipped();
      let timer: unknown = null;
      const expired = new Promise<T>((resolve) => {
        timer = watchdog.set(() => { console.warn('[DreamWeave] a front door session did not end; giving up on it'); resolve(skipped()); }, SESSION_WATCHDOG_MS);
      });
      // Started on a microtask, so a synchronous throw is a rejection and still disarms the watchdog below.
      const session = Promise.resolve().then(start);
      session.then(() => undefined, () => undefined).then(() => { watchdog.clear(timer); });
      try { return await Promise.race([session, expired]); } finally { lastSessionEndedAt = clock.now(); }
    };
    const p = chain.then(run);
    chain = p.then(() => undefined, () => undefined);
    busy.add(p);
    const done = (): void => { busy.delete(p); };
    p.then(done, done);
    return p;
  };
  const idle = async (): Promise<void> => {
    for (;;) {
      if (busy.size) { await Promise.allSettled([...busy]); continue; }
      await released();
      if (!busy.size) return;
    }
  };
  // The re-list that is queued but not started yet: a second refresh() meanwhile shares it (one pending re-list).
  let pendingRefresh: { p: Promise<void> } | null = null;
  let refreshToken: { p: Promise<void> } | null = null;
  const account = new AccountFlow(store, {
    ...deps.account,
    list: (o) => {
      const tok = refreshToken;
      return gated(() => { if (tok && pendingRefresh === tok) pendingRefresh = null; return deps.account.list(o); }, () => ({ kind: 'unreachable' as const }));
    },
    show,
    creatorAvailable: !!deps.creator,
  });
  /** Sign out: queued sessions of the account that leaves are dropped (the epoch moves on). */
  const signOut = (): void => { epoch++; pendingRefresh = null; account.signOut(); store.update((s) => (s.filesPanel ? { ...s, filesPanel: false } : s)); };

  const root = doc.createElement('div');
  root.id = FRONT_DOOR_ROOT_ID;
  root.style.zIndex = zLayer(FRONT_DOOR_Z);
  // The page is a form: keys typed into it must not reach the game's document-level hotkeys.
  for (const t of ['keydown', 'keyup', 'keypress'] as const) root.addEventListener(t, (e) => e.stopPropagation());
  // Escape closes the Game files screen (after the stopPropagation above, which only keeps the key from the game).
  root.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.defaultPrevented && store.get().filesPanel) { e.preventDefault(); closeFiles(true); } });
  const page = h(doc, 'div', 'dwfd-page');
  const waves = ICONS.waves(doc);
  const headerSlot = h(doc, 'div');
  const main = h(doc, 'main', 'dwfd-main');
  page.append(waves, headerSlot, main);
  root.append(page);

  const ctx: ViewContext = { doc, state: () => store.get(), show, signOut };
  // -- Play: the hand-off seam ---------------------------------------------------------------------------------
  const handOff = (guid: number): void => {
    const s = store.get();
    const slot = s.session?.characters.find((c) => c.guid === guid && !c.deleted);
    if (!s.session || !slot) { store.update((x) => ({ ...x, play: null })); return; }
    store.update((x) => ({ ...x, play: { guid, phase: 'handed' } })); // before the callback: a second Play cannot fire it twice
    try { deps.onPlay?.(slot, store.get().session ?? s.session); } catch (e) {
      console.error('[DreamWeave] the play hand-off threw', e);
      store.update((x) => ({ ...x, play: null }));
    }
  };
  const play = (guid: number): void => {
    const s = store.get();
    if (s.play || !s.session || !s.session.characters.some((c) => c.guid === guid && !c.deleted)) return;
    if (s.files.kind === 'ready') handOff(guid);
    else store.update((x) => ({ ...x, play: { guid, phase: 'waiting' } }));
  };
  const cancelPlay = (): void => { store.update((x) => (x.play?.phase === 'waiting' ? { ...x, play: null } : x)); };
  const memory = deps.selection ?? localSelectionMemory(doc.defaultView);
  const refresh = (): Promise<void> => {
    if (pendingRefresh) return pendingRefresh.p;
    const tok = {} as { p: Promise<void> };
    refreshToken = tok;
    try { tok.p = account.refresh(); } finally { refreshToken = null; }
    pendingRefresh = tok;
    const clear = (): void => { if (pendingRefresh === tok) pendingRefresh = null; };
    tok.p.then(clear, clear);
    return tok.p;
  };
  let lastView: ViewId = store.get().view;
  const unsubPlay = store.subscribe((s) => {
    const was = lastView;
    lastView = s.view;
    // Leaving the select screen drops a Play that is still waiting for the files.
    if (s.play?.phase === 'waiting' && s.view !== 'character') { cancelPlay(); return; }
    if (s.play?.phase === 'waiting' && s.files.kind === 'ready') { handOff(s.play.guid); return; }
    // Back from the creator: list the account again so a new character shows its level and look.
    if (was === 'creator' && s.view === 'character') void refresh();
  });

  const factories: Record<ViewId, ViewFactory> = {
    start: () => createStartView({ doc, account, files }),
    character: () => createSelectView({ doc, createPreview: deps.selectPreview, onCreate: deps.creator ? () => show('creator') : undefined, play, cancelPlay, openFiles, memory }),
    creator: () => deps.creator
      ? createCreatorView({
        ...deps.creator,
        create: (...a) => gated(() => deps.creator!.create(...a), () => ({ kind: 'error' as const, message: CREATOR_COPY.unreachable })),
        doc,
        state: () => store.get(),
        // The character exists on the server: ALWAYS list it (even when the player left the screen mid-create) ...
        // Only for the account that made it: a different sign-in since must not receive the character.
        record: ({ name, guid, username }) => {
          store.update((s) => (s.session && s.session.username === username && !s.session.characters.some((c) => c.name.toLowerCase() === name.toLowerCase())
            ? { ...s, session: { ...s.session, characters: [...s.session.characters, { guid, name, deleted: false }] } } : s));
        },
        // ... and go back to the select screen only if the creator is still on screen.
        leave: () => show('character'),
        onBack: () => show('character'),
      })
      : createSelectView({ doc, createPreview: deps.selectPreview, play, cancelPlay, openFiles, memory }),
  };
  let handle: ViewHandle | null = null;
  let handleFor: ViewId | null = null;
  let headerKey = '';
  let headerHandle: HeaderHandle | null = null;
  const openFiles = (): void => { store.update((s) => (s.session && !s.filesPanel ? { ...s, filesPanel: true } : s)); };
  /** Close the Game files screen; `refocus` puts the focus back on the header's "Game files" entry. */
  function closeFiles(refocus: boolean): void {
    pendingRefocus = refocus; // the page is inert until the update below re-renders, so focus moves after it
    store.update((s) => (s.filesPanel ? { ...s, filesPanel: false } : s));
    pendingRefocus = false;
  }
  const toggleFiles = (): void => { if (store.get().filesPanel) closeFiles(false); else { openerHint = headerSlot.querySelector<HTMLElement>('[data-role="files-entry"]'); openFiles(); } };
  let screen: FilesScreen | null = null;
  /** The control that had focus when the dialog opened (null: the header's entry); focus returns to it on close. */
  let opener: HTMLElement | null = null;
  let pendingRefocus = false;
  /** Set by the header entry: some browsers do not focus a button on click, so the entry names itself as the opener. */
  let openerHint: HTMLElement | null = null;
  const refocusOpener = (): void => {
    const entry = headerSlot.querySelector<HTMLElement>('[data-role="files-entry"]');
    const target = opener && opener.isConnected ? opener : entry;
    opener = null;
    try {
      target?.focus();
      // The opener may have become unfocusable (hidden, disabled): the header entry takes the focus instead.
      if (target && doc.activeElement !== target) entry?.focus();
    } catch { /* detached */ }
  };
  /**
   * While the modal is open, keys that reach the document (focus fell to the body, e.g. after the panel rebuilt) still
   * close it on Escape and keep Tab inside. Keys from inside the door are handled by the root and dialog listeners.
   */
  const onDocKey = (e: KeyboardEvent): void => {
    if (!screen || root.contains(e.target as Node | null)) return;
    if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); closeFiles(true); return; }
    wrapTabFocus(screen.dialog, e);
  };
  const setDocKeys = (on: boolean): void => {
    doc.removeEventListener('keydown', onDocKey);
    if (on) doc.addEventListener('keydown', onDocKey);
  };

  const headerModel = (s: Readonly<FrontDoorState>): HeaderModel => {
    if (s.view === 'start') return { variant: 'start' };
    const f = s.files;
    const signedIn = s.session && s.play?.phase !== 'handed' ? { account: s.session.username, onSignOut: signOut } : null;
    return {
      variant: 'app',
      filesEntry: signedIn ? { open: !!s.filesPanel, onToggle: toggleFiles } : null,
      files: f.kind === 'downloading' ? { kind: 'downloading', pct: f.pct, etaText: f.etaSeconds === null ? null : fmtEta(f.etaSeconds) } : f.kind === 'ready' ? { kind: 'ready' } : { kind: 'idle' },
      // Not while the game is taking over (a sign-in from here would open a second session beside the engine's).
      signedIn,
    };
  };

  let suspended = false;
  const render = (s: Readonly<FrontDoorState>): void => {
    if (suspended) return;
    root.dataset.view = s.view;
    if (handleFor !== s.view) {
      handle?.dispose?.();
      handle = factories[s.view](ctx);
      handleFor = s.view;
      main.replaceChildren(handle.el);
    }
    handle!.update(s);
    // The Game files screen sits over the current view, which stays mounted (hidden), so Back is exactly where they were.
    const showScreen = !!s.filesPanel && s.view !== 'start' && !!s.session && s.play?.phase !== 'handed';
    const opened = showScreen && !screen;
    if (showScreen && !screen) { opener = openerHint ?? (doc.activeElement && doc.activeElement !== doc.body ? (doc.activeElement as HTMLElement) : null); openerHint = null; screen = createFilesScreen(doc, files, () => closeFiles(true)); setDocKeys(true); }
    const closed = !showScreen && !!screen;
    if (closed) { screen!.el.remove(); screen = null; setDocKeys(false); }
    // A modal: the page behind it (header and view) stays visible under the dim but is inert (no focus, no clicks).
    if (showScreen) page.setAttribute('inert', ''); else page.removeAttribute('inert');
    if (screen) { screen.update(s); if (screen.el.parentNode !== root) root.append(screen.el); }
    // The panel rebuilds its DOM on a state change (Start download, ready), which drops focus to the body: keep it in the dialog.
    if (screen && (opened || !screen.dialog.contains(doc.activeElement))) { try { screen.dialog.focus(); } catch { /* detached */ } }
    if (closed && pendingRefocus) { pendingRefocus = false; refocusOpener(); }
    const m = headerModel(s);
    const shape = headerShape(m);
    if (shape !== headerKey || !headerHandle) { headerKey = shape; headerHandle = createHeader(doc, m); headerSlot.replaceChildren(headerHandle.el); } else headerHandle.patch(m);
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
    unsubPlay();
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
    signOut,
    setView(id, factory) {
      factories[id] = factory;
      if (handleFor === id) { handleFor = null; render(store.get()); }
    },
    whenFilesReady: () => files.whenReady(),
    markFilesReady: () => files.markReady(),
    needFiles: () => { if (store.get().files.kind === 'ready') files.reset(); },
    suspend() {
      if (suspended) return;
      suspended = true;
      try { handle?.dispose?.(); } catch (e) { console.error('[DreamWeave] a front door view failed to dispose', e); }
      handle = null;
      handleFor = null;
      screen?.el.remove();
      screen = null;
      setDocKeys(false);
      page.removeAttribute('inert');
      main.replaceChildren();
      root.style.display = 'none';
      setFrontDoorActive(false);
    },
    resume({ notice, engineEnded }) {
      notifyTips({ type: 'worldLeft' }); // tutorial tips: the card and the in-memory queue go; what was seen stays
      // The engine's session just ended (logout, Exit Game, a failed enter): the next door session waits it out too.
      if (engineEnded) lastSessionEndedAt = Math.max(lastSessionEndedAt, clock.now());
      suspended = false;
      root.style.display = '';
      headerKey = '';
      headerHandle = null;
      setFrontDoorActive(true);
      // One update, so the view is rebuilt once on the select screen with Play unlocked and the banner set.
      store.update((s) => ({
        ...s,
        play: null,
        filesPanel: false,
        view: s.session ? 'character' : 'start',
        session: s.session ? { ...s.session, notice, noticeKind: notice === null ? 'info' : 'error' } : null,
      }));
    },
    refresh,
    idle,
    dispose() { epoch++; pendingRefresh = null; setDocKeys(false); unsub(); unsubPlay(); files.dispose(); handle?.dispose?.(); root.remove(); setFrontDoorActive(false); },
  };
}

