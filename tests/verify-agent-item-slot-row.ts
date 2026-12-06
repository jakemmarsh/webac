/**
 * BUG.agent-item-slots-world-only — the agent host's itemSlots() read a carried item's max stack and weenie class
 * only off its world object (ServerObjectManager), which an item in your packs never has (an own-inventory
 * CreateObject is not registered; a pick-up deletes the ground object). Every pack item read max stack 1, weenie
 * class 0: ac_merge_stack refused all 18 Pyreal merges in a gate character's main pack ("Pyreal and Pyreal are not
 * stacks of the same thing", 2026-12-06), and Autostack's planner skipped every stack. itemSlotRow (agent/packCounts.ts)
 * reads the inventory record first; these drive it, the real planner and the real AgentApi.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { itemSlotRow, type ItemSlotSource } from '../packages/renderer/src/agent/packCounts.ts';
import { planInventory } from '../packages/renderer/src/agent/macro/inventoryPlan.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const ME = 0x50000001;
const SACK = 0x80000200;
const PYREAL_WCID = 273;
const ctx = { playerGuid: ME, sidePackGuids: [0, SACK], worn: new Set<number>([0x80000900]), isPack: (i: ItemSlotSource) => i.id === SACK };
const pyreal = (id: number, stack: number, containerId = ME): ItemSlotSource =>
  ({ id, name: 'Pyreal', containerId, stackSize: stack, maxStackSize: 25000, weenieClassId: PYREAL_WCID, burden: 0 });

describe('itemSlotRow: a carried item reads its own inventory record', () => {
  it('with no world object (every pack item): max stack and weenie class come from the record', () => {
    expect(itemSlotRow(pyreal(0x80000101, 3), undefined, ctx)).toEqual({
      guid: 0x80000101, name: 'Pyreal', packSlot: 0, stack: 3, maxStack: 25000, wcid: PYREAL_WCID, isPack: false, equipped: false, burden: 0,
    });
  });

  it('the record wins over a world object, and its stack is the one the server last set', () => {
    const r = itemSlotRow(pyreal(0x80000101, 40), { maxStackSize: 1, weenieClassId: 0, burden: 9 }, ctx);
    expect(r).toMatchObject({ stack: 40, maxStack: 25000, wcid: PYREAL_WCID, burden: 0 });
  });

  it('a record without them falls back to the world object, then to the defaults', () => {
    const bare: ItemSlotSource = { id: 0x80000900, name: 'Sword', containerId: 0, stackSize: 0, maxStackSize: 0, weenieClassId: 0 };
    expect(itemSlotRow(bare, { maxStackSize: 1, weenieClassId: 351, burden: 450 }, ctx)).toMatchObject({ stack: 1, maxStack: 1, wcid: 351, burden: 450, equipped: true, packSlot: 0 });
    expect(itemSlotRow(bare, null, ctx)).toMatchObject({ maxStack: 1, wcid: 0 });
    expect('burden' in itemSlotRow(bare, null, ctx)).toBe(false);
  });

  it('pack slot: main pack 0, a side pack its index, a container that is not yours -1; a pack is a pack', () => {
    expect(itemSlotRow(pyreal(0x80000102, 1, SACK), null, ctx).packSlot).toBe(1);
    expect(itemSlotRow(pyreal(0x80000103, 1, 0x80000777), null, ctx).packSlot).toBe(-1);
    expect(itemSlotRow({ id: SACK, name: 'Sack', containerId: ME, stackSize: 1 }, null, ctx).isPack).toBe(true);
  });

  it('Autostack plans a merge of two Pyreal stacks read this way (it skipped them all before)', () => {
    const items = [pyreal(0x80000101, 3), pyreal(0x80000102, 7, SACK)].map((i) => itemSlotRow(i, undefined, ctx));
    const plan = planInventory({ items, packs: [{ slot: 0, guid: ME, capacity: 102, count: 1 }, { slot: 1, guid: SACK, capacity: 24, count: 1 }], autostack: true, autocram: false });
    expect(plan).toMatchObject({ kind: 'merge', from: 0x80000101, onto: 0x80000102 });
  });
});

describe('ac_merge_stack over rows from itemSlotRow', () => {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('two main-pack Pyreal stacks with no world objects merge (the live refusal)', async () => {
    const A = 0x80000101, B = 0x80000102;
    const records = [pyreal(A, 3), pyreal(B, 5)];
    host.inv.push({ guid: A, name: 'Pyreal', where: 'main pack', stack: 3 }, { guid: B, name: 'Pyreal', where: 'main pack', stack: 5 });
    host.itemSlots = () => records.map((i) => itemSlotRow(i, undefined, ctx));
    let placed: unknown = null;
    host.placeItem = (g, to) => { placed = to; host.sent.push(`place ${g.toString(16)}`); return true; };
    host.lastPlacement = () => ({ kind: 'merge', targetId: B, amount: 3 });
    let out: { ok: boolean; message: string } | null = null;
    void api.mergeStack(A, B).then((r) => { out = r; });
    for (let t = 0; t < 3000 && !host.sent.includes(`place ${A.toString(16)}`); t += 100) { run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
    expect(placed).toEqual({ onto: B });
    host.inv = host.inv.filter((i) => i.guid !== A);
    host.inv.find((i) => i.guid === B)!.stack = 8;
    for (let t = 0; t < 3000 && !out; t += 100) { run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
    expect(out).toEqual({ ok: true, message: 'merged 3 Pyreal: merged into your stack of 5 (now 8)' });
  });
});
