/**
 * AGENT.sell-all (2026-12-19) — ac_sell all=true: the loot sold across the vendors in view, one answer. An AC1999
 * archer sold a hunt's loot as ac_inventory filter=sell, an ac_vendor per shopkeeper to learn what it buys, and an
 * ac_sell items= each.
 *
 * It reuses the sale that was there: filter=sell's rule (format.ts isSellable) for what may be offered, a vendor's
 * window opened as any sale opens it, the client's own sell-list rule on the profile the server sent
 * (vendorSellRejectionReason: the merchandise ItemType mask of ApproachVendor), and one list sale per vendor.
 *
 * The opposite failure is pinned: nothing worn, protected or kept is ever in a sale; a vendor never opened is not
 * guessed at; nothing is traded through a fight.
 *
 * ItemType (ACE ItemType.cs): MeleeWeapon 0x1, Armor 0x2, Clothing 0x4, Jewelry 0x8, Food 0x20, Money 0x40, Misc 0x80,
 * MissileWeapon 0x100, Container 0x200, Gem 0x800, SpellComponents 0x1000, Key 0x4000, PromissoryNote 0x40000.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import type { AgentItem, AgentResult } from '../packages/renderer/src/agent/types.ts';
import { sellAllArgs, TOOL_BY_NAME } from '../tools/ac-agent/tools.ts';
import { defenderNotificationLine } from '../packages/renderer/src/ui/ServerMessageText.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const SMITH = 0x7a7b4001, TAILOR = 0x7a7b4002, GROCER = 0x7a7b4003;
const SWORD = 0x80003001, HELM = 0x80003002, SHIRT = 0x80003003, TROPHY = 0x80003004, RING = 0x80003005;
const WORN_SWORD = 0x80003010, BOW = 0x80003011, ARROWS = 0x80003012, KIT = 0x80003013, APPLE = 0x80003014, KEY = 0x80003015, GEM = 0x80003016,
  PEAS = 0x80003017, NOTE = 0x80003018, COINS = 0x80003019, PACK = 0x8000301a, DIRK = 0x8000301b, WORTHLESS = 0x8000301c, SPARE_BOW = 0x8000301d;

type SellAll = (o?: { match?: string; keep?: string; notes?: boolean; maxVendors?: number; dryRun?: boolean }) => Promise<AgentResult>;
type Shop = { name: string; guid: number; types: number; notes?: Array<{ guid: number; name: string; price: number }> };

async function settle<T>(api: AgentApi, host: FakeHost, p: Promise<T>, ms: number, each?: (t: number) => void): Promise<T | null> {
  let out: T | null = null;
  let done = false;
  void p.then((x) => { out = x; done = true; });
  for (let t = 0; t < ms && !done; t += 100) { each?.(t); run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
  return out;
}

describe('ac_sell all=true', () => {
  let host: FakeHost;
  let api: AgentApi;
  let sellAll: SellAll;
  let shops: Shop[];
  /** Every sale the server got: the vendor and the item ids. */
  let sales: Array<{ vendor: number; items: number[] }>;
  const loot = (): AgentItem[] => [
    { guid: SWORD, name: 'Iron Sword', where: 'main pack', itemType: 0x1, value: 300 },
    { guid: HELM, name: 'Iron Helm', where: 'main pack', itemType: 0x2, value: 200 },
    { guid: SHIRT, name: 'Linen Shirt', where: 'Sack', itemType: 0x4, value: 40 },
    { guid: TROPHY, name: 'Drudge Charm', where: 'main pack', itemType: 0x80, value: 25, stack: 3 },
    { guid: RING, name: 'Copper Ring', where: 'main pack', itemType: 0x8, value: 60 },
  ] as AgentItem[];
  const protectedItems = (): AgentItem[] => [
    { guid: WORN_SWORD, name: 'Fine Sword', where: 'equipped', mask: 0x100000, itemType: 0x1, value: 900 },
    { guid: BOW, name: 'Yumi', where: 'equipped', mask: 0x400000, itemType: 0x100, ammoType: 1, value: 800 },
    { guid: ARROWS, name: 'Arrow', where: 'main pack', itemType: 0x100, ammoType: 1, value: 1, stack: 200 },
    { guid: KIT, name: 'Crude Healing Kit', where: 'main pack', itemType: 0x80, value: 50, objectDescFlags: AgentApi.OBJ_DESC_HEALER },
    { guid: APPLE, name: 'Apple', where: 'main pack', itemType: 0x20, value: 2 },
    { guid: KEY, name: 'Sturdy Iron Key', where: 'main pack', itemType: 0x4000, value: 100 },
    { guid: GEM, name: 'Portal Gem', where: 'main pack', itemType: 0x800, value: 500 },
    { guid: PEAS, name: 'Lead Scarab', where: 'main pack', itemType: 0x1000, value: 30 },
    { guid: NOTE, name: 'Trade Note (100)', where: 'main pack', itemType: 0x40000, value: 100 },
    { guid: COINS, name: 'Pyreal', where: 'main pack', itemType: 0x40, value: 1, stack: 500 },
    { guid: PACK, name: 'Sack', where: 'main pack', itemType: 0x200, value: 100 },
    { guid: DIRK, name: 'Academy Dirk', where: 'main pack', itemType: 0x1, value: 10, objectDescFlags: 0x01000000 },
    { guid: WORTHLESS, name: 'Undead Arm', where: 'main pack', itemType: 0x80, value: 0 },
  ] as AgentItem[];
  const openShop = (s: Shop): void => {
    host.vendorOpen = { name: s.name, guid: s.guid, currency: 'Pyreals', items: [{ guid: 0x90000001, name: 'Torch', price: 5 }, ...(s.notes ?? [])], buys: { itemTypes: s.types, minValue: -1, maxValue: -1 } } as unknown as FakeHost['vendorOpen'];
  };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    host.me.pyreals = 500;
    host.inv = [...loot(), ...protectedItems()];
    sales = [];
    shops = [
      { name: 'Blacksmith', guid: SMITH, types: 0x1 | 0x2 },
      { name: 'Tailor', guid: TAILOR, types: 0x4 | 0x8, notes: [{ guid: 0x90000010, name: 'Trade Note (100)', price: 115 }, { guid: 0x90000011, name: 'Trade Note (500)', price: 575 }, { guid: 0x90000012, name: 'Trade Note (5,000)', price: 5750 }] },
    ];
    host.add({ guid: SMITH, name: 'Blacksmith', itemType: 0x10, objectDescFlags: 0x200, x: host.me.x, y: host.me.y + 4, z: host.me.z });
    host.add({ guid: TAILOR, name: 'Tailor', itemType: 0x10, objectDescFlags: 0x200, x: host.me.x + 8, y: host.me.y, z: host.me.z });
    const use0 = host.use;
    host.use = (g) => {
      const s = shops.find((x) => x.guid === g), o = host.objs.get(g);
      if (s && o && Math.hypot(o.x - host.me.x, o.y - host.me.y) < 6) openShop(s);
      return use0(g);
    };
    // ACE HandleActionSellItem: the list in one sale; what the vendor's mask refuses is dropped, the rest is paid for.
    (host as unknown as { vendorSellMany: (gs: number[]) => number[] }).vendorSellMany = (gs) => {
      const v = host.vendorOpen as unknown as { guid: number; buys: { itemTypes: number } };
      sales.push({ vendor: v.guid, items: [...gs] });
      const taken = gs.filter((g) => ((host.inv.find((i) => i.guid === g)?.itemType ?? 0) & v.buys.itemTypes) !== 0);
      for (const g of taken) { const it = host.inv.find((i) => i.guid === g)!; host.me.pyreals! += (it.value ?? 0) * (it.stack ?? 1); }
      host.inv = host.inv.filter((i) => !taken.includes(i.guid));
      return gs;
    };
    host.vendorSell = (g, n) => {
      const v = host.vendorOpen as unknown as { guid: number; buys: { itemTypes: number } };
      sales.push({ vendor: v.guid, items: [g] });
      const it = host.inv.find((i) => i.guid === g);
      if (it && ((it.itemType ?? 0) & v.buys.itemTypes) !== 0) { host.me.pyreals! += (it.value ?? 0) * (it.stack ?? 1); host.inv = host.inv.filter((i) => i.guid !== g); } else api.pushChat(`${v.guid === SMITH ? 'Blacksmith' : 'Tailor'} won't buy that.`, 0x0);
      host.sent.push(`sell ${g.toString(16)} x${n}`);
      return true;
    };
    host.vendorBuy = (g, n) => {
      const row = (host.vendorOpen as unknown as { items: Array<{ guid: number; name: string; price: number }> }).items.find((i) => i.guid === g)!;
      host.sent.push(`buy ${row.name} x${n}`);
      host.me.pyreals! -= row.price * n;
      host.inv = [...host.inv, { guid: 0x80004000 + host.inv.length, name: row.name, where: 'main pack', itemType: 0x40000, value: 100 } as AgentItem];
      return true;
    };
    api = new AgentApi(host);
    sellAll = (api.surface() as unknown as { sellAll: SellAll }).sellAll;
    run(api, host, 200);
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  const soldIds = (): number[] => sales.flatMap((s) => s.items);
  const PROTECTED = [WORN_SWORD, BOW, ARROWS, KIT, APPLE, KEY, GEM, PEAS, NOTE, COINS, PACK, DIRK, WORTHLESS];

  it('spell foci, packs, worn and shortcut-bar items are never offered, and the answer says so; the same loot off the bar sells (BUG.agent-sell-all-foci)', async () => {
    shops = [{ name: 'Blacksmith', guid: SMITH, types: 0xffffffff }]; // buys anything it is offered
    const FOCI = [15268, 15269, 15270, 15271, 43173];
    const foci = FOCI.map((wcid, i) => ({ guid: 0x80003100 + i, name: `Renamed ${i}`, where: 'pack slots', itemType: 0x80, value: 500, wcid }));
    host.inv = [
      ...loot(), ...foci,
      // A server's own pack-slot item: the flag alone keeps it (RequiresPackSlot 0x00800000).
      { guid: 0x80003110, name: 'Odd Focus', where: 'pack slots', itemType: 0x80, value: 500, objectDescFlags: 0x00800000 },
      { guid: 0x80003111, name: 'Swap Sword', where: 'main pack', itemType: 0x1, value: 700, onHotbar: true },
      { guid: 0x80003112, name: 'Spare Sword', where: 'main pack', itemType: 0x1, value: 700 },
      { guid: 0x80003113, name: 'Foci of Nothing Much', where: 'main pack', itemType: 0x80, value: 5, wcid: 999 },
      { guid: PACK, name: 'Sack', where: 'pack slots', itemType: 0x200, value: 100 },
      { guid: WORN_SWORD, name: 'Fine Sword', where: 'equipped', mask: 0x100000, itemType: 0x1, value: 900 },
    ] as AgentItem[];
    const r = (await settle(api, host, sellAll(), 240_000))!;
    expect(r.ok, r.message).toBe(true);
    for (const g of [...foci.map((f) => f.guid), 0x80003110, 0x80003111, PACK, WORN_SWORD]) expect(soldIds(), `#${g.toString(16)}`).not.toContain(g);
    // The other way round: the loot, the spare off the bar and an item only NAMED like a focus still go.
    for (const g of [SWORD, HELM, SHIRT, TROPHY, RING, 0x80003112, 0x80003113]) expect(soldIds(), `#${g.toString(16)}`).toContain(g);
    expect(r.message).toMatch(/spell focus/);
    expect(r.message).toMatch(/shortcut bar/);
  });

  it('routes across the vendors in view: each is opened, gets one sale of what it takes, and the answer says what sold where and what did not', async () => {
    const r = (await settle(api, host, sellAll(), 240_000))!;
    expect(r.ok, r.message).toBe(true);
    // Nothing protected was ever in a sale: not worn, not ammunition for the bow held, no kit, food, key, gem, component, note, coin, pack, retained or valueless item.
    for (const g of PROTECTED) expect(soldIds(), `#${g.toString(16)}`).not.toContain(g);
    for (const g of PROTECTED) expect(host.inv.some((i) => i.guid === g)).toBe(true);
    // The loot went where it is bought; the Misc trophy no vendor here takes is left and said.
    expect(host.inv.some((i) => [SWORD, HELM, SHIRT, RING].includes(i.guid))).toBe(false);
    expect(host.inv.some((i) => i.guid === TROPHY)).toBe(true);
    expect(host.me.pyreals).toBe(500 + 300 + 200 + 40 + 60);
    const lines = r.message.split('\n').map((l) => l.trim());
    expect(lines.find((l) => l.startsWith('sell-all: '))).toBe('sell-all: sold 4 items at 2 vendors for 600 pyreals (purse now 1,100)');
    // Its window opened, its profile read: only what it takes went into its one sale (nothing offered blind).
    expect(sales).toEqual([{ vendor: SMITH, items: [SWORD, HELM] }, { vendor: TAILOR, items: [SHIRT, RING] }]);
    expect(lines.find((l) => l.startsWith('Blacksmith #7a7b4001: '))).toBe('Blacksmith #7a7b4001: sold 2 for 500 pyreals: Iron Sword #80003001, Iron Helm #80003002');
    expect(lines.find((l) => l.startsWith('Tailor #7a7b4002: '))).toMatch(/^Tailor #7a7b4002: sold 2 for 100 pyreals: Linen Shirt #80003003, Copper Ring #80003005/);
    // Every item not sold carries its reason on its own line.
    expect(lines[lines.indexOf('NOT sold (1):') + 1]).toBe('Drudge Charm ×3 #80003004: Blacksmith, Tailor do not buy its kind (item type 0x80); no known vendor within 80 m takes it');
    expect(r.message).toContain('kept (food, a potion or a healing kit): Crude Healing Kit #80003013, Apple #80003014');
    expect(r.message).toContain('kept (ammunition for the weapon you hold): Arrow ×200 #80003012');
    expect(r.message).toContain('kept (a key, keyring or lockpick): Sturdy Iron Key #80003015');
    expect(r.message).toContain('kept (a kind kept (key, gem, scroll or book, spell component, mana stone, salvage)): Portal Gem #80003016, Lead Scarab #80003017');
  });

  it('what stays for one reason is one line, whatever the count', async () => {
    host.inv = [...host.inv, ...[1, 2, 3].map((n) => ({ guid: 0x80003100 + n, name: `Trophy ${n}`, where: 'main pack', itemType: 0x80, value: 10 }) as AgentItem)];
    const r = (await settle(api, host, sellAll(), 240_000))!;
    const lines = r.message.split('\n').map((l) => l.trim());
    const at = lines.indexOf('NOT sold (4):');
    expect(lines[at + 1]).toMatch(/^Drudge Charm ×3 #80003004, Trophy 1 #80003101, Trophy 2 #80003102, Trophy 3 #80003103: Blacksmith, Tailor do not buy (?:its|their) kind/);
    expect(r.message.match(/do not buy/g)).toHaveLength(1);
  });

  it('a vendor whose window was opened this session is not offered what its profile refuses: the second visit sends only what it takes', async () => {
    await settle(api, host, sellAll(), 240_000);
    // Both profiles are known now. New loot: the smith is sent the sword alone, the tailor the shirt alone.
    host.vendorOpen = null;
    sales.length = 0;
    host.inv = [...host.inv, { guid: 0x80005001, name: 'Bronze Sword', where: 'main pack', itemType: 0x1, value: 80 } as AgentItem, { guid: 0x80005002, name: 'Wool Shirt', where: 'main pack', itemType: 0x4, value: 20 } as AgentItem];
    const r = (await settle(api, host, sellAll({ match: 'Bronze|Wool' }), 240_000))!;
    expect(r.ok, r.message).toBe(true);
    expect([...sales].sort((x, y) => x.vendor - y.vendor)).toEqual([{ vendor: SMITH, items: [0x80005001] }, { vendor: TAILOR, items: [0x80005002] }]);
    expect(r.message).not.toMatch(/would not take/);
  });

  it('a vendor never opened is named as unknown, not guessed: in the plan, and when max_vendors leaves it unvisited', async () => {
    const plan = (await settle(api, host, sellAll({ dryRun: true }), 5000))!;
    expect(plan.ok).toBe(true);
    expect(sales).toEqual([]);
    expect(host.sent.some((x) => x.startsWith('use '))).toBe(false);
    expect(plan.message).toMatch(/^(ATTACKED.*\n)?sell-all plan \(nothing sold: dry_run\): 5 items to offer: Iron Sword #80003001, Iron Helm #80003002, Linen Shirt #80003003, Drudge Charm ×3 #80003004, Copper Ring #80003005/);
    expect(plan.message).toContain('Blacksmith #7a7b4001 (4 m N): what it buys is unknown (its window has not been opened this session)');
    expect(plan.message).toContain('Tailor #7a7b4002 (8 m E): what it buys is unknown (its window has not been opened this session)');
    const r = (await settle(api, host, sellAll({ maxVendors: 1 }), 240_000))!;
    expect(sales.map((s) => s.vendor)).toEqual([SMITH]);
    expect(r.message).toMatch(/not visited, what they buy is unknown \(never opened this session\): Tailor #7a7b4002 \(\d+ m \w+\)/);
    // Now the smith is known: the plan says what it takes of what is left.
    host.vendorOpen = null;
    const plan2 = (await settle(api, host, sellAll({ dryRun: true }), 5000))!;
    expect(plan2.message).toMatch(/Blacksmith #7a7b4001 \(\d+ m \w+\): takes none of them/);
  });

  it('not sold: the reason on the item\'s line: the server\'s words, a vendor not reached, or one not opened', async () => {
    // The tailor's server refuses the ring by name though its mask takes jewelry.
    const many = (host as unknown as { vendorSellMany: (gs: number[]) => number[] }).vendorSellMany;
    (host as unknown as { vendorSellMany: (gs: number[]) => number[] }).vendorSellMany = (gs) => {
      const v = host.vendorOpen as unknown as { guid: number };
      if (v.guid === TAILOR && gs.includes(RING)) { many(gs.filter((g) => g !== RING)); api.pushChat('The Copper Ring cannot be sold here.', 0x0); return gs; }
      return many(gs);
    };
    const r = (await settle(api, host, sellAll(), 240_000))!;
    expect(r.message).toMatch(/\n\s+Copper Ring #80003005: Tailor was offered it and did not take it \(the server: .*The Copper Ring cannot be sold here\.\); Blacksmith does not buy its kind \(item type 0x8\); no known vendor within 80 m takes it/);
    // A fresh session beside the tailor, max_vendors=1: the sword's line says the tailor does not buy it and one vendor is unopened.
    host.vendorOpen = null;
    host.inv = [...loot().filter((i) => i.guid === SWORD), ...protectedItems()];
    const api2 = new AgentApi(host);
    const one = (await settle(api2, host, (api2.surface() as unknown as { sellAll: SellAll }).sellAll({ maxVendors: 1 }), 240_000))!;
    expect(one.message).toMatch(/\n\s+Iron Sword #80003001: Tailor does not buy its kind \(item type 0x1\); 1 vendor in range not opened yet \(max_vendors=1\): what it buys is unknown/);
  });

  describe('BUG.agent-sell-pay-late: the goods leave first, the coins and CoinValue last (ACE Player_Commerce.HandleActionSellItem)', () => {
    /** Each sale's money comes `ms` after its goods have gone; null: never. */
    const paysAfter = (ms: number | null): void => {
      const h = host as unknown as { vendorSellMany: (gs: number[]) => number[] };
      const late = <A extends unknown[], R>(f: (...a: A) => R) => (...a: A): R => {
        const was = host.me.pyreals!;
        const r = f(...a);
        const pay = host.me.pyreals! - was;
        host.me.pyreals = was;
        if (ms !== null) setTimeout(() => { host.me.pyreals! += pay; }, ms);
        return r;
      };
      h.vendorSellMany = late(h.vendorSellMany);
      host.vendorSell = late(host.vendorSell);
    };

    it('each vendor\'s line has its own money, 1 s late', async () => {
      paysAfter(1000);
      const r = (await settle(api, host, sellAll(), 240_000))!;
      expect(r.message).toMatch(/^sell-all: sold 4 items at 2 vendors for 600 pyreals \(purse now 1,100\)/);
      expect(r.message).toMatch(/Blacksmith #7a7b4001: sold 2 for 500 pyreals/);
      expect(r.message).toMatch(/Tailor #7a7b4002: sold 2 for 100 pyreals/);
    });

    it('a sale whose money never shows is not said to have paid 0', async () => {
      paysAfter(null);
      const r = (await settle(api, host, sellAll(), 240_000))!;
      expect(r.ok).toBe(true);
      expect(r.message).not.toMatch(/for 0 pyreals/);
      expect(r.message).toMatch(/Blacksmith #7a7b4001: sold 2 \(its pay has not reached your purse yet\)/);
    });

    it('one item and a list say it too, and money already there costs no wait', async () => {
      openShop(shops[0]);
      const took = async (p: Promise<AgentResult>): Promise<{ r: AgentResult; ms: number }> => { const t = host.t; const r = (await settle(api, host, p, 20_000))!; return { r, ms: host.t - t }; };
      const prompt = await took(api.sell(SWORD));
      expect(prompt.r.message).toMatch(/^sold Iron Sword for 300 pyreals/);
      expect(prompt.ms).toBeLessThan(900);
      paysAfter(1000);
      const late = await took(api.sell(HELM));
      expect(late.r.message).toMatch(/^sold Iron Helm for 200 pyreals/);
      host.inv = loot();
      const list = await took(api.sellListAt([SWORD, HELM], null));
      expect(list.r.message).toMatch(/sold 2 of 2 \(2 in one sale for 500 pyreals\)/);
    });

    it('one item whose money never comes: sold, said so, in 3.5 s at most', async () => {
      openShop(shops[0]);
      paysAfter(null);
      const t = host.t;
      const never = { r: (await settle(api, host, api.sell(SWORD), 20_000))!, ms: 0 };
      never.ms = host.t - t;
      expect(never.r).toMatchObject({ ok: true });
      expect(never.r.message).toMatch(/^sold Iron Sword \(its pay has not reached your purse yet\)/);
      expect(never.ms).toBeLessThan(3500);
    });
  });

  it('keep= keeps more by name; match= offers only those', async () => {
    host.inv = [...host.inv, { guid: SPARE_BOW, name: 'Shortbow', where: 'main pack', itemType: 0x100, ammoType: 1, value: 150 } as AgentItem];
    shops[0].types |= 0x100;
    const r = (await settle(api, host, sellAll({ keep: 'Shortbow|Helm' }), 240_000))!;
    expect(soldIds()).not.toContain(SPARE_BOW);
    expect(soldIds()).not.toContain(HELM);
    expect(host.inv.some((i) => i.guid === SPARE_BOW) && host.inv.some((i) => i.guid === HELM)).toBe(true);
    expect(r.message).toContain('kept (keep=): Iron Helm #80003002, Shortbow #8000301d');
    const bad = (await settle(api, host, sellAll({ keep: '(' }), 5000))!;
    expect(bad.ok).toBe(false);
    expect(bad.message).toMatch(/nothing sold: match= \/ keep= is not a regular expression/);
  });

  it('notes=true: the largest note the purse affords, again while one is affordable, each with its price over its face', async () => {
    const r = (await settle(api, host, sellAll({ notes: true }), 240_000))!;
    // Purse 1,100 after the sales: a 500 note at 575 (5,000 at 5,750 is out of reach), then 525 left: a 100 note at 115 four times.
    expect(host.sent.filter((x) => x.startsWith('buy '))).toEqual(['buy Trade Note (500) x1', 'buy Trade Note (100) x1', 'buy Trade Note (100) x1', 'buy Trade Note (100) x1', 'buy Trade Note (100) x1']);
    expect(host.me.pyreals).toBe(1100 - 575 - 4 * 115);
    expect(r.message).toContain('notes: bought Trade Note (500) from Tailor for 575 pyreals: 75 over its face of 500 (15.0%)');
    expect(r.message).toContain('notes: bought Trade Note (100) from Tailor for 115 pyreals: 15 over its face of 100 (15.0%)');
    // Without notes= nothing is bought.
    host.sent.length = 0;
    host.inv = [...host.inv, { guid: 0x80005003, name: 'Wool Shirt', where: 'main pack', itemType: 0x4, value: 2000 } as AgentItem];
    await settle(api, host, sellAll(), 240_000);
    expect(host.sent.filter((x) => x.startsWith('buy '))).toEqual([]);
  });

  it('notes=true with a purse that affords none, or no note seller visited: said, nothing bought', async () => {
    shops[1].notes = [{ guid: 0x90000012, name: 'Trade Note (5,000)', price: 5750 }];
    const r = (await settle(api, host, sellAll({ notes: true }), 240_000))!;
    expect(r.message).toMatch(/notes: none bought: your 1,100 pyreals afford no trade note Tailor sells \(the cheapest: Trade Note \(5,000\) at 5,750\)/);
    expect(host.sent.filter((x) => x.startsWith('buy '))).toEqual([]);
  });

  it('nothing is traded through a fight: an attacker on you stops the route before the next vendor', async () => {
    host.add({ guid: 0x80009001, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x + 1, y: host.me.y, z: host.me.z });
    run(api, host, 200);
    const l = defenderNotificationLine('eor', { name: 'Drudge Skulker', damageType: 2, severity: 0.2, damage: 3, critical: false, bodyPart: 3 });
    api.pushChat(l.text, l.type);
    expect(api.attackersOfMe().size).toBe(1);
    const r = (await settle(api, host, sellAll(), 60_000))!;
    expect(sales).toEqual([]);
    expect(host.sent.some((x) => x.startsWith('use '))).toBe(false);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/sell-all: sold 0 items at 0 vendors for 0 pyreals.*; stopped: .*a sell-all does not trade through a fight/);
  });

  it('nothing to sell: only kept things in the pack; no vendor is walked to', async () => {
    host.inv = protectedItems();
    const r = (await settle(api, host, sellAll(), 5000))!;
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/nothing to sell: no pack item is one a sell-all offers/);
    expect(host.sent.some((x) => x.startsWith('use '))).toBe(false);
  });

  it('the tool: ac_sell all=true reaches sellAll with its options', () => {
    expect(TOOL_BY_NAME.get('ac_sell')!.props.all).toBeTruthy();
    expect(sellAllArgs({ all: true, keep: 'Yumi', match: 'Sword', notes: true, max_vendors: 2, dry_run: 'true' })).toEqual({ match: 'Sword', keep: 'Yumi', notes: true, maxVendors: 2, dryRun: true });
    expect(sellAllArgs({ all: true })).toEqual({});
  });

  describe('BUG.agent-sell-all-full-pack: a sale the server refuses for your packs is not the vendor refusing the goods', () => {
    const NO_ROOM = 'You do not have enough free pack space to sell that!';
    /** ACE HandleActionSellItem: the payout's new coin stacks must fit the free slots before the goods are taken; else nothing is sold. */
    const aceSale = (say = NO_ROOM): void => {
      // Appraised, none of them attuned.
      host.appraisalData = () => ({ int: {}, float: {}, string: {}, bool: {}, did: {}, spells: [] });
      const h = host as unknown as { vendorSellMany: (gs: number[]) => number[] };
      const many = h.vendorSellMany, one = host.vendorSell;
      const fits = (gs: number[]): boolean => {
        const pays = gs.reduce((t, g) => { const i = host.inv.find((x) => x.guid === g); return t + (i?.value ?? 0) * (i?.stack ?? 1); }, 0);
        return Math.ceil(pays / 25_000) <= host.freeSlots;
      };
      h.vendorSellMany = (gs) => { if (fits(gs)) return many(gs); sales.push({ vendor: host.vendorOpen!.guid, items: [...gs] }); api.pushChat(say, 0x0); return gs; };
      host.vendorSell = (g, n) => { if (fits([g])) return one(g, n); sales.push({ vendor: host.vendorOpen!.guid, items: [g] }); api.pushChat(say, 0x0); return true; };
    };

    it('full: says so with a junk item to drop, goes to no other vendor, drops nothing and blames no vendor', async () => {
      host.freeSlots = 0;
      aceSale();
      const had = host.inv.length;
      const r = (await settle(api, host, sellAll({ notes: true }), 240_000))!;
      expect(r.ok).toBe(false);
      expect(r.noRoom).toBe(true);
      expect(r.message).toMatch(/^sell-all: sold 0 items at 0 vendors for 0 pyreals.*; stopped: no pack space for the coins, which every vendor would refuse the same way\n {2}your pack is full: the coins a sale pays need a free item slot before the goods are taken, so every vendor refuses every sale, big or small\. Free one slot, then sell again\. For one: Undead Arm #8000301c, which no vendor buys \(ac_drop, unless a quest wants it\)\. Nothing was dropped/);
      expect(r.message.match(/your pack is full/g)).toHaveLength(1);
      expect(sales).toHaveLength(1);
      expect(r.message).not.toMatch(/would not take|did not take it|does not buy|do not buy/);
      expect(r.message).toMatch(/not refused for what it is: Blacksmith's sale was refused for your packs/);
      expect(host.inv).toHaveLength(had);
    });

    it('full: a worthless item not appraised yet is not offered as one to drop (it may be an attuned quest token)', async () => {
      host.freeSlots = 0;
      aceSale();
      const h = host as unknown as { appraisalData?: (g: number) => unknown };
      h.appraisalData = () => null;
      const unknown = (await settle(api, host, sellAll(), 240_000))!;
      expect(unknown.message).toMatch(/your pack is full/);
      expect(unknown.message).not.toMatch(/For one: |Undead Arm #8000301c, which no vendor/);
      expect(unknown.message).toMatch(/The cheapest thing you could part with is /);
      // Nor a spell component, cheaper than the rest though it is.
      host.inv.push({ guid: 0x80003099, name: 'Chorizite', where: 'pack', itemType: 0x1000, value: 5 } as never);
      const kept = (await settle(api, host, api.sell(SWORD), 20_000))!;
      expect(kept.message).toMatch(/The cheapest thing you could part with is (?!Chorizite)/);
    });

    it('a slot freed while the sale was refused: the same vendor is offered them once more, and the route goes on', async () => {
      host.freeSlots = 0;
      aceSale();
      const h = host as unknown as { vendorSellMany: (gs: number[]) => number[] };
      const many = h.vendorSellMany;
      h.vendorSellMany = (gs) => { const sent = many(gs); host.freeSlots = 1; return sent; };
      const r = (await settle(api, host, sellAll(), 240_000))!;
      expect(r.ok, r.message).toBe(true);
      expect(sales).toEqual([{ vendor: SMITH, items: [SWORD, HELM] }, { vendor: SMITH, items: [HELM, SWORD] }, { vendor: TAILOR, items: [SHIRT, RING] }]);
      expect(r.message).not.toMatch(/pack is full/);
    });

    it('one free slot and a payout of more than one coin stack: sold in parts that fit it', async () => {
      host.freeSlots = 1;
      aceSale();
      shops = [shops[0]];
      host.inv = [1, 2, 3].map((n) => ({ guid: 0x80003200 + n, name: `Jewelled Sword ${n}`, where: 'main pack', itemType: 0x1, value: 12_000 }) as AgentItem);
      const r = (await settle(api, host, sellAll(), 240_000))!;
      expect(r.ok, r.message).toBe(true);
      expect(host.inv).toEqual([]);
      expect(sales.map((x) => x.items.length)).toEqual([3, 2, 1]);
    });

    it('one free slot, one thing worth more than a coin stack: said, and not asked for ever', async () => {
      host.freeSlots = 1;
      aceSale();
      host.inv = [{ guid: 0x80003200, name: 'Jewelled Sword', where: 'main pack', itemType: 0x1, value: 60_000 } as AgentItem];
      const r = (await settle(api, host, sellAll(), 240_000))!;
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(/your packs have only 1 free item slot, too few for what this sale pays: the coins need one per 25,000 pyreals/);
      expect(sales).toHaveLength(2);
    });

    it('too encumbered for the coins: the same, in its own words', async () => {
      host.freeSlots = 0;
      aceSale('You are too encumbered to sell that!');
      const r = (await settle(api, host, sellAll(), 240_000))!;
      expect(r.message).toMatch(/stopped: too encumbered for the coins/);
      expect(r.message).toMatch(/you are too encumbered for the coins this sale pays/);
      expect(r.noRoom).toBeUndefined();
      expect(sales).toHaveLength(1);
    });

    it('a server too busy for the sale is asked once more', async () => {
      const h = host as unknown as { vendorSellMany: (gs: number[]) => number[] };
      const many = h.vendorSellMany;
      let n = 0;
      h.vendorSellMany = (gs) => { if (n++) return many(gs); api.pushChat("You're too busy!", 0x0); return gs; };
      const r = (await settle(api, host, sellAll(), 240_000))!;
      expect(r.message).toMatch(/sold 4 items at 2 vendors/);
      expect(r.message).not.toMatch(/would not take/);
    });

    it('one thing the client itself refuses does not end the wait for the rest (BUG.agent-sell-list-one-refused)', async () => {
      openShop(shops[0]);
      const h = host as unknown as { vendorSellMany: (gs: number[]) => number[] };
      const many = h.vendorSellMany;
      // GameUI.agentVendorSellMany: the refused drop says its line and is not sent; the server answers 1.5 s later.
      h.vendorSellMany = (gs) => { api.pushChat('That item cannot be sold here', 0x0); const out = gs.filter((g) => g !== HELM); setTimeout(() => many(out), 1500); return out; };
      const r = (await settle(api, host, api.sellListAt([SWORD, HELM], null), 40_000))!;
      expect(r.ok, r.message).toBe(true);
      expect(r.message).toMatch(/^sold 1 of 2 \(1 in one sale for \d+ pyreals\):/);
      expect(r.message).toMatch(/the vendor won't take Iron Helm/);
      expect(r.message).toMatch(/sold Iron Sword/);
    });

    it("the server's own \"unsellable\" speaks for that thing alone; a refusal of the whole sale still ends the wait", async () => {
      openShop(shops[0]);
      const h = host as unknown as { vendorSellMany: (gs: number[]) => number[] };
      const many = h.vendorSellMany;
      h.vendorSellMany = (gs) => { setTimeout(() => api.pushChat('The Iron Helm is unsellable.', 0x0), 300); setTimeout(() => many(gs.filter((g) => g !== HELM)), 2000); return gs; };
      const r = (await settle(api, host, api.sellListAt([SWORD, HELM], null), 40_000))!;
      expect(r.message).toMatch(/^sold 1 of 2/);
      expect(r.message).toMatch(/Iron Helm was not sold/);
      host.inv = loot();
      const from = Date.now();
      h.vendorSellMany = (gs) => { setTimeout(() => api.pushChat('Transaction failed.', 0x0), 300); return gs; };
      const no = (await settle(api, host, api.sellListAt([SWORD, HELM], null), 40_000))!;
      expect(no.message).toMatch(/^sold 0 of 2/);
      expect(Date.now() - from).toBeLessThan(5000);
    });

    it('ac_sell of one item, and of a list one at a time, gives the same reason and stops asking', async () => {
      host.freeSlots = 0;
      aceSale();
      openShop(shops[0]);
      const one = (await settle(api, host, api.sell(SWORD), 20_000))!;
      expect(one.ok).toBe(false);
      expect(one.noRoom).toBe(true);
      expect(one.message).toMatch(/Iron Sword was not sold\n.*free pack space to sell that!\nyour pack is full: .*Undead Arm/);
      // With no junk in the pack, the cheapest thing.
      host.inv = loot();
      delete (host as unknown as { vendorSellMany?: unknown }).vendorSellMany;
      sales.length = 0;
      const list = (await settle(api, host, api.sellListAt([SWORD, HELM], null), 40_000))!;
      expect(list.noRoom).toBe(true);
      expect(sales).toHaveLength(1);
      expect(list.message).toMatch(/not offered \(the same refusal\)/);
      expect(list.message).toMatch(/The cheapest thing you could part with is Drudge Charm #80003004 \(worth 25\)/);
    });

    it("a routine's Sell by Loot Rules stops at the first such refusal and says why (was: every item asked, then \"nothing to sell\")", async () => {
      host.freeSlots = 0;
      aceSale();
      openShop(shops[0]);
      const rule = (name: string) => ({ action: 'sell', match: { name } });
      const p = { name: 'x', loot: [rule('Iron Sword'), rule('Iron Helm')] };
      const act = (api.routine as unknown as { act(a: unknown, p: unknown): Promise<AgentResult> }).act.bind(api.routine);
      const r = (await settle(api, host, act({ kind: 'sell-by-loot-rules' }, p), 40_000))!;
      expect(sales, r.message).toHaveLength(1);
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(/^sold nothing: your pack is full/);
    });
  });
});
