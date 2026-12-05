/**
 * BUG.nametag-assess-burst (playwebac.com 2026-12-05 19:23:29Z, Frostcull ACE, end of retail, trace
 * d93553dd6cb16f3b): 29 s after a portal the outgoing pacer held 160 IdentifyObjects (pacedTop f7b1:00c8) while the
 * player moved. UB's nametag assessor sent one for every tag lacking a level in a single 250 ms tick, again every 5 s.
 *
 * Every background (quiet) appraisal now goes through one BackgroundAppraisalQueue, paced as UtilityBelt's Assessor
 * (UB Tools/Assessor.cs: one per frame, 75 ms apart, at most 4 on the wire, 5 s each), nearest first, and never while
 * the outgoing pacer holds sends. Driven through the real modules: the queue, UB's nametag pacing and the real
 * SendPacer; the 1999 gate (BackgroundAppraisal verdict) is pinned unchanged in front of it.
 */
import { describe, expect, it } from 'vitest';
import type { TargetLocations } from '@ac/shared';
import {
  BACKGROUND_APPRAISAL_GAP_MS,
  BACKGROUND_APPRAISAL_MAX_OUTSTANDING,
  BACKGROUND_APPRAISAL_TIMEOUT_MS,
  BackgroundAppraisalQueue,
  backgroundAppraisalVerdict,
} from '../packages/renderer/src/controllers/BackgroundAppraisal.js';
import { NametagAssessQueue, nametagNeedsAssess } from '../packages/renderer/src/scene/Nametags.js';
import { SendPacer } from '../packages/network/src/SendPacer.js';
import { eraClientRules } from '../packages/renderer/src/era/EraFeatures.js';
import { eraProfile } from '../packages/renderer/src/era/EraProfiles.js';

const FRAME_MS = 16;

function harness(opts: { busy?: () => boolean; resolves?: (g: number) => boolean } = {}) {
  const sent: Array<{ guid: number; at: number }> = [];
  let now = 0;
  const q = new BackgroundAppraisalQueue({
    send: (g) => { if (opts.resolves && !opts.resolves(g)) return false; sent.push({ guid: g, at: now }); return true; },
    outgoingBusy: opts.busy,
  });
  const runFor = (ms: number, onFrame?: (t: number) => void): void => {
    const end = now + ms;
    for (; now < end; now += FRAME_MS) { onFrame?.(now); q.pump(now); }
  };
  return { q, sent, runFor, get now() { return now; } };
}

describe('BackgroundAppraisalQueue: UB Assessor pace', () => {
  it('UB Assessor numbers', () => {
    expect(BACKGROUND_APPRAISAL_GAP_MS).toBe(75);
    expect(BACKGROUND_APPRAISAL_MAX_OUTSTANDING).toBe(4);
    expect(BACKGROUND_APPRAISAL_TIMEOUT_MS).toBe(5000);
  });

  it('160 creatures queued in one tick: no burst, at most 4 unanswered on the wire, nearest first', () => {
    const h = harness();
    // Queued in a scrambled order with distances 1..160 m.
    const guids = Array.from({ length: 160 }, (_, i) => 0x80000000 + i);
    const dist = (g: number) => ((g - 0x80000000) * 37) % 160 + 1;
    for (const g of guids) h.q.request(g, dist(g));
    h.runFor(1000);
    // Nobody answers: 4 go and the rest wait.
    expect(h.sent.length).toBe(4);
    expect(h.sent.map((s) => dist(s.guid))).toEqual([1, 2, 3, 4]);
    for (let i = 1; i < h.sent.length; i++) expect(h.sent[i].at - h.sent[i - 1].at).toBeGreaterThanOrEqual(BACKGROUND_APPRAISAL_GAP_MS);
    expect(h.q.queued).toBe(156);
  });

  it('answered at once, it sends at most one per 75 ms (≤ 14 a second), still nearest first', () => {
    const h = harness();
    const guids = Array.from({ length: 160 }, (_, i) => 0x80000000 + i);
    for (const g of guids) h.q.request(g, 160 - (g - 0x80000000));
    let answeredUpTo = 0;
    h.runFor(1000, () => { while (answeredUpTo < h.sent.length) h.q.answered(h.sent[answeredUpTo++].guid); });
    expect(h.sent.length).toBeGreaterThan(8);
    expect(h.sent.length).toBeLessThanOrEqual(Math.ceil(1000 / BACKGROUND_APPRAISAL_GAP_MS) + 1);
    const ds = h.sent.map((s) => 160 - (s.guid - 0x80000000));
    expect(ds).toEqual([...ds].sort((a, b) => a - b));
    expect(ds[0]).toBe(1);
  });

  it('an unanswered look frees its slot after 5 s (no resend: each caller keeps its own retry)', () => {
    const h = harness();
    for (let i = 0; i < 6; i++) h.q.request(0x80000000 + i, i);
    h.runFor(1000);
    expect(h.sent.length).toBe(4);
    h.runFor(BACKGROUND_APPRAISAL_TIMEOUT_MS);
    expect(h.sent.length).toBe(6);
    expect(new Set(h.sent.map((s) => s.guid)).size).toBe(6);
  });

  it('one request per object; a nearer distance moves it up; forget (the player examined it) drops it', () => {
    const h = harness();
    h.q.request(1, 50);
    h.q.request(2, 40);
    h.q.request(1, 10);
    h.q.request(3, 5);
    h.q.forget(3);
    h.runFor(500);
    expect(h.sent.map((s) => s.guid)).toEqual([1, 2]);
  });

  it('an object that no longer resolves is skipped without taking a slot or the gap', () => {
    const h = harness({ resolves: (g) => g !== 7 });
    h.q.request(7, 1);
    h.q.request(8, 2);
    h.runFor(FRAME_MS);
    expect(h.sent.map((s) => s.guid)).toEqual([8]);
    expect(h.q.outstanding).toBe(1);
  });

  it('nothing goes while the outgoing pacer holds sends; it resumes once the pacer is clear', () => {
    let busy = true;
    const h = harness({ busy: () => busy });
    for (let i = 0; i < 3; i++) h.q.request(0x80000000 + i, i);
    h.runFor(2000);
    expect(h.sent.length).toBe(0);
    busy = false;
    h.runFor(500);
    expect(h.sent.length).toBe(3);
  });
});

