/**
 * The telemetry transport (PreworldReporter, WorldReporter, ErrorReporter)
 * and the outbox that keeps an event the network refused.
 *
 * Production, build 633db4ab (AC1999, 2026-10-14): a page left the world
 * and sat on the connecting screen for 8 s before the player reloaded, and
 * no world_left ever reached the bridge. Every way out of the world reports
 * world_left, but a drop is exactly when the network is gone: the old
 * transport used navigator.sendBeacon first, which only says the request
 * was queued, and nothing retried a beacon the browser could not deliver.
 *
 * Now events go by fetch (keepalive, no-cors: an opaque answer resolves, a
 * network failure rejects), and a rejected event waits here and goes again:
 * on the reporters' tick (at most every RETRY_MS), when the browser says it
 * is back online, and when the page is hidden or leaving. Only a page that
 * is unloading (pagehide, or a reload the page starts itself:
 * markPageLeaving) uses sendBeacon, whose fate is unknown.
 *
 * BUG.hidden-offline-telemetry-lost (production, trace 71e0a7bc05ddb632,
 * end of retail, build 4eb418e90146, 2026-11-29): a hidden tab's network
 * went away; the bridge's ping check ended the session and every resume
 * attempt failed to open a socket, but the page's world_left and its
 * connect_failed reports never arrived: a hidden page used to send by
 * beacon too, and a beacon into a dead network is gone. Hidden was on the
 * beacon side only because sendBeacon had been the transport for every
 * event until 2026-10-14 (the fetch path was added for visible pages then);
 * no incident asked for it. A keepalive fetch issued while hidden outlives
 * the page like a beacon does (a mobile page killed while hidden without a
 * pagehide still gets the visibilitychange flush's requests out), so a
 * hidden page now sends the way a visible one does and keeps what was
 * refused. While navigator.onLine is false nothing is sent into the void:
 * the event waits for 'online' (an unloading page still beacons it, best
 * effort, and keeps it for a back/forward-cache restore: same eid).
 * An event that went late carries `lateMs` (time since its first failed
 * send) when the outbox is told to stamp it, so the bridge's log time is not
 * mistaken for when it happened.
 *
 * BUG.telemetry-duplicate-resend (production, build 327ed434, AC1999,
 * 2026-10-15): one logout logged world_left twice, 1 ms apart, the second
 * with lateMs=0. The logout's keepalive fetch was delivered, then its promise
 * rejected as the epilogue's relaunch reloaded the page, and the pagehide
 * resent it. A rejected promise does not mean the bridge never got the
 * event (a keepalive request outlives its page; a slow delivered request can
 * still fail), so every JSON event gets an id (`eid`) when it is first
 * posted, kept unchanged on every resend, and the bridge logs each id once
 * (services/ws-tcp-bridge/src/eventIds.ts). The outbox still resends what
 * was refused: a lost world_left costs more than a duplicate the bridge drops.
 */

import { telemetryAllowed } from '../dreamweave/edition.js';

/** A transport: returns a promise when it can tell a failed send (rejects then); anything else is ignored. */
export type TelemetrySend = (url: string, body: string) => unknown;

/**
 * At most this many refused events wait. When full, the oldest event that is
 * not KEPT_OUTCOMES goes first; when every one is, the newest goes, so a long
 * outage's connect_failed repeats never push out the world_left or dropped
 * that started it. 20: a resume's whole budget of connect_failed rows (at
 * most 6 attempts per 10 min) plus resume_held / resume_ended / page_hidden,
 * well inside keepalive's 64 KB in-flight budget when they all go at once.
 */
export const OUTBOX_MAX = 20;
/** The outcomes an outbox keeps over any other when it is full (and a first_minute whose exit ended the session). */
export const KEPT_OUTCOMES: ReadonlySet<string> = new Set(['world_left', 'dropped', 'resume_ended']);
/** A reload the page starts itself counts as leaving for this long (if the page is still here after it, it was not). */
export const LEAVE_MARK_MS = 5_000;
/** A tick retries the waiting events at most this often. */
export const RETRY_MS = 5_000;

let pageHiddenForGood = false;
let leaveMarkedAt = -Infinity;

/**
 * The page is unloading: between a pagehide and the pageshow of a
 * back/forward-cache restore, or within LEAVE_MARK_MS of markPageLeaving().
 */
export function pageLeaving(): boolean {
  return pageHiddenForGood || Date.now() - leaveMarkedAt < LEAVE_MARK_MS;
}

/** The page is about to reload itself (PreworldReporter.leavingForReload: the epilogue, an update, an era switch). */
export function markPageLeaving(): void { leaveMarkedAt = Date.now(); }

/**
 * Track pagehide / pageshow on `win` for pageLeaving(). Capture phase: a
 * capturing listener on the target runs before the reporters' own pagehide
 * listeners, so the world_left / page_left they post there goes by beacon.
 * Runs once for the page's window when this module loads.
 */
export function watchPageLifecycle(win: Pick<Window, 'addEventListener'>): void {
  win.addEventListener('pagehide', () => { pageHiddenForGood = true; }, { capture: true });
  win.addEventListener('pageshow', () => { pageHiddenForGood = false; leaveMarkedAt = -Infinity; }, { capture: true });
}

