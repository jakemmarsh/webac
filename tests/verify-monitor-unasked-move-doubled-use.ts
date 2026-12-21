/**
 * MON.unasked-move-doubled-use — tools/monitor/launch-filter.sh drops the second PlayerTeleport of a portal Use
 * the server answered twice (same spot, still hidden, the first arrival placed moments ago) and keeps every other
 * portal_unasked_move. Real bridge log lines (formatLogLine), rendered as tools/aws-logs.sh does, through the real filter.
 * tools/monitor is private, so the public export drops this test.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { formatLogLine, type LogFields } from '../services/ws-tcp-bridge/src/log.js';

const FILTER = path.join(__dirname, '..', 'tools', 'monitor', 'launch-filter.sh');

function renderLikeAwsLogs(event: string, fields: LogFields): string {
  const obj = JSON.parse(formatLogLine('info', event, fields, new Date('2026-12-21T07:24:11Z'))) as Record<string, unknown>;
  const val = (v: unknown) => (typeof v === 'boolean' ? String(v) : v === null ? 'null' : JSON.stringify(v));
  return `2026-12-21T07:24:11.000Z [${String(obj.level).toUpperCase()}]  ${Object.entries(obj).filter(([k]) => k !== 'level').map(([k, v]) => `${k}=${val(v)}`).join(' ')}`;
}

function filter(lines: string[]): string {
  return execFileSync('bash', [FILTER], { input: `${lines.join('\n')}\n`, env: { ...process.env, MONITOR_OWN_IPS: '192\\.0\\.2\\.1' } }).toString();
}

function unasked(o: { via: string; dist: number; placedMs: number | null; hidden: boolean }): string {
  return renderLikeAwsLogs('client_world', {
    ip: '198.51.100.7', outcome: 'portal_unasked_move', era: 'eor', server: 'ff2af6c8', trace: 'a2e2d9182267da36', build: '2bebd28d552c',
    via: o.via, dist: o.dist, dz: 0, sameBlock: true, indoors: true, transition: false,
    tp: { tpRecv: 12, tpPlaced: 11, lcSent: 11, lcOwed: true, tpMs: 0, placedMs: o.placedMs, lcMs: 98932, tpKind: 'other', hidden: o.hidden, ownState: 4211728 },
  });
}

describe('launch-filter.sh: an unasked move that is a doubled portal use', () => {
  it('drops a second teleport to the same spot while still in portal space', () => {
    expect(filter([unasked({ via: 'tp', dist: 0, placedMs: 39, hidden: true })])).toBe('');
    expect(filter([unasked({ via: 'tp', dist: 0, placedMs: 4999, hidden: true })])).toBe('');
  });
  it('keeps a teleport that moved the player, came out of portal space, or came long after the last arrival', () => {
    for (const line of [
      unasked({ via: 'tp', dist: 0.4, placedMs: 39, hidden: true }),
      unasked({ via: 'tp', dist: 21.3, placedMs: 39, hidden: true }),
      unasked({ via: 'tp', dist: 0, placedMs: 39, hidden: false }),
      unasked({ via: 'tp', dist: 0, placedMs: 5000, hidden: true }),
      unasked({ via: 'tp', dist: 0, placedMs: 98932, hidden: true }),
      unasked({ via: 'tp', dist: 0, placedMs: null, hidden: true }),
      unasked({ via: 'blip', dist: 0, placedMs: 39, hidden: true }),
    ]) expect(filter([line])).toContain('outcome="portal_unasked_move"');
  });
});
