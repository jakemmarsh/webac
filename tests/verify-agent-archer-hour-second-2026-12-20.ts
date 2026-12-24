/**
 * AGENT.archer-hour-2 (2026-12-20). The second list from an AC1999 archer's session on the hosted connector, the
 * in-page half (the bridge's half: tests/verify-hosted-connector-2026-12-20.ts):
 *
 * 2. Armor levels after a reload: an unknown armor level is "AL not appraised", never 0 and never "no armor level",
 *    and is not compared; a failed appraisal (the AC1999 skill roll) says so and never replaces one that succeeded;
 *    the appraisals of what you carry survive a reload (appraisalKeep.ts), bounded and per character.
 * 3. The fight tally counts the attacks BEFORE the killing blow and says so.
 * 4. Out of ammunition with more in the pack: the next stack the launcher fires is wielded and the attack goes on;
 *    never another kind; the low-ammunition line names what is left and what the pack holds.
 * 5. A walk's "you kept going N m" across a teleport is said as the teleport.
 * 6. Items by name: a parting tool (drop, give, sell, trade) never takes the worn one of a name, and lists the ids of
 *    different pack items sharing it; ac_unequip takes the worn one; a plain unambiguous name still resolves.
 * 7. Few slots left: the pack line names what takes the most; the money line says the slots notes take and the
 *    bigger notes a vendor's list showed.
 * 8. The burden figure on observe says what it costs over 100%.
 * 9. Food whose appraisal FAILED (AC1999) is still named for low stamina, never "you carry nothing".
 *
 * Driven through the real AgentApi and its modules on the fake host.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, type AgentHostObject } from '../packages/renderer/src/agent/AgentApi.ts';
import { AMMO_LOW, ammoInUse, ammoLowText, spareAmmo } from '../packages/renderer/src/agent/ammo.ts';
import { appraisalToKeep, packAppraisals, restoreAppraisals, APPRAISALS_PERSISTED } from '../packages/renderer/src/agent/appraisalKeep.ts';
import { formatObservation, moneyLine, noteFaceOf, packSlotsText, slotHogs, tradeNotesOf } from '../packages/renderer/src/agent/format.ts';
import { alLabel, equipSwapText, gearNote, gearView, wearCompare } from '../packages/renderer/src/agent/gear.ts';
import type { AgentAppraisal } from '../packages/renderer/src/agent/itemRecord.ts';
import type { AgentEvent, AgentItem, AgentObservation, AgentResult } from '../packages/renderer/src/agent/types.ts';
import { eraClientRules } from '../packages/renderer/src/era/EraFeatures.ts';
import { eraProfile } from '../packages/renderer/src/era/EraProfiles.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const FEET = 0x100, FOOT_ARMOR = 0;
const rec = (int: Record<number, number> = {}, extra: Partial<AgentAppraisal> = {}): AgentAppraisal => ({ int, float: {}, string: {}, bool: {}, did: {}, spells: [], spellIds: [], activeSpellIds: [], ...extra });

async function settle<T>(api: AgentApi, host: FakeHost, p: Promise<T>, ms: number, each?: () => void): Promise<T | null> {
  let out: T | null = null;
  let done = false;
  void p.then((x) => { out = x; done = true; });
  for (let t = 0; t < ms && !done; t += 100) { each?.(); run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
  return out;
}

type Surface = {
  drop: (t: unknown) => Promise<AgentResult>; sell: (i: unknown, n?: unknown) => Promise<AgentResult>; give: (i: unknown, t: unknown, n?: unknown) => Promise<AgentResult>;
  unequip: (t: unknown) => Promise<AgentResult>; equip: (t: unknown) => Promise<AgentResult>; trade: (a: string, i?: unknown) => AgentResult;
  attack: (t: unknown, o?: unknown) => AgentResult; walkTo: (t: unknown, o?: unknown) => Promise<AgentResult>; observe: () => AgentObservation;
  wait: (f?: unknown, ms?: number) => Promise<AgentEvent[]>; inventory: (f?: unknown) => AgentItem[];
};

describe('2. armor levels that no appraisal gave', () => {
  const slippers: AgentItem = { guid: 0x80000a01, name: 'Slippers', where: 'equipped', slot: 'FootWear', mask: FEET, validLocations: FEET, appraised: true };
  const boots: AgentItem = { guid: 0x80000a02, name: 'Studded Leather Boots', where: 'main pack', validLocations: FEET | FOOT_ARMOR };

  it('an unknown armor level reads "AL not appraised": never 0, never "no armor level", and nothing is compared against it', () => {
    expect(alLabel(boots)).toBe('AL not appraised');
    expect(alLabel({ ...boots, appraisalFailed: true })).toBe('AL not appraised: your last appraisal of it failed (ac_appraise tries again)');
    // Only an appraisal that succeeded and gave none says "no armor level" (clothing).
    expect(alLabel(slippers)).toBe('no armor level');
    expect(alLabel({ ...boots, armorLevel: 0, appraised: true })).toBe('AL 0');
    const c = wearCompare(boots, [slippers, boots])!;
    expect(c.verdict).toBe('unknown');
    expect(c.text).toContain('Studded Leather Boots #80000a02 (AL not appraised)');
    expect(c.text).toContain('armor not compared: no appraisal of Studded Leather Boots #80000a02 yet (ac_appraise)');
    expect(c.text).not.toMatch(/AL 0|the same armor|AL \?/);
    // The same boots with a FAILED appraisal: still unknown, still not "equal".
    const failed = wearCompare({ ...boots, appraisalFailed: true }, [slippers, { ...boots, appraisalFailed: true }])!;
    expect(failed.verdict).toBe('unknown');
    expect(failed.text).not.toMatch(/the same armor/);
    // Worn and never appraised: the paperdoll says so and lists it among the unknown.
    const worn = { ...boots, where: 'equipped', mask: FEET | FOOT_ARMOR } as AgentItem;
    const view = gearView([worn]);
    expect(view.lines.join('\n')).toContain('Studded Leather Boots #80000a02 (AL not appraised (ac_appraise it))');
    expect(view.unknownArmor).toEqual(['Studded Leather Boots']);
    expect(gearNote(boots, [slippers, boots])).toContain('replaces your Slippers #80000a01 (no armor level)');
    expect(equipSwapText(boots.guid, [slippers, boots], [{ ...slippers, where: 'main pack', mask: undefined }, worn])).toContain('Studded Leather Boots #80000a02 (AL not appraised, covers feet)');
  });

  it('the other way: with both appraised the comparison is made, a real 0 included', () => {
    const c = wearCompare({ ...boots, armorLevel: 40, appraised: true }, [slippers, boots])!;
    expect(c.verdict).toBe('better');
    expect(c.text).toMatch(/feet 0 → 40: BETTER on every part it changes/);
  });

  describe('through the agent', () => {
    let host: FakeHost;
    let api: AgentApi;
    beforeEach(() => { host = new FakeHost(); api = new AgentApi(host); });
    const row = (g: number): AgentItem => (api.surface() as unknown as Surface).inventory().find((i) => i.guid === g)!;

    it('a failed appraisal (success 0) marks the row appraisalFailed, not appraised; a successful one gives the level', () => {
      host.inv = [{ ...boots }];
      host.appraised.push(boots.guid);
      host.appraisalDatas.set(boots.guid, rec({}, { failed: true }));
      expect(row(boots.guid)).toMatchObject({ appraisalFailed: true });
      expect(row(boots.guid).appraised).toBeUndefined();
      expect(row(boots.guid).armorLevel).toBeUndefined();
      host.appraisalDatas.set(boots.guid, rec({ 28: 40 }));
      api = new AgentApi(host);
      expect(row(boots.guid)).toMatchObject({ appraised: true, armorLevel: 40 });
      expect(row(boots.guid).appraisalFailed).toBeUndefined();
    });
  });

  it('a failed appraisal never replaces one that succeeded; a creature\'s assessment always replaces', () => {
    const good = rec({ 28: 40 }), bad = rec({}, { failed: true });
    expect(appraisalToKeep(good, bad)).toBe(good);
    expect(appraisalToKeep(undefined, bad)).toBe(bad);
    expect(appraisalToKeep(bad, good)).toBe(good);
    const fresh = rec({ 28: 55 });
    expect(appraisalToKeep(good, fresh)).toBe(fresh);
    const vit = { health: 10, healthMax: 20 };
    const c1 = rec({}, { creature: vit }), c2 = rec({}, { creature: { health: 4, healthMax: 20 }, failed: true });
    expect(appraisalToKeep(c1, c2)).toBe(c2);
  });

  it('appraisals of what you carry survive a reload: packed for carried items only, restored only for what is carried, never over a newer one', () => {
    const store = new Map<number, AgentAppraisal>([
      [0x80000a02, rec({ 28: 40 }, { at: 12345, spells: ['Impenetrability II'] })],
      [0x80000b00, rec({ 25: 12 }, { creature: { health: 5, healthMax: 9 } })], // a creature's look
      [0x80000c00, rec({ 28: 10 })], // something examined on the ground
      [0x80000a03, rec({}, { failed: true })],
    ]);
    const carried = new Set([0x80000a02, 0x80000a03, 0x80000c00]);
    carried.delete(0x80000c00);
    const text = packAppraisals(store, (g) => carried.has(g));
    expect(JSON.parse(text).rows.map((r: [number]) => r[0])).toEqual([0x80000a02, 0x80000a03]);
    expect(text).not.toContain('12345'); // the page clock is not kept
    // After the reload: an empty store, one of the two still carried.
    const after = new Map<number, AgentAppraisal>();
    expect(restoreAppraisals(after, text, (g) => g === 0x80000a02)).toBe(1);
    expect(after.get(0x80000a02)).toMatchObject({ int: { 28: 40 }, spells: ['Impenetrability II'] });
    expect(after.has(0x80000a03)).toBe(false);
    // The failed mark comes back with its record.
    const both = new Map<number, AgentAppraisal>();
    restoreAppraisals(both, text, () => true);
    expect(both.get(0x80000a03)?.failed).toBe(true);
    // Never over one this page already holds (a fresh appraisal after the reload).
    const newer = new Map<number, AgentAppraisal>([[0x80000a02, rec({ 28: 55 })]]);
    expect(restoreAppraisals(newer, text, () => true)).toBe(1);
    expect(newer.get(0x80000a02)?.int[28]).toBe(55);
    // Bounded, and damaged or foreign text restores nothing.
    const many = new Map<number, AgentAppraisal>();
    for (let i = 0; i < APPRAISALS_PERSISTED + 50; i++) many.set(0x90000000 + i, rec({ 28: i }));
    const rows = JSON.parse(packAppraisals(many, () => true)).rows as Array<[number, unknown]>;
    expect(rows).toHaveLength(APPRAISALS_PERSISTED);
    expect(rows.at(-1)![0]).toBe(0x90000000 + APPRAISALS_PERSISTED + 49); // the newest are the ones kept
    for (const bad of [null, '', 'not json', '{"v":2,"rows":[]}', '{"v":1,"rows":[[1,{"int":5}],["x",{}],[7]]}']) expect(restoreAppraisals(new Map(), bad, () => true)).toBe(0);
  });
});

describe('4. ammunition: the next stack the launcher fires', () => {
  const bow: AgentItem = { guid: 0x50000101, name: 'Shortbow', where: 'equipped', slot: 'MissileWeapon', mask: 0x400000, itemType: 0x100, ammoType: 1 };
  const onBow = (stack: number, extra: Partial<AgentItem> = {}): AgentItem => ({ guid: 0x50000102, name: 'Arrow', where: 'equipped', slot: 'MissileAmmo', mask: 0x800000, stack, ammoType: 1, ...extra });
  const pack = (guid: number, name: string, stack: number, ammoType: number | undefined, extra: Partial<AgentItem> = {}): AgentItem => ({ guid, name, where: 'main pack', stack, validLocations: 0x800000, ...(ammoType ? { ammoType } : {}), ...extra });

  it('by AmmoType when the rows carry it: arrows for a bow, the same name first, then the biggest; never a quarrel', () => {
    const rows = [bow, pack(1, 'Arrow', 30, 1), pack(2, 'Fire Arrow', 200, 1), pack(3, 'Quarrel', 500, 2), pack(4, 'Arrow', 144, 1)];
    const was = { name: 'Arrow', ammoType: 1 };
    expect(spareAmmo(rows, was).map((i) => i.guid)).toEqual([4, 1, 2]);
    expect(spareAmmo([bow, pack(3, 'Quarrel', 500, 2)], was)).toEqual([]);
  });

  it('1999-shaped rows with no AmmoType: only the ammunition that was on the string, by name; nothing guessed across kinds', () => {
    const bare = { ...bow, ammoType: undefined };
    const rows = [bare, pack(1, 'Arrow', 144, undefined), pack(2, 'Quarrel', 90, undefined), pack(3, 'Arrowhead', 10, undefined, { validLocations: 0 })];
    expect(spareAmmo(rows, { name: 'Arrow' }).map((i) => i.guid)).toEqual([1]);
    // Nothing known about what it was firing: nothing is picked.
    expect(spareAmmo(rows, null)).toEqual([]);
    // No launcher wielded: nothing.
    expect(spareAmmo([pack(1, 'Arrow', 144, 1)], { name: 'Arrow', ammoType: 1 })).toEqual([]);
  });

  it('a thrown weapon is its own ammunition: more of the very same, and not once another weapon holds the slot', () => {
    const darts: AgentItem = { guid: 9, name: 'Throwing Dart', where: 'equipped', mask: 0x400000, stack: 3 };
    expect(ammoInUse([darts])).toEqual({ name: 'Throwing Dart', thrown: true });
    const more: AgentItem = { guid: 10, name: 'Throwing Dart', where: 'main pack', stack: 40, validLocations: 0x400000 };
    const axes: AgentItem = { guid: 11, name: 'Throwing Axe', where: 'main pack', stack: 40, validLocations: 0x400000 };
    expect(spareAmmo([more, axes], { name: 'Throwing Dart', thrown: true }).map((i) => i.guid)).toEqual([10]);
    expect(spareAmmo([bow, more], { name: 'Throwing Dart', thrown: true })).toEqual([]);
  });

  it('the low line: at 5 or fewer, what is left and what the pack holds for it; nothing above that', () => {
    expect(AMMO_LOW).toBe(5);
    expect(ammoLowText([bow, onBow(6), pack(4, 'Arrow', 144, 1)])).toBeNull();
    expect(ammoLowText([bow, onBow(3), pack(4, 'Arrow', 144, 1)])).toBe('AMMUNITION LOW: 3 Arrow left on your Shortbow; in your pack for it: 144 Arrow #4 (an attack wields the next stack itself when these run out; ac_equip one now adds it to the slot)');
    expect(ammoLowText([bow, onBow(3), pack(3, 'Quarrel', 500, 2)])).toBe('AMMUNITION LOW: 3 Arrow left on your Shortbow; nothing else in your pack fits it: when these are gone the attack ends (buy or loot more, or switch weapon)');
    expect(ammoLowText([pack(4, 'Arrow', 2, 1)])).toBeNull();
  });

  describe('in a fight', () => {
    const TARGET = 0x80006001, SPARE = 0x50000104;
    let host: FakeHost;
    let api: AgentApi;
    let s: Surface;
    const shots = (): number => host.sent.filter((x) => x.startsWith('attack ')).length;
    const lost = (): string[] => api.eventsSince(0).filter((e) => e.type === 'target-lost').map((e) => e.text);
    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(console, 'log').mockImplementation(() => {});
      host = new FakeHost();
      api = new AgentApi(host);
      s = api.surface() as unknown as Surface;
      host.me.combatMode = 'missile';
      host.me.height = 1.8;
      host.add({ guid: TARGET, name: 'Drudge Prowler', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x + 6, y: host.me.y + 11, z: host.me.z, height: 1.2, level: 18 } as Partial<AgentHostObject> & { guid: number; name: string });
      host.missileLineOfFire = () => ({ dist: 12, blockedAt: null });
      host.appraisalDatas.set(bow.guid, rec({}, { maxVelocity: 24 }));
      host.appraised.push(bow.guid);
      // The server's wield: the stack goes onto the ammunition slot.
      host.wield = (g) => { host.sent.push(`wield ${g.toString(16)}`); host.inv = host.inv.map((i) => (i.guid === g ? { ...i, where: 'equipped', slot: 'MissileAmmo', mask: 0x800000 } : i)); return true; };
    });
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
    /** The last arrow flies, the stack is gone, and the server says so. */
    const runOut = (): void => {
      host.inv = host.inv.filter((i) => i.guid !== 0x50000102);
      api.pushChat('You are out of ammunition!', 0x05);
      host.pending = false;
      host.me.combatMode = 'peace';
    };

    it('out of ammunition with another Arrow stack in the pack: it is wielded and the attack goes on; no target-lost', async () => {
      host.inv = [{ ...bow }, onBow(1), pack(SPARE, 'Arrow', 144, 1), pack(0x50000105, 'Quarrel', 90, 2)];
      expect(s.attack(TARGET).message).toContain('AMMUNITION LOW: 1 Arrow left on your Shortbow; in your pack for it: 144 Arrow #50000104');
      run(api, host, 300);
      const before = shots();
      expect(before).toBeGreaterThan(0);
      runOut();
      for (let i = 0; i < 40; i++) { run(api, host, 250); await Promise.resolve(); await Promise.resolve(); await vi.advanceTimersByTimeAsync(250); }
      expect(host.sent).toContain(`wield ${SPARE.toString(16)}`);
      expect(host.sent.some((x) => x.startsWith('wield 50000105'))).toBe(false);
      expect(shots()).toBeGreaterThan(before);
      expect(lost()).toEqual([]);
      expect(api.eventsSince(0).some((e) => /\[Agent\] out of ammunition: wielded 144 Arrow #50000104 and attacking Drudge Prowler #80006001 again/.test(e.text))).toBe(true);
    });

    it('the other way: only another kind in the pack ends the attack as before, naming what it was firing; nothing is wielded', async () => {
      host.inv = [{ ...bow }, onBow(1), pack(0x50000105, 'Quarrel', 90, 2)];
      s.attack(TARGET);
      run(api, host, 300);
      runOut();
      for (let i = 0; i < 12; i++) { run(api, host, 250); await Promise.resolve(); await vi.advanceTimersByTimeAsync(250); }
      expect(host.sent.some((x) => x.startsWith('wield '))).toBe(false);
      expect(lost()).toEqual(['Drudge Prowler #80006001: you are out of ammunition (no more Arrow, and nothing else in your pack that your weapon fires)']);
    });

    it('observe says AMMUNITION LOW with a missile weapon ready, and nothing with a full quiver', () => {
      host.inv = [{ ...bow }, onBow(4), pack(SPARE, 'Arrow', 144, 1)];
      expect(formatObservation(s.observe())).toContain('AMMUNITION LOW: 4 Arrow left on your Shortbow; in your pack for it: 144 Arrow #50000104');
      host.inv = [{ ...bow }, onBow(80), pack(SPARE, 'Arrow', 144, 1)];
      expect(formatObservation(s.observe())).not.toContain('AMMUNITION LOW');
    });
  });
});

