/**
 * The page's planned handover on a bridge deploy (packages/renderer/src/session/DrainHandover.ts):
 * it hands the session over only at a safe moment, retries an attempt that left the session in
 * place, never hands over in danger, and reports each move ('handover' preworld outcome) with
 * its time, why ('safe' / 'last_chance' / 'hard_cut' / 'dropped') and how ('adopt' / 'relogin').
 *
 * Also the reporter's side (telemetry/PreworldReporter.ts handover) and that the bridge keeps
 * exactly what the page sends (clientPreworld.ts).
 */
import { describe, expect, it } from 'vitest';
import {
  DrainHandover, handoverBlocker, handoverBlockers, HANDOVER_ANY_MOMENT_MS, HANDOVER_COMBAT_QUIET_MS, HANDOVER_CUT_SLACK_MS, HANDOVER_HEALTHY,
  HANDOVER_LAST_CHANCE_MS, HANDOVER_POLL_MS, HANDOVER_SAFE_HOLD_MS, HANDOVER_SPREAD_MS, HANDOVER_YIELD_MAX_MS, type HandoverSafety,
} from '../packages/renderer/src/session/DrainHandover';
import { PreworldReporter } from '../packages/renderer/src/telemetry/PreworldReporter';
import { HANDOVER_REASONS, sanitizeClientPreworld } from '../services/ws-tcp-bridge/src/clientPreworld';
import { HANDOVER_RETRY_MS } from '../packages/renderer/src/session/RetryPolicy';

const calm = (): HandoverSafety => ({
  inWorld: true, entering: false, combatStance: false, dead: false, portalSpace: false,
  trade: false, vendor: false, dialog: null, lastCombatAt: null, hostilesSeeking: 0, healthFraction: 1,
});

function harness(initial: Partial<HandoverSafety> = {}, random = 0) {
  let t = 1_000_000;
  let safety: HandoverSafety = { ...calm(), ...initial };
  let ticker: (() => void) | null = null;
  const handovers: number[] = [];
  const reports: Array<{ reason: string; path: string; ms: number; token?: string | null; blockers?: string[] }> = [];
  const d = new DrainHandover({
    now: () => t,
    random: () => random,
    safety: () => safety,
    handover: () => { handovers.push(t); },
    report: (r) => reports.push(r),
    setInterval: (fn) => { ticker = fn; return 1; },
    clearInterval: () => { ticker = null; },
  });
  /** Let `ms` pass, the page looking every HANDOVER_POLL_MS. */
  const run = (ms: number, poll = HANDOVER_POLL_MS) => { for (let left = ms; left > 0; left -= poll) { t += poll; ticker?.(); } };
  return {
    d, handovers, reports, run,
    /** Time passes with no look (a computer asleep). */
    sleep: (ms: number) => { t += ms; },
    set: (p: Partial<HandoverSafety>) => { safety = { ...safety, ...p }; },
    get now() { return t; },
    get polling() { return ticker !== null; },
  };
}

describe('when is it safe to hand a session over', () => {
  const now = 10_000_000;
  it('calm in the world, or at character select: safe', () => {
    expect(handoverBlocker(calm(), now)).toBeNull();
    expect(handoverBlocker({ ...calm(), inWorld: false, combatStance: true }, now)).toBeNull();
    // A login's portal tunnel is not character select.
    expect(handoverBlocker({ ...calm(), inWorld: false, portalSpace: true }, now)).toBe('portal_space');
  });
  it('anything that could turn a stall into a death, or an exchange the handover could interrupt: not safe', () => {
    expect(handoverBlocker({ ...calm(), entering: true }, now)).toBe('entering');
    expect(handoverBlocker({ ...calm(), dead: true }, now)).toBe('dead');
    expect(handoverBlocker({ ...calm(), portalSpace: true }, now)).toBe('portal_space');
    expect(handoverBlocker({ ...calm(), combatStance: true }, now)).toBe('combat_stance');
    expect(handoverBlocker({ ...calm(), lastCombatAt: now - HANDOVER_COMBAT_QUIET_MS + 1 }, now)).toBe('recent_combat');
    expect(handoverBlocker({ ...calm(), lastCombatAt: now - HANDOVER_COMBAT_QUIET_MS }, now)).toBeNull();
    expect(handoverBlocker({ ...calm(), hostilesSeeking: 1 }, now)).toBe('hostile');
    expect(handoverBlocker({ ...calm(), trade: true }, now)).toBe('trade');
    expect(handoverBlocker({ ...calm(), vendor: true }, now)).toBe('vendor');
    expect(handoverBlocker({ ...calm(), dialog: 'confirm' }, now)).toBe('dialog');
  });
});

