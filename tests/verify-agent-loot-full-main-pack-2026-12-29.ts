/**
 * A hunt with the main pack full and side packs with room (JawnTide, 2026-12-29):
 * BUG.macro-loot-refused-retry-stall (one refused item held the macro about a minute, "kept" climbing, nothing logged),
 * BUG.agent-pack-full-main-only, BUG.agent-move-side-to-side, BUG.supplies-line-drops-scarabs.
 *
 * The server's side: ACE Player_Inventory.HandleActionPutItemInContainer_Verify refuses an item too heavy with
 * "You are too encumbered to carry that!", and DoHandleActionPutItemInContainer adds to the container asked for only
 * (limitToMainPackOnly), so the client picks the side pack (ItemHolder::AttemptToPlaceInContainer @ 00588140).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { SupplyWatch, type SupplyInput } from '../packages/renderer/src/agent/supplies.ts';
import type { AgentItem } from '../packages/renderer/src/agent/types.ts';
import { AC1999_PLACEMENT_TEXT, EOR_PLACEMENT_TEXT, placeInBackpack, type PlacementObject, type PlacementWorld } from '../packages/renderer/src/inventory/ItemHolderPlacement.ts';
import { ALL_MODULES_OFF, type LootRule, type RoutineProfile } from '../packages/shared/src/routines/index.ts';
import { TOOL_BY_NAME, unknownArgs } from '../tools/ac-agent/tools.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const CORPSE = 0x80005001, SWORD = 0x80005002, RING = 0x80005003, SACK = 0x80005010, POUCH = 0x80005011;
const HEAVY = 'You are too encumbered to carry that!';

let host: FakeHost;
let api: AgentApi;
let reports: string[];
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  host = new FakeHost();
  api = new AgentApi(host);
  reports = [];
  api.routine.onReport = (r) => reports.push(r);
  host.freeSlots = 0;
  host.packs = () => [
    { slot: 0, guid: host.me.guid, capacity: 102, count: 102 },
    { slot: 1, guid: SACK, capacity: 24, count: host.inv.filter((i) => i.inside === SACK).length },
  ];
});
afterEach(() => { api.routine.stop(); vi.restoreAllMocks(); vi.useRealTimers(); });
const tick = async (ms: number): Promise<void> => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };
const picks = (g: number): number => host.sent.filter((s) => s === `pickup ${g.toString(16)}`).length;
const events = (type: string): string[] => api.eventsSince(0).filter((e) => e.type === type).map((e) => e.text);

/** A corpse of ours with these items; `take` answers a pick as the server does. */
function corpse(items: Array<{ guid: number; name: string }>, take: (g: number) => void): void {
  host.add({ guid: CORPSE, name: 'Corpse of Drudge Skulker', objectDescFlags: 0x2000, x: 80, y: 22 });
  host.appraisals.set(CORPSE, 'Corpse of Drudge Skulker\nKilled by Claude Test.');
  for (const it of items) host.add({ ...it, itemType: 0x1, cell: 0 });
  host.use = (g) => {
    host.sent.push(`use ${g.toString(16)}`);
    if (g === CORPSE) host.container = host.container ? null : { guid: g, items: items.filter((i) => !host.inv.some((x) => x.guid === i.guid)) };
    return true;
  };
  host.pickUp = (g) => { host.sent.push(`pickup ${g.toString(16)}`); take(g); return true; };
}
const intoSack = (g: number): void => {
  host.inv.push({ guid: g, name: host.objs.get(g)!.name, where: 'in your Sack', inside: SACK } as AgentItem);
  host.container!.items = host.container!.items.filter((i) => i.guid !== g);
};
const hunt = (loot: LootRule[] = [{ action: 'keep', label: 'All', match: { name: '.' } }]): RoutineProfile => ({
  name: 'Hunt', modules: { ...ALL_MODULES_OFF, looting: true, combat: true, inventory: true }, initialState: 'Hunt', loot, buffSets: [], routes: [],
  macro: true, states: [{ name: 'Hunt', rules: [] }], settings: { AttackDistance: 20, EnableLooting: true, EnableBuffing: false, LootAllCorpses: true, LootPriorityBoost: true },
} as RoutineProfile);

