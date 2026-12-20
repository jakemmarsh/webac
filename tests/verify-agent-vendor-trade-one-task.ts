/**
 * BUG.agent-vendor-trade-one-task (2026-12-19). ac_sell / ac_buy with the vendor far off answered "still in progress"
 * at the caller's deadline; the only task-done that followed was the use's own ("use: … window opened"), and whether
 * anything was sold or bought was told to no one (sometimes it had not been: the walk was cut off).
 *
 * The walk, the window and the trade are one task now: past the deadline, ONE task-done, the trade's own answer (what
 * was sold or bought, read from the pack and the purse, or that nothing was and why). A trade that answers its own call
 * in time raises none. Driven through the real AgentApi surface on the fake host.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import type { AgentItem, AgentResult } from '../packages/renderer/src/agent/types.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const VENDOR = 0x7a7b4003, GEM = 0x80003001, STOCK = 0x90000001, BOUGHT = 0x80003002;

async function settle<T>(api: AgentApi, host: FakeHost, p: Promise<T>, ms: number, each?: () => void): Promise<T | null> {
  let out: T | null = null;
  let done = false;
  void p.then((x) => { out = x; done = true; });
  for (let t = 0; t < ms && !done; t += 100) { each?.(); run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
  return out;
}

describe('a buy or sale with the vendor far off is one task with one answer', () => {
  let host: FakeHost;
  let api: AgentApi;
  type Surface = { sell: (i: unknown, n?: unknown, v?: unknown) => Promise<AgentResult>; buy: (i: unknown, n?: unknown, v?: unknown) => Promise<AgentResult>; sellList: (i: unknown[], n?: unknown, v?: unknown) => Promise<AgentResult> };
  const surface = (): Surface => api.surface() as unknown as Surface;
  const taskDones = (): string[] => api.eventsSince(0).filter((e) => e.type === 'task-done').map((e) => e.text);
  const place = (dist: number): void => { host.add({ guid: VENDOR, name: 'Peddler', itemType: 0x10, objectDescFlags: 0x200, x: host.me.x, y: host.me.y + dist, z: host.me.z }); };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    host.me.pyreals = 500;
    host.inv = [{ guid: GEM, name: 'Hematite', where: 'main pack', type: 'Gem', itemType: 0x800 } as AgentItem];
    const use0 = host.use;
    // A use within reach opens the window (ACE Vendor.ActOnUse → ApproachVendor).
    host.use = (g) => {
      const o = host.objs.get(g);
      if (o && g === VENDOR && Math.hypot(o.x - host.me.x, o.y - host.me.y) < 6) host.vendorOpen = { name: 'Peddler', guid: VENDOR, currency: 'Pyreals', items: [{ guid: STOCK, name: 'Arrow', price: 3 }] };
      return use0(g);
    };
    host.vendorSell = (g, n) => { host.sent.push(`sell ${g.toString(16)} x${n}`); host.inv = host.inv.filter((i) => i.guid !== g); host.me.pyreals! += 120; return true; };
    host.vendorBuy = (g, n) => { host.sent.push(`buy ${g.toString(16)} x${n}`); host.inv = [...host.inv, { guid: BOUGHT, name: 'Arrow', where: 'main pack', stack: n } as AgentItem]; host.me.pyreals! -= 3 * n; return true; };
    api = new AgentApi(host);
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('sell: one task-done, the sale\'s own answer with what the purse gained; none from the use that opened the window', async () => {
    place(150);
    const t0 = host.t;
    const r = (await settle(api, host, surface().sell(GEM, null, VENDOR), 180_000))!;
    expect(host.t - t0).toBeGreaterThan(AgentApi.VENDOR_LIST_LATE_MS);
    expect(r.ok, r.message).toBe(true);
    expect(r.message).toMatch(/^\(used Peddler to open its window\)\nsold Hematite for 120 pyreals/);
    expect(host.me.pyreals).toBe(620);
    const done = taskDones().filter((t) => !/^walking /.test(t));
    expect(done).toHaveLength(1);
    expect(done[0]).toMatch(/^sell: \(used Peddler to open its window\)\nsold Hematite for 120 pyreals/);
    expect(taskDones().some((t) => /^use: /.test(t))).toBe(false);
  });

  it('buy: the same, with what was paid and that it is in the pack', async () => {
    place(150);
    const r = (await settle(api, host, surface().buy('Arrow', 20, VENDOR), 180_000))!;
    expect(r.ok, r.message).toBe(true);
    expect(r.message).toMatch(/bought 20 Arrow for 60 pyreals/);
    const done = taskDones().filter((t) => !/^walking /.test(t));
    expect(done).toHaveLength(1);
    expect(done[0]).toMatch(/^buy: \(used Peddler to open its window\)\nbought 20 Arrow for 60 pyreals/);
  });

  it('several sold (items=): one task-done too', async () => {
    place(150);
    host.inv = [...host.inv, { guid: 0x80003005, name: 'Agate', where: 'main pack', type: 'Gem', itemType: 0x800 } as AgentItem];
    const r = (await settle(api, host, surface().sellList([GEM, 0x80003005], null, VENDOR), 180_000))!;
    expect(r.message).toMatch(/sold 2 of 2/);
    const done = taskDones().filter((t) => !/^walking /.test(t));
    expect(done).toHaveLength(1);
    expect(done[0]).toMatch(/^sell: /);
  });

  it('the walk cut off on the way: the answer and the one task-done say nothing was sold, and why; the purse is as it was', async () => {
    place(150);
    let cut = false;
    const t0 = host.t;
    const r = (await settle(api, host, surface().sell(GEM, null, VENDOR), 180_000, () => {
      if (!cut && host.t - t0 > 20_000) { cut = true; api.stopMoving(); }
    }))!;
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/^nothing sold: Peddler's window not opened: the walk there \(\d+ m still to go\) interrupted/);
    expect(host.me.pyreals).toBe(500);
    expect(host.inv.some((i) => i.guid === GEM)).toBe(true);
    expect(host.sent.some((s) => s.startsWith('sell '))).toBe(false);
    const done = taskDones().filter((t) => /^(sell|use): /.test(t));
    expect(done).toHaveLength(1);
    expect(done[0]).toMatch(/^sell: nothing sold: Peddler's window not opened: the walk there \(\d+ m still to go\) interrupted/);
  });

  it('a vendor beside you answers its own call: no task-done at all', async () => {
    place(3);
    const r = (await settle(api, host, surface().sell(GEM, null, VENDOR), 30_000))!;
    expect(r.ok, r.message).toBe(true);
    expect(taskDones().filter((t) => /^(sell|use|buy): /.test(t))).toEqual([]);
  });
});
