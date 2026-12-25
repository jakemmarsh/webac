/**
 * OBS.portal-fail-teleport-state — a portal that does nothing says whether the server is still Teleporting.
 *
 * Prod (ACE, end of retail; three sessions on two servers by 2026-12-15): a walk-in with the body proven inside
 * the portal, and a Use answered UseDone(0) in 135 ms, with no teleport, WeenieError or chat line on a healthy
 * link; a relog cured it. ACE's Portal.CheckUseRequirements (Portal.cs:127) refuses silently while
 * player.Teleporting, which Player.Teleport sets with the PlayerTeleport message and only the client's
 * LoginComplete clears; while it is set ACE drops our positions and echoes none. The failure events now carry
 * `tp`, the page's teleport ledger.
 *
 * Drives the real PortalUseReporter + TeleportLedger, the real teleport animation and LoginCompleteNotifier
 * (the path that sends LoginComplete), and the bridge's real whitelist (clientWorld.ts).
 */
import { describe, it, expect } from 'vitest';
import {
  PortalUseReporter, PORTAL_REPLY_MS, serverFramePoint, type PortalEvent, type PortalSnapshot, type PortalUseFailedEvent,
} from '../packages/renderer/src/telemetry/PortalUseReporter';
import { TeleportLedger, TELEPORT_COUNT_MAX, TELEPORT_MS_MAX } from '../packages/renderer/src/telemetry/TeleportLedger';
import { LoginCompleteNotifier } from '../packages/renderer/src/network/LoginCompleteNotifier';
import { TeleportAnimation, TeleportAnimState } from '../packages/renderer/src/effects/PortalSpaceModel';
import { sanitizeClientPortal } from '../services/ws-tcp-bridge/src/clientWorld';
import { CLIENT_PREWORLD_MAX_BODY } from '../services/ws-tcp-bridge/src/clientPreworld';

const PORTAL = 0x7a1b2c3d;
const OTHER_PORTAL = 0x7a1b2c3e;
const CELL = 0xa9b40021;
const snap = (): PortalSnapshot => ({
  wcid: 1307, itemType: 0x10000, descFlags: 262164, physicsState: 0x0c0c,
  useRadius: 0.75, reach: 1.92, rel: { dx: -0.3, dy: 0.2, dz: -0.1 },
  playerCell: CELL, portalCell: CELL,
});

function rig(era = 'eor') {
  const clock = { t: 1000 };
  const events: PortalEvent[] = [];
  const bodies: string[] = [];
  const r = new PortalUseReporter({
    endpoint: 'http://x/client-preworld', build: 'b1', trace: '0123456789abcdef',
    era: () => era, server: () => 'coldeve', now: () => clock.t, snapshot: () => snap(),
    send: (_url, body) => { bodies.push(body); events.push(JSON.parse(body) as PortalEvent); },
  });
  const run = (ms: number): void => { for (let i = 0; i < ms / 100; i++) { clock.t += 100; r.tick({ serverWalking: false, playerMoving: false }); } };
  /** The body walks into `guid` and nothing answers: the watch's verdict. */
  const silentWalkIn = (guid = PORTAL): PortalUseFailedEvent => {
    const before = events.length;
    r.overlaps([]);
    r.overlaps([guid]);
    run(PORTAL_REPLY_MS + 100);
    const e = events[before] as PortalUseFailedEvent;
    expect(e?.outcome).toBe('portal_use_failed');
    return e;
  };
  /** A walk-in the server takes: the PlayerTeleport, its position, and (unless withheld) the LoginComplete. */
  const portalTrip = (opts: { arrive?: boolean; loginComplete?: boolean } = {}): void => {
    r.overlaps([]);
    r.overlaps([OTHER_PORTAL]);
    clock.t += 46;
    r.teleported();
    if (opts.arrive !== false) { r.positionPlaced(serverFramePoint(CELL, 10, 10, 5)); r.teleportArrived(); }
    clock.t += 4200;
    if (opts.loginComplete !== false) r.loginCompleteSent();
  };
  return { r, clock, events, bodies, run, silentWalkIn, portalTrip };
}

