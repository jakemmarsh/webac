/**
 * BUG.agent-thrower-reads-as-melee: a monster that throws or shoots at you is said to, since its attack lines read as
 * swings do. Suntik (0x8493002F, 2026-12-24): "attacking you: Brutish Monouga (4× in 10 s)" for one 29.3 m off behind a
 * wall was taken for a melee monster shown in the wrong place. ACE weenies 9251 / 9253 wield from treasure 119, 30 %
 * clubthrowing (wcid 310, ItemType MissileWeapon); ACE Creature_Missile solves an arc for what it throws.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import type { AgentHostObject } from '../packages/renderer/src/agent/AgentApi.ts';
import { formatObservation } from '../packages/renderer/src/agent/format.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const MONOUGA = 0x80000090, CLUB = 0x80000091;
const HIT = 'Brutish Monouga hits your chest for 6 points of bludgeoning damage!';

describe('a monster throwing or shooting at you', () => {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    api = new AgentApi(host);
    host.spells = () => [{ id: 27, name: 'Flame Bolt I', school: 'War', level: 1, projectile: true }];
    host.lineOfFire = () => ({ dist: 29.3, blockedAt: 14.7 });
    host.add({ guid: MONOUGA, name: 'Brutish Monouga', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 49.3 });
    host.add({ guid: CLUB, name: 'Throwing Club', itemType: 0x100, objectDescFlags: 0, cell: null, wielderId: MONOUGA });
    host.add({ guid: 0x80000082, name: 'Mosswart', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 22 });
    // As the page lists them: what is held is only in wielded().
    const all = (): AgentHostObject[] => [...host.objs.values()];
    host.objects = () => all().filter((o) => !o.wielderId).values();
    (host as unknown as { wielded: () => Iterable<AgentHostObject> }).wielded = () => all().filter((o) => !!o.wielderId);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
  const events = (type: string): string[] => api.eventsSince(0).filter((e) => e.type === type).map((e) => e.text);

  it('observe, the attackers-up event and the attack answer all say so', () => {
    api.pushChat(HIT, 0x15); api.pushChat('You evaded Brutish Monouga!', 0x15);
    const text = formatObservation(api.observe());
    expect(text).toContain('ATTACKING YOU (2× in 10 s, throwing or shooting from where it stands, 29 m off)');
    expect(text).toMatch(/under attack by: Brutish Monouga #80000090 29\.3m \(2× in 10 s, throwing or shooting\)/);
    expect(events('attackers-up')).toEqual(['1 creature attacking you now (+Brutish Monouga #80000090, throwing or shooting at you from 29 m): Brutish Monouga']);
    expect(api.attack('Mosswart').message).toContain('note: Brutish Monouga #80000090 (2 attacks on you in 10 s, throwing or shooting at you from 29 m) is attacking you');
  });

  it('a kill\'s note says it, and read late still says who was on you', async () => {
    const since = api.observe().seq;
    expect(api.attack('Mosswart').ok).toBe(true);
    run(api, host, 1000, { physics: false });
    api.pushChat(HIT, 0x15);
    expect(api.nextAttackerNote(0x80000082)).toMatch(/^; Brutish Monouga #80000090 is on you \(1× in 10 s, throwing or shooting at you from 29 m\), but you are not attacking it/);
    host.dying.add(0x80000082);
    run(api, host, 300, { physics: false });
    expect(api.eventsSince(since).find((e) => e.type === 'target-died')?.text).toMatch(/is on you \(1× in 10 s, throwing or shooting at you from 29 m\)/);
    run(api, host, 12_000, { physics: false });
    const late = await api.waitFor({ types: ['target-died'], sinceSeq: since }, 10);
    expect(late[0].text).toMatch(/Brutish Monouga #80000090 was on you 1\d s ago, when it died \(1× in 10 s then\); nothing is on you/);
  });

  it('ac_cast refused for the wall between says its missiles reach you there all the same', async () => {
    api.pushChat(HIT, 0x15);
    const r = await api.cast('Flame Bolt I', 'Brutish Monouga');
    expect(r.message).toMatch(/not cast: no line of fire to Brutish Monouga .* Then cast\. Its missiles can reach you here all the same \(they fly in an arc, a bolt goes straight\): move for an open line, or get out of its sight\.$/);
  });

  it('ac_attack with a bow and no clear shot says it too', () => {
    host.me.combatMode = 'missile';
    host.inv = [{ guid: 0x90000001, name: 'Shortbow', where: 'equipped', slot: 'MissileWeapon', itemType: 0x100, ammoType: 1 },
      { guid: 0x90000002, name: 'Arrow', where: 'equipped', slot: 'MissileAmmo', itemType: 0x100, stack: 80 }];
    host.appraisalDatas.set(0x90000001, { int: {}, float: {}, string: {}, bool: {}, did: {}, spells: [], maxVelocity: 24 });
    host.appraised.push(0x90000001);
    api.pushChat(HIT, 0x15);
    expect(api.attack('Brutish Monouga').message).toMatch(/no clear line of fire .*Its missiles can reach you here all the same \(they fly in an arc\): move/);
  });

  it('a melee attack the wall stops: its missiles, not its melee through the wall', async () => {
    api.pushChat(HIT, 0x15);
    const blocker = (api as unknown as { meleeBlockerText(g: number): string | null }).meleeBlockerText(MONOUGA);
    expect(blocker).toMatch(/^a wall stands between you .*Its missiles can reach you here all the same/);
    expect(blocker).not.toMatch(/monster's melee/);
    host.objs.get(MONOUGA)!.y = 22;
    expect((api as unknown as { meleeBlockerText(g: number): string | null }).meleeBlockerText(MONOUGA)).toMatch(/a monster's melee checks distance, not walls/);
  });

  it('one wielding it but coming at you, not hitting yet: the aggro line says what it holds', () => {
    host.objs.get(MONOUGA)!.seeks = { kind: 'turn', guid: host.me.guid };
    run(api, host, 1500, { physics: false });
    expect(events('aggro').join('\n')).toMatch(/Brutish Monouga #80000090 .*turned to face you, wielding a missile weapon: it can throw or shoot from there\)/);
  });

  const quiet = async (): Promise<string> => {
    const cast = await api.cast('Flame Bolt I', 'Brutish Monouga');
    return [formatObservation(api.observe()), ...events('attackers-up'), ...events('aggro'), api.nextAttackerNote(0), cast.message].join('\n');
  };
  const NOTHING = /throwing|shooting|missile/i;

  it('at your body the wielder is worded as a swing, as before', async () => {
    host.objs.get(MONOUGA)!.y = 22;
    api.pushChat(HIT, 0x15);
    const t = await quiet();
    expect(t).toContain('ATTACKING YOU (1× in 10 s)');
    expect(t).not.toMatch(NOTHING);
  });

  it('one that threw and has come up to you is no longer said to throw; one that swung and was left behind never was', async () => {
    api.pushChat(HIT, 0x15);
    host.objs.get(MONOUGA)!.y = 22;
    expect(formatObservation(api.observe())).not.toMatch(NOTHING);
    api = new AgentApi(host);
    api.pushChat(HIT, 0x15);
    host.objs.get(MONOUGA)!.y = 49.3;
    expect(await quiet()).not.toMatch(NOTHING);
  });

  it('without a missile weapon in hand nothing is said, though it turned to face you and its lines are credited to it', async () => {
    host.objs.get(CLUB)!.itemType = 0x1;
    host.objs.get(MONOUGA)!.seeks = { kind: 'turn', guid: host.me.guid };
    api.pushChat(HIT, 0x15);
    const t = await quiet();
    expect(t).toContain('ATTACKING YOU (1× in 10 s)');
    expect(t).not.toMatch(NOTHING);
  });

  it('nor for its spells', async () => {
    api.pushChat('Brutish Monouga blasts you for 12 points with Flame Bolt I.', 0x15);
    api.pushChat('You resist the spell cast by Brutish Monouga', 0x15);
    expect(await quiet()).not.toMatch(NOTHING);
  });
});
