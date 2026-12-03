/**
 * OBS.boot-page-left-progress — tools/monitor/launch-filter.sh drops a boot page_left from
 * a prerender nobody ever opened (prerendered=true shownMs=0; production trace
 * 333da82d74429f6b, 2026-11-25), and keeps every boot page_left from a page that was shown,
 * or that was hidden from the start without being a prerender. Real reporter bodies, the
 * bridge's real sanitizer and log line, rendered as tools/aws-logs.sh does, piped through
 * the real filter.
 *
 * Kept apart from verify-boot-page-left-progress.ts: tools/monitor is private, so the public
 * export drops a test that runs it.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { PreworldReporter, type PreworldEvent } from '../packages/renderer/src/telemetry/PreworldReporter.js';
import { sanitizeClientPreworld } from '../services/ws-tcp-bridge/src/clientPreworld.js';
import { formatLogLine } from '../services/ws-tcp-bridge/src/log.js';

const FILTER = path.join(__dirname, '..', 'tools', 'monitor', 'launch-filter.sh');

/** tools/aws-logs.sh's rendering: `<ts> [LEVEL]  key=<json value> …`, level dropped. */
function renderLikeAwsLogs(jsonLine: string): string {
  const obj = JSON.parse(jsonLine) as Record<string, unknown>;
  const val = (v: unknown) => (typeof v === 'boolean' ? String(v) : v === null ? 'null' : JSON.stringify(v));
  return `2026-11-25T19:13:38.000Z [${String(obj.level).toUpperCase()}]  ${Object.entries(obj).filter(([k]) => k !== 'level').map(([k, v]) => `${k}=${val(v)}`).join(' ')}`;
}

/** A boot page_left after `leftAtMs`, from a page that started prerendering / hidden and was shown at `shownAt` (null: never). */
function bootPageLeft(start: { prerendering: boolean; hidden: boolean }, shownAt: number | null, leftAtMs: number): string {
  const clock = { t: 0 };
  const vis = { ...start };
  const sent: PreworldEvent[] = [];
  const r = new PreworldReporter({
    endpoint: 'https://bridge.example/client-preworld', build: '219e3ba522db', era: () => 'eor', server: () => 'coldeve',
    screen: () => 'boot', now: () => clock.t, trace: '333da82d74429f6b',
    prerendering: () => vis.prerendering, hidden: () => vis.hidden,
    send: (_u, raw) => { sent.push(JSON.parse(raw) as PreworldEvent); },
  });
  r.bootStage('patch_download');
  for (clock.t = 1000; clock.t <= leftAtMs; clock.t += 1000) {
    if (shownAt !== null && clock.t >= shownAt) { vis.prerendering = false; vis.hidden = false; }
    r.tick();
  }
  clock.t = leftAtMs;
  r.pageLeft();
  const ev = sanitizeClientPreworld(sent.find(e => e.outcome === 'page_left'))!;
  const fields = Object.fromEntries(Object.entries(ev).filter(([, v]) => v !== null));
  return renderLikeAwsLogs(formatLogLine('info', 'client_preworld', { ip: '198.51.100.7', ...fields }, new Date('2026-11-25T19:13:38Z')));
}

function filter(lines: string[]): string {
  return execFileSync('bash', [FILTER], { input: `${lines.join('\n')}\n`, env: { ...process.env, MONITOR_OWN_IPS: '192\\.0\\.2\\.1' } }).toString();
}

describe('launch-filter.sh: a boot page_left from a page nobody saw', () => {
  it('drops a discarded prerender (prerendered=true shownMs=0)', () => {
    const line = bootPageLeft({ prerendering: true, hidden: true }, null, 25_269);
    expect(line).toMatch(/shownMs=0 prerendered=true/);
    expect(filter([line]).trim()).toBe('');
  });

  it('keeps a prerender that was opened, a background tab that was never a prerender, and a visitor who watched', () => {
    const opened = bootPageLeft({ prerendering: true, hidden: true }, 5_000, 40_000);
    const background = bootPageLeft({ prerendering: false, hidden: true }, null, 40_000);
    const visitor = bootPageLeft({ prerendering: false, hidden: false }, 0, 40_000);
    expect(opened).toMatch(/shownMs=35000 prerendered=true/);
    expect(background).toMatch(/shownMs=0/);
    expect(visitor).toMatch(/shownMs=40000/);
    const out = filter([opened, background, visitor]);
    expect(out.match(/outcome="page_left"/g)).toHaveLength(3);
  });
});

