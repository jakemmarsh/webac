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

const TEXT_CANVASES = path.join(__dirname, '..', 'tools', 'monitor', 'text-canvases.py');
function textCanvasFindings(lines: string[], args: string[] = []): string[] {
  return execFileSync('python3', [TEXT_CANVASES, ...args], { input: `${lines.join('\n')}\n` }).toString().split('\n').filter(Boolean);
}
/** One trace's beats with the given text-canvas readings (now, peak since the previous beat). */
function beatsWith(trace: string, readings: Array<[number, number]>): WorldEvent[] {
  const events: WorldEvent[] = [];
  const clock = { t: 1000 };
  let i = 0;
  const r = new WorldReporter({
    endpoint: 'http://x/client-preworld', build: 'b1', trace, era: () => 'eor', server: () => 'coldeve',
    now: () => clock.t, send: (_u, b) => { events.push(JSON.parse(b) as WorldEvent); },
  });
  r.setSources({
    screen: () => 'world', errors: () => 0,
    textCanvases: () => ({ tracked: 40_000, retired: 100, revived: 0, backed: readings[i][0] }),
    textCanvasPeak: () => readings[i++][1],
  });
  r.enteredWorld();
  for (let t = 0; t < RESOURCE_BEAT_VISIBLE_MS * readings.length; t += 1000) { clock.t += 1000; r.tick(); }
  return events.filter((e) => e.outcome === 'resource_beat');
}

describe('text-canvases.py and TELEM.text-canvas-counts', () => {
  it('a page holding 3000+ text canvases (now or at its peak) is a finding with its trace; a normal HUD is not', () => {
    const normal = beatsWith('1111111111111111', [[180, 240], [184, 2999]]).map(worldLine);
    const climbing = beatsWith('2222222222222222', [[900, 1200], [3000, 3000], [12_500, 12_700]]).map(worldLine);
    const storm = beatsWith('3333333333333333', [[190, 9000]]).map(worldLine);
    expect(climbing[1]).toMatch(/ textCanvases=3000 textCanvasPeak=3000 textCanvasesMade=40000 textCanvasesRetired=100 textCanvasesRevived=0 /);
    const out = textCanvasFindings([...normal, ...climbing, ...storm]);
    expect(out).toHaveLength(2); // one line per trace, its worst beat, worst first
    expect(out[0]).toMatch(/^FINDING text canvases >= 3000: trace="2222222222222222" .* beat=3 .*textCanvases=12500 textCanvasPeak=12700 /);
    expect(out[1]).toMatch(/^FINDING text canvases >= 3000: trace="3333333333333333" .*textCanvases=190 textCanvasPeak=9000 /);
    expect(out.join()).not.toContain('ip=');
    expect(textCanvasFindings(normal)).toEqual([]);
    expect(textCanvasFindings(normal, ['--min', '2999'])).toHaveLength(1);
    // The launch filter still treats every beat as routine: the finding has its own section in check.sh.
    expect(filter([...climbing, ...storm])).not.toContain('resource_beat');
  });
  it('a beat from an older page (no text-canvas fields) is never a finding', () => {
    const old = session().filter((e) => e.outcome === 'resource_beat').map(worldLine);
    expect(old.join()).not.toContain('textCanvases');
    expect(textCanvasFindings(old)).toEqual([]);
  });
});

/** One beat of one trace with the given text-canvas readings (TELEM.text-canvas-peak-source fields included). */
type Window = { settledPeak: number; loose: number | null; loosePeak: number | null; burst: number; burstAt: string | null; peakAt: string | null; looseAt?: string | null; looseAtPct?: number | null; collected?: number | null };
function beatWith(trace: string, now: number, peak: number, window: Window | null): string {
  const events: WorldEvent[] = [];
  const clock = { t: 1000 };
  const r = new WorldReporter({
    endpoint: 'http://x/client-preworld', build: 'b2', trace, era: () => 'eor', server: () => 'coldeve',
    now: () => clock.t, send: (_u, b) => { events.push(JSON.parse(b) as WorldEvent); },
  });
  r.setSources({
    screen: () => 'world', errors: () => 0,
    textCanvases: () => ({ tracked: 17_946, retired: 17_784, revived: 0, backed: now }),
    textCanvasPeak: () => peak,
    ...(window ? { textCanvasWindow: () => window } : {}),
  });
  r.enteredWorld();
  for (let t = 0; t < RESOURCE_BEAT_VISIBLE_MS; t += 1000) { clock.t += 1000; r.tick(); }
  return worldLine(events.filter((e) => e.outcome === 'resource_beat')[0]);
}

