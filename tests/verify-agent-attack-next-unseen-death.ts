/**
 * BUG.agent-attack-next-unseen-death (AC1999 server through the hosted connector, 2026-12-18): `ac_attack next=true`
 * with a bow on a Drudge Skulker 21.3 m off closed in for a clear shot, shot it dead, and stopped: the task ended
 * "is gone (dead or out of view …)", no target-died named a next target, and a second Skulker in melee on the archer
 * went unanswered for 20+ s.
 *
 * The AC1999 server deletes a killed creature outright (no Dead motion), so the client never sees the death start: the
 * removal waits up to 3 s for the corpse (AgentApi's pendingLoss) and that path's target-died never asked the chain
 * (afterKill). Any death the client doesn't see start took the same path in every era, melee, missile or spells.
 *
 * Driven through the real AgentApi on the fake host.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import EOL from '../packages/renderer/src/agent/macro/monsters/eol.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

const BOW = 0x50000101;
const A = 0x6001e737, B = 0x6001e732;
const CORPSE = 0x6001e799;

async function ticks(api: AgentApi, host: FakeHost, ms: number, until?: () => boolean): Promise<void> {
  for (let t = 0; t < ms && !(until?.() ?? false); t += 100) { run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
}
const shotsAt = (host: FakeHost, g: number): string[] => host.sent.filter((s) => s.startsWith(`attack ${g.toString(16)}`));

let host: FakeHost;
let api: AgentApi;
beforeEach(() => {
  vi.useFakeTimers();
  host = new FakeHost();
  api = new AgentApi(host);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  host.attackPending = () => false;
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** The server deletes the creature with no death start shown, and its corpse appears where it stood. */
function killUnseen(g: number): void {
  const o = host.objs.get(g)!;
  host.objs.delete(g);
  host.add({ guid: CORPSE, name: `Corpse of ${o.name}`, itemType: 0x200, x: o.x, y: o.y, z: o.z });
}

