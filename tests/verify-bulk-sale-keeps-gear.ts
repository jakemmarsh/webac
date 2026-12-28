/**
 * BUG.sell-all-sells-hand-equipped (2026-12-25): a mage's agent equipped a better orb by hand, the routine wielded its
 * profile's staff again without a word, and ac_sell all=true sold the orb as loot. No bulk path parts with gear worn this
 * session, on the running routine's Items tab, or (a sale) not clearly worse than what holds its slot; the opposite
 * failure is pinned too: a hunt's junk weapons and armor still sell.
 *
 * EquipMask (ACE): HeadWear 0x1, ChestArmor 0x200, MeleeWeapon 0x100000, MissileWeapon 0x400000, Held 0x1000000. Skills:
 * Heavy Weapons 44, Finesse Weapons 46, Missile Weapons 47, War Magic 34.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_MODULES_OFF, emptyVtankData, type RoutineProfile } from '../packages/shared/src/routines/index.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import type { AgentItem, AgentResult } from '../packages/renderer/src/agent/types.ts';
import { bulkKeepReason, formatInventoryFiltered, isSellable } from '../packages/renderer/src/agent/format.ts';
import { AGENT_READ_METHODS } from '../packages/renderer/src/agent/ServerAutomationPolicy.ts';
import { salvageRefusal } from '../packages/renderer/src/agent/macro/salvagePlan.ts';
import { VtMacro } from '../packages/renderer/src/agent/macro/vtMacro.ts';
import { MagToolsRuntime } from '../packages/renderer/src/agent/magtools/magToolsRuntime.ts';
import { gearKeeps, type SellGearInput } from '../packages/renderer/src/agent/sellGear.ts';
import { createUbHost } from '../packages/renderer/src/agent/ub/ubHost.ts';
import { UbRuntime } from '../packages/renderer/src/agent/ub/ubCommands.ts';
import { UbStore } from '../packages/renderer/src/agent/ub/ubSettings.ts';
import { TOOL_BY_NAME } from '../tools/ac-agent/tools.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const SMITH = 0x7a7b4001, STAFF = 0x80006001, ORB = 0x80006002, CHARM = 0x80006003;
type Nums = Record<number, number>;
const HELD = 0x1000000, MELEE = 0x100000, BOW = 0x400000, HEAD = 0x1;
const caster = (guid: number, name: string, over: Partial<AgentItem> = {}): AgentItem => ({ guid, name, where: 'main pack', itemType: 0x8000, validLocations: HELD, value: 900, ...over });
const sword = (guid: number, name: string, over: Partial<AgentItem> = {}): AgentItem => ({ guid, name, where: 'main pack', itemType: 0x1, validLocations: MELEE, value: 300, ...over });
const helm = (guid: number, name: string, over: Partial<AgentItem> = {}): AgentItem => ({ guid, name, where: 'main pack', itemType: 0x2, validLocations: HEAD, coverage: 0x4000, value: 200, ...over });
const worn = (it: AgentItem): AgentItem => ({ ...it, where: 'equipped', mask: it.validLocations });
const data = (int: Nums, float: Nums = {}, more: { spells?: string[]; spellIds?: number[]; activeSpellIds?: number[]; failed?: boolean } = {}) =>
  ({ int, float, string: {}, bool: {}, did: {}, spells: [], spellIds: [], activeSpellIds: [], ...more });
const orbData = (edm: number, mc: number, more = {}) => data({}, { 152: edm, 144: mc, 29: 1.05 }, more);
const swordData = (dmg: number, skill = 44, more: Nums = {}) => data({ 44: dmg, 48: skill, ...more }, { 22: 0.5, 62: 1.05, 29: 1.05 });

const skills = (o: Record<number, string>) => [[33, 'Life Magic'], [34, 'War Magic'], [44, 'Heavy Weapons'], [46, 'Finesse Weapons'], [47, 'Missile Weapons']]
  .map(([id, name]) => ({ id: id as number, name: name as string, training: (o[id as number] ?? 'untrained') as 'untrained' | 'trained' | 'specialized', base: 100, buffed: 100 }));

describe('what a bulk sale keeps of your gear', () => {
  let host: FakeHost;
  let api: AgentApi;
  let sold: number[];
  const settle = async <T,>(p: Promise<T>, ms = 60_000): Promise<T> => {
    let out: { v: T } | null = null;
    void p.then((v) => { out = { v }; });
    for (let t = 0; t < ms && !out; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
    expect(out, 'answered').not.toBeNull();
    return out!.v;
  };
  const sellAll = (o = {}): Promise<AgentResult> => settle((api.surface() as { sellAll: (o: unknown) => Promise<AgentResult> }).sellAll(o));
  const setSkills = (o: Record<number, string>): void => { (host as unknown as { skillList: () => unknown }).skillList = () => skills(o); };
  const profile = (over: Partial<RoutineProfile> = {}): RoutineProfile => ({
    name: 'Mage', modules: { ...ALL_MODULES_OFF, combat: true }, initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [], buffSets: [], routes: [], macro: true,
    ruleFiring: 'once', settings: { EnableBuffing: false }, vtank: emptyVtankData(), ...over,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    sold = [];
    setSkills({ 34: 'trained' });
    host.vendorOpen = { name: 'Blacksmith', guid: SMITH, currency: 'Pyreals', items: [], buys: { itemTypes: 0xffffffff, minValue: -1, maxValue: -1 } } as never;
    (host as unknown as { vendorSellMany: (g: number[]) => number[] }).vendorSellMany = (gs) => { sold.push(...gs); host.inv = host.inv.filter((i) => !gs.includes(i.guid)); return gs; };
    host.vendorSell = (g) => { sold.push(g); host.inv = host.inv.filter((i) => i.guid !== g); return true; };
    // The server's wield: what is in that slot goes to the pack.
    host.wield = (g) => {
      host.sent.push(`wield ${g.toString(16)}`);
      const it = host.inv.find((i) => i.guid === g)!;
      host.inv = host.inv.map((i) => (i.guid === g ? worn(i) : i.where === 'equipped' && ((i.mask ?? 0) & it.validLocations!) ? { ...i, where: 'main pack', mask: undefined } : i));
      return true;
    };
    api = new AgentApi(host);
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); vi.restoreAllMocks(); });

  // BUG.sell-all-sells-cantrip-ring (JawnTide, 2026-12-28). FingerWear 0xC0000, NeckWear 0x8000, itemType Jewelry 0x8.
  const ring = (guid: number, over: Partial<AgentItem> = {}): AgentItem => ({ guid, name: 'Ring', where: 'main pack', itemType: 0x8, validLocations: 0xc0000, value: 4000, ...over });
  const spells = (...names: string[]) => data({ 115: 200 }, {}, { spells: names });

  it('a ring with a major cantrip nothing worn has stays, unread arcane lore or not; plain and minor ones sell', async () => {
    host.inv = [worn(ring(0x70)), ring(0x71), ring(0x72), ring(0x73), ring(0x74, { name: 'Amulet', validLocations: 0x8000 })] as AgentItem[];
    host.appraisalDatas.set(0x70, spells('Major Endurance'));
    host.appraisalDatas.set(0x71, spells('Major Willpower', 'Minor Focus'));
    host.appraisalDatas.set(0x72, spells('Minor Focus', 'Willpower Self VI'));
    host.appraisalDatas.set(0x73, spells());
    host.appraisalDatas.set(0x74, spells('Epic Focus'));
    const r = await sellAll();
    expect(sold.sort()).toEqual([0x72, 0x73]);
    expect(r.message).toMatch(/kept \(it has a major cantrip \(Major Willpower\) nothing you wear there has\): Ring #71/);
    expect(r.message).toMatch(/an epic cantrip \(Epic Focus\).*Amulet #74/);
  });

  it('one whose cantrips are had already sells: worn, or the first of two alike; another slot\'s does not count', async () => {
    host.inv = [worn(ring(0x70)), ring(0x71), ring(0x72), ring(0x73), ring(0x74, { name: 'Amulet', validLocations: 0x8000 })] as AgentItem[];
    host.appraisalDatas.set(0x70, spells('Major Endurance'));
    host.appraisalDatas.set(0x71, spells('Major Endurance'));
    host.appraisalDatas.set(0x72, spells('Major Focus'));
    host.appraisalDatas.set(0x73, spells('Major Focus'));
    host.appraisalDatas.set(0x74, spells('Major Endurance'));
    await sellAll();
    expect(sold.sort()).toEqual([0x71, 0x73]);
  });

  it('a ring for a level you have not reached stays; it never pushes out the same cantrip you can wear now', async () => {
    const at = (lvl: number) => data({ 158: 7, 159: 1, 160: lvl }, {}, { spells: ['Major Storm Ward'] });
    host.inv = [ring(0x71), ring(0x72), ring(0x73)] as AgentItem[];
    host.appraisalDatas.set(0x71, at(130)); host.appraisalDatas.set(0x72, at(1)); host.appraisalDatas.set(0x73, at(130));
    await sellAll();
    expect(sold.sort()).toEqual([0x71, 0x73]);
    sold = [];
    host.inv = [ring(0x71), ring(0x73)] as AgentItem[];
    const r = await sellAll();
    expect(sold).toEqual([0x73]);
    expect(r.message).toMatch(/not yours to wear yet: Wield requires level 130\): Ring #71/);
  });

  it('keep= and match= take a #id; a pattern without one reads names only', async () => {
    host.inv = [ring(0x71), ring(0x72)] as AgentItem[];
    host.appraisalDatas.set(0x71, spells()); host.appraisalDatas.set(0x72, spells());
    expect((await sellAll({ keep: '71' })).message).toMatch(/sold 2/);
    sold = [];
    host.inv = [ring(0x71), ring(0x72)] as AgentItem[];
    await sellAll({ keep: 'Yumi|#71' });
    expect(sold).toEqual([0x72]);
    sold = [];
    host.inv = [ring(0x71), ring(0x72)] as AgentItem[];
    await sellAll({ match: '#71' });
    expect(sold).toEqual([0x71]);
  });

  /** The live session: staff in hand and on the profile, the orb equipped by hand, the staff wielded again. */
  const orbBackInPack = async (): Promise<void> => {
    host.inv = [worn(caster(STAFF, 'Old Staff')), caster(ORB, 'Bright Orb'), { guid: CHARM, name: 'Drudge Charm', where: 'main pack', itemType: 0x80, value: 25 }] as AgentItem[];
    // Figures that would let the orb go: only its having been worn keeps it.
    host.appraisalDatas.set(STAFF, orbData(1.1, 0.2)); host.appraisalDatas.set(ORB, orbData(1.0, 0.1));
    expect((await settle((api.surface() as { equip: (g: number) => Promise<AgentResult> }).equip(ORB))).ok).toBe(true);
    expect((await settle(api.equip(STAFF))).ok).toBe(true);
    expect(host.inv.find((i) => i.guid === ORB)?.where).toBe('main pack');
  };

  it('ac_sell all=true: the orb worn this session stays, with its reason; the loot sells; naming the orb sells it', async () => {
    await orbBackInPack();
    const r = await sellAll();
    expect(sold, r.message).toEqual([CHARM]);
    expect(r.message).toContain('kept (you wore or wielded it this session): Bright Orb #80006002');
    expect(r.message).toMatch(/to sell one of those anyway, name it: ac_sell item=/);
    const one = await settle(api.sell('Bright Orb'));
    expect(one.ok, one.message).toBe(true);
    expect(sold).toEqual([CHARM, ORB]);
  });

  it('a wield the server refused is not "worn": shown in hand until then, the item still sells', async () => {
    host.inv = [worn(caster(STAFF, 'Old Staff')), sword(ORB, 'Rusty Sword')];
    host.appraisalDatas.set(ORB, swordData(5)); host.appraisalDatas.set(STAFF, orbData(1.1, 0.2));
    host.wield = (g) => { const before = host.inv; host.inv = host.inv.map((i) => (i.guid === g ? worn(i) : i)); api.inventory(); setTimeout(() => { host.inv = before; api.pushChat('You are not skilled enough to use that.'); }, 300); return true; };
    const r = await settle(api.equip(ORB));
    if (!r.ok) { await sellAll(); expect(sold).toEqual([ORB]); }
    expect(r.ok, r.message).toBe(false);
  });

  it("a routine's Sell by Loot Rules, /ub autovendor and Mag-Tools' trade add leave it, and say so; salvage and a give by pattern too", async () => {
    await orbBackInPack();
    const loot = [{ action: 'sell' as const, match: { name: '.' } }];
    const act = (api.routine as unknown as { act(a: unknown, p: unknown): Promise<AgentResult> }).act.bind(api.routine);
    const r = await settle(act({ kind: 'sell-by-loot-rules' }, profile({ loot })));
    expect(sold, r.message).toEqual([CHARM]);
    expect(api.routine.history().join('\n')).toMatch(/kept Bright Orb #80006002: you wore or wielded it this session/);

    const printed: string[] = [];
    const mem = new Map<string, string>();
    const store = new UbStore(() => ({ server: 's', character: 'c' }), () => ({ getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); } }));
    const ub = new UbRuntime(createUbHost(api, { print: (t: string) => printed.push(t), freeSlots: () => 20, vitae: () => 100, lootSets: () => ({}) } as never), store, {} as never);
    await settle(ub.runVendor({ cancelled: false }, SMITH, loot));
    expect(sold).toEqual([CHARM]);
    expect(printed.join('\n')).toMatch(/AutoVendor keeps Bright Orb: you wore or wielded it this session/);
    // The pattern form of addsell passes it over; the full name takes it.
    expect((await ub.command('/ub vendor addsellp Bright'))!.join('')).toMatch(/Unable to find item/);
    expect((await ub.command('/ub vendor addsell Bright Orb'))!.join('')).toMatch(/Added item to sell list: Bright Orb/);

    const row = api.inventory().find((i) => i.guid === ORB)!;
    expect(bulkKeepReason(row)).toBe('you wore or wielded it this session');
    expect(salvageRefusal({ ...row, materialType: 1, workmanship: 5, equipped: false }, null)).toBe('you wore or wielded it this session');
    const mt = new MagToolsRuntime(api, { print: () => {}, me: () => 'x', who: () => 'x', manaReads: {} } as never, { get: () => undefined, set: () => {} });
    const trade = (mt.tradeAdd as unknown as { host: { inventory(): Array<{ id: number; equipped: boolean }> } }).host.inventory();
    expect(trade.filter((i) => !i.equipped).map((i) => i.id)).toEqual([]);
  });

  it('BUG.sell-all-offers-ust: the tools a character needs stay, by item type, where the sale picks by itself; a Sell rule the player wrote sells all but the Ust and his own', async () => {
    // ACE item types: the Ust TinkeringTool 0x20000000 (value 8); keys and lockpicks Key 0x4000; mana stones and charges ManaStone
    // 0x80000; a keyring Misc 0x80 used on Keys (TargetType 0x4000). A Misc trophy used on something else is loot.
    const misc = (guid: number, name: string, itemType: number, more: Partial<AgentItem> = {}): AgentItem => ({ guid, name, where: 'main pack', itemType, value: 500, ...more });
    const UST = 0x81, PICK = 0x82, STONE = 0x83, RINGS = 0x84, TAIL = 0x85, FIRST = [UST, PICK, STONE, RINGS];
    const all = (): AgentItem[] => [misc(UST, 'Odd Name', 0x20000000, { value: 8 }), misc(PICK, 'Good Pick', 0x4000), misc(STONE, 'Some Stone', 0x80000), misc(RINGS, 'Some Rings', 0x80, { targetType: 0x4000 }), misc(TAIL, 'Rat Tail', 0x80, { targetType: 0x400000 })];
    host.inv = all();
    const r = await sellAll();
    expect(sold, r.message).toEqual([TAIL]);
    expect(r.message).toContain('kept (a salvaging tool): Odd Name #81');
    expect(r.message).toContain('kept (a key, keyring or lockpick): Good Pick #82, Some Rings #84');
    expect(r.message).toContain('kept (a mana stone or charge): Some Stone #83');
    expect(r.message).toMatch(/to sell one of those anyway, name it/);
    const [offered, held] = formatInventoryFiltered(all(), 'sell').split('held back');
    expect(offered).toContain('#85 Rat Tail');
    expect(offered).not.toMatch(/#8[1-4]\b/);
    expect(held).toContain('#81 Odd Name: a salvaging tool');
    expect(formatInventoryFiltered(all(), 'junk')).not.toMatch(/#8[1-4]\b/);

    // The full-pack advice picks by itself too.
    host.inv = all();
    const advice = (api as unknown as { packSlotsAdvice(a: null, full: boolean): string }).packSlotsAdvice(null, true);
    expect(advice).toContain('Rat Tail #85');
    expect(advice).not.toMatch(/#8[1-4]\b/);

    // The player's own Sell rule wins, for Sell by Loot Rules and /ub autovendor: only the Ust and a key on his routine's
    // Items tab (yours) stay, each said once.
    const MINE = 0x86, SOLD = [PICK, STONE, RINGS, TAIL];
    const more = (): AgentItem[] => [...all(), misc(MINE, 'House Key', 0x4000)];
    const vtank = emptyVtankData();
    vtank.items = [{ name: 'House Key', id: MINE }];
    api.routine.start(profile({ vtank }));
    sold = []; host.inv = more();
    const loot = [{ action: 'sell' as const, match: { name: '.' } }];
    const act = (api.routine as unknown as { act(a: unknown, p: unknown): Promise<AgentResult> }).act.bind(api.routine);
    await settle(act({ kind: 'sell-by-loot-rules' }, profile({ loot })));
    expect([...sold].sort()).toEqual(SOLD);
    host.inv = more();
    await settle(act({ kind: 'sell-by-loot-rules' }, profile({ loot })));
    expect(api.routine.history().filter((l) => /sell: kept/.test(l)).map((l) => l.replace(/^.*sell: /, ''))).toEqual(['kept Odd Name #81: a salvaging tool', "kept House Key #86: on your routine's item list"]);
    sold = []; host.inv = more();
    const printed: string[] = [], gave: number[] = [], mem = new Map<string, string>();
    const store = new UbStore(() => ({ server: 's', character: 'c' }), () => ({ getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); } }));
    const ubHost = createUbHost(api, { print: (t: string) => printed.push(t), freeSlots: () => 20, vitae: () => 100, lootSets: () => ({ All: [{ action: 'keep' as const, match: { name: '.' } }] }) } as never);
    Object.assign(ubHost, { openContainer: () => null });
    ubHost.give = async (g: number) => { gave.push(g); return { ok: true, message: '' }; };
    const ub = new UbRuntime(ubHost, store, {} as never);
    await settle(ub.runVendor({ cancelled: false }, SMITH, loot));
    expect([...sold].sort()).toEqual(SOLD);
    expect(printed.filter((l) => /AutoVendor keeps/.test(l))).toEqual(['AutoVendor keeps Odd Name: a salvaging tool', "AutoVendor keeps House Key: on your routine's item list"]);
    // Named in full it goes on the list; a part of the name passes it over.
    sold = []; host.inv = all();
    expect((await ub.command('/ub vendor addsellp Odd'))!.join('')).toMatch(/Unable to find item/);
    expect((await ub.command('/ub vendor addsell Odd Name'))!.join('')).toMatch(/Added item to sell list: Odd Name/);
    // A hand-over the player typed (keys to another of his characters) takes keys and stones, never the Ust.
    const row = (g: number): AgentItem => api.inventory().find((i) => i.guid === g)!;
    expect(FIRST.map((g) => bulkKeepReason(row(g), { ruled: true }) === null)).toEqual([false, true, true, true]);
    host.add({ guid: 0x50000077, name: 'Mule', itemType: 0x10, objectDescFlags: 0x8, x: host.me.x + 1, y: host.me.y, z: host.me.z });
    const said = await settle(ub.command('/ub ig All to Mule'));
    expect(gave.sort(), JSON.stringify(said)).toEqual([PICK, STONE, RINGS, TAIL]);
    // Named by hand it sells.
    const one = await settle(api.sell('Odd Name'));
    expect(one.ok, one.message).toBe(true);
    expect(sold).toEqual([UST]);
  });

  it("the running routine's Items tab protects its items, by id or one by name", async () => {
    host.inv = [sword(1, 'Iron Sword'), sword(2, 'Iron Sword'), sword(3, 'Fire Dirk'), sword(4, 'Fire Dirk')];
    const vtank = emptyVtankData();
    vtank.items = [{ name: 'Iron Sword', id: 2 }, { name: 'Fire Dirk' }];
    api.routine.start(profile({ vtank }));
    expect(api.inventory().filter((i) => i.yours).map((i) => [i.guid, i.yours])).toEqual([[2, "on your routine's item list"], [3, "on your routine's item list"]]);
  });

  it('never worn, but better than the staff in hand: appraised first, kept with the figures, junk casters sold (also after a relog)', async () => {
    host.inv = [worn(caster(STAFF, 'Old Staff')), caster(ORB, 'Bright Orb'), caster(5, 'Cracked Wand'), caster(6, 'Odd Orb')];
    host.appraisalDatas.set(STAFF, orbData(1.02, 0.1)); host.appraisalDatas.set(ORB, orbData(1.05, 0.12)); host.appraisalDatas.set(5, orbData(1.0, 0.05));
    const r = await sellAll();
    expect(host.appraiseCalls.map((c) => c.guid).sort()).toContain(ORB);
    expect(host.appraiseCalls.every((c) => c.quiet)).toBe(true);
    expect(sold, r.message).toEqual([5]);
    expect(r.message).toContain('kept (not clearly worse than your Old Staff: elemental damage +5.0% against +2.0%): Bright Orb #80006002');
    expect(r.message).toContain('kept (not appraised, so not compared with what you wear): Odd Orb #6');
  });

  it("a hunt's junk weapons and armor still sell: worse than what is worn, untrained, or a wield requirement not met; the shortcut-free best of an empty hand stays", async () => {
    setSkills({ 44: 'trained', 47: 'trained' });
    host.me.level = 20;
    host.inv = [
      worn(sword(10, 'Fine Sword')), worn(helm(11, 'Steel Helm')),
      sword(12, 'Iron Sword'), sword(13, 'Iron Mace'), sword(14, 'Keen Dirk'), sword(15, 'Lordly Sword'),
      helm(16, 'Leather Cap'), helm(17, 'Leather Cap'), helm(18, 'Platinum Helm'), helm(19, 'Gold Helm'),
      { ...sword(20, 'Short Bow'), itemType: 0x100, validLocations: BOW, ammoType: 1 }, { ...sword(21, 'Long Bow'), itemType: 0x100, validLocations: BOW, ammoType: 1 },
    ];
    host.appraisalDatas = new Map([
      [10, swordData(30)], [11, data({ 28: 200 })], [12, swordData(20)], [13, swordData(12)], [14, swordData(60, 46)], [15, swordData(70, 44, { 158: 7, 159: 1, 160: 150 })],
      [16, data({ 28: 30 })], [17, data({ 28: 30 })], [18, data({ 28: 240 })], [19, data({ 28: 230 })],
      [20, data({ 48: 47, 44: 0 }, { 63: 1.5, 29: 1 })], [21, data({ 48: 47, 44: 0 }, { 63: 1.9, 29: 1 })],
    ]) as never;
    const r = await sellAll();
    expect([...sold].sort((a, b) => a - b), r.message).toEqual([12, 13, 14, 15, 16, 17, 19, 20]);
    expect(r.message).toContain('kept (better armor than what you wear there): Platinum Helm #12');
    expect(r.message).toContain('kept (the best Missile Weapons weapon you carry and could use, with none in hand): Long Bow #15');
  });

  it('ac_inventory filter=sell reaches the comparison, and lists what is held back; the page answers it as a read', async () => {
    host.inv = [worn(caster(STAFF, 'Old Staff')), caster(ORB, 'Bright Orb'), caster(5, 'Cracked Wand')];
    host.appraisalDatas.set(STAFF, orbData(1.02, 0.1)); host.appraisalDatas.set(ORB, orbData(1.05, 0.12)); host.appraisalDatas.set(5, orbData(1.0, 0.05));
    const surface = api.surface() as Record<string, () => Promise<AgentItem[]>>;
    for (const m of ['bulkInventory', 'junkChecked']) { expect(typeof surface[m], m).toBe('function'); expect(AGENT_READ_METHODS.has(m)).toBe(true); }
    const rows = await settle(surface.bulkInventory());
    expect(rows.filter(isSellable).map((i) => i.guid)).toEqual([5]);
    const text = formatInventoryFiltered(rows, 'sell');
    expect(text).toMatch(/^1 sell items/);
    expect(text).toMatch(/held back \(to sell one of those anyway.*\):\n {2}#80006002 Bright Orb: not clearly worse than your Old Staff/);
    expect(TOOL_BY_NAME.get('ac_sell')!.description).toMatch(/wore or wielded this session/);
  });

  it('a routine that wields a listed item over one you equipped says so once, with how to change it; between two listed ones it says nothing', async () => {
    host.inv = [worn(caster(ORB, 'Bright Orb')), caster(STAFF, 'Old Staff'), caster(5, 'Fire Wand')];
    const vtank = emptyVtankData();
    vtank.items = [{ name: 'Old Staff' }, { name: 'Fire Wand' }];
    const p = profile({ vtank });
    const m = new VtMacro(api, () => host.now()) as unknown as { wield(p: RoutineProfile, g: number): Promise<AgentResult>; notices: string[] };
    expect((await settle(m.wield(p, STAFF))).ok).toBe(true);
    expect(m.notices).toHaveLength(1);
    expect(m.notices[0]).toMatch(/wielded Old Staff from the routine's item list over the Bright Orb #80006002 you had equipped.*add it to the profile's items/);
    await settle(m.wield(p, 5));
    await settle(m.wield(p, ORB));
    await settle(m.wield(p, STAFF));
    expect(m.notices).toHaveLength(1);
  });
});

