/**
 * DreamWeave tutorial tips: the state machine. No DOM and no timers of its own: every call takes `now`
 * (milliseconds, any monotonic clock), and `update` takes what the outside world looks like right now.
 *
 * State: the seen set, the disabled flag, the queue, the tip being shown, and the earliest time the next tip may
 * show (a GAP_MS pause after each dismissal; the one exception is the 20 s welcome -> chat delay, which is longer).
 * A tip whose anchor is not on screen stays queued and waits; later tips in the queue may overtake it. Nothing new
 * shows while target/use selection or a modal dialog is up (`env.blocked`), nor while the player is dead.
 * Combat mode itself never blocks: the combat tips fire on it.
 */
import { tipById, TIPS, type AnchorKey, type TipEvent, type TipId, type TipTrigger } from './catalog.js';
import { freshTipsState, type TipsState } from './store.js';

/** Minimum pause between one tip's dismissal and the next tip showing. */
export const GAP_MS = 3000;
/** The wait after entering the world before the first chain step shows, so the HUD has settled. */
export const WORLD_ENTRY_DELAY_MS = 2000;
/**
 * `itemReceived` is also ignored for this long after entering the world, a fallback for main.ts's own guard (the
 * hook sites skip it while the login is incomplete): the login inventory arrives as CreateObjects around world entry,
 * and an item that was already carried is not "received".
 */
export const ITEM_SETTLE_MS = 3000;

export interface QueuedTip { id: TipId; anchor: AnchorKey; readyAt: number }
export interface ShownTip { id: TipId; anchor: AnchorKey }

export interface EngineEnv {
  now: number;
  /** Target/use selection mode is active or a modal dialog is open. */
  blocked: boolean;
  /** Whether the anchor is on screen right now. */
  anchorVisible(anchor: AnchorKey): boolean;
}

/** The tips that run as a chain from entering the world: `welcome` (on worldEntered), then each `after` link. */
function chainOrder(): TipId[] {
  const order: TipId[] = [];
  const start = TIPS.find((t) => t.triggers.some((tr) => 'on' in tr && tr.on === 'worldEntered'));
  let cur = start?.id;
  while (cur && !order.includes(cur)) {
    order.push(cur);
    const next = TIPS.find((t) => t.triggers.some((tr) => 'after' in tr && tr.after === cur && tr.anchor === undefined));
    cur = next?.id;
  }
  return order;
}
const CHAIN = chainOrder();

function matches(tr: TipTrigger, ev: { type: string; [k: string]: unknown }): boolean {
  if (!('on' in tr)) return false;
  switch (tr.on) {
    case 'panel': return ev.type === 'panel' && ev.show === true && ev.key === tr.key;
    case 'combatMode': return ev.type === 'combatMode' && ev.mode === tr.mode;
    case 'itemReceived': return ev.type === 'itemReceived';
    case 'vendorOpened': return ev.type === 'vendorOpened';
    case 'died': return ev.type === 'died';
    case 'levelUp': return ev.type === 'levelUp';
    case 'chatSent': return ev.type === 'chatSent';
    default: return false; // worldEntered runs the chain, not a per-tip match
  }
}

export class TipEngine {
  private seen: Set<string>;
  private disabled: boolean;
  private queue: QueuedTip[] = [];
  private current: ShownTip | null = null;
  private nextAt = 0;
  private inWorld = false;
  private enteredAt = 0;
  private dead = false;

  constructor(init: TipsState = freshTipsState(), private readonly persist?: (s: TipsState) => void) {
    this.seen = new Set(init.seen);
    this.disabled = init.disabled;
  }

  // -- read side -------------------------------------------------------------------------------------------

  get shown(): ShownTip | null { return this.current; }
  get isDisabled(): boolean { return this.disabled; }
  isSeen(id: TipId): boolean { return this.seen.has(id); }
  queuedIds(): TipId[] { return this.queue.map((q) => q.id); }
  get hasQueued(): boolean { return this.queue.length > 0; }
  snapshot(): TipsState { return { v: 1, disabled: this.disabled, seen: [...this.seen] }; }

  // -- events ----------------------------------------------------------------------------------------------

  event(e: TipEvent, now: number): void {
    if (e.type === 'worldLeft') { this.leave(); return; }
    if (e.type === 'worldEntered') {
      // A resume (or a second entry) starts clean: whatever was queued or showing belonged to the last session.
      this.clearTransient();
      this.inWorld = true;
      this.enteredAt = now;
      this.dead = false;
      this.nextAt = 0;
      if (!this.disabled) this.startChain(now);
      return;
    }
    if (!this.inWorld) return; // login traffic, or an event after logout: nothing to teach yet
    if (e.type === 'revived') { this.dead = false; return; }
    if (e.type === 'died') {
      this.dead = true;
      this.requeueCurrent(now);
    }
    if (this.disabled) return;
    if (e.type === 'itemReceived' && now - this.enteredAt < ITEM_SETTLE_MS) return;
    if (e.type === 'level') {
      // The login load reports the level as an update from 0 (or nothing): only a real increase teaches.
      if (e.oldLevel > 0 && e.newLevel > e.oldLevel) this.fire({ type: 'levelUp' }, now);
      return;
    }
    this.fire(e, now);
  }