describe('the macro\'s loot with the main pack full', () => {
  it('an item the server puts in the side pack is taken once, counted once', async () => {
    corpse([{ guid: SWORD, name: 'Iron Sword' }], intoSack);
    api.routine.start(hunt());
    await tick(20_000);
    expect(picks(SWORD)).toBe(1);
    expect(api.routine.statsNow()).toMatchObject({ kept: 1 });
    expect(reports).toEqual(['Kept Iron Sword (rule: All)']);
  });

  it('refused as too heavy: picked once, logged once with the reason, not "kept"; the next item is still tried and the fight goes on', async () => {
    corpse([{ guid: SWORD, name: 'Iron Sword' }, { guid: RING, name: 'Ring' }], (g) => { if (g === SWORD) api.pushChat(HEAVY, 0); else intoSack(g); });
    api.routine.start(hunt());
    await tick(1000);
    host.add({ guid: 0x80005020, name: 'Drudge Prowler', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 26 });
    await tick(14_000);
    // Before: 20 picks 2.8 s apart, "kept" at 20, no log line and no attack until they were done.
    expect(picks(SWORD)).toBe(1);
    expect(picks(RING)).toBe(1);
    expect(api.routine.statsNow()).toMatchObject({ kept: 1 });
    expect(api.routine.history().filter((l) => l.includes('Iron Sword not taken'))).toEqual([expect.stringContaining(`loot: Iron Sword not taken: ${HEAVY}`)]);
    expect(reports.filter((r) => /Iron Sword/.test(r))).toEqual([`Could not take Iron Sword: ${HEAVY}`]);
    expect(host.sent.some((s) => s.startsWith('attack 80005020'))).toBe(true);
    // Nor is the corpse opened again for it.
    await tick(120_000);
    expect(picks(SWORD)).toBe(1);
  });

  it('refused with no word: 10 s of tries for the whole corpse, said at the first; the status names the loot meanwhile', async () => {
    corpse([{ guid: SWORD, name: 'Iron Sword' }, { guid: RING, name: 'Ring' }], () => {});
    api.routine.start(hunt());
    let saw = '';
    const t0 = host.t;
    let loggedAt = 0;
    for (let t = 0; t < 40_000 && !api.routine.history().some((l) => l.includes('loot-nearby')); t += 100) {
      await tick(100);
      saw ||= /^loot /.test(api.routine.status().acting ?? '') ? api.routine.status().acting! : '';
      if (!loggedAt && api.routine.history().some((l) => l.includes('Iron Sword not taken'))) loggedAt = host.t - t0;
    }
    expect(saw).toBe('loot Corpse of Drudge Skulker');
    expect(loggedAt).toBeGreaterThan(0);
    expect(loggedAt).toBeLessThan(8000);
    expect(host.t - t0).toBeLessThan(20_000);
    expect(picks(SWORD) + picks(RING)).toBeLessThanOrEqual(5);
    expect(api.routine.statsNow()).toMatchObject({ kept: 0 });
    expect(api.routine.history().filter((l) => /not taken/.test(l))).toHaveLength(2);
  });

  it('a refusal that passes ("you\'re too busy") is picked again and counted once', async () => {
    let n = 0;
    corpse([{ guid: SWORD, name: 'Iron Sword' }], (g) => { if (++n === 1) api.pushChat("The Iron Sword can't be picked up - you're too busy", 0); else intoSack(g); });
    api.routine.start(hunt());
    await tick(20_000);
    expect(picks(SWORD)).toBe(2);
    expect(api.routine.statsNow()).toMatchObject({ kept: 1 });
  });

  it('an item that lands after its pick was given up on still counts', async () => {
    corpse([{ guid: SWORD, name: 'Iron Sword' }], (g) => { setTimeout(() => { if (host.container && !host.inv.length) intoSack(g); }, 2700); });
    api.routine.start(hunt());
    await tick(20_000);
    expect(host.inv).toHaveLength(1);
    expect(api.routine.statsNow()).toMatchObject({ kept: 1 });
    expect(reports.filter((r) => /^Kept/.test(r))).toHaveLength(1);
  });

  it('another player\'s words are no refusal', async () => {
    corpse([{ guid: SWORD, name: 'Iron Sword' }], (g) => { api.pushChat('Someone says, "my pack is full"', 2); setTimeout(() => intoSack(g), 500); });
    const p = api.loot(CORPSE, null);
    await tick(8000);
    expect((await p).message).toMatch(/^took 1: Iron Sword/);
  });

  it('the 1999 client\'s "… is full" is a full pack: picked once', async () => {
    corpse([{ guid: SWORD, name: 'Iron Sword' }], () => {});
    host.pickUp = (g) => { host.sent.push(`pickup ${g.toString(16)}`); api.pushChat(AC1999_PLACEMENT_TEXT.playerItems.replace('%s', 'Claude Test'), 0x1a); return false; };
    const p = api.loot(CORPSE, null, undefined, { itemTries: 20 });
    await tick(20_000);
    await p;
    expect(picks(SWORD)).toBe(1);
  });
});

