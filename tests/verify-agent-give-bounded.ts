/**
 * BUG.agent-give-unbounded-walk (live gate, Dark Majesty / ClassicACE CustomDM, 2026-12-06): the play-through's give to
 * a Sentry 44 m off, a Chick on the way, twice never answered inside the driver's 95 s ("give: no answer in 95 s"), and
 * once answered "couldn't get beside Sentry: stopped 43.7 m short: you're under attack". Every wait of a give was
 * bounded, but not the whole: the walk beside the recipient had no time limit (distance ÷ 3 m/s + 30 s, 60 s at least,
 * grown on re-plans), walked on through a lone trivial Chick's misses and nicks, then up to 17 s for a pending request
 * and 18 s for the answer: 60 + 17 + 18 = 95 s. The give now holds its walks to 40 s and itself to 80 s, and says it was
 * under attack; a pick-up's and a loot's walks (the same unbounded walk) are held to a use's 45 s.
 * Driven through the real AgentApi on the fake host (tests/_harness/agentFake.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import type { AgentResult } from '../packages/renderer/src/agent/types.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const SENTRY = 0x50002000;
const CHICK = 0x80003000;
const FLASK = 0x80001000;

async function settle<T>(api: AgentApi, host: FakeHost, p: Promise<T>, ms: number, each?: () => void): Promise<{ r: T | null; tookMs: number }> {
  let out: T | null = null;
  let done = false;
  const start = host.t;
  void p.then((x) => { out = x; done = true; });
  for (let t = 0; t < ms && !done; t += 100) { each?.(); run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
  return { r: out, tookMs: host.t - start };
}

describe('a give (and a pick-up) answers inside its own time while a walk under attack drags on', () => {
  let host: FakeHost;
  let api: AgentApi;
  let n = 0;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host.me.level = 10;
    host.wall = () => false;
    host.inv = [{ guid: FLASK, name: 'Empty Flask', where: 'main pack' }];
    host.add({ guid: SENTRY, name: 'Sentry', itemType: 0x10, objectDescFlags: 0, x: 80, y: 64 });
    host.add({ guid: CHICK, name: 'Chick', itemType: 0x10, objectDescFlags: 0x10, x: 81, y: 21, level: 1 });
    n = 0;
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  /** The body moves at `speed` m/s while W is held (the Chick at your heels, getting in the way), walls kept. */
  const slowBody = (speed: number): void => {
    host.physics = (dt: number) => {
      if (!host.keys.has('KeyW')) return;
      const step = (speed * dt) / 1000;
      const nx = host.me.x - Math.sin(host.me.yaw) * step, ny = host.me.y - Math.cos(host.me.yaw) * step;
      if (host.wall?.(nx, ny)) return;
      host.me.x = nx; host.me.y = ny;
    };
  };
  /** The Chick keeps at your side and swings every 2 s, missing (a miss never stops a walk: walkStoppingHit). */
  const chickSwings = (): void => {
    if (++n % 20) return;
    const c = host.objs.get(CHICK)!;
    c.x = host.me.x + 1; c.y = host.me.y;
    api.pushChat('Chick misses you.', 0x15);
  };

  it('the live gate\'s shape: a 44 m walk dragging through the Chick\'s swings, a pending request and no answer: under 80 s, saying so', async () => {
    // Before: the walk ran its 60 s, then 17 s for the pending request and 18 s for the answer, and the give
    // answered at 95.5 s, after the play-through's call had given up on it.
    slowBody(0.69);
    host.busy = () => true;
    let sent = false;
    host.give = () => { sent = true; return true; };
    const { r, tookMs } = await settle(api, host, api.give('Empty Flask', 'Sentry', null), 200_000, chickSwings);
    expect(r).not.toBeNull();
    expect(tookMs).toBeLessThanOrEqual(AgentApi.GIVE_MAX_MS);
    expect(r!.ok).toBe(false);
    expect(r!.attacked).toBe(true);
    // The give's first walk (past AgentApi.SERVER_WALK_FAR_M it walks up before sending) says "couldn't reach".
    expect(r!.message).toMatch(/^couldn't (?:get beside|reach) Sentry: the walk there took longer than 40 s and stopped 1[67]\.\d m short: you're under attack \(on you: Chick\)\. Fight back/);
    expect(sent).toBe(false);
    // The walk is stopped, not left running with nobody waiting for it.
    expect(host.keys.has('KeyW')).toBe(false);
    const x = host.me.x, y = host.me.y;
    run(api, host, 3000);
    expect(Math.hypot(host.me.x - x, host.me.y - y)).toBeLessThan(0.05);
  });

  it('a walk that gets there late leaves the answer its full wait: sent, and answered by 80 s', async () => {
    slowBody(1.1);
    host.busy = () => host.t < 70_000;
    let sentAt = -1;
    host.give = () => { sentAt = host.t; return true; };
    const { r, tookMs } = await settle(api, host, api.give('Empty Flask', 'Sentry', null), 200_000, chickSwings);
    expect(sentAt).toBeGreaterThan(0);
    // The pending request's wait is cut to what leaves the answer its 17 s (and the rest of it) inside the 80.
    expect(sentAt).toBeLessThanOrEqual(AgentApi.GIVE_MAX_MS - AgentApi.GIVE_ANSWER_MS - 1200 + 200);
    expect(tookMs).toBeLessThanOrEqual(AgentApi.GIVE_MAX_MS + 200);
    expect(r).toEqual({ ok: false, message: 'Sentry did not get your Empty Flask (no answer from the server in 17 s, and it is still in your pack: ac_inventory in a moment shows whether it went)' });
  });

  it('a give with time to spare is unchanged: walked up beside them, answered, no task-done', async () => {
    slowBody(4);
    host.give = () => { setTimeout(() => { host.inv = []; api.pushChat('You give Sentry Empty Flask.', 0x0); }, 500); return true; };
    const { r, tookMs } = await settle(api, host, api.give('Empty Flask', 'Sentry', null), 60_000);
    expect(r).toEqual({ ok: true, message: 'gave 1 Empty Flask to Sentry\n  You give Sentry Empty Flask.' });
    expect(tookMs).toBeLessThan(AgentApi.GIVE_LATE_MS);
  });

  it('a busy-refused give near the end of its time is not retried past it', async () => {
    slowBody(1.1);
    let sends = 0;
    host.busy = () => host.t < 50_000;
    host.give = () => { sends++; setTimeout(() => api.pushChat("Sentry is too busy to accept gifts right now.", 0x1a), 10_000); return true; };
    const { r, tookMs } = await settle(api, host, api.give('Empty Flask', 'Sentry', null), 200_000);
    expect(sends).toBe(1);
    expect(tookMs).toBeLessThanOrEqual(AgentApi.GIVE_MAX_MS);
    expect((r as AgentResult).message).toMatch(/^Sentry did not get your Empty Flask; the server said:\n {2}Sentry is too busy to accept gifts right now\./);
  });

  it('a pick-up round a wall whose walk drags under attack answers at a use\'s 45 s, not the walk\'s 60+', async () => {
    // A wall between you and the item: the planner walks you round it (the server's straight walk would stop at it).
    host.wall = (x, y) => y > 30 && y < 30.5 && x > 70 && x < 90;
    host.add({ guid: 0x80004000, name: 'Apple', itemType: 0x20, objectDescFlags: 0, x: 80, y: 50 });
    slowBody(0.3);
    const { r, tookMs } = await settle(api, host, api.pickUp('Apple'), 200_000, chickSwings);
    expect(tookMs).toBeLessThanOrEqual(AgentApi.USE_APPROACH_MS + 400);
    expect(r!.ok).toBe(false);
    expect(r!.message).toMatch(/^couldn't reach Apple: the walk there took longer than 45 s and stopped [\d.]+ m short: you're under attack \(on you: Chick\)/);
    expect(host.sent.filter((s) => s.startsWith('pickup'))).toEqual([]);
  });
});
