/**
 * MON.unasked-move-arrival-restated (2026-12-22) — a forced position that only says an unfinished teleport's arrival
 * point again. Prod, end of retail, one ACE fork: `portal_unasked_move` `via=blip` `dist` 0 19.6-62 s after a
 * PlayerTeleport with the LoginComplete still owed and the server's state for us already un-Hidden. Stock ACE cannot
 * send it (no forced position and no un-hide while Teleporting: Player_Tick.cs:417 / :488, Player_Location.cs:740),
 * so that server ends a slow teleport itself; nothing moves and the tunnel is still up.
 *
 * The real PortalUseReporter keeps such events under their own cap, so they never use up a real snap's; the real
 * launch filter drops them and keeps every other forced position. Every era shares the path. tools/monitor is
 * private, so the public export drops this test.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import {
  PortalUseReporter, serverFramePoint, isArrivalRestated, MAX_UNASKED_EVENTS, MAX_UNASKED_RESTATED_EVENTS,
  type PortalEvent, type PortalSnapshot, type PortalUnaskedMoveEvent,
} from '../packages/renderer/src/telemetry/PortalUseReporter';
import { sanitizeClientPortal } from '../services/ws-tcp-bridge/src/clientWorld';
import { formatLogLine, type LogFields } from '../services/ws-tcp-bridge/src/log';

const FILTER = path.join(__dirname, '..', 'tools', 'monitor', 'launch-filter.sh');
const CELL = 0xc5a9000c;
const HERE = serverFramePoint(CELL, 60, 110, 20);
const snap = (): PortalSnapshot => ({
  wcid: 1955, itemType: 0x10000, descFlags: 262164, physicsState: 0x0c0c,
  useRadius: 0.75, reach: 1.92, rel: { dx: -0.3, dy: 0.2, dz: -0.1 }, playerCell: CELL, portalCell: CELL,
});

function rig(era = 'eor') {
  const clock = { t: 1000 };
  const bodies: string[] = [];
  const r = new PortalUseReporter({
    endpoint: 'http://x/client-preworld', build: 'b1', trace: '0123456789abcdef',
    era: () => era, server: () => 'someworld', now: () => clock.t, snapshot: () => snap(),
    send: (_url, body) => { bodies.push(body); },
  });
  r.reset();
  r.loginCompleteSent('anim');
  const unasked = (): PortalUnaskedMoveEvent[] => bodies.map((b) => JSON.parse(b) as PortalEvent)
    .filter((e): e is PortalUnaskedMoveEvent => e.outcome === 'portal_unasked_move');
  /** A PlayerTeleport and its arrival at `p`, as main.ts runs them: the placement, then the arrival's own MoveToState. */
  const arrive = (p = HERE, cell = CELL): void => {
    r.teleported();
    clock.t += 13_600;
    r.serverMoved('tp', p, { indoors: false, cell });
    r.positionPlaced(p);
    r.teleportArrived();
    clock.t += 4200;
    r.positionSent(p, { cell, kind: 'mts', contact: true, origin: 'arrival', motion: 'r' });
  };
  const blip = (p = HERE, cell = CELL): void => {
    r.serverEcho(p);
    r.serverMoved('blip', p, { indoors: false, cell, airborne: false, animAirborne: false, controlled: false });
    r.positionPlaced(p);
  };
  return { r, clock, unasked, arrive, blip };
}

function filter(lines: string[]): string {
  return execFileSync('bash', [FILTER], { input: `${lines.join('\n')}\n`, env: { ...process.env, MONITOR_OWN_IPS: '192\\.0\\.2\\.1' } }).toString();
}

/** A page event through the bridge's sanitizer and log line, rendered as tools/aws-logs.sh prints it. */
function logLine(e: PortalUnaskedMoveEvent): string {
  const kept = sanitizeClientPortal(e as unknown as Record<string, unknown>);
  expect(kept).not.toBeNull();
  const obj = JSON.parse(formatLogLine('info', 'client_world', { ip: '198.51.100.7', ...(kept as unknown as LogFields) }, new Date('2026-12-22T05:25:45Z'))) as Record<string, unknown>;
  const val = (v: unknown) => (typeof v === 'boolean' ? String(v) : v === null ? 'null' : JSON.stringify(v));
  return `2026-12-22T05:25:45.000Z [INFO]  ${Object.entries(obj).filter(([k]) => k !== 'level').map(([k, v]) => `${k}=${val(v)}`).join(' ')}`;
}

describe('isArrivalRestated', () => {
  const yes = { via: 'blip' as const, dist: 0, dz: 0, mtsDist: 0, lcOwed: true };
  it('a forced position on the spot of an unfinished teleport, nothing of ours from elsewhere', () => {
    expect(isArrivalRestated(yes)).toBe(true);
  });
  it('not: it moved the player, the teleport was finished, our MoveToState named another spot, or no blip', () => {
    for (const o of [
      { ...yes, dist: 0.1 }, { ...yes, dz: -0.1 }, { ...yes, dist: null, dz: null }, { ...yes, lcOwed: false },
      { ...yes, mtsDist: 54.4 }, { ...yes, mtsDist: null }, { ...yes, via: 'tp' as const }, { ...yes, via: 'recreate' as const },
    ]) expect(isArrivalRestated(o), JSON.stringify(o)).toBe(false);
  });
});