describe('with the fake host', () => {
  let host: FakeHost;
  let api: AgentApi;
  let s: Surface;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    api = new AgentApi(host);
    s = api.surface() as unknown as Surface;
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  describe('5. a distance across a teleport is the teleport', () => {
    it('the wording: the portal and where it took you, or portal space', () => {
      expect(AgentApi.tookYouThroughText('Surface', { coords: '42.1N, 33.6E', cell: 0xa9b40021 })).toBe('Surface took you through to 42.1N, 33.6E: you are in another place now, not a run\'s distance from the fight');
      expect(AgentApi.tookYouThroughText(null, { coords: null, cell: 0x01850148 })).toBe('a teleport took you to an interior (cell 0x01850148): you are in another place now, not a run\'s distance from the fight');
      expect(AgentApi.tookYouThroughText('Surface', null)).toBe('Surface took you through (still in portal space: ac_wait types=portal for the arrival)');
    });

    it('a walk hit on the way and then teleported 38 km off never says "you kept going 38416 m"', async () => {
      host.add({ guid: 0x80004001, name: 'Drudge Servant', itemType: 0x10, objectDescFlags: 0x10, x: 79, y: 20 });
      const p = s.walkTo('60m north', { within: 1, flee: true });
      run(api, host, 600);
      api.pushChat('The Drudge Servant nicks your lower leg for 6 points of piercing damage!', 0x15);
      run(api, host, 1500);
      // The portal's far side: another landblock, tens of kilometres off in global metres.
      host.me.cell = 0x10100021;
      host.me.x = 100; host.me.y = 100;
      const r = (await settle(api, host, p, 20_000))!;
      expect(r).not.toBeNull();
      expect(r.message).toMatch(/hit on the way \(.*Drudge Servant.*\); a teleport took you to /);
      expect(r.message).not.toMatch(/you kept going|you moved [\d.]+ m|\d{4,} m/);
    });

    it('the other way: a flee with no teleport still says how far it got', async () => {
      host.add({ guid: 0x80004001, name: 'Drudge Servant', itemType: 0x10, objectDescFlags: 0x10, x: 79, y: 20 });
      const p = s.walkTo('30m north', { within: 1, flee: true });
      run(api, host, 300);
      api.pushChat('The Drudge Servant nicks your lower leg for 6 points of piercing damage!', 0x15);
      const r = (await settle(api, host, p, 30_000))!;
      expect(r.message).toMatch(/you kept going \d{1,2} m/);
      expect(r.message).not.toMatch(/took you/);
    });
  });

  describe('6. items by name: one rule for the tools that part with an item', () => {
    const WORN = 0x80000a01, LOOTED = 0x80000a02, OTHER = 0x80000a03, NPC = 0x7a7b4009;
    const boots = (guid: number, where: string, extra: Partial<AgentItem> = {}): AgentItem => ({ guid, name: 'Studded Leather Boots', where, itemType: 0x2, validLocations: FEET | FOOT_ARMOR, value: 120, ...(where === 'equipped' ? { mask: FEET | FOOT_ARMOR, slot: 'FootWear' } : {}), ...extra });
    beforeEach(() => {
      host.vendorOpen = { name: 'Peddler', guid: 0x7a7b4003, currency: 'Pyreals', items: [] };
      host.vendorSell = (g, n) => { host.sent.push(`sell ${g.toString(16)} x${n}`); host.inv = host.inv.filter((i) => i.guid !== g); return true; };
      host.drop = (g: number) => { host.sent.push(`drop ${g.toString(16)}`); host.inv = host.inv.filter((i) => i.guid !== g); return true; };
      host.add({ guid: NPC, name: 'Town Crier', itemType: 0x10, objectDescFlags: 0, x: host.me.x + 1, y: host.me.y + 1 });
    });

    it('one worn, one looted: sell, drop and trade take the looted pair', async () => {
      host.inv = [boots(WORN, 'equipped'), boots(LOOTED, 'main pack')];
      await settle(api, host, s.sell('Studded Leather Boots'), 6000);
      expect(host.sent).toContain(`sell ${LOOTED.toString(16)} x1`);
      expect(host.sent.some((x) => x.includes(WORN.toString(16)))).toBe(false);
      host.inv = [boots(WORN, 'equipped'), boots(LOOTED, 'main pack')];
      await settle(api, host, s.drop('Studded Leather Boots'), 6000);
      expect(host.sent).toContain(`drop ${LOOTED.toString(16)}`);
      host.tradeOpen = { partner: 'Someone', yours: [], theirs: [], youAccepted: false, theyAccepted: false };
      host.inv = [boots(WORN, 'equipped'), boots(LOOTED, 'main pack')];
      expect((await s.trade('add', 'Studded Leather Boots')).message).toBe('offering Studded Leather Boots');
      expect(host.sent).toContain(`trade add ${LOOTED.toString(16)}`);
    });

    it('only the worn pair has the name: sell, give and trade refuse it, naming it and how to go on; its id still works', async () => {
      host.inv = [boots(WORN, 'equipped')];
      const sold = (await settle(api, host, s.sell('Studded Leather Boots'), 6000))!;
      expect(sold).toEqual({ ok: false, message: 'not sold: the only Studded Leather Boots you have is the one you are wearing (#80000a01, FootWear). To sell it anyway, take it off first (ac_unequip) or pass its id (item=#80000a01)' });
      expect((await settle(api, host, s.give('Studded Leather Boots', NPC), 6000))!.message).toMatch(/^not given: the only Studded Leather Boots you have is the one you are wearing/);
      host.tradeOpen = { partner: 'Someone', yours: [], theirs: [], youAccepted: false, theyAccepted: false };
      expect((await s.trade('add', 'Studded Leather Boots')).message).toMatch(/^not offered: the only Studded Leather Boots/);
      expect(host.sent.filter((x) => /^(sell|drop|give|trade add)/.test(x))).toEqual([]);
      // A drop of it goes on and says it was worn (pinned in verify-agent-play-report-fixes.ts); by id likewise.
      const d = (await settle(api, host, s.drop('Studded Leather Boots'), 6000))!;
      expect(d.message).toMatch(/it was worn: taken off and dropped/);
      expect(host.sent).toContain(`drop ${WORN.toString(16)}`);
    });

    it('two different pack pairs of one name: answered with their ids and what tells them apart; alike ones are any-of-them', async () => {
      host.inv = [boots(WORN, 'equipped'), boots(LOOTED, 'main pack', { value: 120 }), boots(OTHER, 'main pack', { value: 480, workmanship: 6 })];
      const r = (await settle(api, host, s.sell('Studded Leather Boots'), 6000))!;
      expect(r.ok).toBe(false);
      expect(r.message).toBe('"Studded Leather Boots" is 2 different items in your packs: #80000a02 (value 120); #80000a03 (value 480, workmanship 6); and you wear #80000a01 (not offered). Pass the id of the one to sell (item=#…)');
      expect(host.sent.some((x) => x.startsWith('sell '))).toBe(false);
      // The other way: two alike are not a question, and neither is a stack.
      host.inv = [boots(LOOTED, 'main pack'), boots(OTHER, 'main pack')];
      await settle(api, host, s.sell('Studded Leather Boots'), 6000);
      expect(host.sent).toContain(`sell ${LOOTED.toString(16)} x1`);
      host.inv = [{ guid: 0x80000b01, name: 'Arrow', where: 'main pack', stack: 30, value: 30 }, { guid: 0x80000b02, name: 'Arrow', where: 'main pack', stack: 144, value: 144 }];
      await settle(api, host, s.drop('Arrow'), 6000);
      expect(host.sent).toContain('drop 80000b01');
    });

    it('ac_unequip takes the worn one of a name the pack shares; ac_equip the pack one', async () => {
      host.inv = [boots(WORN, 'equipped'), boots(LOOTED, 'main pack')];
      host.placeItem = (g: number) => { host.sent.push(`place ${g.toString(16)}`); host.inv = host.inv.map((i) => (i.guid === g ? { ...i, where: 'main pack', mask: undefined } : i)); return true; };
      const off = (await settle(api, host, s.unequip('Studded Leather Boots'), 6000))!;
      expect(off.message).toMatch(/^took off Studded Leather Boots/);
      expect(host.sent).toContain(`place ${WORN.toString(16)}`);
      host.inv = [boots(WORN, 'equipped'), boots(LOOTED, 'main pack')];
      expect(api.resolve('Studded Leather Boots', 'inventory')).toBe(LOOTED);
    });
  });

  describe('7. what fills the pack, and notes', () => {
    const note = (guid: number, face: number, stack = 1): AgentItem => ({ guid, name: `Trade Note (${face.toLocaleString('en-US')})`, where: 'main pack', itemType: 0x40000, value: face * stack, ...(stack > 1 ? { stack } : {}) });

    it('slotHogs: carried rows by name, a stack once, worn and container-slot rows left out', () => {
      const items: AgentItem[] = [...Array.from({ length: 44 }, (_, i) => note(0x100 + i, 100)), { guid: 1, name: 'Arrow', where: 'main pack', stack: 144 }, { guid: 2, name: 'Arrow', where: 'main pack', stack: 20 },
        { guid: 3, name: 'Sack', where: 'pack slots', itemType: 0x200 }, { guid: 4, name: 'Sack', where: 'pack slots', itemType: 0x200 }, { guid: 5, name: 'Cap', where: 'equipped' }, { guid: 6, name: 'Cap', where: 'equipped' }, { guid: 7, name: 'Apple', where: 'main pack' }];
      expect(slotHogs(items)).toEqual([{ name: 'Trade Note (100)', slots: 44 }, { name: 'Arrow', slots: 2 }]);
    });

    it('the pack line names them only when slots are LOW', () => {
      expect(packSlotsText({ packs: [{ name: 'main pack', used: 101, capacity: 102, main: true }], free: 1, most: [{ name: 'Trade Note (100)', slots: 44 }, { name: 'Arrow', slots: 2 }] }))
        .toMatch(/^pack slots: main pack 101\/102 \(1 free\) {2}taking the most slots: Trade Note \(100\) ×44, Arrow ×2\. {2}LOW: /);
      host.inv = Array.from({ length: 44 }, (_, i) => note(0x100 + i, 100));
      host.packs = () => [{ slot: 0, guid: host.me.guid, capacity: 102, count: 101 }];
      expect(api.packSlots()).toMatchObject({ free: 1, most: [{ name: 'Trade Note (100)', slots: 44 }] });
      host.packs = () => [{ slot: 0, guid: host.me.guid, capacity: 102, count: 60 }];
      expect(api.packSlots()!.most).toBeUndefined();
    });

    it('noteFaceOf reads a vendor row\'s own name, and nothing else', () => {
      expect(noteFaceOf('Trade Note (5,000)')).toBe(5000);
      expect(noteFaceOf('Trade Note (100)')).toBe(100);
      expect(noteFaceOf('Note (250000)')).toBe(250000);
      for (const n of ['Arrow', 'A torn note', 'Trade Note', 'Scroll (Level 2)', 'Notebook (50)']) expect(noteFaceOf(n)).toBeNull();
    });

    it('the money line: the slots notes take, and the bigger notes a vendor\'s list showed (never a table of ours), per era\'s rates', () => {
      const items = Array.from({ length: 44 }, (_, i) => note(0x100 + i, 100));
      const n = tradeNotesOf(items);
      expect(n).toMatchObject({ count: 44, slots: 44, value: 4400, biggest: 100 });
      const r99 = eraClientRules(eraProfile('ac1999')).promissoryNoteRates;
      const rules = { noteSell: r99.sell, noteIssuerBuy: r99.issuerBuy, noteForeignBuy: r99.foreignBuy, coinLossAboveLevel: 0 };
      const unseen = moneyLine(500, n, 20, false, rules);
      expect(unseen).toContain('4,400 in trade notes (44 notes in 44 pack slots)');
      expect(unseen).toContain("your notes take 44 pack slots: bigger notes hold the same money in fewer (a vendor's list shows the sizes it sells: ac_vendor; sell small ones and buy a bigger one, at the rates above)");
      expect(unseen).not.toMatch(/1,000|5,000|10,000/); // no denomination of ours
      const seen = moneyLine(500, { ...n, biggerSold: [500, 1000] }, 20, false, rules);
      expect(seen).toContain("vendors' lists this session showed notes of 500, 1,000");
      // A few notes: nothing about slots (stacked notes on a later era are one row).
      const stacked = tradeNotesOf([note(1, 500, 70)]);
      expect(stacked).toMatchObject({ count: 70, slots: 1, biggest: 500 });
      expect(moneyLine(500, stacked, 20)).not.toMatch(/pack slots/);
      // Through the agent: the sizes come from the vendor's list it saw, bigger than what is carried only.
      host.inv = items;
      host.vendorOpen = { name: 'Peddler', guid: 0x7a7b4003, currency: 'Pyreals', items: [{ guid: 1, name: 'Trade Note (100)', price: 110 }, { guid: 2, name: 'Trade Note (1,000)', price: 1100 }, { guid: 3, name: 'Arrow', price: 3 }] };
      expect(s.observe().me!.tradeNotes).toMatchObject({ slots: 44, biggerSold: [1000] });
      host.vendorOpen = null;
      expect(s.observe().me!.tradeNotes!.biggerSold).toEqual([1000]); // remembered for the session
    });
  });

  describe('8. the burden figure says what it costs', () => {
    it('over 100% the observe line carries the factor ac_attack prints; at or under it, nothing', () => {
      host.me.burden = '132%';
      host.burdenPercent = () => 132;
      expect(AgentApi.burdenEffectText(132)).toBe('over 100%: your Melee and Missile Defense and the skill part of your run and jump are ×0.68 (×0 at 200%)');
      expect(formatObservation(s.observe())).toContain('burden 132% (over 100%: your Melee and Missile Defense and the skill part of your run and jump are ×0.68 (×0 at 200%))');
      expect(AgentApi.burdenEffectText(230)).toBe('over 100%: your Melee and Missile Defense and the skill part of your run and jump are ×0.00');
      host.me.burden = '98%';
      host.burdenPercent = () => 98;
      expect(AgentApi.burdenEffectText(98)).toBeNull();
      expect(formatObservation(s.observe())).toMatch(/burden 98%(?! \()/);
    });
  });

  describe('9. AC1999 food whose appraisal failed is still food', () => {
    const food = (guid: number, name: string, wcid: number): AgentItem => ({ guid, name, where: 'main pack', itemType: 0x20, wcid, stack: 2 });
    const low = async (): Promise<string> => api.restoreOptions('stamina').text;
    beforeEach(() => {
      host.inv = [food(0x80000c01, 'Bread', 258), food(0x80000c02, 'Cabbage', 260), food(0x80000c03, 'Apple', 261), food(0x80000c04, 'Cheese', 262)];
      host.spells = () => [];
    });

    it('every appraisal failed (success 0, the numbers stripped): the food is named, with what to do; never "you carry nothing"', async () => {
      // What the AC1999 server's failed IdentifyObject leaves of a Bread: no BoosterEnum (89), no BoostValue (90).
      for (const i of host.inv) { host.appraised.push(i.guid); host.appraisalDatas.set(i.guid, rec({ 5: 10 }, { failed: true })); }
      const text = await low();
      expect(text).toMatch(/food you carry that may restore it \(your appraisal of each failed, so what it restores is not known: ac_appraise tries again, or eat one \(ac_use\) and watch the vital\): Bread ×2, Cabbage ×2, Apple ×2, Cheese ×2/);
      expect(text).not.toMatch(/you carry nothing/);
    });

    it('a successful appraisal that names stamina is offered as the restorative it is', async () => {
      for (const i of host.inv) { host.appraised.push(i.guid); host.appraisalDatas.set(i.guid, rec({ 89: 4, 90: 12 })); }
      const text = await low();
      expect(text).toMatch(/ac_use item="(Bread|Cabbage|Apple|Cheese)" \(restores up to 12/);
    });

    it('the other way: a successful appraisal with no boost is known to restore nothing, and "nothing" is then true', async () => {
      host.inv = [food(0x80000c05, 'Ale', 300)];
      host.appraised.push(0x80000c05);
      host.appraisalDatas.set(0x80000c05, rec({ 5: 10 }));
      const text = await low();
      expect(text).toMatch(/you carry nothing to restore stamina with/);
    });
  });
});

describe('3. the fight tally counts what came before the killing blow', () => {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'log').mockImplementation(() => {}); host = new FakeHost(); api = new AgentApi(host); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('a 15-health monster dead after one 9-point arrow reads "1 attack before the killing blow", with why the blow has no figure', async () => {
    const TARGET = 0x80006001;
    const s = api.surface() as unknown as Surface;
    host.add({ guid: TARGET, name: 'Drudge Slinker', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x, y: host.me.y + 3, z: host.me.z, level: 3 });
    s.observe();
    s.attack(TARGET);
    run(api, host, 300, { physics: false });
    api.pushChat('You hit Drudge Slinker for 9 points of piercing damage!', 0x16);
    run(api, host, 1500, { physics: false });
    host.dying.add(TARGET);
    const evs = (await settle(api, host, s.wait({ types: ['target-died'] }, 5000), 2000))!;
    const text = evs.find((e) => e.type === 'target-died')!.text;
    expect(text).toContain('[fight: 1 attack before the killing blow (1 hit for 9; then the blow that killed it, which the server sends as the death line with no damage figure)');
  });
});