describe('OBS.portal-fail-teleport-state: the ledger on a portal failure', () => {
  it('a healthy session: every teleport arrived and was answered, nothing owed', () => {
    const { r, clock, run, silentWalkIn, portalTrip } = rig();
    r.reset();                 // world entry: the login owes a LoginComplete
    expect(r.teleportState()).toMatchObject({ tpRecv: 0, tpPlaced: 0, lcSent: 0, lcOwed: true, tpMs: null, placedMs: null, lcMs: null, tpKind: null });
    clock.t += 5000;
    r.loginCompleteSent();     // the login tunnel finished
    expect(r.teleportState().lcOwed).toBe(false);
    run(20_000);
    portalTrip();
    run(61_000 - 4200);
    const e = silentWalkIn();
    // 46 ms into the trip the teleport came; 61 s later the walk-in began, judged PORTAL_REPLY_MS after.
    expect(e.tp).toEqual({
      tpRecv: 1, tpPlaced: 1, lcSent: 2, lcOwed: false,
      tpMs: 61_000 + PORTAL_REPLY_MS, placedMs: 61_000 + PORTAL_REPLY_MS, lcMs: 61_000 - 4200 + PORTAL_REPLY_MS,
      tpKind: 'portal', echoMs: null, echoDist: null,
      echoTp: 0, tpIgnored: 0, gateMs: null, gateQueued: 0,
      // BUG.portal-space-body-not-held (tests/verify-portal-space-body-held.ts): this rig reports no Hidden state, tunnel or send path.
      hidden: false, ownState: null, moveOwed: 0, lcVia: null, tunFailed: null, tunFails: 0,
      coTp: 0, coMs: null, ageMs: null, // OBS.arrival-held-by-server
    });
  });

  it('the hypothesis, named: a teleport whose LoginComplete never went out is owed at the failure', () => {
    const { r, run, silentWalkIn, portalTrip } = rig();
    r.reset();
    r.loginCompleteSent();
    portalTrip({ loginComplete: false });
    run(56_000);
    const e = silentWalkIn();
    expect(e.tp).toMatchObject({ tpRecv: 1, tpPlaced: 1, lcSent: 1, lcOwed: true, tpKind: 'portal' });
    // The last LoginComplete is older than the last PlayerTeleport: the server still holds us Teleporting.
    expect(e.tp.lcMs!).toBeGreaterThan(e.tp.tpMs!);
  });

  it('a PlayerTeleport whose position never applied: received, not placed', () => {
    const { r, run, silentWalkIn, portalTrip } = rig();
    r.reset();
    r.loginCompleteSent();
    portalTrip({ arrive: false, loginComplete: false });
    run(10_000);
    const e = silentWalkIn();
    expect(e.tp).toMatchObject({ tpRecv: 1, tpPlaced: 0, placedMs: null, lcOwed: true });
  });

  it('two teleports in quick succession answered by one LoginComplete owe nothing', () => {
    const { r, clock, silentWalkIn } = rig();
    r.reset();
    r.loginCompleteSent();
    r.teleported(); r.teleportArrived();
    clock.t += 300;
    r.teleported(); r.teleportArrived();
    clock.t += 4200;
    r.loginCompleteSent();
    const e = silentWalkIn();
    expect(e.tp).toMatchObject({ tpRecv: 2, tpPlaced: 2, lcSent: 2, lcOwed: false, tpKind: 'other' });
  });

  it('a LoginComplete sent before a later teleport does not cover it', () => {
    const { r, clock, silentWalkIn } = rig();
    r.reset();
    r.loginCompleteSent();
    r.teleported(); r.teleportArrived();
    clock.t += 4200;
    r.loginCompleteSent();
    clock.t += 50;
    r.teleported();            // e.g. a death's lifestone teleport right after
    r.teleportArrived();
    const e = silentWalkIn();
    expect(e.tp).toMatchObject({ tpRecv: 2, lcSent: 2, lcOwed: true });
  });

  it('tpKind: a teleport that ended a watched portal try is "portal", any other is "other"', () => {
    const { r, portalTrip } = rig();
    r.reset();
    r.teleported();
    expect(r.teleportState().tpKind).toBe('other');
    portalTrip();
    expect(r.teleportState().tpKind).toBe('portal');
  });

  it('the server\'s echo of our position: its age, and its distance from the last position we sent', () => {
    const { r, clock, run, silentWalkIn } = rig();
    r.reset();
    r.loginCompleteSent();
    r.positionSent(serverFramePoint(CELL, 10, 10, 5));
    r.serverEcho(serverFramePoint(CELL, 10, 10, 5));
    expect(r.teleportState()).toMatchObject({ echoMs: 0, echoDist: 0 });
    // We run 30 m east over 8 s and the server echoes nothing (it is not taking our positions).
    for (let i = 1; i <= 8; i++) { clock.t += 1000; r.positionSent(serverFramePoint(CELL, 10 + i * 3.75, 10, 5)); }
    const e = silentWalkIn();
    expect(e.tp.echoDist).toBe(30);
    expect(e.tp.echoMs).toBe(8000 + PORTAL_REPLY_MS);
    // A fresh echo beside us: the server has us where we are.
    r.serverEcho(serverFramePoint(CELL, 39.5, 10, 5));
    run(100);
    expect(r.teleportState()).toMatchObject({ echoMs: 100, echoDist: 0.5 });
    // Across a landblock edge the frame is continuous (cell 0xa9b5: 192 m north).
    r.serverEcho(serverFramePoint(0xa9b50001, 40, 2, 5));
    expect(r.teleportState().echoDist).toBe(184);
    // A junk echo changes nothing.
    r.serverEcho({ x: NaN, y: 0, z: 0 });
    r.serverEcho(null);
    expect(r.teleportState().echoDist).toBe(184);
  });

  it('a new world entry starts the ledger again, owing its own login', () => {
    const { r, portalTrip } = rig();
    r.reset();
    r.loginCompleteSent();
    portalTrip();
    r.serverEcho(serverFramePoint(CELL, 1, 1, 1));
    r.reset();
    expect(r.teleportState()).toEqual({
      tpRecv: 0, tpPlaced: 0, lcSent: 0, lcOwed: true, tpMs: null, placedMs: null, lcMs: null, tpKind: null, echoMs: null, echoDist: null,
      echoTp: 0, tpIgnored: 0, gateMs: null, gateQueued: 0,
      // BUG.portal-space-body-not-held (tests/verify-portal-space-body-held.ts): this rig reports no Hidden state, tunnel or send path.
      hidden: false, ownState: null, moveOwed: 0, lcVia: null, tunFailed: null, tunFails: 0,
      coTp: 0, coMs: null, ageMs: null, // OBS.arrival-held-by-server
    });
  });

  it('every failure outcome carries it; portal_used and portal_late_reply stay as they were', () => {
    const { r, events, run, silentWalkIn, portalTrip } = rig();
    r.reset();
    r.loginCompleteSent();
    portalTrip();
    silentWalkIn();
    run(31_000); // the late-reply window closes
    const byOutcome = new Map(events.map((e) => [e.outcome, e as unknown as Record<string, unknown>]));
    expect(byOutcome.get('portal_used')).toBeDefined();
    expect(byOutcome.get('portal_used')!.tp).toBeUndefined();
    expect(byOutcome.get('portal_late_reply')!.tp).toBeUndefined();
    expect(byOutcome.get('portal_use_failed')!.tp).toBeDefined();
    // A refusal (the server answered) carries it too.
    r.overlaps([]);
    r.overlaps([0x7a1b2c40]);
    r.weenieError(0x04a7);
    run(PORTAL_REPLY_MS + 100);
    const refused = events.find((e) => e.outcome === 'portal_refused') as PortalUseFailedEvent;
    expect(refused.tp).toMatchObject({ tpRecv: 1, lcOwed: false });
  });

  for (const era of ['eor', 'classic', 'ac1999']) {
    it(`era-neutral (${era}): the same ledger rides the event`, () => {
      const { r, silentWalkIn, portalTrip } = rig(era);
      r.reset();
      r.loginCompleteSent();
      portalTrip({ loginComplete: false });
      const e = silentWalkIn();
      expect(e.era).toBe(era);
      expect(e.tp).toMatchObject({ tpRecv: 1, lcSent: 1, lcOwed: true });
    });
  }

  it('counts and durations are capped; nothing in it is a position, a cell, a name or a guid', () => {
    const l = new TeleportLedger();
    l.entered();
    for (let i = 0; i < TELEPORT_COUNT_MAX + 50; i++) { l.teleportReceived(i, 'other'); l.arrivalPlaced(i); l.loginCompleteSent(i); }
    l.selfEcho(0, { x: 0, y: 0, z: 0 });
    const s = l.state(TELEPORT_MS_MAX * 3, { x: 1e9, y: 0, z: 0 });
    expect(s).toMatchObject({ tpRecv: TELEPORT_COUNT_MAX, tpPlaced: TELEPORT_COUNT_MAX, lcSent: TELEPORT_COUNT_MAX, tpMs: TELEPORT_MS_MAX, echoMs: TELEPORT_MS_MAX, echoDist: 99_999 });
    expect(Object.keys(s).sort()).toEqual(['ageMs', 'coMs', 'coTp', 'echoDist', 'echoMs', 'echoTp', 'gateMs', 'gateQueued', 'hidden', 'lcMs', 'lcOwed', 'lcSent', 'lcVia', 'moveOwed', 'ownState', 'placedMs', 'tpIgnored', 'tpKind', 'tpMs', 'tpPlaced', 'tpRecv', 'tunFailed', 'tunFails']);
    for (const v of Object.values(s)) expect(['number', 'boolean', 'string'].includes(typeof v) || v === null).toBe(true);
  });
});