describe('a bow: next=true goes on after a kill the client never saw start (the AC1999 server deletes the creature)', () => {
  beforeEach(() => {
    host.me.combatMode = 'missile';
    host.me.height = 1.8;
    host.inv = [{ guid: BOW, name: 'Shortbow', where: 'equipped', slot: 'MissileWeapon', itemType: 0x100, ammoType: 1 },
      { guid: 0x50000102, name: 'Arrow', where: 'equipped', slot: 'MissileAmmo', itemType: 0x100, stack: 80 }];
    host.appraisalDatas.set(BOW, { int: {}, float: {}, string: {}, bool: {}, did: {}, spells: [], maxVelocity: 24 });
    host.appraised.push(BOW);
    host.add({ guid: A, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 41.3, height: 1.2 });
    // A wall in the line until you are within 9 m of the far one; the one beside you is always in the clear.
    (host as unknown as { lineOfFire: (g: number) => { dist: number; blockedAt: number | null } }).lineOfFire = (g) => {
      const o = host.objs.get(g)!;
      const d = Math.hypot(host.me.x - o.x, host.me.y - o.y);
      return { dist: d, blockedAt: g === A && d > 9 ? 4.7 : null };
    };
  });
  const second = (): void => { host.add({ guid: B, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x + 1.6, y: host.me.y, height: 1.2, seeks: { guid: host.me.guid, kind: 'stick' } }); };

  it('closes in, shoots, the target is deleted: the corpse settles the kill, the target-died names the next and shots go at it', async () => {
    const since = api.observe().seq;
    const r = api.attack(A, { next: true });
    expect(r.message).toMatch(/21\.3 m away and in range, but no clear line of fire .*closing in only until it is in range with a clear shot/);
    expect(r.message).toMatch(/next=true: when it dies, the next monster on you/);
    await ticks(api, host, 30_000, () => shotsAt(host, A).length > 0);
    expect(shotsAt(host, A).length).toBeGreaterThan(0);
    second(); // a second Skulker in melee on you
    await ticks(api, host, 300);
    killUnseen(A);
    await ticks(api, host, 1500);
    const ev = api.eventsSince(since);
    expect(ev.find((e) => e.type === 'task-done' && /attacking Drudge Skulker/.test(e.text))?.text).toMatch(/#6001e737 is gone \(dead or out of view/);
    const died = ev.filter((e) => e.type === 'target-died');
    expect(died.map((e) => e.guid)).toEqual([A]);
    expect(died[0].text).toMatch(/^Drudge Skulker #6001e737 died: its corpse #6001e799 lies where it was last seen, \d+ m \w+; next=true: attacking Drudge Skulker #6001e732 now \(on you\)$/);
    expect(shotsAt(host, B).length).toBeGreaterThan(0);
  });

  it('the chain goes on: the next one deleted too, with nothing left on you, says the attacks stop', async () => {
    const since = api.observe().seq;
    api.attack(A, { next: true });
    await ticks(api, host, 30_000, () => shotsAt(host, A).length > 0);
    second();
    await ticks(api, host, 300);
    killUnseen(A);
    await ticks(api, host, 1500);
    expect(shotsAt(host, B).length).toBeGreaterThan(0);
    const o = host.objs.get(B)!;
    host.objs.delete(B);
    host.add({ guid: CORPSE + 1, name: 'Corpse of Drudge Skulker', itemType: 0x200, x: o.x, y: o.y, z: o.z });
    await ticks(api, host, 1500);
    const died = api.eventsSince(since).filter((e) => e.type === 'target-died');
    expect(died.map((e) => e.guid)).toEqual([A, B]);
    expect(died[1].text).toMatch(/; next=true: nothing else is on you or a fellow, so the attacks stop here$/);
  });

  it('without next: the same kill starts no attack on the one beside you', async () => {
    const since = api.observe().seq;
    api.attack(A);
    await ticks(api, host, 30_000, () => shotsAt(host, A).length > 0);
    second();
    await ticks(api, host, 300);
    killUnseen(A);
    await ticks(api, host, 3000);
    const died = api.eventsSince(since).filter((e) => e.type === 'target-died');
    expect(died).toHaveLength(1);
    expect(died[0].text).not.toMatch(/next=true/);
    expect(shotsAt(host, B)).toEqual([]);
  });

  it('gone with no corpse and no kill line is lost, not killed: the chain ends and nothing is attacked', async () => {
    const since = api.observe().seq;
    api.attack(A, { next: true });
    await ticks(api, host, 30_000, () => shotsAt(host, A).length > 0);
    second();
    await ticks(api, host, 300);
    host.objs.delete(A);
    await ticks(api, host, 5000);
    const ev = api.eventsSince(since);
    expect(ev.some((e) => e.type === 'target-died')).toBe(false);
    expect(ev.filter((e) => e.type === 'target-lost').map((e) => e.guid)).toEqual([A]);
    expect(shotsAt(host, B)).toEqual([]);
    // No chain left hanging: a later kill line for a namesake starts nothing.
    api.pushChat('You killed the Drudge Skulker!', 0x16);
    await ticks(api, host, 1000);
    expect(shotsAt(host, B)).toEqual([]);
  });

  it('an order of yours before the corpse shows wins: no chained attack', async () => {
    const since = api.observe().seq;
    api.attack(A, { next: true });
    await ticks(api, host, 30_000, () => shotsAt(host, A).length > 0);
    second();
    await ticks(api, host, 300);
    host.objs.delete(A);
    await ticks(api, host, 300);
    api.stopMoving();
    host.add({ guid: CORPSE, name: 'Corpse of Drudge Skulker', itemType: 0x200, x: 80, y: 41.3 });
    await ticks(api, host, 1500);
    const died = api.eventsSince(since).filter((e) => e.type === 'target-died');
    expect(died).toHaveLength(1);
    expect(died[0].text).not.toMatch(/next=true/);
    expect(shotsAt(host, B)).toEqual([]);
  });
});

describe('melee: the same unseen kill', () => {
  beforeEach(() => {
    host.me.combatMode = 'melee';
    host.add({ guid: A, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 21.5 });
    host.add({ guid: B, name: 'Drudge Sneaker', itemType: 0x10, objectDescFlags: 0x10, x: 81, y: 20, seeks: { guid: host.me.guid, kind: 'stick' } });
  });

  it('next=true: the corpse settles the kill and the swings go on at the one on you', async () => {
    const since = api.observe().seq;
    api.attack(A, { next: true });
    await ticks(api, host, 1000);
    expect(shotsAt(host, A).length).toBeGreaterThan(0);
    killUnseen(A);
    await ticks(api, host, 1500);
    const died = api.eventsSince(since).filter((e) => e.type === 'target-died');
    expect(died).toHaveLength(1);
    expect(died[0].text).toMatch(/^Drudge Skulker #6001e737 died: its corpse #6001e799 lies where it was last seen, \d+ m \w+; next=true: attacking Drudge Sneaker #6001e732 now \(on you\)$/);
    expect(shotsAt(host, B).length).toBeGreaterThan(0);
  });

  it('pinned: a death the client sees start chains as before, said once', async () => {
    const since = api.observe().seq;
    api.attack(A, { next: true });
    await ticks(api, host, 1000);
    host.dying.add(A);
    await ticks(api, host, 1500);
    const died = api.eventsSince(since).filter((e) => e.type === 'target-died');
    expect(died.map((e) => e.text)).toEqual(['Drudge Skulker #6001e737 died; next=true: attacking Drudge Sneaker #6001e732 now (on you)']);
    expect(shotsAt(host, B).length).toBeGreaterThan(0);
  });

  it('without next: the unseen kill starts no swing at the one on you', async () => {
    api.attack(A);
    await ticks(api, host, 1000);
    killUnseen(A);
    await ticks(api, host, 3000);
    expect(shotsAt(host, B)).toEqual([]);
  });
});

// A caster's attack runs as its spell's repeat task, not "attacking X": a kill settled while that task still ran (the
// unseen death's corpse shows before the repeat's next look) read as another order of yours, and the target-died said
// "attacking … now" while nothing was cast at it.
describe.skipIf(!existsSync(DAT_PATHS.portal))('a caster: the same unseen kill (the real spell table)', () => {
  type Table = { spells: Map<number, { name: string; category: number; school: number; power: number; duration?: number }> };
  let table: Table;
  beforeAll(async () => {
    const { SpellTable } = await import('../packages/dat-parser/src/file-types/SpellTable.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    table = new SpellTable(new DatReader(openDat(DAT_PATHS.portal).getFileData(0x0e00000e)!)) as unknown as Table;
  });
  const step = async (ms: number): Promise<void> => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(0); } };
  const castsAt = (g: number): string[] => host.sent.filter((x) => x.startsWith('cast ') && x.endsWith(` ${g.toString(16)}`));
  beforeEach(() => {
    host.me = { ...host.me, level: 52, combatMode: 'magic', mana: { current: 330, max: 330 } };
    const k = [...table.spells].find(([, s]) => s.name === 'Flame Bolt V')![0];
    const s = table.spells.get(k)!;
    host.spells = () => [{ id: k, name: s.name, school: 'War', level: 5, category: s.category, power: s.power, duration: s.duration ?? 0 }] as never;
    (host as unknown as { spellTableData: () => Table }).spellTableData = () => table;
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [{ id: 34, name: 'War Magic', training: 'specialized', base: 260, buffed: 260 }];
    (host as unknown as { monsterTable: () => Promise<unknown[]> }).monsterTable = async () => JSON.parse(EOL) as unknown[];
    host.inv = [{ guid: 0x50000093, name: 'Fire Wand', where: 'equipped', type: 'Caster', slot: 'Held', itemType: 0x8000 }] as never;
    api = new AgentApi(host);
    host.add({ guid: A, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 28 });
    host.add({ guid: B, name: 'Drudge Sneaker', itemType: 0x10, objectDescFlags: 0x10, x: 81, y: 20, seeks: { guid: host.me.guid, kind: 'stick' } });
  });

  it('next=true: the corpse settles the kill and the casts go on at the one on you', async () => {
    const since = api.observe().seq;
    expect(api.attack(A, { next: true }).ok).toBe(true);
    await step(1500);
    expect(castsAt(A).length).toBeGreaterThan(0);
    killUnseen(A);
    await step(3000);
    const died = api.eventsSince(since).filter((e) => e.type === 'target-died');
    expect(died).toHaveLength(1);
    expect(died[0].text).toMatch(/; next=true: attacking Drudge Sneaker #6001e732 now \(on you\)$/);
    expect(castsAt(B).length).toBeGreaterThan(0);
  });

  it('pinned: a death the client sees start chains as before', async () => {
    const since = api.observe().seq;
    api.attack(A, { next: true });
    await step(1500);
    host.dying.add(A);
    await step(3000);
    expect(api.eventsSince(since).filter((e) => e.type === 'target-died').map((e) => e.text)).toEqual(['Drudge Skulker #6001e737 died; next=true: attacking Drudge Sneaker #6001e732 now (on you)']);
    expect(castsAt(B).length).toBeGreaterThan(0);
  });

  it('without next: no cast goes at the one on you', async () => {
    api.attack(A);
    await step(1500);
    killUnseen(A);
    await step(4000);
    expect(castsAt(B)).toEqual([]);
  });
});
