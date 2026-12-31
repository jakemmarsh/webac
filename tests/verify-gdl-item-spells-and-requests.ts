/**
 * webac#46 sweep, last round: what a server leaves out or answers another way.
 *  - BUG.gdl-item-spells-not-on: the GDL family's appraisal has no 0x80000000 entries (enchantments on the item) in its
 *    spell book, only the marks on the enchanted figures; ACE lists them.
 *  - BUG.gdl-mana-lines-unread: "The X has run out of mana." / "The X will run out of mana soon."; ClassicACE's name with
 *    its material, and its CustomDM line when the spells come back.
 *  - BUG.magtools-mana-player-spells: an item's spell on you (duration −1) counts for the mana tracker.
 *  - BUG.classicace-refused-buy-lock: ClassicACE answers a refused purchase with a UseDone alone.
 *  - BUG.ac1999-ddd-repush-held: the DAT set pushed again on a logout to character select.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { spellsOnItem, withSpellsOnItem } from '../packages/renderer/src/agent/ownFigures.ts';
import { respondToShopUseDone } from '../packages/renderer/src/inventory/InventoryRequests.ts';
import { Connection1999 } from '../packages/network/src/era1999/Connection1999.ts';
import { InventoryRequest, InventoryRequestTracker, MtManaTracker, mtPlayerEnchantmentOf, mtWornItemOf, type MtWornItem } from '../packages/shared/src/index.ts';
import { FakeHost } from './_harness/agentFake.ts';

const IMPEN5 = 1485, BLUDGEON_BANE5 = 1515, WILLPOWER3 = 1447, SHIELD = 0x80000201;
const appraisal = (o: Record<string, unknown> = {}) => ({ int: { 107: 400, 108: 500 }, float: { 5: -0.05 }, string: {}, bool: {}, did: {}, spells: [], spellIds: [IMPEN5, BLUDGEON_BANE5], activeSpellIds: [], ...o });
/** Armor mask bits: 0x1 armor level, 0x8 bludgeoning. */
const MARKED = { enchanted: { armor: 0x9, weapon: 0, resist: 0 } };

describe('spellsOnItem', () => {
  it('a server that lists none: the own spells whose figure is marked', () => {
    expect(spellsOnItem(appraisal(MARKED))).toEqual([IMPEN5, BLUDGEON_BANE5]);
    expect(spellsOnItem(appraisal({ enchanted: { armor: 0x1 } }))).toEqual([IMPEN5]);
    expect(spellsOnItem(appraisal({ enchanted: { armor: 0 } }))).toEqual([]);
    expect(spellsOnItem(appraisal())).toEqual([]);
  });
  it('a listing server is taken at its word; a weapon figure raised by your aura says nothing of the weapon\'s spell', () => {
    expect(spellsOnItem(appraisal({ ...MARKED, activeSpellIds: [IMPEN5] }))).toEqual([IMPEN5]);
    const weapon = { spellIds: [35], enchanted: { weapon: 0x8 } }; // Blood Drinker I: damage
    expect(spellsOnItem(appraisal(weapon))).toEqual([35]);
    expect(spellsOnItem(appraisal({ ...weapon, auras: [{ statModType: 0x4, statModKey: 360, statModValue: 20 }] }))).toEqual([]);
  });
});

describe('Mag-Tools\' mana tracker', () => {
  const spell = (id: number) => ({ id, name: `s${id}`, family: id, difficulty: 100 });
  const ench = (id: number) => ({ family: id, difficulty: 100 });
  const rowOf = (a: ReturnType<typeof appraisal>, player: Parameters<typeof mtPlayerEnchantmentOf>[0][] = []) => {
    const w: MtWornItem = mtWornItemOf({ id: 1, name: 'Tower Shield', slot: 1 }, withSpellsOnItem(a), spell, ench, 0);
    return new MtManaTracker({ worn: () => [w], playerEnchantments: () => player.map(mtPlayerEnchantmentOf), now: () => 0 }).rows()[0];
  };
  it('a GDL server\'s worn shield is Active, with its time left', () => {
    expect(rowOf(appraisal(MARKED))).toMatchObject({ state: 'Active', time: '2h13m' });
    expect(rowOf(appraisal({ enchanted: { armor: 0 } }))).toMatchObject({ state: 'NotActive' });
  });
  it('an item\'s spell on you (duration -1) counts; a cast one with time left does not', () => {
    const a = appraisal({ spellIds: [WILLPOWER3], activeSpellIds: [] });
    const on = (duration: number) => rowOf(a, [{ spellCategory: WILLPOWER3, powerLevel: 100, duration, startTime: -10 }]).state;
    expect(on(-1)).toBe('Active');
    expect(on(1800)).toBe('NotActive');
  });
  it('the GDL family\'s mana lines ask for a new appraisal', () => {
    const w = mtWornItemOf({ id: 7, name: 'Tower Shield', slot: 1 }, undefined, spell, ench, 0);
    const t = new MtManaTracker({ worn: () => [w], playerEnchantments: () => [], now: () => 0 });
    for (const l of ['The Tower Shield will run out of mana soon.', 'The Tower Shield has run out of mana.', 'Your Tower Shield is out of Mana.']) expect(t.reappraiseFor(l), l).toEqual([7]);
    expect(t.reappraiseFor('The Tower Shield is on the ground.')).toEqual([]);
  });
});

