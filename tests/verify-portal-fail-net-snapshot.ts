/**
 * OBS.portal-fail-net-snapshot — a portal failure and its late reply carry the connection's health.
 *
 * Production trace f88a192950efa011 (Frostcull, ACE, end of retail, 2026-12-05 18:44:43Z): a walk-in into a
 * Town Network portal (wcid 43065) ended `portal_use_failed` (overlapped, sentClosest 0.42, sentReached, the
 * fallback Use sent) and the server's MoveTo came as `portal_late_reply` lateReplyMs 15096. Nothing said
 * whether the link or the server was lagging then. The failure outcomes and `portal_late_reply` now carry
 * `net`, the connection's NetDiagnostics at that moment bounded by @ac/network boundNetDiagnostics (what
 * world_left / the pre-world dropped event carry); `objsend_after` does too (the sweep).
 *
 * Drives the real PortalUseReporter / ObjsendReporter, the real connections' getDiagnostics (ClientConnection
 * for end of retail / Dark Majesty, Connection1999 for AC1999), the bridge's real whitelist (clientWorld.ts)
 * and its real log line (log.ts formatLogLine).
 */
import { describe, it, expect } from 'vitest';
import { ClientConnection, boundNetDiagnostics, NET_DIAG_TX_RING, NET_DIAG_MAX_MS } from '@ac/network';
import { Connection1999 } from '../packages/network/src/era1999/Connection1999.js';
import {
  PortalUseReporter, PORTAL_REPLY_MS, type PortalEvent, type PortalSnapshot,
} from '../packages/renderer/src/telemetry/PortalUseReporter';
import { ObjsendReporter, OBJSEND_AFTER_MS, type ObjsendEvent, type ObjsendSnapshot } from '../packages/renderer/src/telemetry/ObjsendReporter';
import { sanitizeClientPortal, sanitizeClientObjsend } from '../services/ws-tcp-bridge/src/clientWorld';
import { CLIENT_PREWORLD_MAX_BODY } from '../services/ws-tcp-bridge/src/clientPreworld';
import { formatLogLine } from '../services/ws-tcp-bridge/src/log.js';

const PORTAL = 0x7a1b2c3d;
const portalObj = { itemType: 0x10000, objectDescFlags: 0x40014 };
const snap = (): PortalSnapshot => ({
  wcid: 43065, itemType: 0x10000, descFlags: 262164, physicsState: 0x0c0c,
  useRadius: 0.75, reach: 1.92, rel: { dx: -0.3, dy: 0.2, dz: -0.1 },
  playerCell: 0xa9b40021, portalCell: 0xa9b40021,
});

/** A lagging link as the connection reports it: nothing heard for 9 s, our sends unacked. */
const LAGGING = {
  rxAgoMs: 9_120, srvAckAgoMs: 9_050, srvAckAdvAgoMs: 12_400, txUnacked: 14, naks: 2, rxAck: 812, rxHigh: 812,
  rxFlags: '0x00000004', txRecent: [{ seq: 900, flags: '0x00000004', what: 'f7b1:0036', agoMs: 13_100 }],
};

function rig(net?: () => unknown) {
  const clock = { t: 1000 };
  const events: PortalEvent[] = [];
  const bodies: string[] = [];
  const r = new PortalUseReporter({
    endpoint: 'http://x/client-preworld', build: 'b1', trace: 'f88a192950efa011',
    era: () => 'eor', server: () => 'frostcull', now: () => clock.t, snapshot: () => snap(),
    send: (_url, body) => { bodies.push(body); events.push(JSON.parse(body) as PortalEvent); },
  });
  if (net) r.setNetDiagnostics(net);
  const run = (ms: number): void => { for (let i = 0; i < ms / 100; i++) { clock.t += 100; r.tick({ serverWalking: false, playerMoving: false }); } };
  const failedUse = (): void => {
    r.overlaps([]);
    r.useAttempt(PORTAL, portalObj, true, null, false);
    run(PORTAL_REPLY_MS + 100);
    expect(events.map((e) => e.outcome)).toEqual(['portal_use_failed']);
  };
  return { r, clock, events, bodies, run, failedUse };
}

