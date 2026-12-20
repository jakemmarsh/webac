/**
 * TELEM.attack-repeat-stuck-trail (2026-12-19) — prod, end of retail on an ACE world, the first new-build
 * `attack_repeat_stuck`: a bow repeat ended on AttackDone 0x36, and 1.9 s later an attack press found the body in the
 * server's Reload. The event read the body at those two moments only, and the server had sent four motions between
 * them, the last a Reload 12 ms before the press, with no attack request sent: "held" was never one hold. ACE sends
 * that after an AttackDone 0x36 from several paths (a potion's stance motions with the player busy, a chain a
 * CancelAttack did not stop, a return to missile mode), and one line could not tell them apart. Telemetry only: the
 * stuck events now say how long the body has been held without a break (`heldMs`), how often it left the pose since
 * the end (`releases`), and what the server and this client did around the end (`trail`).
 *
 * The real AttackRepeatReporter → the bridge's sanitizer.
 */
import { describe, expect, it } from 'vitest';
import type { RepeatEndInfo } from '../packages/renderer/src/controllers/AttackRequest.js';
import {
  AttackRepeatReporter, STUCK_CHECK_MS, STUCK_END_WATCH_MS, STUCK_RELEASE_MIN_MS, TRAIL_BEFORE_MS, TRAIL_MAX, type AttackBodyState, type AttackRepeatEvent,
} from '../packages/renderer/src/telemetry/AttackRepeatReporter.js';
import { sanitizeClientAttackRepeat } from '../services/ws-tcp-bridge/src/clientWorld.js';

const RELOAD = 0x40000016;
const READY = 0x41000003;
const END: RepeatEndInfo = {
  reason: 'attack_done_error', error: 0x36, mode: 'missile', target: 0x80001234, shots: 3, recommences: 0,
  sinceDoneMs: 0, sinceCommenceMs: 1176, sinceSentMs: 7714,
};

function rig(era = 'eor') {
  let ms = 900_000;
  let held = false;
  const posted: AttackRepeatEvent[] = [];
  const reporter = new AttackRepeatReporter({
    endpoint: 'https://bridge.example/client-preworld', build: 'test', trace: 'abcdef0123456789', era: () => era, server: () => null,
    body: (): AttackBodyState => ({ forward: held ? RELOAD : READY, heldByServer: held, motionsPending: held, controlledByServer: true, moveToActive: false }),
    targetAlive: () => true,
    selectionKind: () => 'creature',
    combatStyle: () => 0x8000003f,
    now: () => ms,
    send: (_url, body) => { posted.push(JSON.parse(body) as AttackRepeatEvent); },
  });
  // 20 ms frames; a total that is not a multiple of 20 ends on a shorter frame, so a step can land on an exact ms.
  const run = (totalMs: number) => { for (let left = totalMs; left > 0; left -= 20) { ms += Math.min(20, left); reporter.tick(); } };
  return { reporter, posted, run, setHeld: (v: boolean) => { held = v; }, of: (o: AttackRepeatEvent['outcome']) => posted.filter(e => e.outcome === o) };
}