describe('the agent tools on worn gear', () => {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => ({ spells: new Map([[IMPEN5, 'Impenetrability V'], [BLUDGEON_BANE5, 'Bludgeon Bane V']].map(([id, name]) => [id, { name, desc: '', category: Number(id), school: 3, bitfield: 0, power: 200 }])) });
  });
  afterEach(() => vi.useRealTimers());
  const out = () => (api as unknown as { gearManaOut(): Array<{ guid: number }> }).gearManaOut().map((g) => g.guid);

  it('equipping on a GDL server says the shield\'s own spells are on', async () => {
    host.inv = [{ guid: SHIELD, name: 'Tower Shield', where: 'main pack', uiEffects: 0x1 }];
    host.wield = (g) => { host.inv = [{ ...host.inv[0], where: 'equipped' }]; return g === SHIELD; };
    host.appraise = (g) => { host.appraised.push(g); host.appraisalDatas.set(g, appraisal(MARKED)); };
    const p = api.equip('Tower Shield');
    await vi.advanceTimersByTimeAsync(6000);
    const { message } = await p;
    expect(message).toContain('its spells now on: Impenetrability V, Bludgeon Bane V');
    expect(message).not.toContain('not on:');
  });

  it('gear out of mana is told in every server\'s words, and ClassicACE\'s "You now meet …" ends it', () => {
    for (const [name, line] of [
      ['Tower Shield', 'Your Tower Shield is out of Mana.'],
      ['Tower Shield', 'The Tower Shield has run out of mana.'],
      ['Breastplate', 'Your Silver Breastplate is out of Mana.'],
    ]) {
      api = new AgentApi(host);
      host.inv = [{ guid: SHIELD, name, where: 'equipped' }];
      api.pushChat(line, 0x11);
      expect(out(), line).toEqual([SHIELD]);
      expect(api.eventsSince().some((e) => e.type === 'gear'), line).toBe(true);
    }
    api.pushChat('You now meet the requirements to activate the Silver Breastplate!', 0x11);
    expect(out()).toEqual([]);
  });

  it('a whole name wins over one that only ends the line\'s', () => {
    host.inv = [{ guid: 1, name: 'Breastplate', where: 'equipped' }, { guid: 2, name: 'Olthoi Breastplate', where: 'equipped' }];
    api.pushChat('Your Olthoi Breastplate is out of Mana.', 0x11);
    expect(out()).toEqual([2]);
  });

  it('"will run out of mana soon" is the low-mana word', () => {
    host.inv = [{ guid: SHIELD, name: 'Tower Shield', where: 'equipped' }];
    api.pushChat('The Tower Shield will run out of mana soon.', 0x11);
    expect((api as unknown as { gearManaLow(): { items: Array<{ guid: number; serverSaidLow?: boolean }> } | null }).gearManaLow()?.items[0]).toMatchObject({ guid: SHIELD, serverSaidLow: true });
  });
});

describe('a UseDone ends a pending purchase, and nothing else', () => {
  it('ClassicACE\'s refused purchase does not leave every use and move refused', () => {
    const t = new InventoryRequestTracker();
    t.record(0x7a9b4001, InventoryRequest.ShopEvent);
    expect(respondToShopUseDone(t)).toBe(true);
    expect(t.isPlayerReadyToMakeInventoryRequest(false, () => {})).toBe(true);
    t.record(0x80000001, InventoryRequest.PickUp);
    expect(respondToShopUseDone(t)).toBe(false);
    expect(t.pendingObjectId).toBe(0x80000001);
  });
});

describe('Connection1999: the DAT set pushed again after the login', () => {
  const words = (...v: number[]): Uint8Array => { const b = new Uint8Array(v.length * 4); const d = new DataView(b.buffer); v.forEach((x, i) => d.setUint32(i * 4, x >>> 0, true)); return b; };
  it('is not kept, nor told again', () => {
    const conn = new Connection1999('ws://bridge');
    const events: Array<{ type: string; patches?: unknown[] }> = [];
    conn.on((e) => events.push(e as unknown as { type: string }));
    const feed = (m: Uint8Array): void => (conn as unknown as { onMessage1999(m: Uint8Array, g: number): void }).onMessage1999(m, 7);
    const push = (): void => { feed(words(0xf7b8, 10006, 2, 10006, 0, 200, 0)); for (const id of [0x01000330, 0x01000331]) feed(words(0xf7b7, id, 0x27, 8, 100, 0, 0)); };
    push();
    const n = events.length;
    expect(events[n - 1].type).toBe('datPatch1999');
    expect(events[n - 1].patches).toHaveLength(2);
    push(); push();
    expect(events).toHaveLength(n);
    expect((conn as unknown as { dddFiles: unknown[] }).dddFiles).toHaveLength(0);
  });
});