describe('where the client sends a pick-up with the main pack full', () => {
  const PLAYER = 1, ITEM = 9, FOCUS = 3;
  const world = (rule: 'eor' | 'ac1999', packUsed: number): PlacementWorld => {
    const o = (id: number, over: Partial<PlacementObject>): PlacementObject => ({ id, name: `#${id}`, weenieClassId: id, stackSize: 0, maxStackSize: 0, itemsCapacity: 0, containersCapacity: 0, isContainer: false, holder: false, inTrade: false, isPlayer: false, ...over });
    const objs = new Map([
      [PLAYER, o(PLAYER, { name: 'Claude Test', itemsCapacity: 102, containersCapacity: 7, isContainer: true, holder: true, isPlayer: true })],
      [FOCUS, o(FOCUS, { isContainer: true })],
      [SACK, o(SACK, { itemsCapacity: 24, isContainer: true, holder: true })],
      [ITEM, o(ITEM, { name: 'Iron Sword' })],
    ]);
    const many = (n: number): number[] => Array.from({ length: n }, (_, i) => 1000 + i);
    return {
      playerId: PLAYER, object: (id: number) => objs.get(id), itemsOf: (h: number) => many(h === PLAYER ? 102 : packUsed), containersOf: (h: number) => (h === PLAYER ? [FOCUS, SACK] : []),
      splitSize: 1, maxSplitSize: 1, objectSplitSize: () => 1, dragSplit: () => ({ partial: false, amount: 1 }), text: rule === 'eor' ? EOR_PLACEMENT_TEXT : AC1999_PLACEMENT_TEXT, rule,
    } as unknown as PlacementWorld;
  };
  it('end of retail and Dark Majesty: the side pack with room, never a focus; refused only with all full. 1999: refused', () => {
    expect(placeInBackpack(ITEM, 0, false, world('eor', 3))).toMatchObject({ kind: 'put', containerId: SACK });
    expect(placeInBackpack(ITEM, 0, false, world('eor', 24))).toMatchObject({ kind: 'refused', notice: 'Claude Test is completely full!' });
    expect(placeInBackpack(ITEM, 0, false, world('ac1999', 3))).toMatchObject({ kind: 'refused', notice: 'Claude Test is full' });
  });
});

describe('the pack-full event', () => {
  const start = async (): Promise<void> => { const real = host.packs!; host.packs = () => [{ slot: 0, guid: 1, capacity: 102, count: 10 }]; host.freeSlots = 92; await tick(5000); host.packs = real; host.freeSlots = 0; };
  it('is quiet while a side pack has room, and said once none has', async () => {
    await start();
    await tick(5000);
    expect(events('pack-full')).toEqual([]);
    // Only a focus is left beside the full packs: it holds nothing.
    host.packs = () => [{ slot: 0, guid: 1, capacity: 102, count: 102 }, { slot: 1, guid: SACK, capacity: 24, count: 24 }, { slot: 2, guid: POUCH, capacity: 0, count: 0 }];
    await tick(5000);
    expect(events('pack-full')).toEqual([expect.stringMatching(/^no free item slot in any pack/)]);
  });
  it('1999: the main pack alone counts, and the line says where the room is', async () => {
    host.pickUpMainPackOnly = () => true;
    await start();
    await tick(5000);
    expect(events('pack-full')).toEqual([expect.stringMatching(/^no free item slot in your main pack, .*\(24 free in your side packs\): make room with ac_move_item/)]);
  });
});