try { if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') watchPageLifecycle(window); } catch { /* not a browser page */ }

function browserOffline(): boolean {
  try { return typeof navigator !== 'undefined' && navigator.onLine === false; } catch { return false; }
}

function beacon(url: string, body: string): boolean {
  try {
    return typeof navigator !== 'undefined' && !!navigator.sendBeacon?.(url, new Blob([body], { type: 'text/plain' }));
  } catch { return false; }
}

/**
 * The browser transport. A page that is visible or merely hidden: fetch
 * keepalive (a failure rejects, so the outbox keeps the event); offline, it
 * rejects at once without sending. An unloading page (pageLeaving): sendBeacon,
 * falling back to fetch when the browser refuses the beacon; offline, the
 * beacon goes (best effort) and the promise still rejects, so the event waits
 * for a back/forward-cache restore.
 */
export function defaultTelemetrySend(url: string, body: string): void | Promise<unknown> {
  // DreamWeave fork: no telemetry in that edition (dreamweave/edition.ts). Resolved, so the outbox drops the event instead of holding it.
  if (!telemetryAllowed()) return;
  const hasFetch = typeof fetch === 'function';
  const offline = browserOffline();
  if (pageLeaving() || !hasFetch) {
    const queued = beacon(url, body);
    if (offline) return Promise.reject(new Error('offline'));
    if (queued) return;
    if (!hasFetch) return Promise.reject(new Error('no transport'));
  } else if (offline) {
    return Promise.reject(new Error('offline'));
  }
  return fetch(url, { method: 'POST', body, headers: { 'content-type': 'text/plain' }, keepalive: true, mode: 'no-cors' });
}

interface Held { url: string; body: string; firstFailedAt: number; kept: boolean }

let idCounter = 0;

/**
 * A new event id: 12 lowercase hex digits (48 random bits from Web Crypto,
 * which every browser that runs the client has). Without it, the clock and a
 * per-page counter in base 36 (no pseudo-random source), which still tells this
 * page's events apart.
 */
export function newEventId(): string {
  const bytes = new Uint8Array(6);
  try {
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    idCounter = (idCounter + 1) % 1_679_616; // 36^4
    const clock = Math.floor(Date.now() * 1000 + (typeof performance !== 'undefined' ? performance.now() * 1000 : 0) % 1000);
    return `${clock.toString(36)}${idCounter.toString(36).padStart(4, '0')}`.slice(-24);
  }
}

export class TelemetryOutbox {
  private queue: Held[] = [];
  private lastRetryAt = -Infinity;

  constructor(
    private readonly send: TelemetrySend,
    private readonly now: () => number,
    /** Add `lateMs` to a JSON object body when it goes again (the bridge's sanitizer must know the field). */
    private readonly stampLate = false,
  ) {}

  /** Events waiting for the network. */
  get pending(): number { return this.queue.length; }

  /**
   * Send now; keep it if the transport says the send failed. Never throws. A
   * JSON object body gets its event id (`eid`) here, once: every resend
   * carries the same one, so the bridge can drop a repeat.
   */
  post(url: string, body: string): void {
    const stamped = withEventId(body);
    this.attempt({ url, body: stamped, firstFailedAt: Number.NaN, kept: keptOutcome(stamped) });
  }

  /**
   * Send the waiting events again. `force` skips the RETRY_MS spacing (the
   * browser came back online, the page is being hidden or leaving).
   */
  retry(force = false): void {
    if (!this.queue.length) return;
    const at = this.now();
    if (!force && at - this.lastRetryAt < RETRY_MS) return;
    this.lastRetryAt = at;
    const held = this.queue;
    this.queue = [];
    for (const h of held) this.attempt(h);
  }

  /**
   * online → retry. The owner calls retry(true) from its own pagehide and
   * visibilitychange (hidden) handlers, so a waiting event goes before the
   * page can go (by beacon on the pagehide, by keepalive fetch on the hide).
   */
  install(win: Pick<Window, 'addEventListener'>): void {
    win.addEventListener('online', () => this.retry(true));
  }

  private attempt(h: Held): void {
    if (!telemetryAllowed()) return; // DreamWeave fork: kill switch ahead of ANY transport, including a reporter's custom send, and a held event is dropped
    const retried = !Number.isNaN(h.firstFailedAt);
    const body = retried && this.stampLate ? withLate(h.body, Math.max(0, Math.round(this.now() - h.firstFailedAt))) : h.body;
    let r: unknown;
    try { r = this.send(h.url, body); } catch { return; /* a transport that throws is broken, not offline */ }
    if (r && typeof (r as Promise<unknown>).then === 'function') {
      (r as Promise<unknown>).then(undefined, () => this.hold(retried ? h : { ...h, firstFailedAt: this.now() }));
    }
  }

  private hold(h: Held): void {
    this.queue.push(h);
    if (this.queue.length <= OUTBOX_MAX) return;
    const i = this.queue.findIndex((q) => !q.kept);
    if (i >= 0) this.queue.splice(i, 1);
    else this.queue.pop();
  }
}

/** A KEPT_OUTCOMES event, or a first_minute that ended the session (a short session's world_left). */
function keptOutcome(body: string): boolean {
  try {
    const o = JSON.parse(body) as { outcome?: unknown; exit?: unknown } | null;
    if (!o || typeof o !== 'object' || typeof o.outcome !== 'string') return false;
    return KEPT_OUTCOMES.has(o.outcome) || (o.outcome === 'first_minute' && typeof o.exit === 'string' && o.exit !== 'still_in');
  } catch { return false; }
}

function withEventId(body: string): string {
  try {
    const o = JSON.parse(body) as unknown;
    if (!o || typeof o !== 'object' || Array.isArray(o) || 'eid' in o) return body;
    return JSON.stringify({ ...(o as Record<string, unknown>), eid: newEventId() });
  } catch { return body; }
}

function withLate(body: string, lateMs: number): string {
  try {
    const o = JSON.parse(body) as unknown;
    if (!o || typeof o !== 'object' || Array.isArray(o)) return body;
    return JSON.stringify({ ...(o as Record<string, unknown>), lateMs });
  } catch { return body; }
}
