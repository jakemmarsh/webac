/**
 * TELEM.unasked-move-own-recall — tools/monitor/launch-filter.sh drops a short PlayerTeleport that came under 60 s
 * after the page's own recall request (`recallMs`) or its player's death (`diedMs`): the recall or the death landing
 * within 50 m of where the player stood (prod 2026-12-21: three `tp` 13.8-18.2 m into a cell holding a Life Stone).
 * Every other portal_unasked_move stays. Real page events (PortalUseReporter) through the bridge's sanitizer and log
 * format (sanitizeClientPortal, formatLogLine), rendered as tools/aws-logs.sh does, through the real filter.
 * tools/monitor is private, so the public export drops this test.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { formatLogLine, type LogFields } from '../services/ws-tcp-bridge/src/log.js';
import { sanitizeClientPortal } from '../services/ws-tcp-bridge/src/clientWorld.js';
import { PortalUseReporter, serverFramePoint, type UnaskedMoveVia } from '../packages/renderer/src/telemetry/PortalUseReporter.js';
import { GameActionType } from '../packages/network/src/GameActionType.js';

const FILTER = path.join(__dirname, '..', 'tools', 'monitor', 'launch-filter.sh');
const NEAR = 0x01ac011b;
const LS = 0x01ac011f;

function renderLikeAwsLogs(event: string, fields: LogFields): string {
  const obj = JSON.parse(formatLogLine('info', event, fields, new Date('2026-12-21T14:21:53Z'))) as Record<string, unknown>;
  const val = (v: unknown) => (typeof v === 'boolean' ? String(v) : v === null ? 'null' : JSON.stringify(v));
  return `2026-12-21T14:21:53.000Z [${String(obj.level).toUpperCase()}]  ${Object.entries(obj).filter(([k]) => k !== 'level').map(([k, v]) => `${k}=${val(v)}`).join(' ')}`;
}

function filter(lines: string[]): string {
  return execFileSync('bash', [FILTER], { input: `${lines.join('\n')}\n`, env: { ...process.env, MONITOR_OWN_IPS: '192\\.0\\.2\\.1' } }).toString();
}

/** The bridge's log line for an unasked move `ms` after a recall request and / or a death (null: neither happened). */
function line(o: { via: UnaskedMoveVia; recallMs?: number | null; diedMs?: number | null; useMs?: number | null }): string {
  const clock = { t: 1_000_000 };
  const bodies: string[] = [];
  const r = new PortalUseReporter({
    endpoint: 'http://x/client-preworld', build: 'b1', trace: '0123456789abcdef',
    era: () => 'eor', server: () => 'someworld', now: () => clock.t, snapshot: () => null,
    send: (_url, body) => { bodies.push(body); },
  });
  r.reset();
  r.loginCompleteSent();
  r.positionSent(serverFramePoint(NEAR, 100, 60, 6), { cell: NEAR, kind: 'ap', contact: true });
  const end = clock.t + Math.max(o.recallMs ?? 0, o.diedMs ?? 0, o.useMs ?? 0);
  const at = (ms: number | null | undefined, f: () => void): void => { if (ms !== null && ms !== undefined) { clock.t = end - ms; f(); } };
  // Oldest first, so the clock only runs forward.
  const steps: Array<[number | null | undefined, () => void]> = [
    [o.recallMs, () => r.actionSent(GameActionType.TeleToLifestone)],
    [o.diedMs, () => r.tick({ serverWalking: false, playerMoving: false, dead: true })],
    [o.useMs, () => r.actionSent(GameActionType.Use, 0x80001234)],
  ];
  steps.sort((a, b) => (b[0] ?? -1) - (a[0] ?? -1));
  for (const [ms, f] of steps) at(ms, f);
  clock.t = end;
  const to = serverFramePoint(LS, 114, 60, 6);
  if (o.via === 'tp') { r.teleported(); clock.t += 4000; }
  r.serverMoved(o.via, to, { indoors: true, cell: LS, airborne: false, animAirborne: false });
  const kept = sanitizeClientPortal(JSON.parse(bodies[bodies.length - 1]));
  expect(kept).toMatchObject({ outcome: 'portal_unasked_move', via: o.via, recallMs: o.recallMs ?? null, diedMs: o.diedMs ?? null, useMs: o.useMs ?? null });
  return renderLikeAwsLogs('client_world', { ip: '198.51.100.7', ...(kept as unknown as LogFields) });
}

describe('launch-filter.sh: an unasked move that is the player\'s own recall or death', () => {
  it('drops a short teleport under 60 s after a recall request or a death', () => {
    for (const l of [
      line({ via: 'tp', recallMs: 0 }),
      line({ via: 'tp', recallMs: 15_300 }),
      line({ via: 'tp', recallMs: 59_999 }),
      line({ via: 'tp', diedMs: 4100 }),
      line({ via: 'tp', diedMs: 59_999 }),
      line({ via: 'tp', recallMs: 240_000, diedMs: 3000 }),
      line({ via: 'tp', recallMs: 15_300, useMs: 90_000 }),
    ]) expect(filter([l]), l).toBe('');
  });

  it('keeps one with neither, one 60 s or more after, one with only a Use before it, and every blip / recreate', () => {
    for (const l of [
      line({ via: 'tp' }),
      line({ via: 'tp', recallMs: 60_000 }),
      line({ via: 'tp', recallMs: 240_000 }),
      line({ via: 'tp', diedMs: 60_000 }),
      line({ via: 'tp', diedMs: 3_600_000 }),
      line({ via: 'tp', useMs: 700 }),
      line({ via: 'tp', recallMs: 100_000, diedMs: 100_000, useMs: 5 }),
      line({ via: 'blip', recallMs: 15_300 }),
      line({ via: 'blip', diedMs: 4100 }),
      line({ via: 'recreate', recallMs: 15_300 }),
      line({ via: 'recreate', diedMs: 4100 }),
    ]) expect(filter([l]), l).toContain('outcome="portal_unasked_move"');
  });

  it('TELEM.unasked-move-landing: the landing and the last send near it are inside the 700 characters the filter prints', () => {
    // Prod-length ids: a uuid server id, a 40-character build, an IPv6 address.
    const l = line({ via: 'tp' })
      .replace('ip="198.51.100.7"', 'ip="2001:0db8:0000:0000:0000:0000:0000:0001"')
      .replace('server="someworld"', `server="${'a'.repeat(36)}"`).replace('build="b1"', `build="${'b'.repeat(40)}"`)
      .replace('sentNearMs=null sentNearDist=null', 'sentNearMs=86400000 sentNearDist=0.9');
    expect(l.length).toBeGreaterThan(900);
    expect(filter([l])).toContain(' land=[114,60,6] sentNearMs=86400000 sentNearDist=0.9 ');
  });
});