describe('ac_move_item filter=', () => {
  const setup = (): string[] => {
    const sent: string[] = [];
    host.inv = [
      { guid: 0x80000a01, name: 'Undead Arm', where: 'main pack', itemType: 0x400 },
      { guid: 0x80000a02, name: 'Undead Leg', where: 'in your Pouch', itemType: 0x400, inside: POUCH },
      { guid: SACK, name: 'Sack', where: 'pack slots', itemType: 0x200 }, { guid: POUCH, name: 'Pouch', where: 'pack slots', itemType: 0x200 },
    ] as AgentItem[];
    host.packs = () => [{ slot: 0, guid: 1, capacity: 102, count: 1 }, { slot: 1, guid: SACK, capacity: 24, count: 0 }, { slot: 2, guid: POUCH, capacity: 24, count: 1 }];
    host.placeItem = (g, to) => {
      sent.push(g.toString(16));
      const it = host.inv.find((i) => i.guid === g)! as AgentItem & { inside?: number };
      if ('packSlot' in to && to.packSlot) it.inside = to.packSlot === 1 ? SACK : POUCH; else delete it.inside;
      return true;
    };
    return sent;
  };
  const move = async (...a: Parameters<AgentApi['moveItems']>): Promise<string> => { const p = api.moveItems(...a); await vi.advanceTimersByTimeAsync(20_000); return (await p).message; };
  it('into a side pack: only what lies in the main pack', async () => {
    const sent = setup();
    expect(await move('Undead', 'Sack')).toMatch(/^moved 1 of 1 into your Sack/);
    expect(sent).toEqual(['80000a01']);
    expect(await move('Undead', 'Sack')).toBe('nothing to move: no "Undead" items in your main pack; 1 in your other packs (from=all moves those too)');
  });
  it('from=all, from=side and a named pack; into the main pack everything outside it, as before', async () => {
    let sent = setup();
    await move('Undead', 'Sack', 50, 'all');
    expect(sent).toEqual(['80000a01', '80000a02']);
    sent = setup();
    await move('Undead', 'Sack', 50, 'side');
    expect(sent).toEqual(['80000a02']);
    sent = setup();
    await move('Undead', 'Sack', 50, 'Pouch');
    expect(sent).toEqual(['80000a02']);
    sent = setup();
    await move('Undead', 'main');
    expect(sent).toEqual(['80000a02']);
    expect(await move('Undead', 'Sack', 50, 'Chest')).toMatch(/^from=: no side pack named "chest"/);
    expect(unknownArgs(TOOL_BY_NAME.get('ac_move_item')!, { filter: 'sell', from: 'all' })).toBeNull();
  });
});

describe('the supplies line keeps its scarabs', () => {
  const WAND = { guid: 1, name: 'Wand', where: 'equipped', itemType: 0x8000, mask: 0x1000000 } as AgentItem;
  const comp = (name: string, stack: number, i: number): AgentItem => ({ guid: 100 + i, name, where: 'main pack', stack, itemType: 0x1000 } as AgentItem);
  const names = ['Pyreal Scarab', 'Iron Scarab', 'Gold Scarab', 'Copper Scarab', 'Silver Scarab', 'Platinum Scarab', 'Lead Scarab'];
  const text = (w: SupplyWatch, o: Partial<SupplyInput>): string => w.look({ now: 0, items: [], trained: (s) => /Magic/.test(s), strongest: () => [], booster: () => undefined, ...o }).lines.find((l) => l.kind === 'components')?.text ?? '';

  it('none is cut for having the higher count', () => {
    const items = [WAND, comp('Prismatic Taper', 400, 50), ...names.map((n, i) => comp(n, n === 'Pyreal Scarab' ? 90 : 30 + i, i))];
    const w = new SupplyWatch();
    names.forEach((n, i) => w.noteCast({ id: i + 1, name: `Spell ${i}`, components: [n, 'Prismatic Taper'] }, 0, true));
    const t = text(w, { items });
    for (const n of names) expect(t).toContain(n);
    expect(t).toContain('Pyreal Scarab 90');
  });

  it('one listed at the start stays once other spells are cast and after half an hour without its own; gone when none is left', () => {
    const items = [WAND, comp('Pyreal Scarab', 26, 0), comp('Iron Scarab', 40, 1)];
    const w = new SupplyWatch();
    const strongest = () => [{ id: 9, name: 'Incantation', components: ['Pyreal Scarab'] }];
    expect(text(w, { items, strongest })).toContain('Pyreal Scarab 26');
    w.noteCast({ id: 1, name: 'Flame Bolt I', components: ['Iron Scarab'] }, 1000, true);
    expect(text(w, { items, strongest, now: 2000 })).toBe('components Pyreal Scarab 26, Iron Scarab 40');
    // Not in use: never LOW or OUT for it.
    const few = [WAND, comp('Pyreal Scarab', 1, 0), comp('Iron Scarab', 40, 1)];
    expect(text(w, { items: few, strongest, now: 3000 })).toBe('components Pyreal Scarab 1, Iron Scarab 40');
    expect(text(w, { items: few.filter((i) => i.name !== 'Pyreal Scarab'), strongest, now: 4000 })).toBe('components Iron Scarab 40');
  });
});