describe('launch-filter.sh: a boot_slow from a page hidden for most of it', () => {
  // Shape of trace b24816dccd0a24a7 (2026-11-25 20:03Z), address replaced.
  const slow = (pageMs: number, hiddenMs: number) =>
    `2026-11-25T20:03:41.988Z [INFO]  t="2026-11-25T20:03:41.988Z" event="client_preworld" ip="198.51.100.7" outcome="boot_slow" era="eor" trace="b24816dccd0a24a7" build="40de721fae69" screen="boot" pageMs=${pageMs} screenMs=17265 stage="side_tables" progress=100 doneKB=6538 totalKB=6538 cache="partial" stream=[{"scope":"all","ms":18795,"worldCacheMs":0,"phases":{"manifestMs":15614,"hiddenMs":${hiddenMs}}}]`;
  it('drops one with under 15 s of the page visible', () => {
    expect(filter([slow(20_856, 18_795)]).trim()).toBe('');
  });
  it('keeps one whose page was visible for longer', () => {
    expect(filter([slow(40_000, 18_795)])).toMatch(/boot_slow/);
    expect(filter([slow(20_856, 0)])).toMatch(/boot_slow/);
  });
});

describe('launch-filter.sh: a boot_slow from a page never on screen', () => {
  // Shape of trace 44430391f0f08c2b (2026-12-02 20:45Z), address replaced: the stream's hidden 4.2 s doesn't cover the 21 s page.
  const slow = (shown: string) =>
    `2026-12-02T20:45:12.000Z [INFO]  t="2026-12-02T20:45:12.000Z" event="client_preworld" ip="198.51.100.7" outcome="boot_slow" era="eor" trace="44430391f0f08c2b" build="14218e6444aa" screen="boot" pageMs=20858 screenMs=18279 stage="world_init" progress=100 cache="warm"${shown} stream=[{"scope":"all","ms":4191,"worldCacheMs":0,"phases":{"hiddenMs":4191,"prerenderMs":0}}]`;
  it('drops one with shownMs=0', () => {
    expect(filter([slow(' shownMs=0')]).trim()).toBe('');
  });
  it('keeps one from a page that was shown, and one from a build without shownMs', () => {
    expect(filter([slow(' shownMs=500')])).toMatch(/boot_slow/);
    expect(filter([slow('')])).toMatch(/boot_slow/);
  });
});

describe('launch-filter.sh: a Custom… bridge address whose socket never opened', () => {
  // Shapes of traces eb736c1f61d32079 (2026-11-27 02:46Z, open_failed) and a091d98e8838bdae (2026-11-26 21:37Z, open_timeout), address replaced.
  const failed = (server: string, why: string) =>
    `2026-11-27T02:46:14.383Z [INFO]  t="2026-11-27T02:46:14.383Z" event="client_preworld" ip="198.51.100.7" outcome="connect_failed" era="eor" server="${server}" trace="eb736c1f61d32079" build="410188f0ca8c" screen="connecting" token="ID_NetError_CantSocket" pageMs=18610 screenMs=0 eid="7bd0a281d34d" why="${why}" openMs=16 hidden=false`;
  it('drops open_failed / open_timeout on custom-bridge', () => {
    expect(filter([failed('custom-bridge', 'open_failed'), failed('custom-bridge', 'open_timeout')]).trim()).toBe('');
  });
  it('keeps the same failure on one of our worlds, and other custom-bridge reasons', () => {
    const out = filter([failed('26d9ec3d-9fbf-4fda-95f9-8d87e005ae3a', 'open_failed'), failed('custom-bridge', 'offline'), failed('custom-bridge', 'closed_before_login')]);
    expect(out.match(/outcome="connect_failed"/g)).toHaveLength(3);
  });
});