describe('OBS.portal-fail-teleport-state: the bridge keeps it, field by field', () => {
  it('a real failure event passes the whitelist with tp intact, inside the body limit', () => {
    const { r, bodies, clock, silentWalkIn, portalTrip } = rig();
    r.reset();
    r.loginCompleteSent();
    portalTrip({ loginComplete: false });
    r.positionSent(serverFramePoint(CELL, 40, 10, 5));
    clock.t += 500;
    const e = silentWalkIn();
    const body = bodies[bodies.length - 1];
    expect(body.length).toBeLessThan(CLIENT_PREWORLD_MAX_BODY);
    const kept = sanitizeClientPortal(JSON.parse(body)) as unknown as { outcome: string; tp: unknown };
    expect(kept.outcome).toBe('portal_use_failed');
    expect(kept.tp).toEqual(e.tp);
  });

  it('junk in tp is nulled, never passed on; an older page without tp gets no field', () => {
    const { r, bodies, silentWalkIn } = rig();
    r.reset();
    silentWalkIn();
    const good = JSON.parse(bodies[bodies.length - 1]) as Record<string, unknown>;
    const junk = sanitizeClientPortal({
      ...good,
      tp: { tpRecv: -1, tpPlaced: 1.5, lcSent: 'many', lcOwed: 'yes', tpMs: 1e12, placedMs: null, lcMs: {}, tpKind: 'Bob the Player', echoMs: -5, echoDist: 'far', extra: 'name' },
    }) as unknown as { tp: Record<string, unknown> };
    expect(junk.tp).toEqual({
      tpRecv: null, tpPlaced: null, lcSent: null, lcOwed: null, tpMs: null, placedMs: null, lcMs: null, tpKind: null, echoMs: null, echoDist: null,
    });
    const { tp: _tp, ...older } = good;
    expect('tp' in (sanitizeClientPortal(older) as object)).toBe(false);
    expect('tp' in (sanitizeClientPortal({ ...good, tp: 'x' }) as object)).toBe(false);
    expect('tp' in (sanitizeClientPortal({ ...good, tp: [1] }) as object)).toBe(false);
    // portal_used carries none even when a page sends one.
    expect('tp' in (sanitizeClientPortal({ ...good, outcome: 'portal_used', ms: 46, tp: good.tp }) as object)).toBe(false);
  });
});

