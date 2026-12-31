/**
 * AGENT.burden-warning + AGENT.attack-idle-near (2026-12-19).
 *
 * - A buy, a loot or a pick-up that takes your burden over 100% says so on its answer, with what it costs. The cost is
 *   the servers' own rule: ACE EncumbranceSystem.GetBurdenMod (1 below 100%, 2 − burden to 200%, 0 from there) on run,
 *   jump and Melee / Missile Defense, and no more into the pack past 300%; the GDLE family (the AC1999 server included)
 *   has the same three (Calc_BurdenMod, CalculateLoadImpactOnDefense, RefuseIfOverloaded at 3.0). ac_attack says it
 *   while it lasts.
 * - ac_attack names the monsters not in the fight yet within 20 m of you or of the target: name, count, distance.
 *
 * Driven through the real AgentApi (its tool surface) on the fake host.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import type { AgentItem, AgentResult } from '../packages/renderer/src/agent/types.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

async function settle<T>(api: AgentApi, host: FakeHost, p: Promise<T>, ms: number): Promise<T | null> {
  let out: T | null = null;
  let done = false;
  void p.then((x) => { out = x; done = true; });
  for (let t = 0; t < ms && !done; t += 100) { run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
  return out;
}

describe('what burden over 100% costs, by the servers\' rule', () => {
  it('nothing at or under 100%; (200% − burden) to 200%; zero from there', () => {
    expect(AgentApi.burdenCostText(30)).toBeNull();
    expect(AgentApi.burdenCostText(100)).toBeNull();
    expect(AgentApi.burdenCostText(112)).toMatch(/Melee and Missile Defense by \(200% − burden\): ×0\.88 now, ×0 at 200%; past 300% nothing more can be picked up/);
    expect(AgentApi.burdenCostText(150)).toMatch(/×0\.50 now/);
    expect(AgentApi.burdenCostText(240)).toMatch(/×0\.00 now; past 300%/);
  });
});

describe('a pick-up, a buy and an attack say the burden', () => {
  let host: FakeHost;
  let api: AgentApi;
  let burden = 90;
  const APPLE = 0x80004001, VENDOR = 0x7a7b4003, RAT = 0x80004010;
  type Surface = { pickUp: (t: unknown) => Promise<AgentResult>; buy: (i: unknown, n?: unknown, v?: unknown) => Promise<AgentResult>; attack: (t: unknown) => AgentResult };
  const surface = (): Surface => api.surface() as unknown as Surface;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    burden = 90;
    host.burdenPercent = () => burden;
    host.me.pyreals = 500;
    api = new AgentApi(host);
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  const dropApple = (): void => {
    host.add({ guid: APPLE, name: 'Apple', itemType: 0x20, objectDescFlags: 0, x: host.me.x + 1, y: host.me.y, z: host.me.z });
  };
  const pickUpAdds = (to: number): void => {
    host.pickUp = (g) => { host.sent.push(`pickup ${g.toString(16)}`); host.objs.delete(g); host.inv = [...host.inv, { guid: g, name: 'Apple', where: 'main pack' } as AgentItem]; burden = to; return true; };
  };

  it('a pick-up that crosses 100%: one line, was and now, and the cost', async () => {
    dropApple();
    pickUpAdds(112);
    const r = (await settle(api, host, surface().pickUp(APPLE), 30_000))!;
    expect(r.ok, r.message).toBe(true);
    expect(r.message).toMatch(/\n {2}BURDEN now 112% \(was 90%\): over 100% the server scales your running and jumping .* ×0\.88 now/);
    expect(r.message.match(/BURDEN/g)).toHaveLength(1);
  });

  it('one that stays under 100%, or that was over it already: the answer as it was', async () => {
    dropApple();
    pickUpAdds(99);
    expect((await settle(api, host, surface().pickUp(APPLE), 30_000))!.message).not.toMatch(/BURDEN/);
    burden = 120;
    host.inv = [];
    dropApple();
    pickUpAdds(125);
    expect((await settle(api, host, surface().pickUp(APPLE), 30_000))!.message).not.toMatch(/BURDEN/);
  });

  it('a buy that crosses it says so too', async () => {
    host.add({ guid: VENDOR, name: 'Peddler', itemType: 0x10, objectDescFlags: 0x200, x: host.me.x, y: host.me.y + 2, z: host.me.z });
    host.vendorOpen = { name: 'Peddler', guid: VENDOR, currency: 'Pyreals', items: [{ guid: 0x90000001, name: 'Arrow', price: 3 }] };
    host.vendorBuy = (g, n) => { host.sent.push(`buy ${g.toString(16)} x${n}`); host.inv = [...host.inv, { guid: 0x80004002, name: 'Arrow', where: 'main pack', stack: n } as AgentItem]; host.me.pyreals! -= 3 * n; burden = 131; return true; };
    const r = (await settle(api, host, surface().buy('Arrow', 100), 30_000))!;
    expect(r.ok, r.message).toBe(true);
    expect(r.message).toMatch(/bought 100 Arrow for 300 pyreals[\s\S]*BURDEN now 131% \(was 90%\): .*×0\.69 now/);
  });

  it('a buy that would cross it is held once, with how many fit; asked again it goes through (AGENT.buy-burden-before)', async () => {
    host.add({ guid: VENDOR, name: 'Peddler', itemType: 0x10, objectDescFlags: 0x200, x: host.me.x, y: host.me.y + 2, z: host.me.z });
    host.vendorOpen = { name: 'Peddler', guid: VENDOR, currency: 'Pyreals', items: [{ guid: 0x90000001, name: 'Taper', price: 1, burden: 5 }] };
    (host as unknown as { burdenCapacity: () => number }).burdenCapacity = () => 1000;
    host.vendorBuy = (g, n) => { host.sent.push(`buy ${g.toString(16)} x${n}`); host.inv = [...host.inv, { guid: 0x80004002 + host.inv.length, name: 'Taper', where: 'main pack', stack: n } as AgentItem]; host.me.pyreals! -= n; burden += n * 5 / 10; return true; };
    const buys = (): number => host.sent.filter((s) => s.startsWith('buy ')).length;
    const held = (await settle(api, host, surface().buy('Taper', 100), 30_000))!;
    expect(held.ok).toBe(false);
    expect(held.message).toMatch(/nothing bought yet: 100 Taper would take your burden from 90% to about 140%: .*Up to 20 keep you at 100% or under\. To buy them anyway, send the same buy again/);
    expect(buys()).toBe(0);
    const yes = (await settle(api, host, surface().buy('Taper', 100), 30_000))!;
    expect(yes.message).toMatch(/bought 100 Taper[\s\S]*BURDEN now 140%/);
    expect(buys()).toBe(1);
    // What fits, and what is over 100% already, is never held.
    burden = 90;
    expect((await settle(api, host, surface().buy('Taper', 20), 30_000))!.message).toMatch(/bought 20 Taper/);
    burden = 120;
    expect((await settle(api, host, surface().buy('Taper', 20), 30_000))!.message).toMatch(/bought 20 Taper/);
  });

  it('ac_attack says it while you are over 100%, and not under', () => {
    host.add({ guid: RAT, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x, y: host.me.y + 3, z: host.me.z, level: 5 });
    expect(surface().attack(RAT).message).not.toMatch(/BURDEN/);
    api.stopMoving();
    burden = 140;
    const r = surface().attack(RAT);
    expect(r.ok, r.message).toBe(true);
    expect(r.message).toMatch(/\n {2}BURDEN 140%: over 100% the server scales .*×0\.60 now/);
  });
});

describe('ac_attack names the monsters not in the fight yet', () => {
  let host: FakeHost;
  let api: AgentApi;
  const TARGET = 0x80005001;
  const mob = (guid: number, name: string, dx: number, dy: number, extra: Record<string, unknown> = {}): void => {
    host.add({ guid, name, itemType: 0x10, objectDescFlags: 0x10, x: host.me.x + dx, y: host.me.y + dy, z: host.me.z, level: 6, ...extra });
  };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    api = new AgentApi(host);
    host.me.combatMode = 'missile';
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('within 20 m of you or of the target: name, count and distance from the nearer of the two', () => {
    mob(TARGET, 'Drudge Skulker', 0, 40);
    mob(0x80005002, 'Drudge Skulker', 0, 50); // 10 m from the target
    mob(0x80005003, 'Drudge Skulker', 12, 40); // 12 m from the target
    mob(0x80005004, 'Mite Scamp', -8, 0); // 8 m from you
    mob(0x80005005, 'Mite Scamp', 0, 90); // 50 m from the target: not near
    const r = api.attack(TARGET);
    expect(r.ok, r.message).toBe(true);
    const line = r.message.split('\n').find((l) => /NOT IN THE FIGHT YET/.test(l))!;
    expect(line).toMatch(/within 20 m of you or of Drudge Skulker: 3 monsters: /);
    expect(line).toMatch(/Mite Scamp \(8 m from you\)/);
    expect(line).toMatch(/Drudge Skulker ×2 \(10 m from it, 12 m from it\)/);
    expect(line).not.toMatch(/50 m/);
  });

  it('none near, or the ones near are already in the fight or far below your level: no line', () => {
    mob(TARGET, 'Drudge Skulker', 0, 40);
    mob(0x80005005, 'Mite Scamp', 0, 90);
    expect(api.attack(TARGET).message).not.toMatch(/NOT IN THE FIGHT YET/);
    api.stopMoving();
    // In a combat stance (awake: ACE's Monster.Sleep sets NonCombat), and one coming at you.
    mob(0x80005006, 'Mite Scamp', 6, 0, { combatStance: true });
    mob(0x80005007, 'Mite Scamp', -6, 0, { seeks: { guid: host.me.guid, kind: 'move' } });
    // Under half your level: no threat (trivialFoe).
    host.me.level = 30;
    mob(0x80005008, 'Rabbit', 0, -5, { level: 2 });
    run(api, host, 500);
    expect(api.attack(TARGET).message).not.toMatch(/NOT IN THE FIGHT YET/);
  });

  it('a refused attack carries no such line', () => {
    const r = api.attack('Nothing Here');
    expect(r.ok).toBe(false);
    expect(r.message).not.toMatch(/NOT IN THE FIGHT YET|BURDEN/);
  });
});