describe('through the real SendPacer: the player\'s movement is never held behind background looks', () => {
  it('160 nametag assesses while the player sends a movement every frame: the pacer holds nothing', () => {
    let t = 0;
    const pacer = new SendPacer({ now: () => t, setTimer: () => 0, clearTimer: () => undefined, afterSync: () => undefined });
    const wire: string[] = [];
    const q = new BackgroundAppraisalQueue({
      send: (g) => { pacer.submit(() => wire.push(`id:${g}`), 'f7b1:00c8'); return true; },
      outgoingBusy: () => pacer.pending > 0,
    });
    const tags = new NametagAssessQueue();
    const monsters = Array.from({ length: 160 }, (_, i) => ({ guid: 0x80000000 + i, dist: 2 + (i % 33) }));
    let movesSent = 0;
    for (; t < 30_000; t += FRAME_MS) {
      // updateNametags every 250 ms: every monster lacking a level (none ever answered: the worst case).
      if (t % 250 < FRAME_MS) {
        for (const m of monsters) {
          if (!nametagNeedsAssess('Monster', null, false)) continue;
          if (tags.want(m.guid, m.dist, t)) q.request(m.guid, m.dist);
        }
      }
      pacer.submit(() => { movesSent++; wire.push('move'); }, 'f7b1:f61c');
      q.pump(t);
    }
    expect(pacer.deferred).toBe(0);
    expect(movesSent).toBe(Math.ceil(30_000 / FRAME_MS));
    // Unanswered, 4 at a time for 5 s each: about 4 per 5 s over 30 s.
    const ids = wire.filter((w) => w.startsWith('id:')).length;
    expect(ids).toBeGreaterThan(0);
    expect(ids).toBeLessThanOrEqual(4 * Math.ceil(30_000 / BACKGROUND_APPRAISAL_TIMEOUT_MS));
  });
});

describe('the 1999 gate in front of the queue is unchanged', () => {
  const R1999 = eraClientRules(eraProfile('ac1999-retail')).world;
  const EOR = eraClientRules(eraProfile('eor')).world;
  const MONSTER = 0x80001ca1;
  const PACK = 0x80002001;
  const where: TargetLocations = {
    inPack: (g) => g === PACK, worn: () => false, inOpenContainer: () => false, inWorld: (g) => g === MONSTER, forSale: () => false,
  };

  it('AC1999: a world monster never reaches the queue; a carried item does', () => {
    const ctx = { selfGuid: 0x50000001, where, turnsAppraiser: R1999.appraisalTurnsAppraiser, examineOpen: false };
    expect(R1999.appraisalTurnsAppraiser).toBe(true);
    expect(backgroundAppraisalVerdict(MONSTER, ctx)).toBe('turns-player');
    expect(backgroundAppraisalVerdict(PACK, ctx)).toBe('send');
  });

  it('end of retail: the monster is allowed (then paced by the queue), except while the Examine window is open', () => {
    const ctx = { selfGuid: 0x50000001, where, turnsAppraiser: EOR.appraisalTurnsAppraiser, examineOpen: false };
    expect(backgroundAppraisalVerdict(MONSTER, ctx)).toBe('send');
    expect(backgroundAppraisalVerdict(MONSTER, { ...ctx, examineOpen: true })).toBe('examine-open');
  });
});
