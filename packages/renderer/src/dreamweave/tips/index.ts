/**
 * DreamWeave tutorial tips: the host and the entry points the upstream hook sites call.
 *
 * Small, dismissible, non-blocking cards that point at parts of the in-world interface for brand-new players.
 * The catalog (catalog.ts) is the copy and the triggers, the engine (engine.ts) the pure state machine, the store
 * (store.ts) the per-browser persistence and the view (view.ts) the DOM card. This file joins them and exposes:
 *
 *   notify(event)               what the guarded hook lines in main.ts / GameUI.ts / handoff.ts call;
 *   setTipsTargetModeProbe(fn)  main.ts tells the host whether target/use selection mode is armed;
 *   tipsEnabled / setTipsEnabled / resetTips   the Options page's "Show new-player tips" row and reset control.
 *
 * The host is created lazily on the first world entry. Upstream-edition builds never call any of this: every hook
 * site is behind `isDreamWeave()`. The logout hook is in frontdoor/frontDoor.ts (`resume`).
 */
import { tipById, type AnchorKey, type TipEvent } from './catalog.js';
import { TipEngine } from './engine.js';
import { freshTipsState, loadTipsState, saveTipsState, type TipsState } from './store.js';
import { renderArt, type KeyLookup } from './art.js';
import { RETAIL_DEFAULT_KEYBINDS } from '../../input/KeybindDefaults.generated.js';
import { createTipsView, type TipsView } from './view.js';

export { TIPS, tipById, ANCHOR_SELECTORS } from './catalog.js';
export type { TipEvent, TipId, AnchorKey } from './catalog.js';

/** How often the host looks at the queue (a delayed tip coming due, an anchor appearing) while there is work. */
export const POLL_MS = 250;

export interface TipsTimers {
  setInterval(cb: () => void, ms: number): number;
  clearInterval(handle: number): void;
  raf(cb: () => void): number;
  caf(handle: number): void;
}

export interface TipsNotice {
  title: string;
  body: string;
  anchor: AnchorKey;
  onShown: () => void;
}

export interface TipsHostDeps {
  doc: Document;
  storage: () => Storage | null;
  now: () => number;
  timers: TipsTimers;
  /** Target/use selection mode is armed (main.ts's WorldTargetModeController). */
  targetModeActive?: () => boolean;
  /** The live key bindings, for the illustrations. Read at show time, so a rebind between tips is reflected. */
  keys?: KeyLookup;
  /** A modal dialog is up. Default: a visible `.ac-dialog-plate` (every GameUI dialog is built on one). */
  modalOpen?: () => boolean;
}

export class TipsHost {
  readonly engine: TipEngine;
  private readonly view: TipsView;
  private poll: number | null = null;
  /** What the VIEW is showing (the engine can take a tip back without the host being asked). */
  private shownId: string | null = null;
  /** A notice (showNotice) waiting for its turn, and whether the view is showing one. */
  private pendingNotice: TipsNotice | null = null;
  private noticeShowing = false;

  constructor(private readonly deps: TipsHostDeps) {
    this.engine = new TipEngine(loadTipsState(deps.storage), (s) => saveTipsState(deps.storage, s));
    this.view = createTipsView(deps.doc, {
      onGotIt: () => this.dismiss(),
      onDisable: (checked) => this.setDisabled(checked),
      onAnchorLost: () => {
        if (!this.noticeShowing) this.engine.anchorLost(this.deps.now());
        this.hideCard();
        this.pump();
      },
    }, deps.timers);
  }

  notify(e: TipEvent): void {
    this.engine.event(e, this.deps.now());
    if (e.type === 'worldLeft') { this.pendingNotice = null; this.hideCard(); }
    this.pump();
  }

  /** One look at the world: show the next due tip, hide a card the engine took back, and run the poll only while needed. */
  pump(): void {
    const now = this.deps.now();
    const blocked = this.blocked();
    this.pumpNotice(now, blocked);
    const shown = this.engine.update({
      now,
      blocked: blocked || this.noticeShowing,
      anchorVisible: (a) => this.view.anchorRect(a) !== null,
    });
    const after = shown?.id ?? null;
    if (after !== this.shownId) {
      const def = after ? tipById(after) : undefined;
      if (shown && def) {
        // An illustration that fails to draw must not cost the player the tip: show the card without it.
        let art: string | undefined;
        try { art = def.art ? renderArt(def.art, this.deps.keys ?? makeKeyLookup(() => null)) : undefined; } catch (err) { console.error('[DreamWeave] tip illustration failed', err); }
        this.view.show({ title: def.title, body: def.body, anchor: shown.anchor, art });
        this.shownId = after;
      }
      else this.hideCard();
    }
    this.syncPoll();
  }

