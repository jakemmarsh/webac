/**
 * BUG.routine-heal-lock-silent (2026-12-29): a mage's routine under 3-4 monsters with Recharge-Norm-HitP at 88 healed on
 * every pass for about 90 s, never attacked, ran out of mana and died, and no notice said so. Healing first is VTank's
 * order and stays; the routine now says what holds the attack up, and which setting.
 *
 * The shipped AgentApi / RoutineEngine / VtMacro over the fake host, with each era's own spell table (DAT-gated).
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { VT_DEFAULT_MONSTER } from '../packages/shared/src/routines/index.ts';
import { AttackStarve, STARVE_SAY_MS } from '../packages/renderer/src/agent/macro/attackStarve.ts';
import { BOLT, HEAL, MOB, PORTALS, loadEra, mage, profile, type Era, type EraName } from './_harness/componentMage.ts';

const NOTICE = /No attack in \d+ s with /;
type Mage = ReturnType<typeof mage>;

describe.each(Object.keys(PORTALS) as EraName[])('a routine that never gets to attack says so (%s)', (eraName) => {
  describe.skipIf(!existsSync(PORTALS[eraName]))('needs its DAT', () => {
    let era: Era;
    let x: Mage;
    // The AC1999 server has no foci.
    const server = { foci: eraName !== 'AC1999' };
    beforeAll(async () => { era = await loadEra(eraName); });
    beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'log').mockImplementation(() => {}); });
    afterEach(() => { x.api.routine.stop(); vi.useRealTimers(); vi.restoreAllMocks(); });
    const events = (): string[] => x.events('routine').filter((t) => NOTICE.test(t));
    const logged = (): string[] => x.api.routine.history().filter((l) => NOTICE.test(l));
    /** Health held at `hp` of 200 whatever is healed: monsters hitting as hard as it heals. */
    const pinned = (hp: number) => (): void => { x.blows(); x.host.me.health.current = hp; };

    it('healing on every pass: one notice with the count, the time, health, mana, the setting and what to do; a watch wakes on it', async () => {
      x = mage(era, server);
      x.host.me.mana.current = 45_000;
      x.fight();
      x.api.routine.start(profile({ 'Recharge-Norm-HitP': 88 }));
      const woke: string[] = [];
      void x.api.waitFor({ types: ['routine'], marksOnly: true }, 60_000).then((e) => { woke.push(...e.map((v) => v.text)); });
      await x.step(30_000, pinned(142));
      expect(new Set(x.casts()), x.log()).toEqual(new Set([HEAL]));
      expect(events(), x.log()).toHaveLength(1);
      expect(events()[0]).toMatch(/^your routine "Mage" is not attacking\. No attack in \d+ s with 1 monster on you: \d+ recharges\. Health \d+\/200 \(\d+%\), mana 45000\/90000 \(50%\)\. Restoring health comes before attacking while it is under Recharge-Norm-HitP=88 \(71% at the last one\)\. Lower that to make room to attack, or leave the fight\.$/);
      expect(Number(/No attack in (\d+) s/.exec(events()[0])![1])).toBeLessThanOrEqual(25);
      expect(woke.join('\n')).toMatch(NOTICE);
      expect(logged()).toHaveLength(1);
      expect(x.reports.filter((t) => NOTICE.test(t))).toHaveLength(1);
      // Again about once a minute while it lasts.
      await x.step(35_000, pinned(142));
      const said = (): number => x.reports.filter((t) => NOTICE.test(t)).length;
      expect(said(), x.log()).toBe(1);
      await x.step(30_000, pinned(142));
      expect(said()).toBe(2);
    });

    it('a heal between attacks, a pause, nothing on you, and a stretch an attack ended: silent', async () => {
      x = mage(era, server);
      x.fight();
      x.api.routine.start(profile({ 'Recharge-Norm-HitP': 88 }));
      // Every other cast drops health under the mark: heal, bolt, heal, bolt.
      await x.step(60_000, () => { x.blows(); x.host.me.health.current = x.casts().at(-1) === HEAL ? 190 : 150; });
      expect(x.casts()).toContain(BOLT);
      expect(x.casts().filter((c) => c === HEAL).length).toBeGreaterThan(6);
      expect(events(), x.log()).toEqual([]);
      // Healing short of the threshold, then paused under its blows.
      await x.step(5000, pinned(142));
      x.api.routine.pause();
      await x.step(40_000, pinned(142));
      expect(events()).toEqual([]);
      // Resting to recover with the monster gone: recharges, but no fight to attack in.
      x.host.objs.delete(MOB);
      x.api.routine.resume();
      x.api.routine.start(profile({ 'Recharge-Norm-HitP': 88, 'Recharge-NoTarg-HitP': 95 }));
      const before = x.casts().length;
      await x.step(40_000, () => { x.host.me.health.current = 142; });
      expect(x.casts().length - before, x.log()).toBeGreaterThan(6);
      expect(events()).toEqual([]);
    });

    it('a healer: combat off, or rows with no attack column: silent', async () => {
      x = mage(era, server);
      x.fight();
      x.api.routine.start(profile({ 'Recharge-Norm-HitP': 88, EnableCombat: false, 'Recharge-NoTarg-HitP': 88 }));
      await x.step(40_000, pinned(142));
      expect(x.casts().length).toBeGreaterThan(6);
      expect(events(), x.log()).toEqual([]);
      const p = profile({ 'Recharge-Norm-HitP': 88 });
      p.vtank!.monsters = [{ ...VT_DEFAULT_MONSTER, on: [] }];
      x.api.routine.start(p);
      await x.step(40_000, pinned(142));
      expect(events(), x.log()).toEqual([]);
    });

    it('stamina and mana marks name their own setting', async () => {
      x = mage(era, { ...server, know: [BOLT, 'Revitalize Self III', 'Stamina to Mana Self III'] });
      x.fight();
      x.api.routine.start(profile({ 'Recharge-Norm-Stam': 90 }));
      await x.step(30_000, () => { x.blows(); x.host.me.stamina.current = 200; });
      expect(events()[0], x.log()).toMatch(/Restoring stamina comes before attacking while it is under Recharge-Norm-Stam=90 \(66% at the last one\)/);
      x.api.routine.start(profile({ 'Recharge-Norm-Mana': 80 }));
      const n = events().length;
      await x.step(30_000, () => { x.blows(); x.host.me.stamina.current = 300; x.host.me.mana.current = 400; });
      expect(events()[n], x.log()).toMatch(/mana 400\/90000 .*Restoring mana comes before attacking while it is under Recharge-Norm-Mana=80/);
    });

    it('rebuffs that never hold: names them and FightBeforeBuffs', async () => {
      x = mage(era, { ...server, know: [BOLT, 'Strength Self III', 'Endurance Self III', 'Focus Self III', 'Willpower Self III', 'Coordination Self III', 'Quickness Self III', 'Armor Self III', 'Acid Protection Self III', 'Fire Protection Self III', 'Cold Protection Self III'] });
      x.fight();
      x.api.routine.start(profile({ FightBeforeBuffs: 0 }));
      await x.step(40_000, () => { x.blows(); if (x.host.buffs.length > 8) x.host.buffs = []; });
      expect(events()[0], x.log()).toMatch(/: \d+ buffs\. .*Rebuffing goes before attacking, except in the first FightBeforeBuffs=0 s of a fight\. Raise that to make room to attack\.$/);
    });

    it('a debuff resisted for ever: names the Monsters tab row; one that lands: silent', async () => {
      x = mage(era, { ...server, know: [BOLT, 'Imperil Other III'] });
      x.fight();
      const send = x.host.cast;
      let resist = false;
      x.host.cast = (id, t) => {
        if (era.spells.get(id)!.name !== 'Imperil Other III') return send(id, t);
        x.host.sent.push(`cast ${id} ${t!.toString(16)}`);
        x.api.pushChat(resist ? 'Tumerok Gladiator resists your spell' : 'You cast Imperil Other III on Tumerok Gladiator', 0x11);
        return true;
      };
      const p = profile();
      p.vtank!.monsters = [{ ...VT_DEFAULT_MONSTER, on: ['I', 'A'] }];
      x.api.routine.start(p);
      await x.step(30_000, x.blows);
      expect(x.casts()).toContain(BOLT);
      expect(events(), x.log()).toEqual([]);
      resist = true;
      x.api.routine.stop();
      x.host.objs.delete(MOB);
      x.host.add({ guid: MOB + 1, name: 'Tumerok Gladiator', itemType: 0x10, objectDescFlags: 0x10, level: 60, x: 80, y: 23, z: 94 });
      x.api.routine.start(p);
      await x.step(30_000, x.blows);
      expect(events()[0], x.log()).toMatch(/\d+ debuffs?\. .*Debuffs go before the attack: turn some off in the Monsters tab row "<DEFAULT>"\.$/);
    });

    it('weapon changes that never settle: says so', async () => {
      x = mage(era, server);
      x.fight();
      x.host.inv.push({ guid: 0x50000094, name: 'War Axe', where: 'main pack', type: 'MeleeWeapon', itemType: 0x1 } as never);
      const p = profile();
      p.vtank!.items = [{ name: 'War Axe' }];
      p.vtank!.monsters = [{ ...VT_DEFAULT_MONSTER, on: ['A'], weapon: 'War Axe' }];
      x.api.routine.start(p);
      await x.step(60_000, x.blows);
      expect(x.host.sent.filter((s) => s.startsWith('attack ')), x.log()).toEqual([]);
      expect(events()[0], x.log()).toMatch(/weapon or stance changes?.*check the weapon in the Monsters tab row "<DEFAULT>" and the Items tab/);
    });

    it('DoHelp: a fellow healed on every pass, the monster on him: names Recharge-Helper-HitP', async () => {
      x = mage(era, { ...server, know: [BOLT, 'Heal Other III'] });
      x.fight();
      const FELLOW = 0x50000009;
      x.host.add({ guid: FELLOW, name: 'Bulwark', itemType: 0x10, objectDescFlags: 0x8, x: 80, y: 24, z: 94 } as never);
      vi.spyOn(x.api, 'fellowsNear').mockReturnValue([{ guid: FELLOW, name: 'Bulwark', distance: 4, health: { cur: 40, max: 100 }, stamina: { cur: 100, max: 100 }, mana: { cur: 100, max: 100 } }]);
      vi.spyOn(x.api, 'comingAt').mockImplementation((g) => (g === FELLOW ? [{ guid: MOB, name: 'Tumerok Gladiator', on: true }] : []) as never);
      x.api.routine.start(profile({ DoHelp: true, 'Recharge-Helper-HitP': 80 }));
      await x.step(30_000);
      expect(events()[0], x.log()).toMatch(/with 1 monster on your fellows: \d+ recharges\..*Restoring Bulwark's health comes before attacking while it is under Recharge-Helper-HitP=80 \(\d+% at the last one\)\./);
    });

    it('a heal rule of the profile that fires again and again: names the rule and its mark', async () => {
      x = mage(era, server);
      x.fight();
      const p = profile({ 'Recharge-Norm-HitP': 1 }, {
        ruleFiring: 'repeat',
        states: [{ name: 'Default', rules: [{ label: 'Heal up', when: [{ kind: 'vital-below', vital: 'health', percent: 88 }], do: [{ kind: 'cast', spell: HEAL, target: 'self' }] }] }],
      });
      x.api.routine.start(p);
      await x.step(30_000, pinned(142));
      expect(events()[0], x.log()).toMatch(/Your rule "Heal up" comes before attacking while health is under 88%\. Lower that/);
      // The same rule in a rules-only profile that attacks nothing (a healer): nothing is held up.
      const n = events().length;
      x.api.routine.start({ ...p, macro: false });
      await x.step(30_000, pinned(142));
      expect(events().length, x.log()).toBe(n);
    });
  });
});