describe('text-canvases.py and TELEM.text-canvas-peak-source', () => {
  const quiet: Window = { settledPeak: 290, loose: 0, loosePeak: 3, burst: 3100, burstAt: 'automation-panel:vvs-text', peakAt: null };
  it('a one-task burst (raw peak 3328, settled peak 290) is not a finding; the same line from an older page still is', () => {
    const burst = beatWith('aaaaaaaaaaaaaaaa', 161, 3328, quiet);
    expect(burst).toMatch(/ textCanvases=161 textCanvasPeak=3328 .*textCanvasSettledPeak=290 textCanvasLoose=0 textCanvasLoosePeak=3 textCanvasBurst=3100 textCanvasBurstAt="automation-panel:vvs-text" /);
    expect(burst).not.toContain('textCanvasPeakAt'); // null: not on the line
    expect(textCanvasFindings([burst])).toEqual([]);
    // No settled peak on the line (a page from before the field): the raw peak decides, as it did.
    const old = beatWith('bbbbbbbbbbbbbbbb', 161, 3328, null);
    expect(old).not.toContain('textCanvasSettledPeak');
    const out = textCanvasFindings([burst, old]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/^FINDING text canvases >= 3000: trace="bbbbbbbbbbbbbbbb" .*textCanvases=161 textCanvasPeak=3328 /);
  });
  it('a real pile-up is never hidden: a settled peak, a live count or loose canvases past the line flag, with the owners', () => {
    const settled = beatWith('cccccccccccccccc', 400, 3328, { settledPeak: 3010, loose: 2, loosePeak: 2, burst: 40, burstAt: '#hud-chat:e0x1000004a', peakAt: 'p0x21000031:e0x10000048' });
    // The count held now decides whatever the settled peak says (it cannot be below it; a wrong line still flags).
    const live = beatWith('dddddddddddddddd', 3000, 3000, { settledPeak: 12, loose: 0, loosePeak: 0, burst: 0, burstAt: null, peakAt: null });
    const loose = beatWith('eeeeeeeeeeeeeeee', 1200, 1250, { settledPeak: 1250, loose: 1000, loosePeak: 1100, burst: 3, burstAt: null, peakAt: 'loose', looseAt: 'r:automation-panel:vvs-text', looseAtPct: 88, collected: 0 });
    const loosePeak = beatWith('ffffffffffffffff', 90, 1300, { settledPeak: 1300, loose: 4, loosePeak: 1000, burst: 3, burstAt: null, peakAt: 'loose' });
    const fine = beatWith('1212121212121212', 2999, 9000, { settledPeak: 2999, loose: 999, loosePeak: 999, burst: 8000, burstAt: '#game-hud:e0x100001c5', peakAt: '#game-hud:e0x100001c5' });
    const out = textCanvasFindings([settled, live, loose, loosePeak, fine]);
    expect(out).toHaveLength(4);
    expect(out[0]).toMatch(/^FINDING text canvases >= 3000: trace="cccccccccccccccc" .*textCanvases=400 textCanvasPeak=3328 textCanvasSettledPeak=3010 textCanvasPeakAt="p0x21000031:e0x10000048" textCanvasLoose=2 textCanvasLoosePeak=2 textCanvasBurst=40 textCanvasBurstAt="#hud-chat:e0x1000004a" /);
    expect(out[1]).toMatch(/^FINDING text canvases >= 3000: trace="dddddddddddddddd" .*textCanvases=3000 /);
    // TELEM.text-canvas-loose-source: the loose finding names who they were, their share, and what the collector freed.
    expect(out[3]).toMatch(/^FINDING text canvases loose >= 1000: trace="eeeeeeeeeeeeeeee" .*textCanvasPeakAt="loose" textCanvasLoose=1000 textCanvasLoosePeak=1100 textCanvasLooseAt="r:automation-panel:vvs-text" textCanvasLooseAtPct=88 textCanvasCollected=0 /);
    expect(out[2]).toMatch(/^FINDING text canvases loose >= 1000: trace="ffffffffffffffff" .*textCanvasLoose=4 textCanvasLoosePeak=1000 /);
    expect(out.join()).not.toContain('ip=');
    expect(out.join()).not.toContain('1212121212121212');
    for (const line of out) expect(line.length).toBeLessThan(800); // check.sh cuts a finding at 800 characters
    // The threshold moves the held count only; the launch filter still treats every beat as routine.
    expect(textCanvasFindings([fine], ['--min', '2999'])).toHaveLength(1);
    expect(filter([settled, live, loose, loosePeak, fine])).not.toContain('resource_beat');
  });
});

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