describe('OBS.portal-fail-net-snapshot: portal_use_failed / portal_late_reply carry net', () => {
  it('both events carry the bounded diagnostics taken when each is built', () => {
    let live: Record<string, unknown> = { ...LAGGING };
    const g = rig(() => live);
    g.failedUse();
    const failed = g.events[0] as PortalEvent & { net?: Record<string, unknown> };
    expect(failed.net).toEqual(boundNetDiagnostics(LAGGING));
    expect(failed.net).toMatchObject({ rxAgoMs: 9120, srvAckAgoMs: 9050, txUnacked: 14, naks: 2 });
    // The link recovers; the server's late MoveTo carries the snapshot at ITS moment, not the verdict's.
    live = { ...LAGGING, rxAgoMs: 40, srvAckAgoMs: 60, txUnacked: 0 };
    g.run(5_000);
    g.r.serverMovement(7, { started: true, at: { x: 0, y: 0, z: 0 }, target: { x: 1, y: 1, z: 0 } });
    const late = g.events.filter((e) => e.outcome === 'portal_late_reply') as (PortalEvent & { net?: Record<string, unknown> })[];
    expect(late).toHaveLength(1);
    expect(late[0]).toMatchObject({ lateReplyType: 'server_move', net: { rxAgoMs: 40, srvAckAgoMs: 60, txUnacked: 0 } });
  });

  it('no connection set, a reader that throws, or one that gives nothing: the field is left out, never faked', () => {
    for (const net of [undefined, () => { throw new Error('gone'); }, () => null, () => 'junk']) {
      const g = rig(net);
      g.failedUse();
      expect('net' in g.events[0]).toBe(false);
    }
  });

  it('bounded: unknown fields dropped, out-of-range values clamped, txRecent capped at the ring size', () => {
    const g = rig(() => ({
      rxAgoMs: 1e15, txUnacked: -5, secret: 'player-name', rxOpcode: 'not-hex',
      txRecent: Array.from({ length: 50 }, (_, i) => ({ seq: i, flags: '0x4', what: 'f7b1:0036', agoMs: i })),
    }));
    g.failedUse();
    const net = (g.events[0] as { net?: Record<string, unknown> }).net!;
    expect(net.rxAgoMs).toBe(NET_DIAG_MAX_MS);
    expect(net.txUnacked).toBe(0);
    expect(net.rxOpcode).toBeNull();
    expect('secret' in net).toBe(false);
    expect((net.txRecent as unknown[]).length).toBe(NET_DIAG_TX_RING);
  });

  it('every era: the real connections\' diagnostics (ClientConnection, Connection1999) ride along', () => {
    for (const conn of [new ClientConnection('ws://sim'), new Connection1999('ws://bridge')]) {
      const g = rig(() => conn.getDiagnostics());
      g.failedUse();
      const net = (g.events[0] as { net?: Record<string, unknown> }).net;
      expect(net).toBeDefined();
      expect(net).toEqual(boundNetDiagnostics(conn.getDiagnostics()));
    }
  });

  it('the bridge keeps net on both events and logs it intact as a nested object', () => {
    const g = rig(() => LAGGING);
    g.failedUse();
    g.run(1_000);
    g.r.useDone(0);
    const [failed, late] = g.events;
    expect(late.outcome).toBe('portal_late_reply');
    for (const ev of [failed, late]) {
      const clean = sanitizeClientPortal(ev)!;
      expect(clean).not.toBeNull();
      expect((clean as { net?: unknown }).net).toMatchObject({ rxAgoMs: 9120, srvAckAgoMs: 9050, srvAckAdvAgoMs: 12400, txUnacked: 14, naks: 2 });
      const line = JSON.parse(formatLogLine('info', 'client_world', { ...Object.fromEntries(Object.entries(clean).filter(([, v]) => v !== null)) }));
      expect(line.net).toMatchObject({ rxAgoMs: 9120, txUnacked: 14, txRecent: [{ seq: 900, flags: '0x00000004', what: 'f7b1:0036', agoMs: 13100 }] });
    }
    // An older page's event (no net) stays valid with no net.
    const { net: _drop, ...old } = failed as PortalEvent & { net?: unknown };
    expect('net' in sanitizeClientPortal(old)!).toBe(false);
    // A forged net is validated as world_left's is.
    const forged = sanitizeClientPortal({ ...failed, net: { rxAgoMs: -1, name: 'x', txUnacked: 3 } }) as { net?: Record<string, unknown> };
    expect(forged.net).toEqual({ rxAgoMs: null, txUnacked: 3 });
  });

  it('a worst-case failure with a full net still fits the bridge body limit', () => {
    const full: Record<string, unknown> = {};
    for (const k of ['rxAgoMs', 'rxMsgAgoMs', 'rxSeqAgoMs', 'nakAgoMs', 'srvNakAgoMs', 'txAgoMs', 'txSeqAgoMs', 'tickAgoMs', 'snapAgeMs',
      'srvAckAgoMs', 'srvAckAdvAgoMs', 'rxFrozenMs', 'stallMs', 'stallAgoMs']) full[k] = NET_DIAG_MAX_MS;
    for (const k of ['rxAck', 'rxHigh', 'rxHeld', 'rxMissing', 'fragHeld', 'naks', 'txSeq', 'txUnacked', 'txPaced', 'txAckedBySrv',
      'srvNaks', 'resent', 'unsatisfied', 'srvRejects', 'wsBuffered', 'tickGapMaxMs', 'rxPkts', 'txPkts', 'rxBytes']) full[k] = 0xffffffff;
    for (const k of ['rxFlags', 'rxOpcode', 'rxEvent']) full[k] = '0xffffffff';
    full.txRecent = Array.from({ length: NET_DIAG_TX_RING }, () => ({ seq: 0xffffffff, flags: '0xffffffff', what: 'f7b1:ffff+f7b1:ffff+f7b1:ffff+f7b1:ffff+f7b1:fff', agoMs: NET_DIAG_MAX_MS }));
    const g = rig(() => full);
    // A worst-case watch: several attempts, codes, server moves and chain breaks.
    g.r.overlaps([]);
    for (let i = 0; i < 4; i++) g.r.useAttempt(PORTAL, portalObj, true, null, true);
    for (let i = 0; i < 4; i++) g.r.serverMovement(7, { started: true, at: { x: 0, y: 0, z: 0 }, target: { x: 100, y: 100, z: 0 } });
    g.run(PORTAL_REPLY_MS + 100);
    expect(g.bodies.length).toBeGreaterThan(0);
    for (const b of g.bodies) expect(new TextEncoder().encode(b).length).toBeLessThan(CLIENT_PREWORLD_MAX_BODY);
  });
});

