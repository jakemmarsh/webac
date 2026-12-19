/**
 * AGENT.known-monster-facts (2026-12-19) — an AC1999 archer asked that the nearby list say what is already known of a
 * kind of monster: its level, its maximum health and the range of its hits. Level was there ([monster L6]) and so was
 * an assessed creature's own health and the kind's biggest hit; added here:
 *
 * - a creature not assessed itself shows what the assessment of another of its name AND level said this session
 *   ("its kind assessed: max health 40"); another level of the same name shows nothing (never guessed);
 * - the hits a kind landed on you read as a range once two sizes were seen ("hits 4–9"), from the server's own lines
 *   in both eras' wording; a record that never measured the least keeps "hits up to N".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { formatObject } from '../packages/renderer/src/agent/format.ts';
import { defenderNotificationLine, type HitLineText } from '../packages/renderer/src/ui/ServerMessageText.ts';
import { FakeHost } from './_harness/agentFake.ts';

const A = 0x8000b001, B = 0x8000b002, C = 0x8000b003;
const empty = { int: {}, float: {}, string: {}, bool: {}, did: {}, spells: [] };

function memoryStorage(): Map<string, string> {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, clear: () => store.clear() });
  return store;
}

for (const era of ['ac1999', 'eor'] as HitLineText[]) {
  describe(`${era}: what is known of a kind, on its line`, () => {
    let host: FakeHost;
    let api: AgentApi;
    beforeEach(() => {
      vi.useFakeTimers();
      memoryStorage();
      host = new FakeHost();
      api = new AgentApi(host);
      host.add({ guid: A, name: 'Red Phyntos Wasp', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 32, level: 6 });
      host.add({ guid: B, name: 'Red Phyntos Wasp', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 40, level: 6 });
      host.add({ guid: C, name: 'Red Phyntos Wasp', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 44, level: 12 });
    });
    afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
    const line = (g: number): string => formatObject(api.observe().nearby.find((o) => o.guid === g)!);
    const hit = (damage: number): void => {
      const l = defenderNotificationLine(era, { name: 'Red Phyntos Wasp', damageType: 2, severity: 0.2, damage, critical: false, bodyPart: 3 });
      api.pushChat(l.text, l.type);
    };

    it('nothing known: the lines are as they were', () => {
      expect(line(A)).toBe('#8000b001  Red Phyntos Wasp  [monster L6]  12.0m ahead (N)');
      expect(line(B)).not.toMatch(/assessed|seen/);
    });

    it('one assessed: its own line says so, another of the same name and level reads its kind, another level reads nothing', () => {
      host.appraisalDatas.set(A, { ...empty, creature: { health: 31, healthMax: 40 } });
      host.appraised.push(A);
      expect(line(A)).toContain('assessed: max health 40');
      expect(line(A)).not.toContain('its kind assessed');
      expect(line(B)).toMatch(/\[monster L6\].* {2}its kind assessed: max health 40$/);
      expect(line(C)).not.toMatch(/assessed/);
    });

    it('the assessed one gone (killed): the kind is still known', () => {
      host.appraisalDatas.set(A, { ...empty, creature: { health: 31, healthMax: 40 } });
      host.appraised.push(A);
      api.observe();
      host.objs.delete(A);
      expect(line(B)).toContain('its kind assessed: max health 40');
    });

    it('two of a name and level with different health: the range, not a guess at one', () => {
      host.appraisalDatas.set(A, { ...empty, creature: { health: 40, healthMax: 40 } });
      host.appraisalDatas.set(B, { ...empty, creature: { health: 35, healthMax: 35 } });
      host.appraised.push(A, B);
      api.observe();
      host.add({ guid: 0x8000b004, name: 'Red Phyntos Wasp', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 36, level: 6 });
      expect(line(0x8000b004)).toContain('its kind assessed: max health 35–40');
    });

    it('hits taken from the kind: one size reads "up to", two sizes the range', () => {
      hit(7);
      expect(line(A)).toMatch(/seen: hits up to 7$/);
      hit(4); hit(9);
      expect(line(A)).toMatch(/seen: hits 4–9$/);
      expect(line(C)).toMatch(/seen: hits 4–9$/); // by name: the lines carry no id or level
      expect(api.seenText('Red Phyntos Wasp')).toBe('hits 4–9');
    });
  });
}

describe('a kind remembered from a session that never measured its least hit', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  const blow = (api: AgentApi, damage: number): void => {
    const l = defenderNotificationLine('eor', { name: 'Drudge Slinker', damageType: 2, severity: 0.2, damage, critical: false, bodyPart: 3 });
    api.pushChat(l.text, l.type);
  };
  it('keeps "hits up to N": no range is made up from later blows alone; a new record keeps its range across a reload', () => {
    const store = memoryStorage();
    const host = new FakeHost();
    store.set(`acAgent.seenKinds.${host.me.name}`, JSON.stringify([['drudge slinker', { spells: [], maxHit: 12, words: false, hits: 5 }]]));
    const api = new AgentApi(host);
    host.add({ guid: A, name: 'Drudge Slinker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 32, level: 5 });
    blow(api, 3);
    expect(api.seenText('Drudge Slinker')).toBe('hits up to 12');

    store.clear();
    const host2 = new FakeHost();
    const api2 = new AgentApi(host2);
    host2.add({ guid: A, name: 'Drudge Slinker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 32, level: 5 });
    blow(api2, 3); blow(api2, 8);
    expect(new AgentApi(host2).seenText('Drudge Slinker')).toBe('hits 3–8');
  });
});
