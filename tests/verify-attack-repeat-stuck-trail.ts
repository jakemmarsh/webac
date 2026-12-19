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
  AttackRepeatReporter, STUCK_CHECK_MS, TRAIL_BEFORE_MS, TRAIL_MAX, type AttackBodyState, type AttackRepeatEvent,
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
  const run = (totalMs: number) => { for (let t = 0; t < totalMs; t += 20) { ms += 20; reporter.tick(); } };
  return { reporter, posted, run, setHeld: (v: boolean) => { held = v; }, of: (o: AttackRepeatEvent['outcome']) => posted.filter(e => e.outcome === o) };
}

describe('a stuck event says whether the hold was one hold', () => {
  it('the prod shape: the server went on sending after the end and a fresh Reload met the attack press: heldMs is that Reload\'s, releases counts the poses left', () => {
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
    r.run(20);
    r.reporter.releasing('attack_press');
    const stuck = r.of('attack_repeat_stuck');
    expect(stuck).toHaveLength(1);
    expect(stuck[0]).toMatchObject({ endedBy: 'attack_press', stuckMs: 1900, serverMotionsSinceEnd: 4, lastServerForward: '16', attacksSentSinceEnd: 0, heldMs: 0, releases: 0 });
    expect(stuck[0].trail).toBe('-1300:c,-1100:m3f.1e.0,-1060:m3f.16.0,-740:m3f.3.0,0:d36,0:x,600:m3d.3.0,1000:m3d.50.0,1400:m3f.1e.0,1880:m3f.16.0');
    expect(sanitizeClientAttackRepeat(stuck[0])).toMatchObject({ heldMs: 0, releases: 0, trail: stuck[0].trail });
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
    const stuck = r.of('attack_repeat_stuck')[0];
    expect(stuck).toMatchObject({ endedBy: 'none_yet', releases: 1 });
    expect(stuck.heldMs).toBeGreaterThanOrEqual(580);
    expect(stuck.heldMs).toBeLessThanOrEqual(640);
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x03, style: 0x3f });
    r.setHeld(false);
    r.run(40);
    expect(r.of('attack_repeat_stuck_end')).toMatchObject([{ endedBy: 'server_ready', heldMs: 0, releases: 2 }]);
    expect(r.of('attack_repeat_stuck_end')[0].trail).toBe('2020:m3f.3.0');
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
