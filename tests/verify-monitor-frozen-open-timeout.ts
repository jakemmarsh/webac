/**
 * MON.frozen-open-timeout — tools/monitor/launch-filter.sh drops a resume's connect_failed whose socket-open timeout
 * fired minutes late on a hidden tab (the machine slept; the resume holds for a visible tab) and keeps every other
 * connect_failed. Real bridge log lines (formatLogLine), rendered as tools/aws-logs.sh does, through the real filter.
 * tools/monitor is private, so the public export drops this test.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { formatLogLine, type LogFields } from '../services/ws-tcp-bridge/src/log.js';

const FILTER = path.join(__dirname, '..', 'tools', 'monitor', 'launch-filter.sh');

function renderLikeAwsLogs(event: string, fields: LogFields): string {
  const obj = JSON.parse(formatLogLine('info', event, fields, new Date('2026-12-21T08:45:00Z'))) as Record<string, unknown>;
  const val = (v: unknown) => (typeof v === 'boolean' ? String(v) : v === null ? 'null' : JSON.stringify(v));
  return `2026-12-21T08:45:00.000Z [${String(obj.level).toUpperCase()}]  ${Object.entries(obj).filter(([k]) => k !== 'level').map(([k, v]) => `${k}=${val(v)}`).join(' ')}`;
}

function filter(lines: string[]): string {
  return execFileSync('bash', [FILTER], { input: `${lines.join('\n')}\n`, env: { ...process.env, MONITOR_OWN_IPS: '192\\.0\\.2\\.1' } }).toString();
}

function connectFailed(o: { screen: string; why: string; openMs: number; hidden: boolean }): string {
  return renderLikeAwsLogs('client_preworld', {
    ip: '198.51.100.7', outcome: 'connect_failed', era: 'eor', server: '26d9ec3d', trace: '40112790cb7d6738', build: 'fb6d6c7fed24',
    screen: o.screen, token: 'ID_NetError_CantSocket', pageMs: 458225, screenMs: 16224, lateMs: 6887, eid: '99669352186d',
    slowLine: 'answer', slowLineShownMs: 603155, why: o.why, openMs: o.openMs, hidden: o.hidden,
  });
}

describe('launch-filter.sh: a resume open timeout that fired late on a sleeping machine', () => {
  it('drops an open timeout 2 min or more late on a hidden resuming tab', () => {
    for (const openMs of [120000, 558159, 600000, 3600000]) {
      expect(filter([connectFailed({ screen: 'resuming', why: 'open_timeout', openMs, hidden: true })])).toBe('');
    }
  });
  it('keeps a timely timeout, a visible tab, another screen and another failure', () => {
    for (const line of [
      connectFailed({ screen: 'resuming', why: 'open_timeout', openMs: 15003, hidden: true }),
      connectFailed({ screen: 'resuming', why: 'open_timeout', openMs: 50737, hidden: true }),
      connectFailed({ screen: 'resuming', why: 'open_timeout', openMs: 119999, hidden: true }),
      connectFailed({ screen: 'resuming', why: 'open_timeout', openMs: 600000, hidden: false }),
      connectFailed({ screen: 'connecting', why: 'open_timeout', openMs: 600000, hidden: true }),
      connectFailed({ screen: 'resuming', why: 'open_failed', openMs: 600000, hidden: true }),
    ]) expect(filter([line])).toContain('outcome="connect_failed"');
  });
});

describe('launch-filter.sh: a login whose socket failed before it opened (UX.first-open-retry)', () => {
  const row = (outcome: string, trace: string, extra: LogFields = {}): string => renderLikeAwsLogs('client_preworld', {
    ip: '198.51.100.7', outcome, era: 'eor', server: '26d9ec3d', trace, build: 'fb6d6c7fed24', screen: 'connecting', ...extra,
  });
  const retry = (trace: string, count: number): string => row('login_retry', trace, { token: 'ID_NetError_CantSocket', count, retry: 'open_failed', openMs: 90, hidden: false });

  it('drops a retry that got in; keeps a spent login and a player who left during the wait', () => {
    expect(filter([retry('aaaaaaaaaaaaaaaa', 1), row('char_list', 'aaaaaaaaaaaaaaaa', { count: 1 })])).toBe('');
    const spent = filter([retry('bbbbbbbbbbbbbbbb', 1), retry('bbbbbbbbbbbbbbbb', 2),
      row('connect_failed', 'bbbbbbbbbbbbbbbb', { token: 'ID_NetError_CantSocket', why: 'open_failed', openMs: 90, hidden: false })]);
    expect(spent).toContain('outcome="connect_failed"');
    expect(filter([retry('cccccccccccccccc', 1)])).toContain('retry="open_failed"');
  });
});