describe('OBS.portal-fail-net-snapshot sweep: objsend_after carries net', () => {
  const objSnap = (): ObjsendSnapshot => ({
    msSinceTeleport: 1000, playerCell: 'a9b40021', serverObjects: 10, placed: 8, inView: 6, unrendered: 0, lostCell: 0,
    noMesh: 0, detached: 0, invisible: 0, hiddenByState: 0, culledByCell: 0, topWcids: [], topItemTypes: [],
    released: 0, releasedInView: 0, pendingLoads: 0, unresolvedMisses: 0, portalSpace: false,
  } as ObjsendSnapshot);

  function objRig(net?: () => unknown) {
    const events: ObjsendEvent[] = [];
    const timers: (() => void)[] = [];
    const r = new ObjsendReporter({
      endpoint: 'http://x/client-preworld', build: 'b1', trace: 'f88a192950efa011', era: () => 'eor', server: () => 'frostcull',
      enabled: () => true, snapshot: objSnap, heldGuids: () => [1, 2, 3], now: () => 0,
      send: (_u, body) => { events.push(JSON.parse(body) as ObjsendEvent); },
      schedule: (fn, ms) => { expect(ms).toBe(OBJSEND_AFTER_MS); timers.push(fn); },
    });
    if (net) r.setNetDiagnostics(net);
    return { r, events, timers };
  }

  it('objsend_after has the bounded snapshot (the objsend itself stays as it was); the bridge keeps it', () => {
    const g = objRig(() => LAGGING);
    expect(g.r.commandSent('@objsend')).toBe(true);
    g.timers.forEach((f) => f());
    const [before, after] = g.events;
    expect('net' in before).toBe(false);
    expect(after.outcome).toBe('objsend_after');
    expect(after.net).toEqual(boundNetDiagnostics(LAGGING));
    expect((sanitizeClientObjsend(after) as { net?: unknown }).net).toMatchObject({ rxAgoMs: 9120, txUnacked: 14 });
    expect('net' in (sanitizeClientObjsend(before) as object)).toBe(false);
  });

  it('no connection: no net', () => {
    const g = objRig();
    g.r.commandSent('@objsend');
    g.timers.forEach((f) => f());
    expect('net' in g.events[1]).toBe(false);
  });
});