describe('a stuck event says whether the hold was one hold', () => {
  // TELEM.attack-repeat-stuck-unbroken-hold (2026-12-20): this shape used to post (`stuckMs` 1900, `heldMs` 0). A Reload
  // 20 ms old is no stall; the same Reload left standing for over a second is, and its event carries the whole trail.
  const potionShape = (pressAfterReloadMs: number) => {
    const r = rig();
    r.reporter.attackEvent('commence');
    r.run(200);
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x1e, style: 0x3f });
    r.run(40);
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x16, style: 0x3f });
    r.setHeld(true);
    r.run(320);
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x03, style: 0x3f });
    r.setHeld(false);
    r.run(740);
    r.reporter.attackEvent('done', 0x36);
    r.reporter.cancelSent(); // AbortAutomaticAttack, before the repeat's end is reported
    r.reporter.ended(END);
    r.run(600);
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x03, style: 0x3d }); // a potion: peace, drink, peace, bow
    r.run(400);
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x50, style: 0x3d });
    r.run(400);
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x1e, style: 0x3f });
    r.run(480);
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x16, style: 0x3f });
    r.setHeld(true);
    r.run(pressAfterReloadMs);
    r.reporter.releasing('attack_press');
    return r;
  };

  it('the 12-19 prod shape: the server went on sending after the end and a fresh Reload met the attack press 20 ms later: one short hold, nothing posted', () => {
    const r = potionShape(20);
    r.run(STUCK_CHECK_MS + STUCK_END_WATCH_MS);
    expect(r.of('attack_repeat_stuck')).toEqual([]);
    expect(r.of('attack_repeat_stuck_end')).toEqual([]);
    expect(r.of('attack_repeat_ended')).toHaveLength(1);
  });

  it('that Reload never followed by a Ready, the press over a second later: posted (as none_yet, the frame the hold turned a second old), heldMs is that Reload\'s, stuckMs the time since the end, the trail whole', () => {
    const r = potionShape(STUCK_RELEASE_MIN_MS + 20);
    const stuck = r.of('attack_repeat_stuck');
    expect(stuck).toHaveLength(1);
    // The body was first read held one frame (20 ms) after the Reload was noted.
    expect(stuck[0]).toMatchObject({ endedBy: 'none_yet', stuckMs: 2900, serverMotionsSinceEnd: 4, lastServerForward: '16', attacksSentSinceEnd: 0, heldMs: STUCK_RELEASE_MIN_MS, releases: 0 });
    expect(stuck[0].trail).toBe('-1300:c,-1100:m3f.1e.0,-1060:m3f.16.0,-740:m3f.3.0,0:d36,0:x,600:m3d.3.0,1000:m3d.50.0,1400:m3f.1e.0,1880:m3f.16.0');
    expect(sanitizeClientAttackRepeat(stuck[0])).toMatchObject({ heldMs: STUCK_RELEASE_MIN_MS, releases: 0, trail: stuck[0].trail });
  });

  it('one Reload never followed by a Ready: heldMs is the whole time since the end, no release, nothing after the end in the trail', () => {
    const r = rig();
    r.reporter.attackSent();
    r.run(300);
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x16, style: 0x3f });
    r.setHeld(true);
    r.run(340);
    r.reporter.ended({ ...END, reason: 'selection', error: null, shots: 0 });
    r.run(STUCK_CHECK_MS + 20);
    const stuck = r.of('attack_repeat_stuck');
    expect(stuck).toMatchObject([{ endedBy: 'none_yet', releases: 0, trail: '-640:a,-340:m3f.16.0' }]);
    expect(stuck[0].heldMs).toBeGreaterThanOrEqual(STUCK_CHECK_MS);
    expect(stuck[0].heldMs).toBeLessThanOrEqual(STUCK_CHECK_MS + 40);
  });

  it('a body that left the pose and came back between the two reads: releases 1, heldMs from the second hold; the stuck_end carries them too', () => {
    const r = rig();
    r.setHeld(true);
    r.reporter.ended(END);
    r.run(500);
    r.setHeld(false);
    r.run(900);
    r.setHeld(true);
    r.run(STUCK_CHECK_MS - 1400 + 20);
    expect(r.of('attack_repeat_stuck')).toEqual([]); // 2 s after the end the second hold is 0.6 s old: not yet a stall
    r.run(400);
    const stuck = r.of('attack_repeat_stuck')[0];
    expect(stuck).toMatchObject({ endedBy: 'none_yet', releases: 1 });
    expect(stuck.heldMs).toBeGreaterThanOrEqual(STUCK_RELEASE_MIN_MS);
    expect(stuck.heldMs).toBeLessThanOrEqual(STUCK_RELEASE_MIN_MS + 40);
    expect(stuck.stuckMs).toBeGreaterThanOrEqual(1400 + STUCK_RELEASE_MIN_MS);
    expect(stuck.stuckMs).toBeLessThanOrEqual(1400 + STUCK_RELEASE_MIN_MS + 40);
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x03, style: 0x3f });
    r.setHeld(false);
    r.run(40);
    expect(r.of('attack_repeat_stuck_end')).toMatchObject([{ endedBy: 'server_ready', heldMs: 0, releases: 2 }]);
    expect(r.of('attack_repeat_stuck_end')[0].trail).toBe('2420:m3f.3.0');
  });

  it('the trail is bounded: nothing older than TRAIL_BEFORE_MS before the end, at most TRAIL_MAX entries (the newest), and a new session starts it empty', () => {
    const r = rig();
    r.reporter.attackSent(); // too old
    r.run(TRAIL_BEFORE_MS + 1000);
    for (let i = 0; i < TRAIL_MAX + 10; i++) { r.reporter.serverMotion({ movementType: 8, forwardCommand: 0, style: 0 }); r.run(20); }
    r.setHeld(true);
    r.reporter.ended(END);
    r.run(STUCK_CHECK_MS + 20);
    const trail = r.of('attack_repeat_stuck')[0].trail!.split(',');
    expect(trail).toHaveLength(TRAIL_MAX);
    expect(trail.every(t => /^-\d+:m0\.0\.8$/.test(t))).toBe(true);
    expect(trail[trail.length - 1]).toBe('-20:m0.0.8');

    const s = rig();
    s.reporter.serverMotion({ movementType: 0, forwardCommand: 0x16, style: 0x3f });
    s.reporter.sessionStarted();
    s.setHeld(true);
    s.reporter.ended(END);
    s.run(STUCK_CHECK_MS + 20);
    expect(s.of('attack_repeat_stuck')[0].trail).toBe('');
  });

  it('every era posts the same fields: the reporter is shared', () => {
    const post = (era: string) => {
      const r = rig(era);
      r.reporter.attackEvent('commence');
      r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x16 }); // a caller without the style (0)
      r.setHeld(true);
      r.reporter.ended(END);
      r.run(STUCK_CHECK_MS + 20);
      const { era: _era, ...rest } = r.of('attack_repeat_stuck')[0] as AttackRepeatEvent & { eid?: string };
      delete (rest as { eid?: string }).eid;
      return rest;
    };
    const eor = post('eor');
    expect(eor.trail).toBe('0:c,0:m0.16.0');
    expect(post('classic')).toEqual(eor);
    expect(post('ac1999')).toEqual(eor);
  });
});