describe('DrainHandover', () => {
  it('hands over once it has been safe for the hold time, and reports the move', () => {
    const h = harness();
    h.d.onDraining(true);
    expect(h.polling).toBe(true);
    h.run(HANDOVER_SAFE_HOLD_MS);
    expect(h.handovers).toHaveLength(0);
    h.run(HANDOVER_POLL_MS * 2);
    expect(h.handovers).toHaveLength(1);
    h.run(10_000);
    expect(h.handovers).toHaveLength(1); // one at a time
    h.d.onResult({ ok: true, ms: 240 });
    expect(h.reports).toEqual([{ reason: 'safe', path: 'adopt', ms: 240 }]);
    expect(h.polling).toBe(false);
  });

  it('waits out a fight: a lull shorter than the hold time does not count', () => {
    const h = harness({ combatStance: true });
    h.d.onDraining(true);
    h.run(60_000);
    expect(h.handovers).toHaveLength(0);
    // Out of combat stance, but a hit lands a second later: the quiet period starts over.
    h.set({ combatStance: false, lastCombatAt: h.now });
    h.run(HANDOVER_COMBAT_QUIET_MS - 1000);
    expect(h.handovers).toHaveLength(0);
    h.set({ lastCombatAt: h.now });
    h.run(HANDOVER_COMBAT_QUIET_MS);
    expect(h.handovers).toHaveLength(0);
    h.run(HANDOVER_SAFE_HOLD_MS + HANDOVER_POLL_MS * 2);
    expect(h.handovers).toHaveLength(1);
  });

  it('a monster chasing the character holds the handover until it stops', () => {
    const h = harness({ hostilesSeeking: 2 });
    h.d.onDraining(true);
    h.run(30_000);
    expect(h.handovers).toHaveLength(0);
    h.set({ hostilesSeeking: 0 });
    h.run(HANDOVER_SAFE_HOLD_MS + HANDOVER_POLL_MS * 2);
    expect(h.handovers).toHaveLength(1);
  });

  it('a bridge that cannot hand over: never tries, and the drain\'s hard cut is reported once the resume is back', () => {
    const h = harness();
    h.d.onDraining(false);
    expect(h.polling).toBe(false);
    h.run(10_000);
    expect(h.handovers).toHaveLength(0);
    h.d.onSessionDropped();
    h.run(9_000);
    h.d.onEnteredWorld();
    expect(h.reports).toEqual([{ reason: 'hard_cut', path: 'relogin', ms: 9_000 }]);
    // Only once.
    h.d.onEnteredWorld();
    expect(h.reports).toHaveLength(1);
  });

  it('an attempt that left the session in place is retried later; after the last retry it stays put', () => {
    const h = harness();
    h.d.onDraining(true);
    for (let i = 0; i <= HANDOVER_RETRY_MS.length; i++) {
      h.run(HANDOVER_RETRY_MS[Math.max(0, i - 1)] ?? 0);
      h.run(HANDOVER_SAFE_HOLD_MS + HANDOVER_POLL_MS * 2);
      expect(h.handovers).toHaveLength(i + 1);
      h.d.onResult({ ok: false, stage: 'adopt', reason: 'bad ticket', released: false, ms: 30 });
    }
    expect(h.reports.at(-1)).toMatchObject({ reason: 'safe', path: 'adopt', token: 'adopt_bad_ticket' });
    expect(h.polling).toBe(false);
    h.run(600_000);
    expect(h.handovers).toHaveLength(HANDOVER_RETRY_MS.length + 1);
  });

  it('an attempt that lost the session: the resume brings it back, reported from the handover\'s start', () => {
    const h = harness();
    h.d.onDraining(true);
    h.run(HANDOVER_SAFE_HOLD_MS + HANDOVER_POLL_MS * 2);
    const started = h.handovers[0];
    h.run(1000);
    h.d.onResult({ ok: false, stage: 'bind', reason: 'port_busy', released: true, ms: 1000 });
    h.d.onSessionDropped(); // the connection's 'disconnected' follows
    h.run(8_000);
    h.d.onEnteredWorld();
    expect(h.reports.at(-1)).toEqual({ reason: 'safe', path: 'relogin', ms: h.now - started });
  });

  it('a drop with no deploy under way reports nothing; a logout or the launcher forgets a pending report', () => {
    const h = harness();
    h.d.onSessionDropped();
    h.d.onEnteredWorld();
    expect(h.reports).toEqual([]);
    h.d.onDraining(false);
    h.d.onSessionDropped();
    h.d.reset();
    h.d.onEnteredWorld();
    expect(h.reports).toEqual([]);
  });
});

