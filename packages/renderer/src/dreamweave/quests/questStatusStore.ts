/**
 * Client-side store for the quest status feed (see questStatus.ts). Pure: the clock is injected.
 *
 * Snapshot replaces, Delta merges (status None removes), Disabled clears. An error keeps the previous state
 * (the caller simply does not apply it). Flip is skew-corrected: the server clock is only known from each
 * message's serverNowUnix, so the offset (serverNowUnix - local time at receive) is kept per entry.
 */

import { QuestStatus, type QuestEntry, type QuestStatusUpdate } from './questStatus.js';

interface Held {
  status: QuestStatus;
  flip: { atUnix: number; status: QuestStatus } | null;
  title: string | null;
  hint: string | null;
  /** serverNowUnix - localNowAtReceive, in seconds. */
  skewSec: number;
}

export interface QuestMarkerInfo { status: QuestStatus; title: string | null; hint: string | null }

export class QuestStatusStore {
  private readonly held = new Map<number, Held>();
  /** @param nowMs the local clock in ms (injected; used when a message is applied). */
  constructor(private readonly nowMs: () => number) {}

  get size(): number { return this.held.size; }

  apply(msg: QuestStatusUpdate): void {
    if (msg.kind === 'disabled') { this.held.clear(); return; }
    const skewSec = msg.serverNowUnix - this.nowMs() / 1000;
    if (msg.kind === 'snapshot') this.held.clear();
    for (const e of msg.entries) this.put(e, skewSec);
  }

  /** DeleteObject: drop the guid (compared as unsigned 32-bit). */
  forget(guid: number): void { this.held.delete(guid >>> 0); }

  clear(): void { this.held.clear(); }

  /** The effective status of an object at local time `nowLocalMs`, with flip applied. None when unknown. */
  markerFor(guid: number, nowLocalMs: number): QuestStatus {
    return this.infoFor(guid, nowLocalMs).status;
  }

  infoFor(guid: number, nowLocalMs: number): QuestMarkerInfo {
    const h = this.held.get(guid >>> 0);
    if (!h) return { status: QuestStatus.None, title: null, hint: null };
    let status = h.status;
    if (h.flip && nowLocalMs / 1000 + h.skewSec >= h.flip.atUnix) status = h.flip.status;
    return { status, title: h.title, hint: h.hint };
  }

  guids(): number[] { return [...this.held.keys()]; }

  private put(e: QuestEntry, skewSec: number): void {
    const guid = e.guid >>> 0;
    if (e.status === QuestStatus.None) { this.held.delete(guid); return; }
    this.held.set(guid, { status: e.status, flip: e.flip, title: e.title, hint: e.hint, skewSec });
  }
}
