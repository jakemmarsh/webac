/**
 * AGENT.hosted-wait-cap (2026-12-18) — ac_wait through the hosted connector was cut to 20 s whatever was asked,
 * while its description said "max 100": a 1.3 km walk took ten empty waits. The hosted wait now sleeps up to 60 s
 * (Claude gives a connector's tool call 240 s), the description says each path's own maximum, and a wait no longer
 * stands in the tab's line of acting calls. Acting calls still answer within 22 s; the local path keeps 100 s.
 */
import { describe, expect, it, vi } from 'vitest';
import { AC_WAIT_HOSTED_MAX_S, AC_WAIT_MAX_S, TOOLS, TOOL_CALLER, type ToolCaller } from '../tools/ac-agent/tools.ts';
import { HOSTED_CALL_MS, HOSTED_MAX_WAIT_MS, hostedCallDeadlineMs } from '../services/ws-tcp-bridge/src/mcpHttp.ts';
import { TabRelay } from '../packages/renderer/src/agent/relayTab.ts';
import { ClaudeControl } from '../packages/renderer/src/agent/claudeControl.ts';
import { HOSTED_GUIDE } from '../tools/ac-agent/hostedGuide.ts';

const wait = TOOLS.find((t) => t.name === 'ac_wait')!;

/** One ac_wait through a caller with this cap: what the page was asked, and the reply. */
async function runWait(timeout_s: number, maxWaitMs?: number): Promise<{ asked: unknown[]; deadline: number | undefined; text: string }> {
  let asked: unknown[] = [];
  let deadline: number | undefined;
  const c: ToolCaller = {
    notice: null, ...(maxWaitMs !== undefined ? { maxWaitMs } : {}),
    connection: () => ({ account: 'a', characters: 'any', tab: 'on', character: 'Jake', screen: 'world' }),
    call: async <T>(m: string, args: unknown[] = [], timeoutMs?: number) => { if (m === 'wait') { asked = args; deadline = timeoutMs; } return [] as T; },
  };
  const out = await TOOL_CALLER.run(c, () => wait.run({ timeout_s }));
  return { asked, deadline, text: out.text };
}

describe('ac_wait through the hosted connector', () => {
  it('the hosted cap is 60 s, well under Claude\'s 240 s per tool call, and the bridge uses it', () => {
    expect(AC_WAIT_HOSTED_MAX_S).toBe(60);
    expect(HOSTED_MAX_WAIT_MS).toBe(60_000);
    expect(HOSTED_MAX_WAIT_MS + 5000).toBeLessThan(240_000 / 2);
  });

  it('a 40 s wait sleeps 40 s; 100 s is cut to 60 s and the reply says so', async () => {
    const a = await runWait(40, HOSTED_MAX_WAIT_MS);
    expect(a.asked[1]).toBe(40_000);
    expect(a.deadline).toBe(45_000);
    expect(a.text).toBe('(nothing within 40 s)');
    const b = await runWait(100, HOSTED_MAX_WAIT_MS);
    expect(b.asked[1]).toBe(60_000);
    expect(b.text).toBe('(nothing within 60 s)\n(timeout_s=100 was cut to 60 s, the longest one wait runs: call ac_wait again to keep waiting)');
  });

  it('the local server is unchanged: 100 s, and 120 is cut to 100', async () => {
    expect(AC_WAIT_MAX_S).toBe(100);
    expect((await runWait(100)).asked[1]).toBe(100_000);
    const c = await runWait(120);
    expect(c.asked[1]).toBe(100_000);
    expect(c.text).toContain('timeout_s=120 was cut to 100 s');
  });

  it('the description names each path\'s maximum, and the guide says 60', () => {
    expect(wait.props.timeout_s.description).toContain('max 60 through the hosted connector, 100 on the local server');
    expect(HOSTED_GUIDE).toContain('timeout_s up to 60 per call');
    expect(HOSTED_GUIDE).toContain('Acting calls here answer within about 20 s');
  });

  it('the bridge lets a wait run its timeout; every other call still answers within 22 s', () => {
    expect(hostedCallDeadlineMs('wait', 65_000)).toBe(65_000);
    expect(hostedCallDeadlineMs('wait', 45_000)).toBe(45_000);
    expect(hostedCallDeadlineMs('wait', 500_000)).toBe(65_000);
    expect(hostedCallDeadlineMs('waitFor', 65_000)).toBe(65_000);
    expect(HOSTED_CALL_MS).toBe(22_000);
    expect(hostedCallDeadlineMs('walkTo', 120_000)).toBe(22_000);
    expect(hostedCallDeadlineMs('attack', 120_000)).toBe(22_000);
    expect(hostedCallDeadlineMs('observe')).toBe(22_000);
    expect(hostedCallDeadlineMs('appraise', 20_000)).toBe(20_000);
  });
});