  /**
   * Show a one-off card that is not in the catalog (the slow-machine prompt). It waits behind a showing catalog tip,
   * target mode, a dialog and a missing anchor, ignores the tips-disabled switch, and has no disable checkbox.
   * `onShown` fires once, when it renders. It stays queued until it renders or the world is left.
   */
  showNotice(n: TipsNotice): void {
    // Idempotent: a repeat call (a retry after a thrown pump) must not render a second card or fire onShown twice.
    if (this.noticeShowing || this.pendingNotice) return;
    this.pendingNotice = n;
    // Queued means polled: pump may throw before it reaches syncPoll, so the poll is started here regardless.
    try { this.pump(); } finally { this.syncPoll(); }
  }

  private pumpNotice(now: number, blocked: boolean): void {
    const p = this.pendingNotice;
    if (!p || this.noticeShowing) return;
    if (this.shownId !== null || blocked || this.view.anchorRect(p.anchor) === null) return;
    try {
      this.view.show({ title: p.title, body: p.body, anchor: p.anchor, hideDisable: true });
    } catch (err) {
      // The notice stays queued for the next pump; drop any half-built card.
      try { this.view.hide(); } catch { /* nothing to hide */ }
      throw err;
    }
    this.pendingNotice = null;
    this.noticeShowing = true;
    try { p.onShown(); } catch (err) { console.error('[DreamWeave] notice onShown failed', err); }
  }

  dismiss(): void {
    if (this.noticeShowing) { this.hideCard(); this.pump(); return; }
    this.engine.dismiss(this.deps.now());
    this.hideCard();
    this.pump();
  }

  setDisabled(disabled: boolean): void {
    this.engine.setDisabled(disabled, this.deps.now());
    if (!this.noticeShowing) this.hideCard(); // the notice ignores the tips switch
    this.pump();
  }

  resetSeen(): void {
    this.engine.resetSeen(this.deps.now());
    if (!this.noticeShowing) this.hideCard();
    this.pump();
  }

  destroy(): void {
    if (this.poll !== null) { this.deps.timers.clearInterval(this.poll); this.poll = null; }
    this.view.destroy();
  }

  private hideCard(): void {
    this.shownId = null;
    this.noticeShowing = false;
    this.view.hide();
  }

  private blocked(): boolean {
    if (this.deps.targetModeActive?.()) return true;
    if (this.deps.modalOpen) return this.deps.modalOpen();
    return visibleModal(this.deps.doc);
  }

  private syncPoll(): void {
    const need = this.engine.hasQueued || this.pendingNotice !== null;
    if (need && this.poll === null) this.poll = this.deps.timers.setInterval(() => this.pump(), POLL_MS);
    else if (!need && this.poll !== null) { this.deps.timers.clearInterval(this.poll); this.poll = null; }
  }
}

/** A visible `.ac-dialog-plate` is up (every GameUI dialog is built on one). */
export function visibleModal(doc: Document): boolean {
  for (const el of Array.from(doc.querySelectorAll('.ac-dialog-plate'))) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
  }
  return false;
}

// -- key bindings for the illustrations ----------------------------------------------------------------------

/** The part of KeybindRegistry the illustrations read. */
export interface KeyRegistryLike { getMappings(id: number): ReadonlyArray<string | null> }

/**
 * The bindings lookup: the live registry's mappings (nulls dropped) when there is one, else the retail defaults, so
 * a picture always shows the keys the game will actually act on.
 */
export function makeKeyLookup(registry: () => KeyRegistryLike | null): KeyLookup {
  return (id) => {
    const reg = registry();
    if (reg) return reg.getMappings(id).filter((c): c is string => typeof c === 'string');
    return RETAIL_DEFAULT_KEYBINDS[id] ?? [];
  };
}

let keyRegistrySource: () => KeyRegistryLike | null = () => null;

/** The lookup the real game uses: the registry main.ts handed over (read at each call), else the retail defaults. */
export function keysFromSource(): KeyLookup {
  return makeKeyLookup(() => keyRegistrySource());
}

