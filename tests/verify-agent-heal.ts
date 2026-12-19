/**
 * AGENT.heal (2026-12-19) — ac_heal: an AC1999 archer's heal was a look for the kit, a stance change, a use-on, a
 * second use-on after "You fail to heal yourself", and an attack again. One action now does it, built from the pieces
 * that were there: the kit ranking's rule (rechargePlan kitSuccessChance, now with the GDLE family's own roll), the
 * stance handling of ac_use_on (peaceForKit), its wait for the server's answer, and the attack resumed after a use.
 *
 * Rules:
 *  - ACE Healer.cs DoSkillCheck (:240-255) and GetHealAmount (:257-285).
 *  - The GDLE family (GDL, GDLE, the AC1999 server): reference/ac1999/Server/Source/Healer.cpp:147-158 (the roll) and
 *    :188-205 (the amount); heal_combat_mod's default 1.3 is Config.cpp:387.
 *  - BoostValue = PropertyInt 90, BoosterEnum 89 (2 = Health), Structure 92, HealkitMod = PropertyFloat 100.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { GDLE_HEAL_COMBAT_MOD, kitExpectedGain, kitHealRange, kitSuccessChance, skillChance } from '../packages/renderer/src/agent/macro/rechargePlan.ts';
import { MOTION_SKILL_HEAL_SELF } from '../packages/renderer/src/agent/stanceMotion.ts';
import type { AgentResult } from '../packages/renderer/src/agent/types.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const HEALING = { id: 21, name: 'Healing', training: 'trained' as const, base: 100, buffed: 100 };

describe('a kit by the server family\'s own rule', () => {
  it('ACE: (Healing + BoostValue) × 1.1 trained against missing × 2 (× 1.1 in a combat stance); heals Healing × HealkitMod × 0.2..0.5', () => {
    expect(kitSuccessChance(HEALING, 0, 40, 'peace', 'ace')).toBeCloseTo(skillChance(110, 80), 10);
    expect(kitSuccessChance(HEALING, 0, 40, 'melee', 'ace')).toBeCloseTo(skillChance(110, 88), 10);
    expect(kitSuccessChance(HEALING, 0, 40, 'peace')).toBe(kitSuccessChance(HEALING, 0, 40, 'peace', 'ace'));
    expect(kitHealRange(HEALING, 50, 1.5, 'ace')).toEqual({ min: 30, max: 75 });
  });
  it('the GDLE family: Healing + BoostValue with no training multiplier, × 1.3 in a combat stance; heals boosted / 10 .. boosted × HealkitMod / 3.5', () => {
    expect(GDLE_HEAL_COMBAT_MOD).toBe(1.3);
    expect(kitSuccessChance(HEALING, 0, 40, 'peace', 'gdle')).toBeCloseTo(skillChance(100, 80), 10);
    expect(kitSuccessChance(HEALING, 20, 40, 'missile', 'gdle')).toBeCloseTo(skillChance(120, 104), 10);
    expect(kitHealRange(HEALING, 0, 1.0, 'gdle')).toEqual({ min: 10, max: 29 });
    expect(kitHealRange(HEALING, 50, 1.5, 'gdle')).toEqual({ min: 15, max: 64 });
  });
  it('untrained: no chance and nothing restored in either; expected = chance × the middle of the range, capped at what is missing', () => {
    const untrained = { ...HEALING, training: 'untrained' as const };
    for (const s of ['ace', 'gdle'] as const) {
      expect(kitSuccessChance(untrained, 50, 10, 'peace', s)).toBe(0);
      expect(kitHealRange(untrained, 50, 1.5, s)).toEqual({ min: 0, max: 0 });
    }
    const e = kitExpectedGain(HEALING, 50, 1.5, 40, 'peace', 'ace');
    expect(e.expected).toBeCloseTo(e.chance * 40, 10); // the middle (52.5) is over the 40 missing
    const small = kitExpectedGain(HEALING, 0, 1.0, 40, 'peace', 'ace');
    expect(small.expected).toBeCloseTo(small.chance * 35, 10);
  });
});

async function settle(p: Promise<AgentResult>, ms = 120_000): Promise<AgentResult> {
  let out: AgentResult | undefined;
  void p.then((r) => { out = r; });
  for (let t = 0; t < ms && out === undefined; t += 200) await vi.advanceTimersByTimeAsync(200);
  if (!out) throw new Error('never answered');
  return out;
}

const CRUDE = 0x80003001, FINE = 0x80003002, POTION = 0x80003003, MONSTER = 0x80009001;
const kitData = (boost: number, mod: number, uses: number) => ({ int: { 89: 2, 90: boost, 92: uses }, float: { 100: mod }, string: {}, bool: {}, did: {}, spells: [] });

for (const era of ['ace', 'gdle'] as const) {
  describe(`ac_heal on ${era === 'ace' ? 'ACE (end of retail, Dark Majesty)' : 'the GDLE family (AC1999)'}`, () => {
    let host: FakeHost;
    let api: AgentApi;
    let heal: (o?: { tries?: number }) => Promise<AgentResult>;
    /** What the server answers each kit use, in order: a number heals that much, 'fail' is a failed roll, 'silent' nothing. */
    let answers: Array<number | 'fail' | 'silent' | 'full'>;
    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(console, 'log').mockImplementation(() => {});
      host = new FakeHost();
      const t0 = Date.now();
      host.now = () => Date.now() - t0;
      host.fallFamily = era;
      api = new AgentApi(host);
      heal = (api.surface() as unknown as { heal: typeof heal }).heal;
      (host as unknown as { skillList: () => unknown[] }).skillList = () => [HEALING];
      host.me.health = { current: 20, max: 60 };
      host.inv = [
        { guid: CRUDE, name: 'Crude Healing Kit', where: 'main pack', objectDescFlags: AgentApi.OBJ_DESC_HEALER, structure: 10 },
        { guid: FINE, name: 'Fine Healing Kit', where: 'main pack', objectDescFlags: AgentApi.OBJ_DESC_HEALER, structure: 5 },
      ];
      host.appraisalDatas.set(CRUDE, kitData(0, 1.0, 10));
      host.appraisalDatas.set(FINE, kitData(50, 1.5, 5));
      answers = [];
      host.useWithTarget = (s, t) => {
        host.sent.push(`usewith ${s.toString(16)} ${t.toString(16)} in ${host.me.combatMode}`);
        const a = answers.shift() ?? 'silent';
        const name = host.inv.find((i) => i.guid === s)!.name;
        const type = 0x0; // ACE ChatMessageType.Broadcast (Healer.cs:201, :226); the AC1999 server's LTT_DEFAULT
        setTimeout(() => {
          if (typeof a === 'number') {
            host.me.health = { current: Math.min(host.me.health.max, host.me.health.current + a), max: host.me.health.max };
            api.pushChat(era === 'ace' ? `You heal yourself for ${a} Health points. Your ${name} has 4 uses left.` : `You heal yourself for ${a} Health points. Your ${name} has 4 uses left.`, type);
          } else if (a === 'fail') api.pushChat(era === 'ace' ? `You fail to heal yourself. Your ${name} has 4 uses left.` : `You fail to heal yourself. Your ${name} has 4 uses left.`, type);
          else if (a === 'full') api.pushChat('You are already at full health.', type);
          if (a !== 'silent') api.pushUseDone(0, 'None', null);
        }, 800);
        return true;
      };
    });
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

    const uses = () => host.sent.filter((s) => s.startsWith('usewith'));

    it('asks quietly for the kits\' appraisals, picks the kit expected to restore the most, and says health gained', async () => {
      answers = [30];
      const r = await settle(heal());
      expect(host.appraiseCalls).toEqual([{ guid: CRUDE, quiet: true }, { guid: FINE, quiet: true }]);
      expect(uses()).toEqual([`usewith ${FINE.toString(16)} ${host.me.guid.toString(16)} in peace`]);
      expect(r.ok).toBe(true);
      expect(r.message.split('\n')[0]).toBe('healed 30: health 20/60 → 50/60 with Fine Healing Kit (1 use)');
      const fine = kitExpectedGain(HEALING, 50, 1.5, 40, 'peace', era);
      expect(r.message).toContain(`picked Fine Healing Kit: ${Math.round(fine.chance * 100)}% to succeed, restores ${Math.round(fine.min)}–${Math.round(fine.max)} at 40 missing in peace mode with your Healing 100; 5 uses left`);
      expect(r.message).toContain('also Crude Healing Kit ');
    });

    it('a failed roll is used again; the first success ends it', async () => {
      answers = ['fail', 'fail', 25];
      const r = await settle(heal());
      expect(uses()).toHaveLength(3);
      expect(r.ok).toBe(true);
      expect(r.message.split('\n')[0]).toBe('healed 25: health 20/60 → 45/60 with Fine Healing Kit (3 uses, 2 failed the roll first)');
    });

    it('never loops: tries= uses at most (3 by default, 6 at the outside), then says so with what else restores health', async () => {
      answers = Array(20).fill('fail');
      const r = await settle(heal());
      expect(uses()).toHaveLength(3);
      expect(r.ok).toBe(false);
      expect(r.message.split('\n')[0]).toBe('not healed: health 20/60; 3 uses failed the roll (tries=3; each is a fresh roll, harder the more health is missing) (3 uses)');
      host.sent.length = 0;
      await settle(heal({ tries: 50 }));
      expect(uses()).toHaveLength(6);
      host.sent.length = 0;
      await settle(heal({ tries: 1 }));
      expect(uses()).toHaveLength(1);
    });

    it('a heal that ran past a call\'s early answer says its end as a task-done event; a quick one raises none', async () => {
      answers = [30];
      await settle(heal());
      expect(api.eventsSince(0).filter((e) => e.type === 'task-done' && e.text.startsWith('heal: '))).toEqual([]);
      host.me.health = { current: 20, max: 60 };
      const slow = host.useWithTarget;
      host.useWithTarget = (s, t) => { const name = host.inv.find((i) => i.guid === s)!.name; host.sent.push(`usewith ${s.toString(16)} ${t.toString(16)} in ${host.me.combatMode}`); setTimeout(() => { api.pushChat(`You fail to heal yourself. Your ${name} has 4 uses left.`, 0x0); api.pushUseDone(0, 'None', null); }, 7000); return true; };
      const r = await settle(heal());
      host.useWithTarget = slow;
      const late = api.eventsSince(0).filter((e) => e.type === 'task-done' && e.text.startsWith('heal: '));
      expect(late).toHaveLength(1);
      expect(late[0].text).toBe(`heal: ${r.message}`);
    });

    it('an answer that is no failed roll (silence, a refusal) is not used again', async () => {
      answers = ['full', 30];
      const r = await settle(heal());
      expect(uses()).toHaveLength(1);
      expect(r.ok).toBe(false);
      expect(r.message).toContain('the server\'s answer was no failed roll, so it was not used again');
    });

    it('full health, no kit, an untrained hand: nothing is used', async () => {
      host.me.health = { current: 60, max: 60 };
      expect((await settle(heal())).message).toBe('not healed: your health is full (60/60)');
      host.me.health = { current: 20, max: 60 };
      (host as unknown as { skillList: () => unknown[] }).skillList = () => [{ ...HEALING, training: 'untrained' }];
      // Untrained: no kit and no ac_heal is offered in its place (live AC1999, 2026-12-19: "Instead: a kit: ac_heal (…)").
      const un = (await settle(heal())).message;
      expect(un).toMatch(/^not healed: Healing is not trained, and the server refuses a kit from an untrained hand \(your kits are of no use to you until it is trained\)\. (Instead: |You carry nothing else that restores health)/);
      expect(un).not.toMatch(/a kit: |ac_heal/);
      expect(api.restoreOptions('health').text).not.toMatch(/a kit: |ac_heal/);
      // With a potion carried, that is what is offered.
      const kits = host.inv;
      host.inv = [...kits, { guid: POTION, name: 'Health Elixir', where: 'main pack', itemType: 0x20 }];
      const withPotion = (await settle(heal())).message;
      expect(withPotion).toMatch(/Instead: .*a potion: ac_use item="Health Elixir"/);
      expect(withPotion).not.toMatch(/a kit: |ac_heal/);
      host.inv = kits;
      (host as unknown as { skillList: () => unknown[] }).skillList = () => [HEALING];
      host.inv = [];
      expect((await settle(heal())).message).toMatch(/^not healed: you carry no healing kit\. Instead: /);
      expect(uses()).toEqual([]);
    });

    it('a potion whose appraisal says it restores more for certain than the kit is expected to is named', async () => {
      host.inv = [host.inv[0], { guid: POTION, name: 'Health Elixir', where: 'main pack', itemType: 0x20 }];
      host.appraisalDatas.set(POTION, { int: { 89: 2, 90: 40 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
      answers = [15];
      const r = await settle(heal());
      const crude = kitExpectedGain(HEALING, 0, 1.0, 40, 'peace', era);
      expect(r.message).toContain(`the better option you carry: Health Elixir restores 40 for certain (40 of the 40 you were missing), against about ${Math.round(crude.expected)} expected from the kit: ac_use item="Health Elixir"`);
      // And not when the potion restores less than the kit is expected to.
      host.appraisalDatas.set(POTION, { int: { 89: 2, 90: 5 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
      host.me.health = { current: 20, max: 60 };
      answers = [15];
      expect((await settle(heal())).message).not.toContain('the better option');
    });

    it('a stance with no bandaging motion: peace mode first; and the attack it broke off starts again', async () => {
      host.me.combatMode = 'missile';
      host.stanceHasMotion = (m) => (m === MOTION_SKILL_HEAL_SELF ? host.me.combatMode === 'peace' : true);
      host.add({ guid: MONSTER, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x + 3, y: host.me.y });
      let swinging = false;
      host.attacking = () => swinging;
      host.cancelAttack = () => { host.sent.push('cancel'); swinging = false; };
      api.attack(MONSTER);
      run(api, host, 200);
      swinging = true;
      host.pending = false;
      answers = [30];
      const r = await settle(heal());
      expect(host.sent).toContain('mode peace');
      expect(uses()).toEqual([`usewith ${FINE.toString(16)} ${host.me.guid.toString(16)} in peace`]);
      expect(r.ok).toBe(true);
      expect(r.message).toContain('in peace mode with your Healing 100');
      expect(r.message).toContain('your attack on Drudge Skulker starts again once the use is done');
      const before = host.sent.filter((s) => s.startsWith(`attack ${MONSTER.toString(16)}`)).length;
      await vi.advanceTimersByTimeAsync(3000);
      run(api, host, 300);
      expect(host.sent.filter((s) => s.startsWith(`attack ${MONSTER.toString(16)}`)).length).toBe(before + 1);
    });

    it('a stance that has the motion: the roll is said for the combat stance, and no stance change', async () => {
      host.me.combatMode = 'melee';
      host.stanceHasMotion = () => true;
      answers = [30];
      const r = await settle(heal());
      expect(host.sent).not.toContain('mode peace');
      const fine = kitExpectedGain(HEALING, 50, 1.5, 40, 'melee', era);
      expect(r.message).toContain(`picked Fine Healing Kit: ${Math.round(fine.chance * 100)}% to succeed, restores ${Math.round(fine.min)}–${Math.round(fine.max)} at 40 missing in a combat stance`);
    });
  });
}