describe('the count itself (AttackStarve)', () => {
  const heal = (at: number) => ({ kind: 'recharge' as const, mark: { vital: 'health' as const, setting: 'Recharge-Norm-HitP', level: 88 }, advice: '', at });
  const feed = (s: AttackStarve, from: number, n: number, every: number): Array<string | null> => Array.from({ length: n }, (_, i) => s.add(heal(from + i * every), from + (i + 1) * every, '2 monsters on you', 'Health 1/2 (50%), mana 1/2 (50%)'));
  it('six quick ones wait for 10 s; three slow ones speak at 20 s; two never do', () => {
    expect(feed(new AttackStarve(), 0, 9, 1000).filter(Boolean)).toEqual([]);
    expect(feed(new AttackStarve(), 0, 10, 1000).findIndex(Boolean)).toBe(9);
    expect(feed(new AttackStarve(), 0, 3, 7000).findIndex(Boolean)).toBe(2);
    expect(feed(new AttackStarve(), 0, 2, 12_000).filter(Boolean)).toEqual([]);
  });
  it('an attack or a gap begins a new stretch; said at most once a minute', () => {
    const s = new AttackStarve();
    feed(s, 0, 5, 2500);
    s.end();
    expect(feed(s, 12_500, 5, 2500).filter(Boolean)).toEqual([]);
    expect(feed(s, 60_000, 5, 2500).filter(Boolean)).toEqual([]);
    expect(feed(s, 72_500, 1, 2500)[0]).toMatch(/^No attack in 15 s with 2 monsters on you: 6 recharges\./);
    const again = feed(s, 75_000, 30, 2500).findIndex(Boolean);
    expect((again + 1) * 2500).toBe(STARVE_SAY_MS);
  });
});
