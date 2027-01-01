/**
 * BUG.agent-mana-stone-state (JawnTide, an AI-played mage, 2026-12-27 06:50–07:45Z; reproduced on local ACE):
 * 1. a looted stone never examined showed no charge at all; used on worn Loafers with 6 mana it was empty, and ACE
 *    drained and destroyed them (ACE ManaStone.HandleActionUseOnTarget), a use retail asks about first
 *    (TargetedUsageConfirmation_ManaStone @ 00566140);
 * 2. two stones examined empty and then charged from gems read "EMPTY" half an hour later: ACE tells only the glow
 *    (ManaStone.SetUiEffect), and the old examination won over it;
 * 3. refilling worn armor that still had mana said its spells "went off when its mana ran out": ACE lists only the
 *    strongest spell of a category on an item (GetEnchantmentsTopLayer), so its own Bane under a cast one was unlisted.
 *
 * BUG.agent-gear-spells-off-unsaid (2027-01-01): eight worn pieces' cantrips were off for 1 h 40 min with nothing said.
 * ACE takes an emptied item's spells off and a refill does not put them back (only a wield does); the tools knew it from
 * the one "is out of Mana." line alone, which a reload or a look during a relog lost.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { formatInventory, formatObservation } from '../packages/renderer/src/agent/format.ts';
import { noteStatUpdate, sameExam, withPublicDescription, type AgentAppraisal } from '../packages/renderer/src/agent/itemRecord.ts';
import { restoreAppraisals } from '../packages/renderer/src/agent/appraisalKeep.ts';
import { ALL_MODULES_OFF, emptyVtankData } from '../packages/shared/src/routines/index.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const STONE = 0x80000101, LOAFERS = 0x80000102, GEM = 0x80000103;
const MANA_STONE = 0x80000, UI_EFFECTS = 18, CUR_MANA = 107, STRUCTURE = 92;
const data = (int: Record<number, number>, own: number[] = [], active: number[] = []) => ({ int, float: {}, string: {}, bool: {}, did: {}, spells: [], spellIds: own, activeSpellIds: active });

let host: FakeHost;
let api: AgentApi;
beforeEach(() => {
  vi.useFakeTimers();
  host = new FakeHost();
  api = new AgentApi(host);
  host.inv = [
    { guid: LOAFERS, name: 'Loafers', where: 'equipped', slot: 'Feet', itemType: 0x4, uiEffects: 0x1 },
    { guid: STONE, name: 'Major Mana Stone', where: 'main pack', itemType: MANA_STONE },
    { guid: GEM, name: 'Black Opal', where: 'main pack', itemType: 0x800, uiEffects: 0x1 },
  ];
});
afterEach(() => vi.useRealTimers());

async function settle<T>(p: Promise<T>, ms = 20_000): Promise<T | null> {
  let out: T | null = null, done = false;
  void p.then((x) => { out = x; done = true; });
  for (let t = 0; t < ms && !done; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
  return out;
}
const glow = (guid: number, fx: number | undefined): void => { host.inv = host.inv.map((i) => (i.guid === guid ? { ...i, uiEffects: fx } : i)); };
const stone = () => api.inventory().find((i) => i.guid === STONE)?.manaStone;
/** The server's answer to a use-on: `line` in chat a moment later. */
const answer = (line: string, then?: () => void): void => {
  host.useWithTarget = (s, t) => { host.sent.push(`usewith ${s.toString(16)} ${t.toString(16)}`); setTimeout(() => { then?.(); api.pushChat(line, 0); }, 300); return true; };
};

describe('a stone says its charge without an examination', () => {
  it('no glow is EMPTY, a glow is charged (the amount unknown until examined)', () => {
    expect(stone()).toEqual({ charged: false });
    expect(formatInventory(api.inventory())).toMatch(/Major Mana Stone.*EMPTY mana stone/);
    glow(STONE, 0x1);
    expect(stone()).toEqual({ charged: true });
    expect(formatInventory(api.inventory())).toMatch(/Major Mana Stone.*charged: holds mana/);
  });
  it('the glow counts over an examination from before the charge; an examination with mana gives the amount', () => {
    host.appraised.push(STONE);
    host.appraisalDatas.set(STONE, data({}));
    glow(STONE, 0x1);
    expect(stone()).toEqual({ charged: true });
    host.appraisalDatas.set(STONE, data({ [CUR_MANA]: 1168 }));
    expect(stone()).toEqual({ charged: true, mana: 1168 });
  });
});

