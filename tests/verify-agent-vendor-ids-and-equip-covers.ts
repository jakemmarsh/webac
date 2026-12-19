/**
 * Two agent-play reports from an AC1999 archer (2026-12-19), each driven through the real AgentApi with a fake host.
 *
 * A. A vendor's stock gets new ids each time its window opens. ac_buy with an id from an earlier listing was "found
 *    again by its name" and bought the first item of that name: the 110-pyreal trade note for an id that had been the
 *    550 one. An id not in the open stock now buys nothing and lists what is on sale under that name; a name that fits
 *    several differing items refuses the same way. A current id, or a name that picks out one item, buys in one call.
 * B. ac_equip of greaves took off two-slot leggings that covered the same shins, unsaid: the server takes the piece
 *    off and says so after the wield's own answer. The answer now waits for the wear state and names what came off,
 *    all it covered, where it is, and the slots left bare.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import type { AgentItem, AgentResult } from '../packages/renderer/src/agent/types.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

async function settle<T>(api: AgentApi, host: FakeHost, p: Promise<T>, ms: number): Promise<T | null> {
  let out: T | null = null;
  let done = false;
  void p.then((x) => { out = x; done = true; });
  for (let t = 0; t < ms && !done; t += 100) { run(api, host, 100, { physics: false }); await Promise.resolve(); await Promise.resolve(); }
  return out;
}

describe('A. ac_buy: an id is only the item it names in the open stock', () => {
  let host: FakeHost;
  let api: AgentApi;
  const BANKER = 0x7a9b4020;
  const stock = (base: number): void => {
    host.vendorOpen = { name: 'Banker', guid: BANKER, currency: 'Pyreals', items: [
      { guid: base + 1, name: 'Trade Note', price: 110 },
      { guid: base + 2, name: 'Trade Note', price: 550 },
      { guid: base + 3, name: 'Trade Note', price: 1100 },
      { guid: base + 4, name: 'Scroll Case', price: 40 },
      { guid: base + 5, name: 'Arrow', price: 2 },
      { guid: base + 6, name: 'Arrow', price: 2 },
      { guid: base + 7, name: 'Frost Arrow', price: 9 },
    ] } as never;
  };
  const buys = (): string[] => host.sent.filter((x) => x.startsWith('buy'));
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    host.add({ guid: BANKER, name: 'Banker', itemType: 0x10, objectDescFlags: 0x200, x: 81, y: 20 });
    host.me.pyreals = 10_000;
    api = new AgentApi(host);
    stock(0x80007000);
    const vb = host.vendorBuy;
    host.vendorBuy = (g: number, n: number) => {
      const it = host.vendorOpen!.items.find((i) => i.guid === g)!;
      host.me.pyreals! -= it.price * n;
      host.inv = [...host.inv, { guid: 0x80009900 + host.sent.length, name: it.name, where: 'main pack', stack: n } as AgentItem];
      return vb(g, n);
    };
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('an id from an earlier opening buys nothing, and lists that name\'s items now with ids and prices', async () => {
    api.vendorView();
    stock(0x8000a000); // the window opened again: every id is new
    for (const go of [() => api.buyReported(0x80007002), async () => api.buy(0x80007002), () => api.buyReported('#80007002')]) {
      const r = (await settle(api, host, go(), 20_000))!;
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(/^Banker has no #80007002 in the stock now open: a vendor's stock gets new ids each time its window opens.*\(nothing was bought\)\. It was Trade Note then; on sale now under that name: #8000a001 Trade Note 110, #8000a002 Trade Note 550, #8000a003 Trade Note 1100\. Buy by one of these ids$/);
    }
    expect(buys()).toEqual([]);
    expect(host.me.pyreals).toBe(10_000);
  });

  it('a stale id whose item is the only one of its name is still not substituted: its id now is given', async () => {
    api.vendorView();
    stock(0x8000a000);
    const r = (await settle(api, host, api.buyReported(0x80007004), 20_000))!;
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/It was Scroll Case then; on sale now under that name: #8000a004 Scroll Case 40\. Buy by one of these ids$/);
    expect(buys()).toEqual([]);
  });

  it('an id never listed, and one whose item is no longer sold, say so', async () => {
    expect((await api.buyReported(0x80001234)).message).toMatch(/has no #80001234 in the stock now open: .*; ac_vendor lists the current ids$/);
    api.vendorView();
    stock(0x8000a000);
    host.vendorOpen!.items = host.vendorOpen!.items.filter((i) => i.name !== 'Scroll Case');
    expect((await api.buyReported(0x80007004)).message).toMatch(/It was Scroll Case then, and none of that name is on sale now; ac_vendor lists the current ids$/);
    expect(buys()).toEqual([]);
  });

  it('a name several differing items share is not picked from: refused, listed', async () => {
    for (const name of ['Trade Note', 'trade note', 'note']) {
      const r = (await settle(api, host, api.buyReported(name), 20_000))!;
      expect(r.ok, r.message).toBe(false);
      expect(r.message).toBe(`"${name}" fits 3 things Banker sells, which differ (nothing was bought): #80007001 Trade Note 110, #80007002 Trade Note 550, #80007003 Trade Note 1100. Buy by one of these ids`);
    }
    // A part of two different names.
    expect(api.buy('arr').message).toMatch(/^"arr" fits 3 things Banker sells, which differ .*#80007005 Arrow 2, #80007006 Arrow 2, #80007007 Frost Arrow 9/);
    expect(buys()).toEqual([]);
  });

  it('the opposite failure: a current id, a name of one item, an exact name over a longer one, and identical twins buy in one call', async () => {
    let r = (await settle(api, host, api.buyReported(0x80007002), 20_000))!;
    expect(r.ok, r.message).toBe(true);
    expect(r.message).toMatch(/^bought Trade Note for 550 pyreals/);
    r = (await settle(api, host, api.buyReported('#80007003'), 20_000))!;
    expect(r.message).toMatch(/^bought Trade Note for 1100 pyreals/);
    r = (await settle(api, host, api.buyReported('scroll'), 20_000))!;
    expect(r.message).toMatch(/^bought Scroll Case for 40 pyreals/);
    // "Arrow" is two rows of one name and price (one choice), and not Frost Arrow.
    r = (await settle(api, host, api.buyReported('Arrow', 3), 20_000))!;
    expect(r.message).toMatch(/^bought 3 Arrow for 6 pyreals/);
    r = (await settle(api, host, api.buyReported('frost'), 20_000))!;
    expect(r.message).toMatch(/^bought Frost Arrow for 9 pyreals/);
    expect(buys()).toEqual(['buy 80007002 x1', 'buy 80007003 x1', 'buy 80007004 x1', 'buy 80007005 x3', 'buy 80007007 x1']);
  });
});

describe('B. ac_equip says what the server took off, all it covered, and what is bare', () => {
  let host: FakeHost;
  let api: AgentApi;
  const LEGGINGS = 0x80003001, GREAVES = 0x80003002, HELM = 0x80003003, SOLLERETS = 0x80003004, BOOTS = 0x80003005;
  // EquipMask: UpperLegArmor 0x2000, LowerLegArmor 0x4000, HeadWear 0x1, FootWear 0x100.
  const worn = (guid: number, name: string, mask: number): AgentItem => ({ guid, name, where: 'equipped', type: 'Armor', slot: 'Worn', mask, validLocations: mask, itemType: 0x2 } as AgentItem);
  const item = (g: number): AgentItem => host.inv.find((i) => i.guid === g)!;
  /** The server's wield: the piece goes on; the one it displaces leaves `lateMs` after (its own message), or at once. */
  const server = (lateMs: number): void => {
    host.wield = (g) => {
      host.sent.push(`wield ${g.toString(16)}`);
      const it = item(g);
      const clash = host.inv.filter((i) => i.where === 'equipped' && ((i.mask ?? 0) & (it.validLocations ?? 0)));
      host.inv = host.inv.map((i) => (i.guid === g ? { ...i, where: 'equipped', mask: i.validLocations } as AgentItem : i));
      const off = (): void => { host.inv = host.inv.map((i) => (clash.some((c) => c.guid === i.guid) ? { ...i, where: 'main pack', mask: undefined } as AgentItem : i)); };
      if (lateMs) setTimeout(off, lateMs); else off();
      return true;
    };
  };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    host.inv = [
      worn(LEGGINGS, 'Leather Leggings', 0x6000), worn(HELM, 'Leather Cap', 0x1), worn(BOOTS, 'Leather Boots', 0x100),
      { guid: GREAVES, name: 'Leather Greaves', where: 'main pack', type: 'Armor', validLocations: 0x4000, itemType: 0x2 } as AgentItem,
      { guid: SOLLERETS, name: 'Sollerets', where: 'main pack', type: 'Armor', validLocations: 0x100, itemType: 0x2 } as AgentItem,
    ];
    // As the game's host: it says when the server has confirmed a wield, so the answer does not sit out a fixed wait.
    host.inventoryPending = () => false;
    api = new AgentApi(host);
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  for (const lateMs of [0, 600]) {
    it(`greaves over two-slot leggings (the take-off ${lateMs ? `${lateMs} ms after the wield's answer` : 'with the wield'}): named, with its slots, where it is, and the bare slot`, async () => {
      server(lateMs);
      const r = (await settle(api, host, api.equip(GREAVES), 30_000)) as AgentResult;
      expect(r.ok, r.message).toBe(true);
      expect(r.message.split('\n')[0]).toBe('equipped Leather Greaves (LowerLegArmor), taking off Leather Leggings #80003001 into your pack');
      expect(r.message).toContain('\n  (Leather Leggings #80003001 covered UpperLegArmor + LowerLegArmor and is in your main pack: UpperLegArmor is bare now)');
      expect(item(LEGGINGS).where).toBe('main pack');
      expect(host.sent.filter((x) => x.startsWith('wield'))).toEqual([`wield ${GREAVES.toString(16)}`]);
    });
  }

  it('a like-for-like swap leaves nothing bare: no bare line; a piece on a free slot takes nothing off', async () => {
    server(600);
    const swap = (await settle(api, host, api.equip(SOLLERETS), 30_000)) as AgentResult;
    expect(swap.message.split('\n')[0]).toBe('equipped Sollerets (FootWear), taking off Leather Boots #80003005 into your pack');
    expect(swap.message).not.toMatch(/bare now/);
    host.inv = host.inv.filter((i) => i.guid !== LEGGINGS);
    const free = (await settle(api, host, api.equip(GREAVES), 30_000)) as AgentResult;
    expect(free.ok, free.message).toBe(true);
    expect(free.message).not.toMatch(/taking off|bare now/);
  });

  it('a server that keeps both on (nothing came off) is not said to have taken anything off', async () => {
    host.wield = (g) => { host.inv = host.inv.map((i) => (i.guid === g ? { ...i, where: 'equipped', mask: i.validLocations } as AgentItem : i)); return true; };
    const r = (await settle(api, host, api.equip(GREAVES), 30_000)) as AgentResult;
    expect(r.ok, r.message).toBe(true);
    expect(r.message).not.toMatch(/taking off|bare now/);
    expect(item(LEGGINGS).where).toBe('equipped');
  });
});