  private fire(ev: { type: string; [k: string]: unknown }, now: number): void {
    for (const tip of TIPS) {
      if (tip.triggers.some((tr) => matches(tr, ev))) this.enqueue(tip.id, tip.anchor, now);
    }
  }

  private enqueue(id: TipId, anchor: AnchorKey, readyAt: number): void {
    if (this.disabled || this.seen.has(id)) return;
    if (this.current?.id === id || this.queue.some((q) => q.id === id)) return;
    this.queue.push({ id, anchor, readyAt });
  }

  private startChain(now: number): void {
    const next = CHAIN.find((id) => !this.seen.has(id));
    const tip = next ? tipById(next) : undefined;
    if (tip) this.enqueue(tip.id, tip.anchor, now + WORLD_ENTRY_DELAY_MS);
  }

  private requeueCurrent(now: number): void {
    if (!this.current) return;
    this.queue.unshift({ ...this.current, readyAt: now });
    this.current = null;
  }

  private clearTransient(): void {
    this.queue = [];
    this.current = null;
  }

  // -- actions ---------------------------------------------------------------------------------------------

  /** "Got it": the shown tip is seen for good, and what it leads to is queued. */
  dismiss(now: number): void {
    const cur = this.current;
    if (!cur) return;
    this.current = null;
    this.seen.add(cur.id);
    this.nextAt = now + GAP_MS;
    this.persist?.(this.snapshot());
    if (!this.inWorld || this.disabled) return;
    const before = this.queue.length;
    for (const tip of TIPS) {
      for (const tr of tip.triggers) {
        if ('after' in tr && tr.after === cur.id) this.enqueue(tip.id, tr.anchor ?? tip.anchor, now + (tr.delayMs ?? 0));
      }
    }
    // A chain link whose successor was already seen (a player from before a tip was added to the chain) must not
    // stall the chain: carry on to the first unseen step after it.
    const at = CHAIN.indexOf(cur.id);
    if (at >= 0 && this.queue.length === before) {
      const nextId = CHAIN.slice(at + 1).find((id) => !this.seen.has(id));
      const tip = nextId ? tipById(nextId) : undefined;
      if (tip) {
        const link = tip.triggers.find((tr) => 'after' in tr && tr.anchor === undefined);
        this.enqueue(tip.id, tip.anchor, now + (link && 'after' in link ? link.delayMs ?? 0 : 0));
      }
    }
  }

  /** The shown tip's anchor went away: it waits in the queue (not seen) until its anchor is back. */
  anchorLost(now: number): void { this.requeueCurrent(now); }

  /** The "Do not show any more tips" checkbox, and the Options row. Disabling hides the card and drops the queue. */
  setDisabled(disabled: boolean, now: number): void {
    if (this.disabled === disabled) return;
    this.disabled = disabled;
    if (disabled) this.clearTransient();
    this.persist?.(this.snapshot());
    if (!disabled && this.inWorld) this.startChain(now);
  }

  /** "Show all tips again": enable, forget everything seen, and start the welcome chain over if in the world. */
  resetSeen(now: number): void {
    this.seen.clear();
    this.disabled = false;
    this.clearTransient();
    this.nextAt = 0;
    this.persist?.(this.snapshot());
    if (this.inWorld) this.startChain(now);
  }

  /** Logout or the front door resuming: the card and the in-memory queue go; the persisted state stays. */
  leave(): void {
    this.inWorld = false;
    this.dead = false;
    this.clearTransient();
  }

  // -- the tick --------------------------------------------------------------------------------------------

  /** Pick the tip to show now, if any. Returns the tip being shown (unchanged while one is up). */
  update(env: EngineEnv): ShownTip | null {
    if (this.current) {
      if (this.dead || this.disabled) this.requeueCurrent(env.now);
      return this.current;
    }
    if (this.disabled || !this.inWorld || this.dead || env.blocked || env.now < this.nextAt) return null;
    const i = this.queue.findIndex((q) => q.readyAt <= env.now && env.anchorVisible(q.anchor));
    if (i < 0) return null;
    const [picked] = this.queue.splice(i, 1);
    this.current = { id: picked.id, anchor: picked.anchor };
    return this.current;
  }
}
