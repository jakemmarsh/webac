/**
 * BUG.agent-food-not-counted (2026-12-19). The stamina warning told an archer "you carry nothing to restore stamina
 * with" while the pack held cooked food that restores stamina when eaten. restoreOptions knew a restorative only by the
 * words in its name (supplyOf). It now reads the item's own data: ItemType Food (0x20) with BoosterEnum (PropertyInt 89:
 * Health 2, Stamina 4, Mana 6) and a positive BoostValue (90), as ACE Food.cs / the AC1999 server's Food.cpp apply them.
 * Food nothing has appraised is named and asked about, never passed over as "nothing".
 *
 * Driven through the real AgentApi on the fake host.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { FakeHost } from './_harness/agentFake.ts';

const FOOD = 0x20;
const STEAK = 0x80001001, STEAK_B = 0x80001002, ALE = 0x80001003, CAKE = 0x80001004, KIT = 0x80001005, GEM = 0x80001006, ELIXIR = 0x80001007;

const data = (int: Record<number, number>) => ({ int, float: {}, string: {}, bool: {}, did: {}, spells: [] });

describe('restoreOptions counts food by what its data says it restores', () => {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    host.spells = () => [];
    api = new AgentApi(host);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it('appraised food that restores stamina is offered for stamina, and not for health or mana', () => {
    host.inv = [{ guid: STEAK, name: 'Fried Steak', where: 'pack', stack: 3, itemType: FOOD, wcid: 4746 }];
    host.appraised.push(STEAK);
    host.appraisalDatas.set(STEAK, data({ 89: 4, 90: 30 }));
    const st = api.restoreOptions('stamina');
    expect(st.drink).toMatch(/ac_use item="Fried Steak" \(restores up to 30; you carry 3\)/);
    expect(st.text).not.toMatch(/you carry nothing/);
    expect(api.restoreOptions('health').text).toMatch(/you carry nothing to heal with/);
    expect(api.restoreOptions('mana').text).toMatch(/you carry nothing to restore mana with/);
  });

  it('another stack of the same weenie is known from the appraised one', () => {
    host.inv = [
      { guid: STEAK, name: 'Fried Steak', where: 'pack', stack: 1, itemType: FOOD, wcid: 4746 },
      { guid: STEAK_B, name: 'Fried Steak', where: 'Sack', stack: 2, itemType: FOOD, wcid: 4746 },
    ];
    host.appraised.push(STEAK_B);
    host.appraisalDatas.set(STEAK_B, data({ 89: 4, 90: 30 }));
    expect(api.restoreOptions('stamina').drink).toMatch(/Fried Steak.*you carry 3/);
  });

  it('unappraised food is named and the server asked once; the answer then counts it', () => {
    host.inv = [{ guid: STEAK, name: 'Fried Steak', where: 'pack', stack: 2, itemType: FOOD, wcid: 4746 }];
    const first = api.restoreOptions('stamina');
    expect(first.drink).toBeNull();
    expect(first.text).toMatch(/food you carry that may restore it .*Fried Steak ×2/);
    expect(first.text).not.toMatch(/you carry nothing/);
    expect(host.appraiseCalls).toEqual([{ guid: STEAK, quiet: true }]);
    // Asked once: a second warning does not ask again.
    api.restoreOptions('stamina');
    expect(host.appraiseCalls).toHaveLength(1);
    host.appraisalDatas.set(STEAK, data({ 89: 4, 90: 30 }));
    expect(api.restoreOptions('stamina').drink).toMatch(/Fried Steak/);
  });

  it('the opposite failure: food that restores another vital, buff food and non-food are not offered', () => {
    host.inv = [
      { guid: CAKE, name: 'Cake', where: 'pack', stack: 1, itemType: FOOD, wcid: 1 },       // restores health
      { guid: ALE, name: 'Stout', where: 'pack', stack: 4, itemType: FOOD, wcid: 2 },       // appraised: no boost (a buff or nothing)
      { guid: GEM, name: 'Glowing Gem', where: 'pack', stack: 1, itemType: 0x800, wcid: 3 }, // a gem with a boost-shaped appraisal is no food
      { guid: KIT, name: 'Peerless Healing Kit', where: 'pack', stack: 1, itemType: 0x80, wcid: 4 },
    ];
    host.appraised.push(CAKE, ALE, GEM, KIT);
    host.appraisalDatas.set(CAKE, data({ 89: 2, 90: 12 }));
    host.appraisalDatas.set(ALE, data({ 89: 4, 90: -5 }));
    host.appraisalDatas.set(GEM, data({ 89: 4, 90: 50 }));
    host.appraisalDatas.set(KIT, data({ 89: 2, 90: 60 }));
    const st = api.restoreOptions('stamina');
    expect(st.drink).toBeNull();
    expect(st.text).toMatch(/you carry nothing to restore stamina with/);
    const hp = api.restoreOptions('health');
    expect(hp.drink).toMatch(/ac_use item="Cake"/);
    expect(hp.kit).toMatch(/Peerless Healing Kit/);
    expect(host.appraiseCalls).toHaveLength(0);
  });

  it('the data wins over the name, and a name still counts with no appraisal (potions as before)', () => {
    host.inv = [
      { guid: ELIXIR, name: 'Stamina Elixir', where: 'pack', stack: 2, itemType: FOOD, wcid: 5 },
      { guid: CAKE, name: 'Health Tonic', where: 'pack', stack: 1, itemType: FOOD, wcid: 6 },
    ];
    expect(api.restoreOptions('stamina').drink).toMatch(/Stamina Elixir/);
    // Named for health, but its appraisal says it restores stamina.
    host.appraised.push(CAKE);
    host.appraisalDatas.set(CAKE, data({ 89: 4, 90: 80 }));
    expect(api.restoreOptions('health').drink).toBeNull();
    expect(api.restoreOptions('stamina').drink).toMatch(/Health Tonic.*restores up to 80.*also Stamina Elixir ×2|Stamina Elixir.*also Health Tonic ×1/);
  });
});
