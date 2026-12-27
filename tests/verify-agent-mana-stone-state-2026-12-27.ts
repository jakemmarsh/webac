/**
 * BUG.agent-mana-stone-state (JawnTide, an AI-played mage, 2026-12-27 06:50–07:45Z; reproduced on local ACE):
 * 1. a looted stone never examined showed no charge at all; used on worn Loafers with 6 mana it was empty, and ACE
 *    drained and destroyed them (ACE ManaStone.HandleActionUseOnTarget), a use retail asks about first
 *    (TargetedUsageConfirmation_ManaStone @ 00566140);
 * 2. two stones examined empty and then charged from gems read "EMPTY" half an hour later: ACE tells only the glow
 *    (ManaStone.SetUiEffect), and the old examination won over it;
 * 3. refilling worn armor that still had mana said its spells "went off when its mana ran out": ACE lists only the
 *    strongest spell of a category on an item (GetEnchantmentsTopLayer), so its own Bane under a cast one was unlisted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { formatInventory } from '../packages/renderer/src/agent/format.ts';
import { noteStatUpdate, type AgentAppraisal } from '../packages/renderer/src/agent/itemRecord.ts';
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
