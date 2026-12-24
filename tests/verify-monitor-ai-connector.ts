/**
 * TOOL.monitor-ai-connector — tools/monitor/mcp-watch.py reads the bridge's own mcp_* lines (formatLogLine, rendered as
 * tools/aws-logs.sh does) and flags what a first-time AI user would hit. tools/monitor is private, so the public export
 * drops this test.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { formatLogLine, type LogFields } from '../services/ws-tcp-bridge/src/log.js';

const WATCH = path.join(__dirname, '..', 'tools', 'monitor', 'mcp-watch.py');
const line = (event: string, fields: LogFields): string => {
  const obj = JSON.parse(formatLogLine('info', event, fields, new Date('2026-12-24T21:00:00Z'))) as Record<string, unknown>;
  return `2026-12-24T21:00:00.000Z [INFO]  ${Object.entries(obj).filter(([k]) => k !== 'level').map(([k, v]) => `${k}=${typeof v === 'boolean' ? String(v) : JSON.stringify(v)}`).join(' ')}`;
};
const watch = (...lines: string[]): string[] => execFileSync('python3', [WATCH], { input: `${lines.join('\n')}\n` }).toString().trim().split('\n');
const findings = (...lines: string[]) => watch(...lines).filter((l) => l.startsWith('FINDING '));

describe('the monitor watches the AI connector', () => {
  it('a normal pairing and session is no finding, and is summed up', () => {
    const out = watch(line('mcp_pair_ask', { session: 5, app: 'claude' }), line('mcp_pair', { session: 5, ok: true }),
      line('mcp_connect', { app: 'claude', client: 'Anthropic/ClaudeAI' }), line('mcp_usage', { app: 'claude', calls: 72, failed: 4 }));
    expect(out).toEqual(['apps: claude (Anthropic/ClaudeAI) x1; asked 1, paired 1; calls: claude 72 (4 failed); refused by a no-automation world: 0']);
  });
  it('a failed pairing is a finding with its reason, unless the same session then paired', () => {
    const bad = line('mcp_pair', { session: 5, ok: false, why: 'log in first' });
    expect(findings(bad, line('mcp_pair', { session: 6, ok: true }))).toEqual(['FINDING mcp_pair 2026-12-24T21:00:00 session=5: log in first']);
    expect(findings(bad, line('mcp_pair', { session: 5, ok: true }))).toEqual([]);
  });
  it('apps turned away, limits, errors and an app whose calls mostly fail are findings', () => {
    expect(findings(line('mcp_register', { ok: false, hosts: 'chatgpt.com' }), line('mcp_authorize', { ok: false, error: 'invalid_target' }),
      line('mcp_oauth_limited', { route: '/oauth/register' }), line('mcp_error', { error: 'boom' }), line('mcp_usage', { app: 'chatgpt', calls: 20, failed: 9 }))).toHaveLength(5);
    expect(findings(line('mcp_usage', { app: 'chatgpt', calls: 5, failed: 5 }))).toEqual([]);
  });
  it('a world that forbids automation refusing an attach is the rule working; no connector lines print nothing', () => {
    const out = watch(line('mcp_attach', { session: 3, ok: false, reason: 'no-automation' }));
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('refused by a no-automation world: 1');
    expect(watch(line('client_world', { outcome: 'x' }))).toEqual(['']);
  });
});