describe('an empty stone on something you wear is refused', () => {
  it('by hand and by a routine; nothing is sent', async () => {
    for (const r of [await settle(api.useOnReported(STONE, LOAFERS)), api.useOn(STONE, LOAFERS), await settle(api.useCarried(STONE, LOAFERS))]) {
      expect(r?.ok).toBe(false);
      expect(r?.message).toMatch(/^Major Mana Stone not used on Loafers: the stone is EMPTY.*DESTROY it.*ac_unequip it first/);
    }
    expect(host.sent.filter((s) => s.startsWith('usewith'))).toEqual([]);
  });
  it('a charged stone on it, and an empty stone on a carried item, go through', async () => {
    answer('The Mana Stone drains 1,168 points of mana from the Black Opal.');
    expect((await settle(api.useOnReported(STONE, GEM)))?.ok).toBe(true);
    // The stone is examined again: its new amount.
    expect(host.appraiseCalls).toContainEqual({ guid: STONE, quiet: true });
    glow(STONE, 0x1);
    answer('The Mana Stone gives 895 points of mana to the Loafers.');
    expect((await settle(api.useOnReported(STONE, LOAFERS)))?.ok).toBe(true);
    expect(host.sent.filter((s) => s.startsWith('usewith'))).toHaveLength(2);
  });
  it('used on yourself, every worn item with mana is examined again; a use that moved no mana looks at nothing', async () => {
    glow(STONE, 0x1);
    host.appraised.push(LOAFERS);
    host.appraisalDatas.set(LOAFERS, data({ 107: 10, 108: 500 }));
    answer('You have no items equipped that need mana.');
    await settle(api.useOnReported(STONE, 'self'));
    expect(host.appraiseCalls).toEqual([]);
    answer('The Mana Stone gives 490 points of mana to the following items: Loafers.');
    await settle(api.useOnReported(STONE, 'self'));
    expect(host.appraiseCalls.map((c) => c.guid).sort()).toEqual([STONE, LOAFERS].sort());
  });
});