describe('the comparison itself (gearKeeps)', () => {
  const judge = (items: AgentItem[], ds: Record<number, unknown>, over: Partial<SellGearInput> = {}) =>
    gearKeeps({ items, appraisal: (g) => (ds[g] ?? null) as never, skills: skills({ 34: 'trained', 44: 'trained' }), enchantments: [], ...over });

  it('buffs on what you wear do not count: your auras on the staff, Impenetrability on the helm', () => {
    const items = [worn(caster(STAFF, 'Old Staff')), caster(ORB, 'Bright Orb'), worn(helm(11, 'Steel Helm')), helm(12, 'Good Helm')];
    // Aura of Spirit Drinker (WeaponAuraElemental 170, +0.05) and Hermetic Link (WeaponAuraManaConv 171, x1.5) are in the staff's figures, unlisted (show_aura_buff off).
    const ds = { [STAFF]: orbData(1.07, 0.15), [ORB]: orbData(1.05, 0.12), 11: data({ 28: 350 }, {}, { activeSpellIds: [1485] }), 12: data({ 28: 210 }) };
    const enchantments = [{ spellId: 3257, statModType: 0x9008, statModKey: 170, statModValue: 0.05 }, { spellId: 1479, statModType: 0x5008, statModKey: 171, statModValue: 1.5 }];
    expect([...judge(items, ds, { enchantments }).keys()]).toEqual([ORB, 12]);
    // Without them the staff really is the better one.
    expect([...judge(items, { ...ds, 11: data({ 28: 350 }) }).keys()]).toEqual([]);
  });

  it('a rend, slayer or major cantrip the other lacks is not "clearly worse"; clothing with no armor and rows with no slots are left alone', () => {
    const ds = { 1: swordData(30), 2: swordData(20, 44, { 179: 0x200 }), 3: swordData(20, 44, { 166: 14 }), 4: { ...swordData(20), spells: ['Major Blood Thirst'] }, 5: swordData(20), 6: data({}), 8: swordData(99) };
    const shirt = { guid: 6, name: 'Shirt', where: 'main pack', itemType: 0x4, validLocations: 0x2, coverage: 0x8, value: 20, appraised: true } as AgentItem;
    const items = [worn(sword(1, 'Mine')), sword(2, 'Rend'), sword(3, 'Slayer'), sword(4, 'Cantrip'), sword(5, 'Plain'), shirt, sword(8, 'Unknown slot', { validLocations: undefined })];
    expect([...judge(items, ds).keys()].sort()).toEqual([2, 3, 4]);
  });

  it('a failed appraisal (AC1999) is unknown, not worthless', () => {
    const items = [worn(sword(1, 'Mine')), sword(2, 'Rolled badly')];
    expect(judge(items, { 1: swordData(30), 2: data({}, {}, { failed: true }) }).get(2)).toMatch(/not appraised/);
  });
});