/**
 * TELEM.attack-repeat-stuck-unbroken-hold (2026-12-20) — prod 14:01Z, end of retail, a bow, the link healthy: the repeat
 * ended with the body Ready, the player went to peace and back to the bow, the server's fresh Reload arrived 1736 ms
 * after the end and an attack press 18 ms later posted `attack_repeat_stuck endedBy=attack_press stuckMs=1754 heldMs=0`.
 * The rule measured the time since the repeat ended, not the hold. A stuck event now needs one unbroken hold of
 * STUCK_RELEASE_MIN_MS.
 */
describe('a stuck event needs one unbroken hold of STUCK_RELEASE_MIN_MS', () => {
  const NOT_HELD_END: RepeatEndInfo = { ...END, sinceCommenceMs: 1081 };
  /** The prod trail up to the fresh Reload at +1736 (the body held from there). */
  const prod = () => {
    const r = rig();
    r.reporter.attackEvent('commence'); // -1081
    r.run(36);
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x25, style: 0x3f }); // -1045, an Aim
    r.setHeld(true);
    r.run(111);
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x16, style: 0x3f }); // -934
    r.run(151);
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x03, style: 0x3f }); // -783, the Ready
    r.setHeld(false);
    r.run(783);
    r.reporter.attackEvent('done', 0x36);
    r.reporter.cancelSent();
    r.reporter.ended(NOT_HELD_END);
    r.run(70);
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x03, style: 0x3d }); // peace
    r.run(1168);
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x03, style: 0x3f }); // 1238, the bow again
    r.run(498);
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x16, style: 0x3f }); // 1736, its Reload
    r.setHeld(true);
    return r;
  };

  it('the 12-20 prod sequence posts no stuck event: the press met a Reload 18 ms old', () => {
    const r = prod();
    r.run(18);
    r.reporter.releasing('attack_press');
    r.run(400);
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x03, style: 0x3f });
    r.setHeld(false);
    r.run(STUCK_CHECK_MS + STUCK_END_WATCH_MS);
    expect(r.posted.map(e => e.outcome)).toEqual(['attack_repeat_ended']);
  });

  it('the same sequence with no press: the Reload\'s Ready 0.5 s later ends the watch with nothing posted, even though the body was held at the 2 s read', () => {
    const r = prod();
    r.run(STUCK_CHECK_MS - 1736 + 20); // the 2 s read finds the body held, for 284 ms
    expect(r.of('attack_repeat_stuck')).toEqual([]);
    r.run(220);
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x03, style: 0x3f });
    r.setHeld(false);
    r.run(200);
    r.setHeld(true); // a later shot's hold is not this repeat's: the watch is over
    r.run(STUCK_CHECK_MS + STUCK_END_WATCH_MS);
    expect(r.posted.map(e => e.outcome)).toEqual(['attack_repeat_ended']);
  });

  it('the same sequence with no press and no Ready: none_yet once that Reload has itself been held STUCK_RELEASE_MIN_MS, then its stuck_end', () => {
    const r = prod();
    r.run(STUCK_RELEASE_MIN_MS - 20);
    expect(r.of('attack_repeat_stuck')).toEqual([]);
    r.run(60);
    const stuck = r.of('attack_repeat_stuck');
    expect(stuck).toMatchObject([{ endedBy: 'none_yet', releases: 0, serverMotionsSinceEnd: 3, lastServerForward: '16' }]);
    expect(stuck[0].heldMs).toBeGreaterThanOrEqual(STUCK_RELEASE_MIN_MS);
    expect(stuck[0].heldMs).toBeLessThanOrEqual(STUCK_RELEASE_MIN_MS + 40);
    expect(stuck[0].stuckMs).toBeGreaterThanOrEqual(1736 + STUCK_RELEASE_MIN_MS);
    expect(stuck[0].stuckMs).toBeLessThanOrEqual(1736 + STUCK_RELEASE_MIN_MS + 60);
    expect(stuck[0].trail).toBe('-1081:c,-1045:m3f.25.0,-934:m3f.16.0,-783:m3f.3.0,0:d36,0:x,70:m3d.3.0,1238:m3f.3.0,1736:m3f.16.0');
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x03, style: 0x3f });
    r.setHeld(false);
    r.run(40);
    expect(r.of('attack_repeat_stuck_end')).toMatchObject([{ endedBy: 'server_ready', releases: 1 }]);
  });

  it('a hold from the repeat\'s end still posts when it did: a press or key at 1 s or later, none_yet at the 2 s read', () => {
    for (const by of ['attack_press', 'move_key'] as const) {
      const r = rig();
      r.setHeld(true);
      r.reporter.ended(END);
      r.run(STUCK_RELEASE_MIN_MS);
      r.reporter.releasing(by);
      expect(r.of('attack_repeat_stuck'), by).toMatchObject([{ endedBy: by, stuckMs: STUCK_RELEASE_MIN_MS, heldMs: STUCK_RELEASE_MIN_MS, releases: 0 }]);
    }
    const early = rig();
    early.setHeld(true);
    early.reporter.ended(END);
    early.run(STUCK_RELEASE_MIN_MS - 20);
    early.reporter.releasing('move_key');
    early.run(STUCK_CHECK_MS);
    expect(early.of('attack_repeat_stuck')).toEqual([]);

    const none = rig();
    none.setHeld(true);
    none.reporter.ended(END);
    none.run(STUCK_CHECK_MS - 20);
    expect(none.of('attack_repeat_stuck')).toEqual([]);
    none.run(20);
    expect(none.of('attack_repeat_stuck')).toMatchObject([{ endedBy: 'none_yet', stuckMs: STUCK_CHECK_MS, heldMs: STUCK_CHECK_MS, releases: 0 }]);
  });

  it('a hold that starts shortly after the end and never ends posts none_yet at the same 2 s read', () => {
    for (const startMs of [200, STUCK_CHECK_MS - STUCK_RELEASE_MIN_MS - 20]) {
      const r = rig();
      r.reporter.ended(END);
      r.run(startMs);
      r.setHeld(true);
      r.run(STUCK_CHECK_MS - startMs - 20);
      expect(r.of('attack_repeat_stuck'), String(startMs)).toEqual([]);
      r.run(20);
      const stuck = r.of('attack_repeat_stuck');
      expect(stuck, String(startMs)).toMatchObject([{ endedBy: 'none_yet', stuckMs: STUCK_CHECK_MS, releases: 0 }]);
      // The hold is first read one frame after it began.
      expect(stuck[0].heldMs).toBe(STUCK_CHECK_MS - startMs - 20);
    }
  });

  it('a hold that starts late posts once it has itself lasted the threshold: as none_yet with no input, on a press or key that comes after it', () => {
    const none = rig();
    none.reporter.ended(END);
    none.run(1500);
    none.setHeld(true);
    none.run(STUCK_RELEASE_MIN_MS);
    expect(none.of('attack_repeat_stuck')).toEqual([]); // first read held at 1520: 980 ms
    none.run(20);
    expect(none.of('attack_repeat_stuck')).toMatchObject([{ endedBy: 'none_yet', stuckMs: 1520 + STUCK_RELEASE_MIN_MS, heldMs: STUCK_RELEASE_MIN_MS, releases: 0 }]);

    const young = rig();
    young.reporter.ended(END);
    young.run(1500);
    young.setHeld(true);
    young.run(900); // past the 2 s read, the hold 880 ms old
    young.reporter.releasing('move_key');
    young.setHeld(false);
    young.run(STUCK_CHECK_MS + STUCK_END_WATCH_MS);
    expect(young.of('attack_repeat_stuck')).toEqual([]);
    expect(young.of('attack_repeat_stuck_end')).toEqual([]);

    const old = rig();
    old.reporter.ended(END);
    old.run(300);
    old.setHeld(true);
    old.run(STUCK_RELEASE_MIN_MS + 20);
    old.reporter.releasing('move_key');
    expect(old.of('attack_repeat_stuck')).toMatchObject([{ endedBy: 'move_key', stuckMs: 1320, heldMs: STUCK_RELEASE_MIN_MS, releases: 0 }]);
  });

  it('a real stall is not hidden by a one-frame break: the resumed hold posts none_yet when it is itself STUCK_RELEASE_MIN_MS old, releases says it broke', () => {
    const r = rig();
    r.setHeld(true);
    r.reporter.ended(END);
    r.run(1500);
    r.setHeld(false);
    r.run(20); // one frame out of the pose
    r.setHeld(true);
    r.run(STUCK_CHECK_MS - 1520 + 20);
    expect(r.of('attack_repeat_stuck')).toEqual([]);
    r.run(STUCK_RELEASE_MIN_MS);
    const stuck = r.of('attack_repeat_stuck');
    expect(stuck).toMatchObject([{ endedBy: 'none_yet', releases: 1, heldMs: STUCK_RELEASE_MIN_MS, stuckMs: 1540 + STUCK_RELEASE_MIN_MS }]);
    // The hold is then watched to its end like any none_yet.
    r.run(STUCK_END_WATCH_MS);
    expect(r.of('attack_repeat_stuck_end')).toMatchObject([{ endedBy: 'still_held' }]);
  });

  it('a body out of the pose at the 2 s read ends the watch as before, whatever it was held for earlier', () => {
    const r = rig();
    r.setHeld(true);
    r.reporter.ended(END);
    r.run(1900);
    r.setHeld(false);
    r.run(200);
    r.setHeld(true);
    r.run(STUCK_CHECK_MS + STUCK_END_WATCH_MS);
    expect(r.posted.map(e => e.outcome)).toEqual(['attack_repeat_ended']);
  });

  it('every era: the rule is the shared reporter\'s', () => {
    for (const era of ['eor', 'classic', 'ac1999']) {
      const fresh = rig(era);
      fresh.reporter.ended(END);
      fresh.run(1740);
      fresh.setHeld(true);
      fresh.run(20);
      fresh.reporter.releasing('attack_press');
      expect(fresh.of('attack_repeat_stuck'), era).toEqual([]);
      const stall = rig(era);
      stall.setHeld(true);
      stall.reporter.ended(END);
      stall.run(STUCK_CHECK_MS);
      expect(stall.of('attack_repeat_stuck'), era).toMatchObject([{ era, endedBy: 'none_yet' }]);
    }
  });
});

