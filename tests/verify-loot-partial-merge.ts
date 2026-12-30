/**
 * BUG.looted-pyreals-stay-in-corpse-window (JawnTide, 2026-12-30) — a pick-up merges onto your stack only as much as it
 * has room for (ItemHolder::AttemptMerge @ 005878f0; ACE Player_Inventory.DoHandleActionStackableMerge leaves the rest in
 * the corpse). 10 of 20 Pyreal onto a stack of 24,990 was reported as taken and the other 10 left behind.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import type { AgentItem } from '../packages/renderer/src/agent/types.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const CORPSE = 0x80005001, COINS = 0x80005002, RING = 0x80005003, MINE = 0x80005020;
let host: FakeHost;
let api: AgentApi;
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  host = new FakeHost();
  api = new AgentApi(host);
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

/** A corpse with 20 Pyreal and a ring; your own stack has room for `room`. */
async function loot(room: number): Promise<{ picks: number; message: string; carried: number; left: number }> {
  const mine = { guid: MINE, name: 'Pyreal', where: 'in your main pack', stack: 25_000 - room } as AgentItem;
  host.inv.push(mine);
  const inside = [{ guid: COINS, name: 'Pyreal', stack: 20 }, { guid: RING, name: 'Ring', stack: 1 }];
  host.add({ guid: CORPSE, name: 'Corpse of Bandit', objectDescFlags: 0x2000, x: 80, y: 22 });
  for (const it of inside) host.add({ guid: it.guid, name: it.name, itemType: 0x40, cell: 0 });
  host.use = (g) => { if (g === CORPSE) host.container = host.container ? null : { guid: g, items: inside }; return true; };
  let picks = 0;
  host.pickUp = (g) => {
    const it = inside.find((i) => i.guid === g)!;
    const fits = g === COINS ? Math.min(25_000 - mine.stack!, it.stack) : 0;
    if (g === COINS) picks++;
    if (fits > 0) { mine.stack! += fits; it.stack -= fits; }
    else { host.inv.push({ guid: g, name: it.name, where: 'in your main pack', stack: it.stack } as AgentItem); it.stack = 0; }
    if (!it.stack) inside.splice(inside.indexOf(it), 1);
    return true;
  };
  let message = '';
  void api.loot(CORPSE, null).then((r) => { message = r.message; });
  for (let t = 0; t < 20_000 && !message; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
  return { picks, message, carried: host.inv.filter((i) => i.name === 'Pyreal').reduce((n, i) => n + i.stack!, 0), left: inside.length };
}

describe('looting a stack your own has little room for', () => {
  it('the rest is picked too, and the pile counts once', async () => {
    const r = await loot(10);
    expect(r).toMatchObject({ picks: 2, carried: 25_010, left: 0 });
    expect(r.message).toMatch(/took 2: Pyreal, Ring/);
  });
  it('one pick when it all fits', async () => {
    expect(await loot(500)).toMatchObject({ picks: 1, carried: 24_520, left: 0 });
  });
  it('a full stack of yours: the pile comes as its own', async () => {
    expect(await loot(0)).toMatchObject({ picks: 1, carried: 25_020, left: 0 });
  });
});