/**
 * The client's side of ACE's Teleporting flag, as examined for this bug: the teleport animation's end is what
 * sends LoginComplete (gmSmartBoxUI::UseTime @ 004d6e30 → CPlayerSystem::SendLoginCompleteNotification
 * @ 00562e90), so every arrival must end in exactly one finish, however the teleports overlap.
 */
describe('the teleport animation finishes exactly once after the last arrival (the LoginComplete trigger)', () => {
  /** Run the animation at 50 fps until `until` s, counting finishes; the tunnel animation frame follows its 40 fps. */
  function run(anim: TeleportAnimation, from: number, until: number, hold = false): { finishes: number; at: number | null } {
    let finishes = 0;
    let at: number | null = null;
    for (let t = from; t <= until + 1e-9; t += 0.02) {
      const f = anim.update(t, Math.floor(((t - from) * 40) % 400), hold);
      if (f.finished) { finishes++; at = t; }
    }
    return { finishes, at };
  }
  const arrive = (anim: TeleportAnimation, t: number): void => { anim.begin(TeleportAnimState.Tunnel, t); anim.end(t); };

  it('one teleport: one finish, and the notifier sends one LoginComplete', () => {
    let sent = 0;
    const n = new LoginCompleteNotifier({ send: () => { sent++; } });
    n.notePlayerCreated();
    n.notePlayerDescription([]);
    const anim = new TeleportAnimation(() => 0.5);
    arrive(anim, 100);
    const r = run(anim, 100, 112);
    if (r.finishes === 1) n.sendLoginCompleteNotification();
    expect(r.finishes).toBe(1);
    expect(sent).toBe(1);
    expect(anim.state).toBe(TeleportAnimState.Off);
  });

  for (const gap of [0.02, 0.5, 2.1, 2.6, 3.5, 3.98]) {
    it(`a second teleport ${gap} s into the first one's exit: still exactly one finish, after the second arrival`, () => {
      const anim = new TeleportAnimation(() => 0.5);
      arrive(anim, 100);
      const first = run(anim, 100, 100 + gap - 0.02);
      expect(first.finishes).toBe(0);
      arrive(anim, 100 + gap);
      const second = run(anim, 100 + gap, 100 + gap + 12);
      expect(second.finishes).toBe(1);
      expect(second.at!).toBeGreaterThan(100 + gap + 2);
      expect(anim.state).toBe(TeleportAnimState.Off);
    });
  }

  it('a teleport after the first finished gets its own finish (two teleports, two LoginCompletes)', () => {
    const anim = new TeleportAnimation(() => 0.5);
    arrive(anim, 100);
    expect(run(anim, 100, 112).finishes).toBe(1);
    arrive(anim, 112.02);
    expect(run(anim, 112.02, 124).finishes).toBe(1);
  });

  it('a tunnel the cell gate opened and the arrival then ended (no second begin) finishes once', () => {
    const anim = new TeleportAnimation(() => 0.5);
    anim.begin(TeleportAnimState.Tunnel, 100);       // the gate's hold: TAS_TUNNEL runs with no end
    expect(run(anim, 100, 130).finishes).toBe(0);    // however long the hold lasts
    anim.end(130.02);                                // the arrival applied
    expect(run(anim, 130.02, 142).finishes).toBe(1);
  });

  it('the shader-warm hold delays the finish, bounded, and never drops it', () => {
    const anim = new TeleportAnimation(() => 0.5);
    arrive(anim, 100);
    const held = run(anim, 100, 160, true);
    expect(held.finishes).toBe(1);
    expect(held.at!).toBeLessThan(100 + 30 + 2.5);
  });

  it('ending with no animation running starts none (nothing to finish, nothing sent twice)', () => {
    const anim = new TeleportAnimation(() => 0.5);
    anim.end(100);
    expect(run(anim, 100, 110).finishes).toBe(0);
    expect(anim.state).toBe(TeleportAnimState.Off);
  });
});
