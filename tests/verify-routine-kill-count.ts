/**
 * BUG.routine-kills-undercount (2026-12-25): the routine's "kills" said 4 after groups of 3 and 4 had died (the XP was
 * right). Only the attack target and the last creature cast at raise target-died, so of a group dying close together the
 * rest was never counted. Counted now by the server's own notice to the killer (KillerNotification 0x01AD: ACE
 * Creature_Death.cs GetDeathMessage; GDL and the AC1999 server NotifyKillerEvent), once a kill.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { ALL_MODULES_OFF, emptyVtankData, killedName, type RoutineProfile } from '../packages/shared/src/index.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const A = 0x80020001, B = 0x80020002, C = 0x80020003, FELLOW = 0x50000099;
interface Inner { vtReady(): { fought: Map<number, { name: string; at: number }> }; killsToLoot(): Array<{ name: string }> }

describe('a routine\'s kill count', () => {
  let host: FakeHost, api: AgentApi, inner: Inner;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    api = new AgentApi(host);
    for (const g of [A, B, C]) host.add({ guid: g, name: 'Tumerok Priest', itemType: 0x10, objectDescFlags: 0x10, level: 60, x: host.me.x + 3, y: host.me.y + (g & 7), z: host.me.z });
    const p: RoutineProfile = { name: 'hunt', modules: { ...ALL_MODULES_OFF }, initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [], buffSets: [], routes: [], macro: true, ruleFiring: 'once', settings: {}, vtank: emptyVtankData() };
    api.routine.start(p);
    inner = api.routine as unknown as Inner;
    run(api, host, 300);
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); vi.restoreAllMocks(); });
  const kills = (): number => { inner.vtReady(); return api.routine.statsNow().kills; };
  const fought = (...gs: number[]): void => { const f = inner.vtReady().fought; for (const g of gs) f.set(g, { name: 'Tumerok Priest', at: host.t }); };
  const died = (g: number): void => { host.objs.delete(g); api.push('target-died', `Tumerok Priest #${g.toString(16)} died`, g); };
  const fellow = (): void => { host.add({ guid: FELLOW, name: 'Some Fellow', itemType: 0x10, objectDescFlags: 0x8, x: host.me.x + 1, y: host.me.y, z: host.me.z }); };

  it('three dying together, one of them the target: three, each once', () => {
    fought(A);
    for (const line of ['You flatten Tumerok Priest\'s body with the force of your assault!', 'You bring Tumerok Priest to a fiery end!', 'Tumerok Priest is incinerated by your assault!']) api.pushKillNotice(line);
    died(A);
    expect(kills()).toBe(3);
    expect(inner.killsToLoot()).toHaveLength(3);
    run(api, host, 5000);
    expect(kills()).toBe(3);
  });
  it('a spell still working after you turned to the next one', () => {
    fought(A, B);
    died(B); api.pushKillNotice('You smite Tumerok Priest mightily!'); // the notice a moment after the death
    expect(kills()).toBe(1);
    run(api, host, 6000);
    api.pushKillNotice('Blistered by lightning, Tumerok Priest falls!');
    expect(kills()).toBe(2);
  });
  it('a fellow\'s kill of what you fought is not yours, but its corpse is looked at', () => {
    fellow(); fought(A, B);
    died(A);
    expect(kills()).toBe(0);
    expect(inner.killsToLoot()).toHaveLength(1);
    // Yours, of the same name, a moment after his: one.
    api.pushKillNotice('You obliterate Tumerok Priest!'); died(B);
    expect(kills()).toBe(1);
  });
  it('a line you only see others get is no notice', () => {
    fellow();
    api.pushChat('Some Fellow obliterates Tumerok Priest!', 0);
    expect(kills()).toBe(0);
  });
  it('no notice and nobody else about (a pet\'s kill): counted, once', () => {
    fought(A);
    died(A); died(A);
    expect(kills()).toBe(1);
    (api.routine as unknown as { foughtDied(n: string, g: number, at: number): void }).foughtDied('Tumerok Priest', A, host.t); // the attack-nearest step saw it too
    expect(kills()).toBe(1);
  });
  it('wording no list knows: the creature in view it names, else counted without a name', () => {
    api.pushKillNotice('You turn Tumerok Priest into a newt!');
    api.pushKillNotice('You win!');
    expect(kills()).toBe(2);
    expect(inner.killsToLoot().map((k) => k.name)).toEqual(['Tumerok Priest']);
    expect(killedName('You killed Brown Rabbit!') ?? killedName('You obliterate Brown Rabbit!')).toBe('Brown Rabbit');
  });
  it('the notice is kill evidence too: a target deleted with no death shown (AC1999) died, whatever the words', () => {
    fellow();
    api.attack(A); run(api, host, 300);
    const since = api.currentSeq();
    api.pushKillNotice('You beat Tumerok Priest to a lifeless pulp!');
    host.objs.delete(A);
    run(api, host, 300);
    expect(api.eventsSince(since).filter((e) => e.type === 'target-died' && e.guid === A)).toHaveLength(1);
    expect(kills()).toBe(1);
  });
  it('a death read long after it happened (a walk lay between) is still the kill the notice told of', () => {
    fought(A);
    api.pushKillNotice('You obliterate Tumerok Priest!'); died(A);
    host.t += 30_000; // one long step: nothing polled meanwhile
    expect(kills()).toBe(1);
  });
  it('a stopped routine counts nothing', () => {
    api.routine.stop();
    api.pushKillNotice('You obliterate Tumerok Priest!');
    expect(api.routine.statsNow().kills).toBe(0);
  });
});