/** main.ts: where the live registry is (a getter, so a registry swapped in later is still the one read). */
export function setTipsKeyRegistrySource(source: () => KeyRegistryLike | null): void {
  keyRegistrySource = source;
}

// -- the module-level entry points ---------------------------------------------------------------------------

let host: TipsHost | null = null;
let targetProbe: (() => boolean) | null = null;

function browserStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

function defaultDeps(): TipsHostDeps | null {
  if (typeof document === 'undefined' || typeof window === 'undefined') return null;
  return {
    doc: document,
    storage: browserStorage,
    now: () => performance.now(),
    timers: {
      setInterval: (cb, ms) => window.setInterval(cb, ms),
      clearInterval: (h) => window.clearInterval(h),
      raf: (cb) => window.requestAnimationFrame(() => cb()),
      caf: (h) => window.cancelAnimationFrame(h),
    },
    targetModeActive: () => targetProbe?.() === true,
    keys: keysFromSource(),
  };
}

/** Build the host with `deps` (tests; the game uses the lazy default). Replaces any existing host. */
export function configureTips(deps: TipsHostDeps): TipsHost {
  host?.destroy();
  host = new TipsHost(deps);
  return host;
}

/** Drop the host (tests). */
export function resetTipsHost(): void {
  host?.destroy();
  host = null;
  targetProbe = null;
  keyRegistrySource = () => null;
}

/**
 * The one entry point the upstream hook sites call, each behind `if (isDreamWeave())`. The host is made on the first
 * world entry; any other event before that has nothing to teach yet and is dropped.
 */
export function notify(e: TipEvent): void {
  try {
    if (e.type === 'worldEntered') ensureHost();
    host?.notify(e);
  } catch (err) {
    // A tip must never take the game down.
    console.error('[DreamWeave] tutorial tips failed', err);
  }
}

/** The host, made on first need from the browser's own deps; null when there is no document to build one on. */
function ensureHost(): TipsHost | null {
  if (!host) {
    const deps = defaultDeps();
    if (deps) host = new TipsHost(deps);
  }
  return host;
}

/**
 * The slow-machine prompt's card (gfx/slowPrompt.ts). Makes the host the same way `notify` does. Returns false when
 * no host can be built (no document) or it failed: the caller keeps its trigger pending and tries again.
 */
export function showTipsNotice(n: TipsNotice): boolean {
  try {
    const h = ensureHost();
    if (!h) return false;
    try {
      h.showNotice(n);
    } catch (err) {
      // A pump that threw leaves the notice queued, and the poll (started in showNotice) delivers it: only a host that is not there fails.
      console.error('[DreamWeave] tips notice failed', err);
    }
    return true;
  } catch (err) {
    console.error('[DreamWeave] tips host failed', err);
    return false;
  }
}

/** main.ts: whether target/use selection mode is armed (nothing new shows while it is). */
export function setTipsTargetModeProbe(probe: () => boolean): void {
  targetProbe = probe;
}

// -- Options -------------------------------------------------------------------------------------------------

/**
 * main.ts's Level update: the old level is only trustworthy once PlayerDescription has set it (PlayerState.level
 * starts at 1, so an update landing before it reads as 1 -> 25). Until then report 0, which the engine ignores.
 */
export function notifyLevel(descLevelKnown: boolean, oldLevel: number, newLevel: number): void {
  notify({ type: 'level', oldLevel: descLevelKnown ? oldLevel : 0, newLevel });
}

/** The Options page rows (not retail rows: retail had no tips). The key lives in memory only, like Decal's. */
export const TIPS_OPTION_KEY = 'dwTips';
export const TIPS_OPTION_LABEL = 'Show new-player tips';
export const TIPS_RESET_LABEL = 'Show all tips again';

/** The Options "Show new-player tips" row's value: tips are on. Read from the host, else from storage. */
export function tipsEnabled(): boolean {
  return host ? !host.engine.isDisabled : !loadTipsState(browserStorage).disabled;
}

export function setTipsEnabled(on: boolean): void {
  if (host) { host.setDisabled(!on); return; }
  const s = loadTipsState(browserStorage);
  saveTipsState(browserStorage, { ...s, disabled: !on });
}

/** "Show all tips again": forget what was seen and turn tips on. */
export function resetTips(): void {
  if (host) { host.resetSeen(); return; }
  saveTipsState(browserStorage, freshTipsState() satisfies TipsState);
}