describe('a wait in the tab', () => {
  it('runs beside the acting calls: an attack sent after a 60 s wait starts at once, and a wait behind a walk starts at once', async () => {
    vi.useFakeTimers();
    const sent: Array<{ agentResult: { id: number; ok: boolean; result?: unknown } }> = [];
    const order: string[] = [];
    const surface = {
      wait: (_f: unknown, ms: number) => new Promise((ok) => { order.push('wait start'); setTimeout(() => { order.push('wait end'); ok([]); }, ms); }),
      attack: () => { order.push('attack'); return { ok: true, message: 'attacking' }; },
      walkTo: () => new Promise((ok) => { order.push('walk start'); setTimeout(() => { order.push('walk end'); ok({ ok: true }); }, 10_000); }),
    };
    const r = new TabRelay((t) => sent.push(JSON.parse(t)), () => surface);
    r.on = true;
    const w = r.handle({ id: 1, method: 'wait', args: [{}, 60_000], deadlineMs: 65_000 });
    const a = r.handle({ id: 2, method: 'attack', args: [], deadlineMs: 22_000 });
    await vi.advanceTimersByTimeAsync(0);
    await a;
    expect(order).toEqual(['wait start', 'attack']);
    expect(sent.map((s) => s.agentResult.id)).toEqual([2]);
    // A walk in the line, then a wait: the wait is not held behind it (it starts before the walk has ended).
    const k = r.handle({ id: 3, method: 'walkTo', args: [], deadlineMs: 22_000 });
    const w2 = r.handle({ id: 4, method: 'wait', args: [{}, 5000], deadlineMs: 10_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect([...order].sort()).toEqual(['attack', 'wait start', 'wait start', 'walk start']);
    expect(order).not.toContain('walk end');
    await vi.advanceTimersByTimeAsync(60_000);
    await w; await k; await w2;
    // The 60 s wait answered its own (empty) result, not "still in progress".
    expect(sent.find((s) => s.agentResult.id === 1)!.agentResult).toEqual({ id: 1, ok: true, result: [] });
    vi.useRealTimers();
  });

  it('acting calls still run one at a time (unchanged)', async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    const surface = { walkTo: () => new Promise((ok) => { order.push('start'); setTimeout(() => { order.push('end'); ok({ ok: true }); }, 1000); }) };
    const r = new TabRelay(() => {}, () => surface);
    r.on = true;
    const a = r.handle({ id: 1, method: 'walkTo', args: [], deadlineMs: 5000 });
    const b = r.handle({ id: 2, method: 'walkTo', args: [], deadlineMs: 5000 });
    await vi.advanceTimersByTimeAsync(500);
    expect(order).toEqual(['start']);
    await vi.advanceTimersByTimeAsync(2000);
    await a; await b;
    expect(order).toEqual(['start', 'end', 'start', 'end']);
    vi.useRealTimers();
  });

  it('a wait is still Claude\'s call to the player\'s rules: refused while the player has control (unchanged)', async () => {
    let t = 100_000;
    const control = new ClaudeControl({ stopMoving: () => {}, pauseRoutine: () => {}, say: () => {} }, () => t);
    const sent: Array<{ agentResult: { id: number; ok: boolean; error?: string } }> = [];
    const r = new TabRelay((x) => sent.push(JSON.parse(x)), () => ({ wait: () => [], walkTo: () => ({ ok: true }) }), control, () => t);
    r.on = true;
    await r.handle({ id: 1, method: 'walkTo', args: [], deadlineMs: 1000 });
    t += 1000;
    control.playerInput();
    await r.handle({ id: 2, method: 'wait', args: [{}, 1000], deadlineMs: 6000 });
    expect(sent[1].agentResult.ok).toBe(false);
    expect(sent[1].agentResult.error).toMatch(/the player has taken control/);
  });
});