describe('portal_unasked_move — a forced position restating an unfinished teleport\'s arrival (the page)', () => {
  it('is sent with what says so: dist 0, mtsDist 0, mtsVia arrival, tp.lcOwed (every era)', () => {
    for (const era of ['eor', 'dm', 'ac1999']) {
      const { clock, unasked, arrive, blip } = rig(era);
      arrive();
      clock.t += 3500;
      blip();
      expect(unasked(), era).toHaveLength(1);
      expect(unasked()[0], era).toMatchObject({ via: 'blip', dist: 0, dz: 0, mtsDist: 0, mtsVia: 'arrival', mtsMs: 3500, era });
      expect(unasked()[0].tp, era).toMatchObject({ lcOwed: true, tpMs: 21_300, placedMs: 7700 });
    }
  });

  it('has its own cap and never spends a real snap\'s', () => {
    const { r, clock, unasked, arrive, blip } = rig();
    // Each teleport lands over 50 m from the last (a teleport that short is its own `via=tp` event).
    for (let i = 0; i < MAX_UNASKED_RESTATED_EVENTS + 3; i++) {
      const p = serverFramePoint(CELL, 60, 110, 20 + i * 100);
      arrive(p); clock.t += 3500; blip(p); r.loginCompleteSent('anim'); clock.t += 60_000;
    }
    arrive(); r.loginCompleteSent('anim');
    expect(unasked()).toHaveLength(MAX_UNASKED_RESTATED_EVENTS);
    expect(unasked().every((e) => e.via === 'blip' && e.dist === 0 && e.tp.lcOwed)).toBe(true);
    // Real snaps afterwards: the whole budget is still there.
    for (let i = 0; i < MAX_UNASKED_EVENTS + 2; i++) { r.positionSent(HERE, { cell: CELL, kind: 'ap', contact: true }); blip(serverFramePoint(CELL, 75, 110, 20)); clock.t += 1000; }
    const all = unasked();
    expect(all).toHaveLength(MAX_UNASKED_RESTATED_EVENTS + MAX_UNASKED_EVENTS);
    expect(all.slice(MAX_UNASKED_RESTATED_EVENTS).every((e) => e.dist === 15)).toBe(true);
  });

  it('the other direction: restated arrivals after the real budget is spent are still sent, up to their cap', () => {
    const { r, clock, unasked, arrive, blip } = rig();
    for (let i = 0; i < MAX_UNASKED_EVENTS + 1; i++) { r.positionSent(HERE, { cell: CELL, kind: 'ap', contact: true }); blip(serverFramePoint(CELL, 75, 110, 20)); clock.t += 1000; }
    expect(unasked()).toHaveLength(MAX_UNASKED_EVENTS);
    arrive(); clock.t += 3500; blip();
    expect(unasked()).toHaveLength(MAX_UNASKED_EVENTS + 1);
  });

  it('a forced position that is not one counts as before', () => {
    // The teleport finished (LoginComplete sent): dist 0, but the server had our positions.
    const done = rig();
    done.arrive(); done.r.loginCompleteSent('anim');
    // A MoveToState from somewhere else since the arrival (our own stale send), then the server puts us back.
    const stale = rig('ac1999');
    stale.arrive();
    stale.r.positionSent(serverFramePoint(CELL, 6, 110, 20), { cell: CELL, kind: 'mts', contact: true, origin: 'event', motion: 'f' });
    stale.r.positionSent(HERE, { cell: CELL, kind: 'ap', contact: true });
    // It moved the player.
    const moved = rig();
    moved.arrive();
    for (const [name, g, p] of [['done', done, HERE], ['stale', stale, HERE], ['moved', moved, serverFramePoint(CELL, 60.4, 110, 20)]] as const) {
      for (let i = 0; i < MAX_UNASKED_EVENTS + 2; i++) g.blip(p);
      expect(g.unasked(), name).toHaveLength(MAX_UNASKED_EVENTS);
    }
    expect(stale.unasked()[0]).toMatchObject({ dist: 0, mtsDist: 54 });
  });
});

describe('launch-filter.sh: a forced position restating an unfinished teleport\'s arrival', () => {
  it('drops the real page event, through the bridge', () => {
    const { clock, unasked, arrive, blip } = rig();
    arrive(); clock.t += 3500; blip();
    expect(unasked()[0].tp.hidden).toBe(false);
    const line = logLine(unasked()[0]);
    expect(line).toContain(' via="blip" dist=0 dz=0 ');
    expect(filter([line])).toBe('');
  });

  it('keeps a forced position that moved the player, came with the teleport finished, followed our own stale MoveToState, or found us still Hidden', () => {
    const moved = rig();
    moved.arrive(); moved.clock.t += 3500; moved.blip(serverFramePoint(CELL, 60.4, 110, 20));
    const up = rig();
    up.arrive(); up.clock.t += 3500; up.blip(serverFramePoint(CELL, 60, 110, 20.3));
    const done = rig();
    done.arrive(); done.r.loginCompleteSent('anim'); done.clock.t += 3500; done.blip();
    const stale = rig('ac1999');
    stale.arrive();
    stale.r.positionSent(serverFramePoint(CELL, 6, 110, 20), { cell: CELL, kind: 'mts', contact: true, origin: 'event', motion: 'f' });
    stale.r.positionSent(HERE, { cell: CELL, kind: 'ap', contact: true });
    stale.blip();
    // Still Hidden (the AC1999 server's forced position right after its PlayerTeleport): not this server's doing.
    const hidden = rig('ac1999');
    hidden.r.ownHidden(true);
    hidden.arrive(); hidden.clock.t += 300; hidden.blip();
    expect(hidden.unasked()[0]).toMatchObject({ dist: 0, mtsDist: 0, tp: { lcOwed: true, hidden: true } });
    for (const [name, g] of [['moved', moved], ['up', up], ['done', done], ['stale', stale], ['hidden', hidden]] as const) {
      const line = logLine(g.unasked()[0]);
      expect(filter([line]), name).toContain('outcome="portal_unasked_move"');
    }
  });
});
