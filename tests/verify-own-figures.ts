/**
 * BUG.gear-compare-counts-buffs (2026-12-25): the worn piece's armor level was read with Impenetrability VI and banes on
 * it and held against an unenchanted pack piece, so upgrades read as downgrades and were sold for hours (end of retail,
 * a local ACE server). The figures here are the live ones: Yoroi Breastplate 239 against a worn 100 (shown 300, "61
 * LESS"), Sollerets 282 / 130, Kote 231 / 100, Gloves 279 / 197.
 *
 * Spells (ace_world): Impenetrability I 51 (+20), V 1485 (+150), VI 1486 (+200), Brogard's Defiance 2108 (+220),
 * Brittlemail VI 1492; Flame Bane VI 1552 (+1.5), Flame Lure VI 1546; Blood Drinker VI 1616 (+20), Swift Killer; Major
 * Impenetrability 2592 (+40), Minor Hermetic Link 3199 (x1.1). Highlight masks: ACE ArmorMask / WeaponMask / ResistMask.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { appraisalToKeep, packAppraisals, restoreAppraisals } from '../packages/renderer/src/agent/appraisalKeep.ts';
import { equipSwapText, formatGear, gearNote, wearCompare } from '../packages/renderer/src/agent/gear.ts';
import type { AgentAppraisal } from '../packages/renderer/src/agent/itemRecord.ts';
import { ITEM_SPELL_MODS } from '../packages/renderer/src/agent/itemSpellMods.ts';
import { ownArmorRow, ownFigure, ownFiguresText, weaponAuras, type FigureSource } from '../packages/renderer/src/agent/ownFigures.ts';
import { gearKeeps } from '../packages/renderer/src/agent/sellGear.ts';
import type { AgentItem, AgentResult } from '../packages/renderer/src/agent/types.ts';
import { mtBuffedInt, type MtItemData } from '../packages/shared/src/index.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const mod = (id: number): number => ITEM_SPELL_MODS.find((m) => m[0] === id)![2];
const IMPEN1 = 51, IMPEN5 = 1485, IMPEN6 = 1486, BROGARD = 2108, FLAME_BANE = 1552, MAJOR_IMPEN = 2592, DRINKER6 = 1616, LINK_CANTRIP = 3199;
const CHEST = 0x200, HEAD = 0x1;
type Rec = Omit<AgentAppraisal, 'string' | 'bool' | 'did' | 'spells'> & Pick<AgentAppraisal, 'string' | 'bool' | 'did' | 'spells'>;
const rec = (int: Record<number, number>, float: Record<number, number> = {}, more: Partial<AgentAppraisal> = {}): Rec =>
  ({ int, float, string: {}, bool: {}, did: {}, spells: [], spellIds: [], activeSpellIds: [], ...more });
/** As ACE sends a piece with these spells on it: the numbers raised, the spells listed, the bits set. */
const buffed = (al: number, ...active: number[]): Rec => rec({ 28: al + active.reduce((t, s) => t + mod(s), 0) }, {}, { activeSpellIds: active, enchanted: { armor: 1, weapon: 0, resist: 0 } });
const plain = (al: number, more: Partial<AgentAppraisal> = {}): Rec => rec({ 28: al }, {}, { enchanted: { armor: 0, weapon: 0, resist: 0 }, ...more });
const row = (guid: number, name: string, where: string, d: FigureSource, slot = CHEST): AgentItem => ({
  guid, name, where, ...(where === 'equipped' ? { mask: slot } : {}), validLocations: slot, itemType: 0x2, value: 500, appraised: true, ...(d.int[28] !== undefined ? { armorLevel: d.int[28] } : {}), ...ownArmorRow(d, true),
}) as AgentItem;

