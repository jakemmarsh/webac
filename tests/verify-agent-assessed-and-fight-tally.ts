/**
 * Two things the owner's play asked for (2026-12-18, a level-6 archer killed by Red Phyntos Wasps):
 *
 * AGENT.assessed-on-observe — a monster's line says what an assessment of it told the client (its maximum health
 * always; maximum stamina and mana from a successful one), from then on, in ac_observe / ac_look. The appraisal of a
 * creature carries no spells in any era (ACE AppraiseInfo.BuildSpells returns for a Creature), so none are invented:
 * "seen: casts …" stays what the server's own lines showed.
 *
 * AGENT.fight-tally — the target-died event of a creature you had an attack order on carries the fight's tally,
 * counted from the server's own combat lines: attacks, hits and damage, evades, missiles into the environment, the
 * damage you took, health and stamina now, ammunition left.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { formatObject } from '../packages/renderer/src/agent/format.ts';
import { assessedText, creatureVitals } from '../packages/renderer/src/agent/itemRecord.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const WASP = 0x8000a001;
const empty = { int: {}, float: {}, string: {}, bool: {}, did: {}, spells: [] };

describe('what an assessment said, on the monster\'s line', () => {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    host.add({ guid: WASP, name: 'Red Phyntos Wasp', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 32, level: 6 });
  });
  afterEach(() => vi.useRealTimers());
  const line = (): string => formatObject(api.observe().nearby.find((o) => o.guid === WASP)!);

  it('the profile\'s vitals: health always, stamina and mana only from a successful assessment', () => {
    // ACE CreatureProfile: a failed roll still writes Health / HealthMax; ShowAttributes (0x8) adds the rest.
    expect(creatureVitals({ health: 31, healthMax: 40 })).toEqual({ health: 31, healthMax: 40 });
    expect(creatureVitals({ health: 31, healthMax: 40, attributes: { stamina: 55, mana: 12, staminaMax: 60, manaMax: 30 } }))
      .toEqual({ health: 31, healthMax: 40, stamina: 55, staminaMax: 60, mana: 12, manaMax: 30 });
    expect(creatureVitals(undefined)).toBeUndefined();
    expect(assessedText({ health: 31, healthMax: 40 })).toBe('max health 40');
    expect(assessedText({ health: 31, healthMax: 40, stamina: 55, staminaMax: 60, mana: 12, manaMax: 30 })).toBe('max health 40, stamina 60, mana 30');
    // An NPC that looks like an object sends no health: nothing to say.
    expect(assessedText({ health: 0, healthMax: 0 })).toBeNull();
    expect(assessedText(undefined)).toBeNull();
  });

  it('not assessed: the line is as it was', () => {
    expect(line()).toBe('#8000a001  Red Phyntos Wasp  [monster L6]  12.0m ahead (N)');
  });

  it('assessed (failed roll): its maximum health shows on every later look', () => {
    host.appraisalDatas.set(WASP, { ...empty, creature: { health: 40, healthMax: 40 } });
    host.appraised.push(WASP);
    expect(line()).toBe('#8000a001  Red Phyntos Wasp  [monster L6]  12.0m ahead (N)  assessed: max health 40');
    expect(line()).toContain('assessed: max health 40');
  });

  it('assessed (success): stamina and mana too, before what it was seen doing', () => {
    host.appraisalDatas.set(WASP, { ...empty, creature: { health: 12, healthMax: 40, stamina: 60, staminaMax: 60, mana: 30, manaMax: 30 } });
    host.appraised.push(WASP);
    api.pushChat('Red Phyntos Wasp casts Frost Bolt I and hits you for 12 points of cold damage.', 0x15);
    const l = line();
    expect(l).toContain('assessed: max health 40, stamina 60, mana 30');
    // The current health of an old assessment is not passed off as now.
    expect(l).not.toContain('12/40');
    expect(l.indexOf('assessed:')).toBeLessThan(l.indexOf('seen:'));
  });

  it('only monsters, and only the creature assessed: an item\'s record and a namesake say nothing', () => {
    host.add({ guid: 0x8000a002, name: 'Red Phyntos Wasp', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 40 });
    host.add({ guid: 0x8000a003, name: 'Shortbow', itemType: 0x100, x: 81, y: 21 });
    host.appraisalDatas.set(WASP, { ...empty, creature: { health: 40, healthMax: 40 } });
    host.appraisalDatas.set(0x8000a003, { ...empty });
    host.appraised.push(WASP, 0x8000a003);
    const near = api.observe().nearby;
    expect(near.find((o) => o.guid === WASP)!.assessed).toBe('max health 40');
    expect(near.find((o) => o.guid === 0x8000a002)!.assessed).toBeUndefined();
    expect(near.find((o) => o.guid === 0x8000a003)!.assessed).toBeUndefined();
  });
});

describe('the fight tally on a kill', () => {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    host.me.combatMode = 'melee';
    host.add({ guid: WASP, name: 'Red Phyntos Wasp', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 21.5 });
    host.attack = (g: number) => { host.sent.push(`attack ${g.toString(16)}`); };
  });
  afterEach(() => vi.useRealTimers());
  const died = (since: number): string[] => api.eventsSince(since).filter((e) => e.type === 'target-died').map((e) => e.text);
  const kill = (): void => { host.dying.add(WASP); run(api, host, 300, { physics: false }); };

  it('counts your hits, its evades, the damage you took, and says your vitals now', () => {
    const since = api.observe().seq;
    expect(api.attack('Red Phyntos Wasp').ok).toBe(true);
    run(api, host, 300, { physics: false });
    api.pushChat('You hit Red Phyntos Wasp for 9 points of piercing damage!', 0x16);
    api.pushChat('Red Phyntos Wasp evaded your attack.', 0x16);
    api.pushChat('Critical hit! You hit Red Phyntos Wasp for 21 points of piercing damage!', 0x16);
    api.pushChat('Red Phyntos Wasp stings you for 7 points of piercing damage!', 0x15);
    api.pushChat('You evaded Red Phyntos Wasp!', 0x15);
    api.pushChat('Red Phyntos Wasp stings you for 5 points of piercing damage!', 0x15);
    host.me.health.current = 38;
    host.me.stamina.current = 61;
    kill();
    expect(died(since)).toEqual([
      'Red Phyntos Wasp #8000a001 died [fight: 3 attacks before the killing blow (2 hits for 30, 1 evaded; then the blow that killed it, which the server sends as the death line with no damage figure), hits on you meanwhile: 2 for 12 (Red Phyntos Wasp 2 for 12), now HP 38/50, ST 61/80]',
    ]);
  });

  it('a bow: missiles into the environment are counted and the arrows left are said', () => {
    // (The fake's melee order: the tally reads the lines and the wielded ammunition, whatever loosed them.)
    host.inv = [{ guid: 0x50000101, name: 'Shortbow', where: 'equipped', slot: 'MissileWeapon', itemType: 0x100, ammoType: 1 },
      { guid: 0x50000102, name: 'Arrow', where: 'equipped', slot: 'MissileAmmo', itemType: 0x100, stack: 80 }];
    const since = api.observe().seq;
    api.attack(WASP);
    run(api, host, 300, { physics: false });
    api.pushChat('Your missile attack hit the environment.', 0x16);
    api.pushChat('You hit Red Phyntos Wasp for 14 points of piercing damage!', 0x16);
    host.inv[1].stack = 78;
    kill();
    const d = died(since);
    expect(d).toHaveLength(1);
    expect(d[0]).toBe('Red Phyntos Wasp #8000a001 died [fight: 2 attacks before the killing blow (1 hit for 14, 1 hit the environment; then the blow that killed it, which the server sends as the death line with no damage figure), no damage to you, now HP 50/50, ST 80/80, 78 Arrow left]');
  });

  it('only lines since your attack order, never a player\'s words, and a namesake\'s kill of another kind is not counted', () => {
    api.pushChat('You hit Red Phyntos Wasp for 99 points of piercing damage!', 0x16); // an earlier fight
    const since = api.observe().seq;
    api.attack(WASP);
    run(api, host, 300, { physics: false });
    api.pushChat('Bob says, "You hit Red Phyntos Wasp for 50 points"', 0x02);
    api.pushChat('You hit Drudge Skulker for 8 points of piercing damage!', 0x16);
    api.pushChat('You hit Red Phyntos Wasp for 6 points of piercing damage!', 0x16);
    kill();
    // Bob's words are neither your hit nor a blow on you.
    expect(died(since)[0]).toContain(' [fight: 1 attack before the killing blow (1 hit for 6; then the blow that killed it, which the server sends as the death line with no damage figure), no damage to you,');
  });

  it('the tally sits right after "died": the notes after it still end the text, and a late read rewrites them', () => {
    host.add({ guid: 0x8000a009, name: 'Lich', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 22 });
    const since = api.observe().seq;
    api.attack(WASP);
    run(api, host, 300, { physics: false });
    api.pushChat('You hit Red Phyntos Wasp for 6 points of piercing damage!', 0x16);
    api.pushChat('Lich hits you for 4 points of slashing damage!', 0x15);
    kill();
    const tally = 'Red Phyntos Wasp #8000a001 died [fight: 1 attack before the killing blow (1 hit for 6; then the blow that killed it, which the server sends as the death line with no damage figure), hits on you meanwhile: 1 for 4 (Lich 1 for 4), now HP 50/50, ST 80/80]';
    expect(died(since)).toEqual([`${tally}; Lich #8000a009 is on you (1× in 10 s), but you are not attacking it: ac_attack target=#8000a009 to fight it`]);
    // Attacked since, then read by a wait: the note at the end is rewritten as before, the tally kept.
    api.attack(0x8000a009);
    const read = api.waitFor({ types: ['target-died'], sinceSeq: since }, 100);
    run(api, host, 200, { physics: false });
    return read.then((evs) => expect(evs.map((e) => e.text)).toEqual([`${tally}; Lich #8000a009 is on you (1× in 10 s); you have attacked it since (ac_attack after this kill)`]));
  });

  // Until 2026-12-19 such an event carried no summary at all: a one-arrow kill (the server sends no hit line for a
  // killing blow) said nothing of the four hits another monster had landed meanwhile.
  it('no hit line of yours before it died (a kill in one blow, only blows on you): the summary says so, with the hits on you', () => {
    const since = api.observe().seq;
    api.attack(WASP);
    run(api, host, 300, { physics: false });
    api.pushChat('Red Phyntos Wasp stings you for 5 points of piercing damage!', 0x15);
    kill();
    expect(died(since)).toEqual(['Red Phyntos Wasp #8000a001 died [fight: no hit line of yours before it died (a kill in one blow sends none), hits on you meanwhile: 1 for 5 (Red Phyntos Wasp 1 for 5), now HP 50/50, ST 80/80]']);
  });

  it('a creature you had no attack order on: its death says no tally', () => {
    const since = api.observe().seq;
    api.pushChat('You hit Red Phyntos Wasp for 6 points of piercing damage!', 0x16);
    api.push('target-died', 'Red Phyntos Wasp #8000a001 died', WASP);
    expect(died(since)).toEqual(['Red Phyntos Wasp #8000a001 died']);
  });

  it('said once per order: a second target-died for the same kill repeats nothing', () => {
    const since = api.observe().seq;
    api.attack(WASP);
    run(api, host, 300, { physics: false });
    api.pushChat('You hit Red Phyntos Wasp for 6 points of piercing damage!', 0x16);
    kill();
    api.push('target-died', 'Red Phyntos Wasp #8000a001 died', WASP);
    const d = died(since);
    expect(d[0]).toContain(' [fight: 1 attack');
    expect(d[1]).toBe('Red Phyntos Wasp #8000a001 died');
  });
});
