/**
 * AGENT.gear-compare (2026-12-19) — an AC1999 archer asked that a looted or picked-up piece of armor be compared with
 * what is worn where it would go, and an equip say which was better, without appraise calls of its own.
 *
 * Already there: ac_gear's per-item note (gear.ts gearNote) and ac_equip's swap text (equipSwapText), both blind until
 * the pieces had been appraised by hand. Added: gear.ts wearCompare (armor by body part, now against with the piece
 * on), a bounded quiet appraisal of the piece and the worn ones it would change, and the comparison on the answers of
 * ac_loot / ac_pick_up (nothing is put on) and ac_equip (after the swap, with the armor levels known).
 *
 * EquipMask (ACE EquipMask.cs): HeadWear 0x1, ChestArmor 0x200, UpperLegArmor 0x2000, LowerLegArmor 0x4000,
 * Shield 0x200000. ArmorLevel is PropertyInt 28 of the appraisal.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { wearCompare, wearReplaces } from '../packages/renderer/src/agent/gear.ts';
import type { AgentItem, AgentResult } from '../packages/renderer/src/agent/types.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const LEGGINGS = 0x80004001, GREAVES = 0x80004002, CAP = 0x80004003, HELM = 0x80004004, SWORD = 0x80004005, SHIELD = 0x80004006, BUCKLER = 0x80004007, TASSETS = 0x80004008;
const worn = (guid: number, name: string, mask: number, armorLevel?: number): AgentItem => ({ guid, name, where: 'equipped', mask, validLocations: mask, itemType: 0x2, ...(armorLevel !== undefined ? { armorLevel } : {}) } as AgentItem);
const pack = (guid: number, name: string, validLocations: number, armorLevel?: number): AgentItem => ({ guid, name, where: 'main pack', validLocations, itemType: 0x2, ...(armorLevel !== undefined ? { armorLevel } : {}) } as AgentItem);
const data = (al: number) => ({ int: { 28: al }, float: {}, string: {}, bool: {}, did: {}, spells: [] });

async function settle<T>(api: AgentApi, host: FakeHost, p: Promise<T>, ms: number): Promise<T | null> {
  let out: T | null = null;
  let done = false;
  void p.then((x) => { out = x; done = true; });
  for (let t = 0; t < ms && !done; t += 100) { run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
  return out;
}

describe('wearCompare: armor by body part, now against with the piece on', () => {
  it('a better piece on the same slot', () => {
    const items = [worn(CAP, 'Leather Cap', 0x1, 30), pack(HELM, 'Iron Helm', 0x1, 80)];
    const c = wearCompare(items[1], items)!;
    expect(c.verdict).toBe('better');
    expect(c.text).toBe('Iron Helm #80004004 (AL 80) covers head; wearing it takes off Leather Cap #80004003 (AL 30); armor by part (everything covering it, added up): head 30 → 80: BETTER on every part it changes');
  });
  it('a worse piece says so', () => {
    const items = [worn(HELM, 'Iron Helm', 0x1, 80), pack(CAP, 'Leather Cap', 0x1, 30)];
    expect(wearCompare(items[1], items)).toMatchObject({ verdict: 'worse' });
    expect(wearCompare(items[1], items)!.text).toMatch(/head 80 → 30: WORSE on every part it changes$/);
  });
  it('greaves for two-slot leggings: better on the shins, and the thighs go bare (never called simply better)', () => {
    const items = [worn(LEGGINGS, 'Leather Leggings', 0x2000 | 0x4000, 40), pack(GREAVES, 'Plate Greaves', 0x4000, 90)];
    expect(wearReplaces(items[1], items).map((i) => i.guid)).toEqual([LEGGINGS]);
    const c = wearCompare(items[1], items)!;
    expect(c.verdict).toBe('mixed');
    expect(c.text).toContain('takes off Leather Leggings #80004001 (AL 40, covers upper legs + lower legs)');
    expect(c.text).toContain('would leave BARE: upper legs');
    expect(c.text).toMatch(/upper legs 40 → 0, lower legs 40 → 90: MIXED: better on lower legs; worse on upper legs$/);
  });
  it('an empty slot: nothing comes off, and it is better', () => {
    const items = [worn(CAP, 'Leather Cap', 0x1, 30), pack(TASSETS, 'Tassets', 0x2000, 50)];
    const c = wearCompare(items[1], items)!;
    expect(c.verdict).toBe('better');
    expect(c.text).toContain('wearing it takes nothing off');
    expect(c.text).toMatch(/upper legs 0 → 50: BETTER/);
  });
  it('an armor level no appraisal has said: not compared, the pieces to appraise named; an appraised piece with none counts 0', () => {
    const items = [worn(CAP, 'Leather Cap', 0x1), pack(HELM, 'Iron Helm', 0x1, 80)];
    const c = wearCompare(items[1], items)!;
    expect(c.verdict).toBe('unknown');
    expect(c.unappraised.map((i) => i.guid)).toEqual([CAP]);
    expect(c.text).toMatch(/armor not compared: no appraisal of Leather Cap #80004003 yet \(ac_appraise\)$/);
    const hat = [{ ...worn(CAP, 'Cloth Hat', 0x1), appraised: true } as AgentItem, pack(HELM, 'Iron Helm', 0x1, 80)];
    expect(wearCompare(hat[1], hat)!.text).toMatch(/head 0 → 80: BETTER/);
  });
  it('a shield against the one held; a weapon, or a worn piece, is no comparison', () => {
    const items = [worn(BUCKLER, 'Buckler', 0x200000, 40), pack(SHIELD, 'Kite Shield', 0x200000, 70), pack(SWORD, 'Sword', 0x100000)];
    expect(wearCompare(items[1], items)!.text).toBe('Kite Shield #80004006 (AL 70) against your Buckler #80004007 (AL 40): BETTER by 30');
    expect(wearCompare(items[2], items)).toBeNull();
    expect(wearCompare(items[0], items)).toBeNull();
  });
});

describe('ac_pick_up / ac_loot: a wearable that came in is compared, quietly appraised, and never put on', () => {
  let host: FakeHost;
  let api: AgentApi;
  let s: { pickUp: (t: unknown) => Promise<AgentResult>; equip: (t: unknown) => Promise<AgentResult> };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    host.inv = [worn(CAP, 'Leather Cap', 0x1)];
    api = new AgentApi(host);
    s = api.surface() as unknown as typeof s;
    host.appraisalDatas.set(CAP, data(30));
    host.appraisalDatas.set(HELM, data(80));
    host.appraisalDatas.set(SWORD, data(0));
    host.add({ guid: HELM, name: 'Iron Helm', itemType: 0x2, x: host.me.x, y: host.me.y + 1, z: host.me.z });
    host.add({ guid: SWORD, name: 'Sword', itemType: 0x1, x: host.me.x, y: host.me.y + 1, z: host.me.z });
    host.pickUp = (g) => {
      host.sent.push(`pickup ${g.toString(16)}`);
      host.inv = [...host.inv, g === HELM ? pack(HELM, 'Iron Helm', 0x1) : { ...pack(SWORD, 'Sword', 0x100000), itemType: 0x1 }];
      host.objs.delete(g);
      return true;
    };
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('a helm picked up: both pieces appraised quietly (two requests), the comparison on the answer, nothing wielded', async () => {
    const r = (await settle(api, host, s.pickUp(HELM), 30_000))!;
    expect(r.ok).toBe(true);
    expect(host.appraiseCalls).toEqual([{ guid: HELM, quiet: true }, { guid: CAP, quiet: true }]);
    expect(r.message).toMatch(/^picked up Iron Helm/);
    expect(r.message).toContain('\n  gear check (nothing was put on; ac_equip wears a piece):\n    Iron Helm #80004004 (AL 80) covers head; wearing it takes off Leather Cap #80004003 (AL 30)');
    expect(r.message).toMatch(/head 30 → 80: BETTER on every part it changes$/);
    expect(host.sent.some((x) => x.startsWith('wield'))).toBe(false);
    expect(host.inv.find((i) => i.guid === HELM)!.where).toBe('main pack');
  });

  it('a weapon picked up: no gear check and no appraisal asked', async () => {
    const r = (await settle(api, host, s.pickUp(SWORD), 30_000))!;
    expect(r.ok).toBe(true);
    expect(r.message).not.toContain('gear check');
    expect(host.appraiseCalls).toEqual([]);
  });

  it('a server that never answers the appraisal: asked once, said as not compared, and not asked again', async () => {
    host.appraisalDatas.delete(CAP);
    host.appraisal = () => null;
    host.appraisalData = (g) => (g === HELM && host.appraised.includes(g) ? host.appraisalDatas.get(g)! : null);
    const r = (await settle(api, host, s.pickUp(HELM), 30_000))!;
    expect(r.message).toMatch(/armor not compared: no appraisal of Leather Cap #80004003 yet \(ac_appraise\)$/);
    const asked = host.appraiseCalls.length;
    expect(asked).toBe(2);
    // The next comparison touching the same worn piece does not ask about it again.
    host.add({ guid: 0x80004010, name: 'Steel Helm', itemType: 0x2, x: host.me.x, y: host.me.y + 1, z: host.me.z });
    host.pickUp = (g) => { host.inv = [...host.inv, pack(g, 'Steel Helm', 0x1)]; host.objs.delete(g); return true; };
    await settle(api, host, s.pickUp(0x80004010), 30_000);
    expect(host.appraiseCalls.map((c) => c.guid)).toEqual([HELM, CAP, 0x80004010]);
  });

  it('ac_equip: the swap text has both armor levels from the quiet appraisal, with no ac_appraise of the caller\'s', async () => {
    host.inv = [worn(CAP, 'Leather Cap', 0x1), pack(HELM, 'Iron Helm', 0x1)];
    host.wield = (g) => {
      host.sent.push(`wield ${g.toString(16)}`);
      host.inv = host.inv.map((i) => (i.guid === g ? { ...i, where: 'equipped', mask: i.validLocations } as AgentItem : i.guid === CAP ? { ...i, where: 'main pack', mask: undefined } as AgentItem : i));
      return true;
    };
    const r = (await settle(api, host, s.equip(HELM), 30_000))!;
    expect(r.ok).toBe(true);
    expect(host.appraiseCalls.filter((c) => c.quiet).map((c) => c.guid)).toEqual(expect.arrayContaining([HELM, CAP]));
    expect(r.message).toContain('taking off Leather Cap #80004003 (AL 30, covers head) for Iron Helm #80004004 (AL 80, covers head)');
    expect(r.message).toContain('armor level 30 → 80 where they overlap: 50 more');
    expect(r.message).not.toMatch(/appraise .* to compare armor levels/);
  });
});