/** A drain as production runs it: 15 minutes, and the bridge says so. */
const DRAIN_MS = 900_000;
const fighting = { combatStance: true, hostilesSeeking: 1 };

describe('the last chance before the drain\'s hard cut (BUG.handover-hard-cut-in-combat)', () => {
  it('a character that never stops fighting is moved before the cut, at once, saying what was in the way', () => {
    const h = harness(fighting);
    const cut = h.now + DRAIN_MS;
    h.d.onDraining(true, DRAIN_MS);
    h.run(DRAIN_MS - HANDOVER_LAST_CHANCE_MS - HANDOVER_POLL_MS);
    expect(h.handovers).toEqual([]);
    h.run(HANDOVER_POLL_MS);
    expect(h.handovers).toEqual([cut - HANDOVER_LAST_CHANCE_MS]);
    // The macro is not asked to stop for it.
    expect(h.d.busy).toBe(true);
    expect(h.d.yieldWanted()).toBe(false);
    h.d.onResult({ ok: true, ms: 400 });
    expect(h.reports).toEqual([{ reason: 'last_chance', path: 'adopt', ms: 400, blockers: ['combat_stance', 'hostile'] }]);
    expect(h.polling).toBe(false);
  });

  it('low or unknown health waits for the second threshold, and goes sooner if it recovers', () => {
    for (const healthFraction of [HANDOVER_HEALTHY - 0.01, null]) {
      const h = harness({ ...fighting, healthFraction });
      const cut = h.now + DRAIN_MS;
      h.d.onDraining(true, DRAIN_MS);
      h.run(DRAIN_MS);
      expect(h.handovers).toEqual([cut - HANDOVER_ANY_MOMENT_MS]);
    }
    const h = harness({ ...fighting, healthFraction: 0.2 });
    h.d.onDraining(true, DRAIN_MS);
    h.run(DRAIN_MS - HANDOVER_LAST_CHANCE_MS + 10_000);
    expect(h.handovers).toHaveLength(0);
    h.set({ healthFraction: HANDOVER_HEALTHY });
    h.run(HANDOVER_POLL_MS);
    expect(h.handovers).toHaveLength(1);
  });

  it('a trade, a shop or a dialog left open does not keep the session either', () => {
    for (const p of [{ trade: true }, { vendor: true }, { dialog: 'message' }, { lastCombatAt: 1_000_000 + DRAIN_MS }]) {
      const h = harness(p);
      h.d.onDraining(true, DRAIN_MS);
      h.run(DRAIN_MS);
      expect(h.handovers).toHaveLength(1);
    }
  });

  it('entering, portal space and death still wait, then it goes at once', () => {
    for (const p of [{ entering: true }, { portalSpace: true }, { dead: true }]) {
      const h = harness({ ...fighting, ...p });
      const cut = h.now + DRAIN_MS;
      h.d.onDraining(true, DRAIN_MS);
      h.run(DRAIN_MS - 5_000);
      expect(h.handovers).toHaveLength(0);
      h.set({ entering: false, portalSpace: false, dead: false });
      h.run(HANDOVER_POLL_MS);
      expect(h.handovers).toEqual([cut - 5_000 + HANDOVER_POLL_MS]);
    }
  });

  it('a safe moment is still taken as before, long before the cut, and is still called safe', () => {
    const h = harness();
    h.d.onDraining(true, DRAIN_MS);
    h.run(HANDOVER_SAFE_HOLD_MS);
    expect(h.handovers).toHaveLength(0);
    h.run(HANDOVER_POLL_MS * 2);
    expect(h.handovers).toHaveLength(1);
    expect(h.d.yieldWanted()).toBe(true);
    h.d.onResult({ ok: true, ms: 200 });
    expect(h.reports).toEqual([{ reason: 'safe', path: 'adopt', ms: 200 }]);
  });

  it('a bridge that does not say how long is left: exactly as before, never in a fight', () => {
    const h = harness(fighting);
    h.d.onDraining(true);
    h.run(DRAIN_MS);
    expect(h.handovers).toHaveLength(0);
    h.d.onSessionDropped();
    h.run(9_000);
    h.d.onEnteredWorld();
    // Only new: the report says what kept it.
    expect(h.reports).toEqual([{ reason: 'hard_cut', path: 'relogin', ms: 9_000, blockers: ['combat_stance', 'hostile'] }]);
  });

  it('a connection lost well before the cut the bridge named is a drop of its own; at the cut, and after it, the hard cut', () => {
    const at = (beforeCut: number) => {
      const h = harness({ ...fighting, hostilesSeeking: 1 });
      const cut = h.now + DRAIN_MS;
      h.d.onDraining(false, DRAIN_MS);
      h.run(cut - beforeCut - h.now);
      h.d.onSessionDropped();
      h.run(5_000);
      h.d.onEnteredWorld();
      return h.reports.map((r) => [r.reason, r.path]);
    };
    expect(at(DRAIN_MS - 1_000)).toEqual([['dropped', 'relogin']]);
    expect(at(HANDOVER_CUT_SLACK_MS + 1_000)).toEqual([['dropped', 'relogin']]);
    expect(at(HANDOVER_CUT_SLACK_MS)).toEqual([['hard_cut', 'relogin']]);
    expect(at(0)).toEqual([['hard_cut', 'relogin']]);
    // A tab frozen through the cut finds out late.
    expect(at(-20 * 60_000)).toEqual([['hard_cut', 'relogin']]);
    expect(HANDOVER_REASONS).toContain('dropped');
  });

  it('earlier failures, or having given up on them, do not keep the last chance from being tried', () => {
    const h = harness();
    const cut = h.now + DRAIN_MS;
    h.d.onDraining(true, DRAIN_MS);
    const fail = () => h.d.onResult({ ok: false, stage: 'connect', reason: 'closed', released: false, ms: 30 });
    for (let i = 0; i <= HANDOVER_RETRY_MS.length; i++) {
      h.run((HANDOVER_RETRY_MS[i - 1] ?? 0) + HANDOVER_SAFE_HOLD_MS + HANDOVER_POLL_MS * 2);
      expect(h.handovers).toHaveLength(i + 1);
      fail();
    }
    h.set(fighting);
    h.run(cut - HANDOVER_LAST_CHANCE_MS - h.now - HANDOVER_POLL_MS);
    const before = h.handovers.length;
    expect(before).toBe(HANDOVER_RETRY_MS.length + 1);
    h.run(HANDOVER_POLL_MS);
    expect(h.handovers).toHaveLength(before + 1);
    // It fails too: the same schedule again, while there is time.
    fail();
    h.run(HANDOVER_RETRY_MS[0]);
    expect(h.handovers).toHaveLength(before + 2);
    h.d.onResult({ ok: true, ms: 300 });
    expect(h.reports.at(-1)).toMatchObject({ reason: 'last_chance', path: 'adopt', ms: 300 });
  });

  it('the latest-starting page still has room for four retries of a refused move', () => {
    const h = harness(fighting, 1);
    h.d.onDraining(true, DRAIN_MS);
    for (let left = DRAIN_MS; left > 0; left -= HANDOVER_POLL_MS) {
      h.run(HANDOVER_POLL_MS);
      if (h.d.busy) h.d.onResult({ ok: false, stage: 'connect', reason: 'closed', released: false, ms: 0 });
    }
    expect(h.handovers).toHaveLength(5);
  });

  it('pages do not all start in the same second', () => {
    const starts = [0, 0.25, 0.5, 1].map((r) => {
      const h = harness(fighting, r);
      const cut = h.now + DRAIN_MS;
      h.d.onDraining(true, DRAIN_MS);
      h.run(DRAIN_MS);
      return cut - h.handovers[0];
    });
    expect(starts).toEqual([0, 0.25, 0.5, 1].map((r) => HANDOVER_LAST_CHANCE_MS - r * HANDOVER_SPREAD_MS));
  });

  it('a hidden tab that looks once a minute gets its look, at any health', () => {
    for (let phase = 0; phase < 60_000; phase += 5_000) {
      const h = harness({ ...fighting, healthFraction: 0.1 }, 1);
      h.d.onDraining(true, DRAIN_MS);
      h.sleep(phase);
      h.run(DRAIN_MS - phase - 1, 60_000);
      expect(h.handovers.length, `phase ${phase}`).toBeGreaterThan(0);
    }
  });

  it('a computer that slept through the cut wakes with the ordinary rules: nothing in a fight', () => {
    const h = harness(fighting);
    h.d.onDraining(true, DRAIN_MS);
    h.run(60_000);
    h.sleep(3 * 3600_000);
    h.run(60_000);
    expect(h.handovers).toHaveLength(0);
  });

  it('a second notice moves the deadline to what the bridge says now', () => {
    const h = harness(fighting);
    h.d.onDraining(true, DRAIN_MS);
    h.run(10_000);
    const cut = h.now + 400_000;
    h.d.onDraining(true, 400_000);
    h.run(400_000);
    expect(h.handovers).toEqual([cut - HANDOVER_LAST_CHANCE_MS]);
  });

  it('a new drain after a move starts afresh, with no deadline left from the last one', () => {
    const h = harness(fighting);
    h.d.onDraining(true, DRAIN_MS);
    h.run(DRAIN_MS - HANDOVER_LAST_CHANCE_MS);
    h.d.onResult({ ok: true, ms: 300 });
    h.d.onDraining(true);
    h.run(DRAIN_MS);
    expect(h.handovers).toHaveLength(1);
    expect(h.d.yieldWanted()).toBe(false);
    expect(HANDOVER_YIELD_MAX_MS).toBeLessThan(DRAIN_MS - HANDOVER_LAST_CHANCE_MS); // a macro's own yield is long over
  });

  it('a last chance that lost the session after the release is reported as one when the resume is back', () => {
    const h = harness(fighting);
    h.d.onDraining(true, DRAIN_MS);
    h.run(DRAIN_MS - HANDOVER_LAST_CHANCE_MS);
    h.d.onResult({ ok: false, stage: 'bind', reason: 'port_busy', released: true, ms: 1000 });
    h.d.onSessionDropped();
    h.run(8_000);
    h.d.onEnteredWorld();
    expect(h.reports.at(-1)).toMatchObject({ reason: 'last_chance', path: 'relogin', blockers: ['combat_stance', 'hostile'] });
  });

  it('every blocker is listed, the first being the one the ordinary rules name', () => {
    const s = { ...calm(), ...fighting, trade: true };
    expect(handoverBlockers(s, 0)).toEqual(['combat_stance', 'hostile', 'trade']);
    expect(handoverBlocker(s, 0)).toBe('combat_stance');
    expect(handoverBlockers(calm(), 0)).toEqual([]);
  });
});

