/**
 * The live gate's AC1999 vendor step (2026-12-07): the character had drifted 123 m from the Merchant and the agent's use
 * sent Use (0x36) from there, leaving the walk to the server. Every era's server gives that walk 15 s (AC1999
 * CUseEventData::SetupUse `_timeout = cur_time + 15.0`, CheckTimeout → WERROR_MOVED_TOO_FAR; ACE Player.CreateMoveToChain
 * defaultMoveToTimeout 15 s), and the 1999 server answered "You have moved too far!". Now the page walks you up first
 * when the target is past AgentApi.SERVER_WALK_FAR_M (one rule, ownWalkFirst, for use, use_on, pick-up, loot and give),
 * and a use the server still gives up on says so plainly. Driven through the real AgentApi on the fake host.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

async function settle<T>(api: AgentApi, host: FakeHost, p: Promise<T>, ms: number): Promise<T | null> {
  let out: T | null = null;
  let done = false;
  void p.then((x) => { out = x; done = true; });
  for (let t = 0; t < ms && !done; t += 100) { run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
  return out;
}

describe('agent actions at a far target walk there first (the server walks 15 s at most)', () => {
  let host: FakeHost;
  let api: AgentApi;
  const NPC = 0x7adb6001;
  const KIT = 0x80006002;
  const FELLOW = 0x50000099;
  const ITEM = 0x80006003;
  /** Distance from the body to `g` when each action was sent. */
  let sentFrom: Array<{ what: string; d: number }>;
  const dist = (g: number): number => { const o = host.objs.get(g)!; return Math.hypot(o.x - host.me.x, o.y - host.me.y); };
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host.wall = () => false;
    sentFrom = [];
    host.use = (g: number) => {
      host.sent.push(`use ${g.toString(16)}`);
      sentFrom.push({ what: 'use', d: dist(g) });
      // The NPC greets you once you're there (in reach), as the server answers on arrival.
      if (dist(g) <= 6) api.pushChat('Merchant Tirenia tells you, "Welcome to my shop."', 0x03);
      return true;
    };
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('the reach left to the server: half its 15 s run at your run rate, 30 m at least (and when the host can\'t say)', () => {
    // 15 s at walking pace (3.12 m/s) is 46.8 m; at a run rate of 1 (4 m/s) 60 m: the floor sits under both.
    expect(AgentApi.SERVER_WALK_FAR_M).toBeLessThan(15 * 3.12);
    expect(api.serverWalkReachM()).toBe(30);
    host.runRate = () => 1;
    expect(api.serverWalkReachM()).toBe(30);
    host.runRate = () => 2.65;
    expect(api.serverWalkReachM()).toBeCloseTo(79.5, 5);
    host.runRate = () => NaN;
    expect(api.serverWalkReachM()).toBe(30);
    // The live gate's 123 m: past what any run rate (at most (11 + 4) / 4 = 3.75) leaves to the server.
    host.runRate = () => 3.75;
    expect(api.serverWalkReachM()).toBeLessThan(123);
  });

  it('a fast runner leaves a 60 m use to the server; a slow one walks it first', async () => {
    host.add({ guid: NPC, name: 'Merchant Tirenia', itemType: 0x10, x: 80, y: 80 });
    host.runRate = () => 2.65;
    await settle(api, host, api.use(NPC), 30_000);
    expect(sentFrom[0].d).toBeGreaterThan(59);
    host.me.x = 80; host.me.y = 20; sentFrom = [];
    host.runRate = () => 1.2;
    await settle(api, host, api.use(NPC), 60_000);
    expect(sentFrom[0].d).toBeLessThan(4);
  });

  it('a use of an NPC 120 m off walks up to it first, then sends the Use from beside it', async () => {
    host.add({ guid: NPC, name: 'Merchant Tirenia', itemType: 0x10, x: 80, y: 140 });
    const r = (await settle(api, host, api.use(NPC), 90_000))!;
    expect(r).not.toBeNull();
    expect(sentFrom.length).toBe(1);
    expect(sentFrom[0].d).toBeLessThan(4);
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/Welcome to my shop/);
  });

  it('a use of an NPC 12 m off is sent at once: the server walks the short way, as a player clicking it', async () => {
    host.add({ guid: NPC, name: 'Merchant Tirenia', itemType: 0x10, x: 80, y: 32 });
    await settle(api, host, api.use(NPC), 30_000);
    expect(sentFrom.length).toBe(1);
    expect(sentFrom[0].d).toBeGreaterThan(11);
  });

  it('a use the server gives up on ("You have moved too far!", 0x498) says the server gave up on its walk', async () => {
    // 25 m off (under the threshold), and the server's walk never arrives: it cancels at 15 s.
    host.add({ guid: NPC, name: 'Merchant Tirenia', itemType: 0x10, x: 80, y: 45 });
    host.use = (g: number) => {
      host.sent.push(`use ${g.toString(16)}`);
      sentFrom.push({ what: 'use', d: dist(g) });
      api.pushChat('You have moved too far!', 0x00);
      api.pushWeenieError(0x0498);
      return true;
    };
    const r = (await settle(api, host, api.use(NPC), 30_000))!;
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/You have moved too far!/);
    expect(r.message).toMatch(/the server gave up on its walk to Merchant Tirenia: it walks you to what you use for at most 15 s, then cancels the use \("You have moved too far!"\); you are 25\.0 m from it\. ac_walk_to it first, then use it again from there/);
    // Not also the generic "the walk there didn't arrive" line.
    expect(r.message).not.toMatch(/didn't arrive/);
  });

  it('use_on at a fellow 60 m off walks up to them first, then sends the use-with-target', async () => {
    host.inv = [{ guid: KIT, name: 'Healing Kit', stack: 1 } as never];
    host.add({ guid: FELLOW, name: 'Claude Arcanist', itemType: 0x10, x: 80, y: 80 });
    host.useWithTarget = (s: number, t: number) => {
      host.sent.push(`usewith ${s.toString(16)} ${t.toString(16)}`);
      sentFrom.push({ what: 'usewith', d: dist(t) });
      api.pushChat('You heal Claude Arcanist for 12 points.', 0x00);
      return true;
    };
    const r = (await settle(api, host, api.useOnReported(KIT, FELLOW), 60_000))!;
    expect(r).not.toBeNull();
    expect(sentFrom).toHaveLength(1);
    expect(sentFrom[0].d).toBeLessThan(4);
  });

  it('a pick-up of an item lying 50 m off walks up to it first', async () => {
    host.add({ guid: ITEM, name: 'Apple', itemType: 0x20, x: 80, y: 70 });
    host.pickUp = (g: number) => {
      host.sent.push(`pickup ${g.toString(16)}`);
      sentFrom.push({ what: 'pickup', d: dist(g) });
      return true;
    };
    await settle(api, host, api.pickUp(ITEM), 60_000);
    expect(sentFrom).toHaveLength(1);
    expect(sentFrom[0].d).toBeLessThan(2.5);
  });
});
