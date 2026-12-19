/**
 * TELEM.resource-beat — the monitor's launch filter treats `resource_beat`
 * lines as routine: a real bridge line (the page's WorldReporter event →
 * sanitizeClientWorld → formatLogLine), rendered as tools/aws-logs.sh does,
 * piped through the real tools/monitor/launch-filter.sh. The loss itself
 * still alerts through world_left / first_minute (contextRestored=false).
 *
 * Kept apart from verify-resource-beat.ts: tools/monitor is private, so the
 * public export drops a test that runs it.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { sanitizeClientWorld } from '../services/ws-tcp-bridge/src/clientWorld.js';
import { WorldReporter, RESOURCE_BEAT_VISIBLE_MS, type WorldEvent } from '../packages/renderer/src/telemetry/WorldReporter.js';
import { formatLogLine } from '../services/ws-tcp-bridge/src/log.js';

const FILTER = path.join(__dirname, '..', 'tools', 'monitor', 'launch-filter.sh');

function renderLikeAwsLogs(jsonLine: string): string {
  const obj = JSON.parse(jsonLine) as Record<string, unknown>;
  const val = (v: unknown) => (typeof v === 'boolean' ? String(v) : v === null ? 'null' : JSON.stringify(v));
  return `2026-12-19T00:00:00.000Z [${String(obj.level).toUpperCase()}]  ${Object.entries(obj).filter(([k]) => k !== 'level').map(([k, v]) => `${k}=${val(v)}`).join(' ')}`;
}
function worldLine(ev: WorldEvent): string {
  const w = sanitizeClientWorld(ev)!;
  const fields = Object.fromEntries(Object.entries(w).filter(([, v]) => v !== null));
  return renderLikeAwsLogs(formatLogLine('info', 'client_world', { ip: '198.51.100.7', ...fields }, new Date('2026-12-19T00:00:00Z')));
}
function filter(lines: string[]): string {
  return execFileSync('bash', [FILTER], { input: `${lines.join('\n')}\n`, env: { ...process.env, MONITOR_OWN_IPS: '192\\.0\\.2\\.1' } }).toString();
}

/** A 16 min session with an unrestored loss at the end: first_minute, an interval beat, a context_lost beat, world_left. */
function session(): WorldEvent[] {
  const events: WorldEvent[] = [];
  const clock = { t: 1000 };
  const r = new WorldReporter({
    endpoint: 'http://x/client-preworld', build: 'b1', trace: '9f8e7d6c5b4a3210', era: () => 'eor', server: () => 'coldeve',
    now: () => clock.t, send: (_u, b) => { events.push(JSON.parse(b) as WorldEvent); },
  });
  r.setSources({ screen: () => 'world', errors: () => 0, rendererState: () => ({ programs: 40, geometries: 900, textures: 2900 }) });
  r.enteredWorld();
  for (let t = 0; t < RESOURCE_BEAT_VISIBLE_MS + 60_000; t += 1000) { clock.t += 1000; r.tick(); }
  r.contextLostNow();
  clock.t += 30_000;
  r.left('closed_tab');
  return events;
}

describe('launch-filter.sh and TELEM.resource-beat', () => {
  it('beats are routine (interval and context_lost alike); the unrestored loss still alerts on world_left', () => {
    const evs = session();
    expect(evs.map((e) => e.outcome)).toEqual(['first_minute', 'resource_beat', 'resource_beat', 'world_left']);
    const lines = evs.map(worldLine);
    expect(lines[1]).toContain('outcome="resource_beat"');
    expect(lines[1]).toMatch(/why="interval" beat=1 pageMs=901000 sessionMs=900000 visibleMs=900000 textures=2900 geometries=900 programs=40 /);
    expect(lines[2]).toContain('why="context_lost"');
    const out = filter(lines);
    expect(out).not.toContain('resource_beat');
    expect(out).toContain('outcome="world_left"');
    expect(out).toContain('contextRestored=false');
  });
});