describe('an item\'s own figures', () => {
  it('takes a listed Impenetrability off, of two of one kind only the strongest (ACE\'s top layer)', () => {
    expect(ownFigure(buffed(100, IMPEN6), 28)).toEqual({ own: 100, shown: 300 });
    expect(ownFigure(rec({ 28: 320 }, {}, { activeSpellIds: [IMPEN6, BROGARD, IMPEN1] }), 28)).toEqual({ own: 100, shown: 320 });
  });
  it('a Brittlemail on it comes off too: the piece is better than it looks', () => {
    expect(ownFigure(rec({ 28: 120 }, {}, { activeSpellIds: [2100] }), 28)).toEqual({ own: 120 - mod(2100), shown: 120 });
    expect(mod(2100)).toBeLessThan(0);
  });
  it('its own cantrip counts, at work or not; its own ordinary spell does not, and is said', () => {
    const inPack = plain(100, { spellIds: [MAJOR_IMPEN] });
    const onYou = rec({ 28: 340 }, {}, { spellIds: [MAJOR_IMPEN], activeSpellIds: [MAJOR_IMPEN, IMPEN6] });
    expect(ownFigure(inPack, 28)!.own).toBe(140);
    expect(ownFigure(onYou, 28)!.own).toBe(140);
    expect(ownArmorRow(plain(100, { spellIds: [IMPEN5] }), false)).toEqual({ spellArmor: 150 });
    expect(ownFigure(rec({ 28: 250 }, {}, { spellIds: [IMPEN5], activeSpellIds: [IMPEN5] }), 28)!.own).toBe(100);
  });
  it('protections: a bane comes off; at the server\'s limit of 2 it can\'t, and is not guessed', () => {
    expect(ownFigure(rec({ 28: 100 }, { 17: 1.8 }, { activeSpellIds: [FLAME_BANE] }), 17)).toEqual({ own: Math.round((1.8 - mod(FLAME_BANE)) * 1e4) / 1e4, shown: 1.8 });
    expect(ownFigure(rec({ 28: 100 }, { 17: 2 }, { activeSpellIds: [FLAME_BANE] }), 17)).toEqual({ own: null, shown: 2 });
    expect(ownFigure(rec({ 28: 100 }, { 17: 2 }, { activeSpellIds: [FLAME_BANE], own: { 17: 0.8 } }), 17)).toEqual({ own: 0.8, shown: 2 });
  });
  it('weapons: the spell on it, your auras of when it was appraised, never on an unenchantable one', () => {
    const auras = weaponAuras([
      { spellId: 4395, statModType: 0x4, statModKey: 360, statModValue: 24 }, { spellId: 4418, statModType: 0x8 | 0x4000, statModKey: 171, statModValue: 1.8 },
      { spellId: 4417, statModType: 0x4, statModKey: 361, statModValue: -80 }, { spellId: 2, statModType: 0x2, statModKey: 6, statModValue: 40 },
    ]);
    expect(auras).toHaveLength(3);
    const sword = { int: { 44: 64, 49: 20 }, float: { 144: 0.18 }, auras };
    expect(ownFigure(sword, 44)!.own).toBe(40);
    expect(ownFigure(sword, 49)!.own).toBe(100);
    expect(ownFigure(sword, 144)!.own).toBeCloseTo(0.1, 5);
    // The auras of its time are the ones in it: what is on you now is not asked again.
    expect(ownFigure({ ...sword, auras: [] }, 44, auras)!.own).toBe(64);
    expect(ownFigure({ ...sword, int: { ...sword.int, 36: 9999 } }, 44)!.own).toBe(64);
    expect(ownFigure({ int: { 44: 60 }, float: {}, activeSpellIds: [DRINKER6] }, 44)!.own).toBe(60 - mod(DRINKER6));
    expect(ownFigure({ int: {}, float: { 144: 0.1 }, spellIds: [LINK_CANTRIP] }, 144)!.own).toBeCloseTo(0.11, 5);
    // Swift Killer floors the speed at 0: what it was can't be told.
    expect(ownFigure({ ...sword, int: { 44: 64, 49: 0 } }, 49)!.own).toBeNull();
  });
  it('GDL and AC1999: marked and not listed can\'t be told, unless it was seen without; unmarked is its own', () => {
    const marked = rec({ 28: 300 }, {}, { enchanted: { armor: 1, weapon: 0, resist: 0 } });
    expect(ownFigure(marked, 28)).toEqual({ own: null, shown: 300 });
    expect(ownFigure(plain(239), 28)).toEqual({ own: 239, shown: 239 });
    const kept = appraisalToKeep(appraisalToKeep(undefined, plain(100)), marked);
    expect(ownFigure(kept, 28)).toEqual({ own: 100, shown: 300 });
    // … and still after a reload of the tab.
    const store = new Map<number, AgentAppraisal>();
    restoreAppraisals(store, packAppraisals(new Map([[7, kept]]), () => true), () => true);
    expect(ownFigure(store.get(7)!, 28)).toEqual({ own: 100, shown: 300 });
    // A later look without spells replaces what was remembered (it was tinkered since).
    expect(appraisalToKeep(kept, plain(120)).own![28]).toBe(120);
  });
  it('Classic CustomDM: worn armor capped by your skill did not get worse', () => {
    const inPack = appraisalToKeep(undefined, plain(200));
    const capped = appraisalToKeep(inPack, rec({ 28: 320 }, {}, { activeSpellIds: [IMPEN6], enchanted: { armor: 1, weapon: 0, resist: 0 } }));
    expect(ownFigure(capped, 28)!.own).toBe(200);
  });
  it('Mag-Tools\' own reckoning is left as it is (level VI up)', () => {
    const it0 = { id: 1, name: 'x', objectClass: 0, int: { 28: 120 }, float: {}, spells: [], activeSpellIds: [IMPEN1] } as unknown as MtItemData;
    expect(mtBuffedInt(it0, 28)).toBe(120);
  });
});