describe('the handover outcome on the wire', () => {
  it('the reporter sends exactly what the bridge keeps', () => {
    const posted: string[] = [];
    const r = new PreworldReporter({
      endpoint: 'https://bridge.test/client-preworld', build: 'b1', era: () => 'eor', server: () => 'coldeve',
      screen: () => 'world', send: (_url, body) => { posted.push(body); return Promise.resolve(); }, trace: 'abcdefgh12',
    });
    r.handover({ reason: 'safe', path: 'adopt', ms: 312.4 });
    r.handover({ reason: 'safe', path: 'adopt', ms: 40, token: 'adopt_other_host' });
    r.handover({ reason: 'hard_cut', path: 'relogin', ms: 9100 });
    r.handover({ reason: 'last_chance', path: 'adopt', ms: 510, blockers: ['combat_stance', 'recent_combat'] });
    const bodies = posted.map((p) => JSON.parse(p));
    expect(bodies.map((b) => sanitizeClientPreworld(b))).toEqual([
      expect.objectContaining({ outcome: 'handover', era: 'eor', server: 'coldeve', handoverMs: 312, reason: 'safe', path: 'adopt', token: null }),
      expect.objectContaining({ outcome: 'handover', handoverMs: 40, token: 'adopt_other_host' }),
      expect.objectContaining({ outcome: 'handover', handoverMs: 9100, reason: 'hard_cut', path: 'relogin' }),
      expect.objectContaining({ outcome: 'handover', handoverMs: 510, reason: 'last_chance', path: 'adopt', blockers: 'combat_stance,recent_combat' }),
    ]);
  });
});