describe('the bridge keeps the trail closed', () => {
  const base = {
    outcome: 'attack_repeat_stuck', era: 'eor', trace: 'abcdef0123456789', build: 'test', reason: 'attack_done_error', error: 54, mode: 'missile',
    shots: 3, recommences: 0, stuckMs: 1901, endedBy: 'attack_press',
  };
  it('a trail of offsets and codes passes; text, guids or an over-long one do not; the ended event never carries it', () => {
    expect(sanitizeClientAttackRepeat({ ...base, heldMs: 12, releases: 2, trail: '-40:c,0:d36,0:x,12:m3f.16.0,30:a' })).toMatchObject({ heldMs: 12, releases: 2, trail: '-40:c,0:d36,0:x,12:m3f.16.0,30:a' });
    expect(sanitizeClientAttackRepeat({ ...base, trail: '0:m3f.16.0 Some Player' })).toMatchObject({ trail: null });
    expect(sanitizeClientAttackRepeat({ ...base, trail: '0:guid=0x50000001' })).toMatchObject({ trail: null });
    expect(sanitizeClientAttackRepeat({ ...base, trail: '0:c,'.repeat(200) })).toMatchObject({ trail: null });
    expect(sanitizeClientAttackRepeat({ ...base, heldMs: -1, releases: 1.5 })).toMatchObject({ heldMs: null, releases: null });
    expect(sanitizeClientAttackRepeat({ ...base, outcome: 'attack_repeat_ended', heldMs: 12, releases: 2, trail: '0:c' })).toMatchObject({ heldMs: null, releases: null, trail: null });
  });
});