describe('gear held against gear', () => {
  for (const [name, own, worn] of [['Yoroi Breastplate', 239, 100], ['Sollerets', 282, 130], ['Kote', 231, 100], ['Gloves', 279, 197]] as const) {
    it(`${name} ${own} against a worn ${worn} in Impenetrability VI: an upgrade`, () => {
      const items = [row(1, 'Old Piece', 'equipped', buffed(worn, IMPEN6)), row(2, name, 'main pack', plain(own))];
      const c = wearCompare(items[1]!, items)!;
      expect(c.verdict).toBe('better');
      expect(c.text).toContain(`Old Piece #1 (AL ${worn}, ${worn + 200} with the spells on it now)`);
      expect(c.text).toContain(`added up, without the spells cast on them): chest ${worn} → ${own}: BETTER`);
      expect(gearNote(items[1]!, items)).toContain(`AL ${own} vs your ${worn} (without the spells cast on them)`);
      expect(formatGear(items)).toContain(`AL ${worn}, ${worn + 200} with the spells on it now`);
      const swapped = [{ ...items[0]!, where: 'main pack', mask: undefined }, { ...items[1]!, where: 'equipped', mask: CHEST }] as AgentItem[];
      expect(equipSwapText(2, items, swapped)).toContain(`armor level ${worn} → ${own} where they overlap, without the spells cast on them: ${own - worn} more`);
    });
  }
  it('a real downgrade is one, also when the pack piece is the buffed one', () => {
    const items = [row(1, 'Mine', 'equipped', plain(200)), row(2, 'Buffed', 'main pack', buffed(150, IMPEN6)), row(3, 'Both', 'main pack', plain(90))];
    expect(wearCompare(items[1]!, items)!.verdict).toBe('worse');
    expect(wearCompare(items[2]!, items)!.verdict).toBe('worse');
  });
  it('a figure that can\'t be told: no verdict, the piece named, nothing said worse', () => {
    const items = [row(1, 'Mine', 'equipped', rec({ 28: 300 }, {}, { enchanted: { armor: 1 } })), row(2, 'Found', 'main pack', plain(239))];
    const c = wearCompare(items[1]!, items)!;
    expect(c.verdict).toBe('unknown');
    expect(c.unappraised).toEqual([]);
    expect(c.text).toMatch(/not compared: Mine #1 has spells on it, and this server doesn't say how much/);
    expect(c.text).not.toMatch(/WORSE|LESS/);
    const swapped = [{ ...items[0]!, where: 'main pack', mask: undefined }, { ...items[1]!, where: 'equipped', mask: CHEST }] as AgentItem[];
    expect(equipSwapText(2, items, swapped)).toMatch(/armor levels not compared: Mine #1/);
  });
  it('a shield the same way', () => {
    const items = [row(1, 'Buckler', 'equipped', buffed(40, IMPEN6), 0x200000), row(2, 'Kite Shield', 'main pack', plain(70), 0x200000)];
    expect(wearCompare(items[1]!, items)!.text).toContain('BETTER by 30, without the spells cast on them');
  });
  it('protections that turn it round for a damage type are said, banes off', () => {
    const prot = (fire: number): Record<number, number> => ({ 13: 1, 14: 1, 15: 1, 16: 1, 17: fire, 18: 1, 19: 1 });
    const mine = rec({ 28: 100 }, { ...prot(0.3 + 1.5) }, { activeSpellIds: [FLAME_BANE] });
    const items = [row(1, 'Mine', 'equipped', mine, HEAD), row(2, 'Fireproof', 'main pack', rec({ 28: 90 }, prot(1)), HEAD)];
    expect(mod(FLAME_BANE)).toBe(1.5);
    const c = wearCompare(items[1]!, items)!;
    expect(c.verdict).toBe('worse');
    expect(c.text).toContain('with their protections counted, more against fire (head 30 → 90)');
    expect(c.text).not.toMatch(/less against/);
  });
});

describe('a bulk sale', () => {
  const judge = (ds: Record<number, Rec>, items: AgentItem[]) => gearKeeps({ items, appraisal: (g) => ds[g] ?? null, skills: [], enchantments: [] });
  it('keeps the upgrades, sells the real downgrade', () => {
    const ds = { 1: buffed(100, IMPEN6), 2: plain(239), 3: plain(60) };
    const items = [row(1, 'Mine', 'equipped', ds[1]), row(2, 'Yoroi Breastplate', 'main pack', ds[2]), row(3, 'Rag', 'main pack', ds[3])];
    expect([...judge(ds, items)]).toEqual([[2, 'better armor than what you wear there']]);
  });
  it('keeps what can\'t be compared, with the reason', () => {
    const ds = { 1: rec({ 28: 300 }, {}, { enchanted: { armor: 1 } }), 2: plain(100) };
    expect(judge(ds, [row(1, 'Mine', 'equipped', ds[1]), row(2, 'Found', 'main pack', ds[2])]).get(2)).toMatch(/an armor level has spells in it and this server doesn't say how much/);
  });
  it('keeps a piece whose own Impenetrability makes it no worse', () => {
    const ds = { 1: plain(200), 2: plain(100, { spellIds: [IMPEN5] }), 3: plain(40, { spellIds: [IMPEN5] }) };
    const items = [row(1, 'Mine', 'equipped', ds[1]), row(2, 'Spelled', 'main pack', ds[2]), row(3, 'Weak', 'main pack', ds[3])];
    expect([...judge(ds, items)]).toEqual([[2, 'less armor than you wear there, but not with its own spell at work']]);
  });
  it('a weapon in hand whose damage can\'t be told never makes a pack one "worse"', () => {
    const w = (guid: number, where: string): AgentItem => ({ guid, name: `Sword ${guid}`, where, ...(where === 'equipped' ? { mask: 0x100000 } : {}), validLocations: 0x100000, itemType: 0x1, value: 100, appraised: true });
    const ds = { 1: rec({ 44: 60 }, {}, { enchanted: { weapon: 0x8 } }), 2: rec({ 44: 45 }, {}, { enchanted: { weapon: 0 } }) };
    expect(judge(ds, [w(1, 'equipped'), w(2, 'main pack')]).get(2)).toMatch(/the average damage without spells can't be told/);
    const seen = { ...ds, 1: { ...ds[1], own: { 44: 50 } } };
    expect(judge(seen, [w(1, 'equipped'), w(2, 'main pack')]).size).toBe(0);
  });
});

describe('through the tools', () => {
  let host: FakeHost, api: AgentApi;
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'log').mockImplementation(() => {}); host = new FakeHost(); api = new AgentApi(host); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  const settle = async <T,>(p: Promise<T>): Promise<T> => {
    let out: T | undefined;
    void p.then((x) => { out = x; });
    for (let t = 0; t < 20_000 && out === undefined; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
    return out!;
  };
  it('ac_equip and ac_appraise speak of the own figures', async () => {
    const it0 = (guid: number, name: string, where: string): AgentItem => ({ guid, name, where, ...(where === 'equipped' ? { mask: HEAD } : {}), validLocations: HEAD, itemType: 0x2 });
    host.inv = [it0(1, 'Cap', 'equipped'), it0(2, 'Helm', 'main pack')];
    host.appraisalDatas.set(1, buffed(100, IMPEN6) as never); host.appraisalDatas.set(2, plain(239) as never);
    host.wield = (g) => { host.inv = [it0(1, 'Cap', 'main pack'), it0(2, 'Helm', g === 2 ? 'equipped' : 'main pack')]; return true; };
    const r = await settle((api.surface() as unknown as { equip(g: number): Promise<AgentResult> }).equip(2));
    expect(r.message).toContain('armor level 100 → 239 where they overlap, without the spells cast on them: 139 more');
    host.appraisal = () => 'Cap: armor level 300';
    const a = await settle(api.appraise(1, { quiet: true }));
    expect(a.message).toContain('its own figures, without spells cast on it: armor level 100 (300 now)');
  });
  it('nothing is added to the appraisal of a thing with no spells', () => {
    expect(ownFiguresText(plain(100))).toBe('');
    expect(ownFiguresText(rec({ 28: 300 }, {}, { enchanted: { armor: 1 } }))).toMatch(/its own armor level can't be told until they wear off/);
  });
});