describe('what a refill says of the item\'s spells', () => {
  const BANE3 = 10, BANE6 = 11, PROC = 12;
  beforeEach(() => {
    glow(STONE, 0x1);
    host.appraised.push(LOAFERS);
    const sp = (name: string, category: number, power: number) => ({ name, desc: '', category, school: 3, bitfield: 0, power });
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => ({ spells: new Map([[BANE3, sp('Flame Bane III', 160, 100)], [BANE6, sp('Flame Bane VI', 160, 250)], [PROC, sp('Blood Drinker', 154, 100)]]) });
    answer('The Mana Stone gives 838 points of mana to the Loafers.', () => { const d = host.appraisalDatas.get(LOAFERS)!; host.appraisalDatas.set(LOAFERS, { ...d, int: { ...d.int, 107: 1250 } }); });
  });
  it('its own Bane under a stronger one cast on it is on', async () => {
    host.appraisalDatas.set(LOAFERS, data({ 107: 412, 108: 1250 }, [BANE3], [BANE6]));
    expect((await settle(api.useOnReported(STONE, LOAFERS)))?.message).toMatch(/mana 1,250\/1,250; its spells are on: Flame Bane III$/);
  });
  it('a weaker one on it does not cover for it', async () => {
    host.appraisalDatas.set(LOAFERS, data({ 107: 0, 108: 1250 }, [BANE6], [BANE3]));
    expect((await settle(api.useOnReported(STONE, LOAFERS)))?.message).toMatch(/its spells are OFF: Flame Bane VI/);
  });
  it('one not seen on, in an item that still had mana, is not put down to the mana running out', async () => {
    host.appraisalDatas.set(LOAFERS, data({ 107: 412, 108: 1250 }, [PROC], []));
    const m = (await settle(api.useOnReported(STONE, LOAFERS)))!.message;
    expect(m).toMatch(/not seen on: Blood Drinker \(it had mana before this/);
    expect(m).not.toMatch(/ran out,|went off/);
  });
  it('one that did run out still says so', async () => {
    api.pushChat('Your Loafers is out of Mana.', 0x11);
    host.appraisalDatas.set(LOAFERS, data({ 107: 0, 108: 1250 }, [PROC], []));
    expect((await settle(api.useOnReported(STONE, LOAFERS)))?.message).toMatch(/its spells are OFF: Blood Drinker[\s\S]*ac_unequip Loafers, then ac_equip it/);
  });
});

describe('noteStatUpdate: an examination follows the server\'s later word', () => {
  const recs = (int: Record<number, number>): Map<number, AgentAppraisal> => new Map([[1, { ...data({}), string: {}, int } as AgentAppraisal]]);
  it('a stone\'s glow changing makes its examined mana unknown; another item\'s glow does not', () => {
    const r = recs({ [CUR_MANA]: 900 });
    expect(noteStatUpdate(r, 1, UI_EFFECTS, 0, 0x800)).toBe(false);
    expect(r.get(1)!.int[CUR_MANA]).toBe(900);
    expect(noteStatUpdate(r, 1, UI_EFFECTS, 0, MANA_STONE)).toBe(true);
    expect(r.get(1)!.int[CUR_MANA]).toBeUndefined();
  });
  it('mana told outright (GDL, AC1999) and a kit\'s uses left are taken; unexamined items and other stats are left alone', () => {
    const r = recs({ [CUR_MANA]: 5, [STRUCTURE]: 50 });
    expect(noteStatUpdate(r, 1, CUR_MANA, 700, 0x2)).toBe(true);
    expect(noteStatUpdate(r, 1, STRUCTURE, 49, 0x80)).toBe(true);
    expect(r.get(1)!.int).toEqual({ [CUR_MANA]: 700, [STRUCTURE]: 49 });
    expect(noteStatUpdate(r, 1, 28, 300, 0x2)).toBe(false);
    expect(noteStatUpdate(r, 2, CUR_MANA, 700, 0x2)).toBe(false);
  });
});

describe('a worn item whose own spells are off is known from the item (BUG.agent-gear-spells-off-unsaid)', () => {
  const RING = 0x80000201, WATCH = 0x80000202, VEST = 0x80000203;
  const COORD = 21, FOCUS = 22, IMPEN = 23, COORD_BUFF = 24, PROC = 25, BOLT = 26, WARD = 27;
  const table = new Map([
    [COORD, 'Major Coordination', 100, 1, 300], [FOCUS, 'Major Focus', 101, 1, 300], [IMPEN, 'Major Impenetrability', 102, 3, 300],
    [COORD_BUFF, 'Coordination Self VIII', 100, 1, 400], [PROC, 'Cloaked in Skill', 103, 1, 300], [BOLT, 'Flame Bolt VI', 104, 2, 250], [WARD, 'Major Flame Ward', 105, 1, 300],
  ].map(([id, name, category, school, power]) => [id as number, { name: name as string, desc: '', category: category as number, school: school as number, bitfield: id === BOLT ? 0 : 0x4, power: power as number, ...(id === BOLT ? {} : { duration: 1800 }) }]));
  type Exam = ReturnType<typeof data> & { at: number; failed?: boolean };
  /** What the server would answer now: mana, own spells, spells listed on the item. */
  let items: Map<number, { cur: number; max: number; own: number[]; on: number[]; did?: Record<number, number>; int?: Record<number, number>; failed?: boolean }>;
  let store: Map<number, Exam>;
  const examine = (g: number): void => {
    const i = items.get(g);
    if (i) store.set(g, { ...data({ 107: i.cur, 108: i.max, ...i.int }, i.own, i.on), did: i.did ?? {}, at: host.t, ...(i.failed ? { failed: true } : {}) } as Exam);
  };
  const lit = (...ids: number[]): void => { host.buffs = ids.map((id) => ({ name: table.get(id)!.name, remaining: id === COORD_BUFF ? 900 : -1, spellId: id, beneficial: true })) as never; };
  const look = (): string => formatObservation(api.observe({}));
  const off = (): number[] => api.gearSpellsOff().items.map((m) => m.guid);
  const gearEvents = (): string[] => api.eventsSince(0).filter((e) => e.type === 'gear').map((e) => e.text);
  const extra = (o: Record<string, unknown>): void => { Object.assign(host, o); };
  const quiet = (ms: number): void => run(api, host, ms, { physics: false });

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    store = new Map();
    items = new Map([
      [RING, { cur: 480, max: 500, own: [COORD], on: [] }],
      [WATCH, { cur: 480, max: 500, own: [FOCUS], on: [] }],
      [VEST, { cur: 480, max: 500, own: [IMPEN, WARD], on: [IMPEN] }],
    ]);
    host.inv = [
      { guid: RING, name: 'Ring', where: 'equipped', itemType: 0x8 }, { guid: WATCH, name: 'Pocket Watch', where: 'equipped', itemType: 0x8 },
      { guid: VEST, name: 'Vest', where: 'equipped', itemType: 0x2 }, { guid: STONE, name: 'Mana Stone', where: 'main pack', itemType: MANA_STONE, uiEffects: 0x1 },
    ];
    lit(COORD, FOCUS, WARD);
    extra({
      spellTableData: () => ({ spells: table }),
      // As the page: a quiet appraisal's answer comes a moment later, and every read builds a new object.
      appraise: (g: number, q?: boolean) => { host.appraiseCalls.push({ guid: g, quiet: !!q }); setTimeout(() => examine(g), 150); },
      appraisalData: (g: number) => { const d = store.get(g); return d ? withPublicDescription(d as never, { itemType: 1 }) : null; },
    });
    for (const g of items.keys()) examine(g);
    quiet(1000);
  });
  afterEach(() => vi.restoreAllMocks());

  it('everything on: no line, no event, no mark, however long', () => {
    for (let i = 0; i < 10; i++) { quiet(60_000); expect(look()).not.toMatch(/gear (?:out of|with its)/); }
    expect(gearEvents()).toEqual([]);
    expect(formatInventory(api.inventory())).not.toMatch(/spells are O/);
  });

  it('a page that never saw the out-of-mana line: said after a second look at it, with one event, until it is worn again', async () => {
    lit(FOCUS, WARD); // the ring's cantrip is off; it was refilled since
    expect(look()).not.toMatch(/gear with its spells/);
    quiet(10_000);
    expect(look()).toMatch(/gear with its spells OFF, though it has mana: Ring #80000201 \(mana 480\/500; off: Major Coordination\): the server turns them back on only when it is wielded again with mana in it: ac_unequip Ring, then ac_equip it\. If they stay off/);
    expect(formatInventory(api.inventory())).toMatch(/Ring .*mana 480\/500, its spells are OFF/);
    quiet(120_000);
    look();
    expect(gearEvents()).toEqual([expect.stringMatching(/^the spells of your Ring #80000201 \(.*\) are off: .*ac_unequip Ring/)]);
    // Taken off and worn again by hand: on.
    lit(COORD, FOCUS, WARD);
    for (let i = 0; i < 5; i++) { quiet(20_000); look(); }
    expect(off()).toEqual([]);
  });

  it('a look while a relog has the worn list empty, or part filled, forgets nothing; a piece in the pack is done with', () => {
    // Its last appraisal still says 480: the server's word that it is empty is newer.
    items.get(RING)!.cur = 0; lit(FOCUS, WARD);
    api.pushChat('Your Ring is out of Mana.', 0x11);
    expect(off()).toEqual([RING]);
    const inv = host.inv;
    host.inv = []; look();
    host.inv = inv.filter((i) => i.guid !== RING); look();
    host.inv = inv;
    expect(look()).toMatch(/gear out of mana \(its spells are off\): Ring/);
    host.inv = inv.map((i) => (i.guid === RING ? { ...i, where: 'main pack' } : i));
    expect(off()).toEqual([]);
  });

  it('says nothing when it can\'t be told', () => {
    const quietly = (why: string): void => { for (let i = 0; i < 4; i++) { quiet(15_000); expect(look(), why).not.toMatch(/gear (?:out of|with its)/); } expect(gearEvents(), why).toEqual([]); };
    const only = (g: number, over: Partial<NonNullable<ReturnType<typeof items.get>>>): void => { items = new Map([[g, { ...items.get(g)!, ...over }]]); host.inv = host.inv.filter((i) => i.guid === g); examine(g); };
    const all = new Map(items), inv = host.inv;
    const reset = (): void => { items = new Map(all); host.inv = inv; api = new AgentApi(host); };
    lit(COORD_BUFF); only(RING, {}); quietly('a stronger buff of the category covers it');
    reset(); lit(); only(RING, { max: 0 }); quietly('no mana pool');
    reset(); only(RING, { own: [PROC], did: { 55: PROC } }); quietly('a proc');
    reset(); only(RING, { own: [COORD], did: { 28: COORD } }); quietly('cast on use');
    reset(); only(RING, { own: [BOLT] }); quietly('no enchantment');
    reset(); only(RING, { own: [COORD, 999] }); quietly('a spell the table does not know');
    reset(); only(RING, { failed: true }); quietly('a failed appraisal');
    reset(); only(RING, { own: [IMPEN] }); quietly('an item spell on jewelry: the server lists none there');
    reset(); only(VEST, { own: [IMPEN], on: [], int: { 36: 9999 } }); quietly('unenchantable');
    reset(); extra({ spellTableData: () => null }); only(RING, {}); quietly('no spell table');
  });

  it('a wield or login whose enchantments come a moment later is no alarm', () => {
    lit(); look(); quiet(3000); look();
    lit(COORD, FOCUS, WARD); quiet(60_000); look();
    expect(gearEvents()).toEqual([]);
  });

  it('two worn pieces with the same cantrip: its being on you does not vouch for either, their other spells do', () => {
    items.get(RING)!.own = [COORD, WARD]; items.get(WATCH)!.own = [COORD, FOCUS]; items.delete(VEST);
    host.inv = host.inv.filter((i) => i.guid !== VEST);
    examine(RING); examine(WATCH);
    lit(COORD, FOCUS); // the watch is on, the ring is not
    look(); quiet(40_000); look();
    expect(off()).toEqual([RING]);
  });

  it('a requirement you don\'t meet is named, and no re-wield is promised', () => {
    extra({ skillList: () => [{ id: 14, name: 'Arcane Lore', training: 'trained', base: 100, buffed: 100 }] });
    items.get(RING)!.int = { 109: 250 }; lit(FOCUS, WARD); examine(RING);
    look(); quiet(40_000);
    const line = look().split('\n').find((l) => l.startsWith('gear with its spells OFF'))!;
    expect(line).toMatch(/Ring needs 250 Arcane Lore, which you don't have/);
    expect(line).not.toMatch(/ac_equip/);
  });

  const pour = (then: () => void): void => answer('The Mana Stone gives 3,912 points of mana to the following items: Ring, Pocket Watch, Vest.\nYour items are fully charged.', then);
  const fill = (): void => { for (const i of items.values()) i.cur = i.max; };

  it('a pour on yourself names the pieces still off and the re-wield; nothing extra when all are on', async () => {
    lit(WARD);
    pour(fill);
    const m = (await settle(api.useOnReported(STONE, 'self'), 30_000))!.message;
    expect(m).toMatch(/Your items are fully charged\.\n {2}\(spells still OFF on 2 worn pieces: Ring #80000201 \(mana 500\/500; off: Major Coordination\), Pocket Watch #80000202 \(mana 500\/500; off: Major Focus\): .*ac_unequip, then ac_equip each\./);
    expect(look()).toMatch(/gear with its spells OFF, though it has mana: Ring/);
    lit(COORD, FOCUS, WARD);
    const on = (await settle(api.useOnReported(STONE, 'self'), 30_000))!.message;
    expect(on).toMatch(/Your items are fully charged\.$/);
    expect(off()).toEqual([]);
  });

  it('a refill of one piece that went off long before says OFF, not "a proc"', async () => {
    lit(FOCUS, WARD);
    answer('The Mana Stone gives 20 points of mana to the Ring.', fill);
    expect((await settle(api.useOnReported(STONE, RING), 30_000))?.message).toMatch(/Ring now: mana 500\/500; its spells are OFF: Major Coordination[\s\S]*ac_unequip Ring, then ac_equip it/);
  });

  it('ClassicACE\'s CustomDM turns them back on itself: no re-wield advised', async () => {
    items.get(RING)!.cur = 0; examine(RING); lit(FOCUS, WARD);
    api.pushChat('Your Ring is out of Mana.', 0x11);
    pour(() => { fill(); setTimeout(() => { lit(COORD, FOCUS, WARD); api.pushChat('You now meet the requirements to activate the Ring!', 0x11); }, 4000); });
    expect((await settle(api.useOnReported(STONE, 'self'), 30_000))?.message).toMatch(/Your items are fully charged\.$/);
    expect(off()).toEqual([]);
    // It is known from then on: the next time, the advice is the refill alone.
    items.get(RING)!.cur = 0; examine(RING); lit(FOCUS, WARD);
    api.pushChat('Your Ring is out of Mana.', 0x11);
    expect(gearEvents().at(-1)).not.toMatch(/worn again/);
    const line = look().split('\n').find((l) => l.startsWith('gear out of mana'))!;
    expect(line).toMatch(/turns its spells back on by itself/);
    expect(line).not.toMatch(/ac_equip/);
  });

  it('CustomDM turning a piece off for a requirement: said once, and never a re-wield', () => {
    lit(FOCUS, WARD);
    api.pushChat('You no longer meet the requirements to activate the Ring!', 0x11);
    look(); quiet(60_000);
    const line = look().split('\n').find((l) => l.startsWith('gear with its spells OFF'))!;
    expect(line).toMatch(/you no longer meet its activation requirements.*turns them back on by itself once you meet/);
    expect(line).not.toMatch(/ac_equip/);
    expect(gearEvents()).toHaveLength(1);
  });

  it('GDL lists no spells on an item: an unmarked figure is off, and no wait for the spells to come back', async () => {
    vi.spyOn(host as unknown as { fallServer: unknown }, 'fallServer', 'get').mockReturnValue(() => 'gdle');
    lit(WARD, FOCUS);
    pour(fill);
    const t0 = host.t;
    expect((await settle(api.useOnReported(STONE, 'self'), 30_000))?.message).toMatch(/spells still OFF on 1 worn piece: Ring/);
    expect(host.t - t0).toBeLessThan(4000);
  });

  it('AC1999 stones work on one item only: yourself is refused with that, and the refill line does not offer it', async () => {
    extra({ manaStoneOnSelf: () => false });
    const r = await settle(api.useOnReported(STONE, 'self'));
    expect(r?.ok).toBe(false);
    expect(r?.message).toMatch(/works on one item at a time/);
    expect(host.sent.filter((s) => s.startsWith('usewith'))).toEqual([]);
    api.pushChat('Your Ring is low on Mana.', 0x11);
    expect(look()).toMatch(/refill: ac_use_on a charged stone on it \(target= the item\):/);
  });

  it('the spells an emptied item takes with it are no buffs to recast; one of yours is', () => {
    api.pushChat('Your Ring is out of Mana.', 0x07);
    api.pushChat('Major Coordination has expired.', 0x07);
    api.pushChat('Coordination Self VIII has expired.', 0x07);
    expect(api.eventsSince(0).filter((e) => e.type === 'buff-expired').map((e) => e.text)).toEqual([expect.stringMatching(/^your Coordination Self VIII has expired/)]);
  });

  it('worn mana is read again every five minutes on a page that builds a new record each read, and its time left runs down', () => {
    extra({ agentAttached: () => true });
    const asks = (): number => host.appraiseCalls.filter((c) => c.guid === RING).length;
    look(); quiet(1000); look();
    const n = asks();
    quiet(60_000); look();
    expect(asks()).toBe(n);
    quiet(AgentApi.GEAR_MANA_REREAD_MS); look();
    expect(asks()).toBe(n + 1);
  });

  it('the macro\'s refill logs the pieces left off, once; on AC1999 its stone goes on the low item', async () => {
    const v = emptyVtankData();
    v.consumables = ['Mana Stone'];
    const profile = { name: 'VT', modules: { ...ALL_MODULES_OFF, inventory: true }, initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [], buffSets: [], routes: [], macro: true, vtank: v, settings: { EnableBuffing: false, AutoStack: false, AutoFellowManagement: false } };
    lit(FOCUS, WARD);
    api.routine.start(profile as never);
    await settle(new Promise(() => {}), 60_000);
    const said = (): string[] => api.eventsSince(0).filter((e) => e.type === 'routine' && /are off though/.test(e.text)).map((e) => e.text);
    expect(said()).toEqual([expect.stringMatching(/^the spells of Ring are off though it holds mana: .*ac_unequip Ring, then ac_equip it/)]);
    extra({ manaStoneOnSelf: () => false });
    items.set(STONE, { cur: 900, max: 0, own: [], on: [] }); examine(STONE);
    items.get(WATCH)!.cur = 10; examine(WATCH);
    await settle(new Promise(() => {}), 3000);
    expect(host.sent).toContain(`usewith ${STONE.toString(16)} ${WATCH.toString(16)}`);
    api.routine.stop();
  });
});

describe('sameExam: one examination, however often its record is built', () => {
  it('by arrival time; without one, by object; restored ones are of unknown age', () => {
    const a = { ...data({ 107: 5 }), string: {}, at: 100 } as unknown as AgentAppraisal;
    expect(sameExam(withPublicDescription(a, { itemType: 1 }), withPublicDescription(a, { itemType: 1 }))).toBe(true);
    expect(sameExam(a, { ...a, at: 101 })).toBe(false);
    expect(sameExam({}, {})).toBe(false);
    expect(sameExam(null, null)).toBe(true);
    const store = new Map<number, AgentAppraisal>();
    restoreAppraisals(store, JSON.stringify({ v: 1, rows: [[7, { ...a, at: undefined }]] }), () => true);
    expect(store.get(7)!.at).toBe(-Infinity);
  });
});
