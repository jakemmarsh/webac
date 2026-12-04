/**
 * BUG.egress-cap-own-resume — tools/monitor/launch-filter.sh shows the takeover (session_superseded,
 * egress_superseded) and drops the superseded session's own session_close, which only repeats it.
 * Real bridge log lines (formatLogLine), rendered as tools/aws-logs.sh does, through the real filter.
 *
 * Kept apart from verify-bridge-supersede-own-session.ts: tools/monitor is private, so the public
 * export drops a test that runs it.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { formatLogLine, type LogFields } from '../services/ws-tcp-bridge/src/log.js';

const FILTER = path.join(__dirname, '..', 'tools', 'monitor', 'launch-filter.sh');

function renderLikeAwsLogs(event: string, fields: LogFields): string {
  const obj = JSON.parse(formatLogLine('info', event, fields, new Date('2026-12-03T19:13:38Z'))) as Record<string, unknown>;
  const val = (v: unknown) => (typeof v === 'boolean' ? String(v) : v === null ? 'null' : JSON.stringify(v));
  return `2026-12-03T19:13:38.000Z [${String(obj.level).toUpperCase()}]  ${Object.entries(obj).filter(([k]) => k !== 'level').map(([k, v]) => `${k}=${val(v)}`).join(' ')}`;
}

function filter(lines: string[]): string {
  return execFileSync('bash', [FILTER], { input: `${lines.join('\n')}\n`, env: { ...process.env, MONITOR_OWN_IPS: '192\\.0\\.2\\.1' } }).toString();
}

describe('launch-filter.sh: a page\'s resume superseding its own session', () => {
  it('keeps the takeover lines and drops the superseded session_close', () => {
    const sup = renderLikeAwsLogs('session_superseded', { session: 138, ip: '198.51.100.7', server: '1f069f0d', trace: '8c361060fdf2d9fb', by: 'same_trace', ageMs: 900_000, egressSession: '7-aabbccddeeff' });
    const egr = renderLikeAwsLogs('egress_superseded', { egressSession: '7-aabbccddeeff', world: '1f069f0d', slot: '10.0.0.5', realIpHash: 'ab', owner: 'other_process', ownerPid: 7 });
    const close = renderLikeAwsLogs('session_close', { session: 138, ip: '198.51.100.7', server: '1f069f0d', reason: 'superseded', trace: '8c361060fdf2d9fb', durationMs: 900_000, bytesFromServer: 99_999, dropped: 0 });
    const out = filter([sup, egr, close]);
    expect(out).toContain('event="session_superseded"');
    expect(out).toContain('event="egress_superseded"');
    expect(out).not.toContain('event="session_close"');
  });
});
