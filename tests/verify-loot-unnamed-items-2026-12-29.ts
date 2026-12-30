/**
 * BUG.loot-judges-nameless-items (JawnTide, ACE, 2026-12-29, build 164dcf8e54a3): a loot profile with an ignore rule on
 * `Essence \(\d+\)` took "Fire K'nath Essence (80), Fire Wisp Essence (80)" off one corpse and "left 3: ???, ???, ???".
 *
 * ACE lists a corpse's contents before it describes them (reference/ACE/Source/ACE.Server/WorldObjects/Container.cs
 * SendInventory: GameEventViewContents first, the items' GameMessageCreateObjects last), so an item can be listed with no
 * name or type for a while. The loot copied the listing at the open and judged that copy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import type { AgentItem } from '../packages/renderer/src/agent/types.ts';
import { OpenContainerTracker } from '../packages/renderer/src/world/OpenContainerTracker.ts';
import { ALL_MODULES_OFF, type LootRule, type RoutineProfile } from '../packages/shared/src/routines/index.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const CORPSE = 0x80009001, A = 0x80009011, B = 0x80009012, C = 0x80009013;
const JEWELRY = 0x8, MISC = 0x80;
interface Item { guid: number; name: string; itemType: number; at?: number }

let host: FakeHost;
let api: AgentApi;
/** The container as the client keeps it: the real tracker, fed as main.ts feeds it (0x196, then each CreateObject). */
let tracker: OpenContainerTracker;
let open: boolean;
let openedAt: number;
let pending: Item[];
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  host = new FakeHost();
  api = new AgentApi(host);
  tracker = new OpenContainerTracker();
  open = false;
});
afterEach(() => { api.routine.stop(); vi.restoreAllMocks(); vi.useRealTimers(); });

/** A corpse whose items' creates land `at` ms after each open (0 / unset: with it; Infinity: never). */
function corpse(items: Item[], value = 50_000): void {
  host.add({ guid: CORPSE, name: 'Corpse of Fire Wisp', objectDescFlags: 0x2000, x: 80, y: 22 });
  host.appraisals.set(CORPSE, 'Killed by Claude Test.');
  for (const i of items) host.appraisals.set(i.guid, `${i.name}\nValue: ${value.toLocaleString('en-US')}`);
  const inside = (): Item[] => items.filter((i) => !host.inv.some((x) => x.guid === i.guid));
  host.use = (g) => {
    host.sent.push(`use ${g.toString(16)}`);
    if (g !== CORPSE) return true;
    if (open) { close(); return true; }
    open = true;
    openedAt = host.t;
    tracker.clear();
    tracker.viewContents(CORPSE, inside().map((i) => ({ guid: i.guid, containerType: 0 })));
    pending = inside();
    land();
    return true;
  };
  host.pickUp = (g) => {
    host.sent.push(`pickup ${g.toString(16)}`);
    const it = items.find((i) => i.guid === g)!;
    host.inv.push({ guid: g, name: it.name, where: 'main pack', itemType: it.itemType } as AgentItem);
    tracker.remove(g);
    return true;
  };
  host.openContainer = () => (open ? {
    guid: CORPSE,
    items: tracker.items().map((i) => ({ guid: i.guid, name: i.name, stack: i.stackSize, ...(i.itemType ? { itemType: i.itemType } : {}) })),
  } : null);
}
const close = (): void => { open = false; tracker.clear(); };
const land = (): void => {
  if (!open) return;
  for (const i of pending.filter((p) => (p.at ?? 0) <= host.t - openedAt)) tracker.acceptCreateObject({ guid: i.guid, containerId: CORPSE, name: i.name, iconDid: 1, stackSize: 1, itemType: i.itemType });
  pending = pending.filter((p) => (p.at ?? 0) > host.t - openedAt);
};
const tick = async (ms: number): Promise<void> => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); land(); await vi.advanceTimersByTimeAsync(100); } };
const picks = (g: number): number => host.sent.filter((s) => s === `pickup ${g.toString(16)}`).length;
const uses = (): number => host.sent.filter((s) => s === `use ${CORPSE.toString(16)}`).length;
const looted = (): string[] => api.routine.history().filter((l) => /took \d+/.test(l));
const macro = (loot: LootRule[]): RoutineProfile => ({
  name: 'Hunt', modules: { ...ALL_MODULES_OFF, looting: true, combat: true, inventory: true }, initialState: 'Hunt', loot, buffSets: [], routes: [],
  macro: true, states: [{ name: 'Hunt', rules: [] }], settings: { AttackDistance: 20, EnableLooting: true, EnableBuffing: false, LootAllCorpses: true },
} as RoutineProfile);
/** The reporter's profile: essences ignored by name, then anything worth something kept. */
const RULES: LootRule[] = [
  { label: 'No essences', action: 'ignore', match: { name: 'Essence \\(\\d+\\)' } },
  { label: 'Rings', action: 'keep', match: { types: ['Jewelry'] } },
  { label: 'Valuable', action: 'keep', match: { valueAtLeast: 10_000 } },
];
const ESSENCE: Item = { guid: A, name: "Fire K'nath Essence (80)", itemType: MISC };
const RING: Item = { guid: B, name: 'Gold Ring', itemType: JEWELRY };
const GEM: Item = { guid: C, name: 'Black Opal', itemType: 0x800 };
/** Start a loot, run `ms`, and say when it answered (ms from the open), and what. */
async function lootFor(ms: number, ...a: [match?: string | null, decide?: Parameters<AgentApi['loot']>[2]]): Promise<{ message: string; ok: boolean; took: number } | null> {
  const got: { r: { message: string; ok: boolean; took: number } | null } = { r: null };
  void api.loot(CORPSE, a[0] ?? null, a[1]).then((r) => { got.r = { ...r, took: host.t - openedAt }; });
  await tick(ms);
  return got.r;
}

describe('the loot rules judge an item by its name, once the server has sent it', () => {
  it('an ignore rule holds for an item named after the open; name and type keep rules take theirs', async () => {
    corpse([{ ...ESSENCE, at: 1500 }, { ...RING, at: 1500 }, GEM]);
    api.routine.start(macro(RULES));
    await tick(20_000);
    expect(picks(A)).toBe(0);
    expect(picks(B)).toBe(1);
    expect(picks(C)).toBe(1);
    // The named one first, the others when their names came.
    expect(host.sent.indexOf(`pickup ${C.toString(16)}`)).toBeLessThan(host.sent.indexOf(`pickup ${B.toString(16)}`));
    expect(looted()).toEqual([expect.stringContaining("took 2: Black Opal, Gold Ring; left 1: Fire K'nath Essence (80)")]);
  });

  it('a name that never comes: left, said plainly, and the corpse is done with (not opened again and again)', async () => {
    corpse([{ ...ESSENCE, at: Infinity }, RING]);
    api.routine.start(macro(RULES));
    await tick(60_000);
    expect(picks(A)).toBe(0);
    expect(picks(B)).toBe(1);
    expect(looted()).toEqual([expect.stringContaining(`took 1: Gold Ring; left 1 the server never named: #${A.toString(16)}`)]);
    // Opened once and closed once.
    expect(uses()).toBe(2);
  });

  it('a corpse of nothing but nameless items holds the hunt a few seconds, once', async () => {
    corpse([{ ...ESSENCE, at: Infinity }, { ...RING, at: Infinity }]);
    const seen: string[] = [];
    const r = await lootFor(12_000, null, (it) => { seen.push(it.name); return 'take'; });
    expect(seen).toEqual([]);
    expect(r!.message).toMatch(/^took 0; left 2 the server never named: #80009011, #80009012/);
    expect(r!.took).toBeLessThanOrEqual(AgentApi.LOOT_NAME_WAIT_MS + 500);
  });

  it('every name there at the open: decided at once, in the order listed', async () => {
    corpse([ESSENCE, RING, GEM]);
    const seen: string[] = [];
    const r = await lootFor(8000, null, (it) => { seen.push(it.name); return 'skip'; });
    expect(seen).toEqual([ESSENCE.name, RING.name, GEM.name]);
    expect(r!.took).toBeLessThanOrEqual(700);
  });

  it('an appraisal in progress keeps its place, and is asked about one item at a time', async () => {
    corpse([RING, { ...ESSENCE, at: 500 }]);
    const seen: string[] = [];
    let n = 0;
    await lootFor(8000, null, (it) => { seen.push(it.name); return it.guid === B && ++n < 10 ? 'wait' : 'skip'; });
    expect(seen).toEqual([...Array(10).fill(RING.name), ESSENCE.name]);
  });

  it('a keep-up-to rule counts to its number with names that come late', async () => {
    corpse([{ ...RING, at: 1000 }, { guid: C, name: 'Gold Ring', itemType: JEWELRY, at: 1200 }]);
    api.routine.start(macro([{ label: 'One ring', action: 'keep-up-to', count: 1, match: { name: '^Gold Ring$' } }]));
    await tick(20_000);
    expect(picks(B) + picks(C)).toBe(1);
  });
});

describe('match=', () => {
  it('an item named after the open is still matched; one that does not match is left out', async () => {
    corpse([{ ...ESSENCE, at: 1000 }, { ...RING, at: 1000 }]);
    const r = await lootFor(12_000, 'ring');
    expect(picks(A)).toBe(0);
    expect(picks(B)).toBe(1);
    expect(r!.message).toMatch(/^took 1: Gold Ring$/);
  });

  it('none matching, once named: the same "nothing matching" as before', async () => {
    corpse([{ ...ESSENCE, at: 1000 }, RING]);
    const r = await lootFor(12_000, 'sword');
    expect(r).toMatchObject({ ok: true, message: 'Corpse of Fire Wisp: nothing matching /sword/ (2 items)' });
  });

  it('never named: said, not "nothing matching"', async () => {
    corpse([{ ...ESSENCE, at: Infinity }, RING]);
    const r = await lootFor(12_000, 'sword');
    expect(r!.message).toMatch(/^took 0; left 1 the server never named: #80009011/);
  });
});

describe('what stays as it was', () => {
  it('no rules and no match: everything is taken at once, named or not', async () => {
    corpse([{ ...ESSENCE, at: Infinity }, { ...RING, at: Infinity }]);
    const r = await lootFor(4000);
    expect(picks(A) + picks(B)).toBe(2);
    expect(r!.took).toBeLessThan(2000);
  });
});

describe('the container changing while a name is waited for', () => {
  const judge = (it: { name: string }): 'take' | 'skip' => (/Essence/.test(it.name) ? 'skip' : 'take');

  it('it closes: opened again, the name waited for afresh, and judged', async () => {
    corpse([{ ...ESSENCE, at: 3000 }, { ...RING, at: 3000 }]);
    let r: { message: string } | null = null;
    void api.loot(CORPSE, null, judge).then((x) => { r = x; });
    await tick(3500);
    expect(open).toBe(true);
    close();
    await tick(12_000);
    expect(picks(A)).toBe(0);
    expect(picks(B)).toBe(1);
    expect(r!.message).toMatch(/^took 1: Gold Ring; left 1: Fire K'nath Essence \(80\)$/);
  });

  it('a name heard before it closed is kept: judged without another wait, and named in the answer', async () => {
    corpse([ESSENCE, RING]);
    let r: { message: string } | null = null;
    let hold = true;
    void api.loot(CORPSE, null, (it) => (hold ? 'wait' : judge(it))).then((x) => { r = x; });
    await tick(2500);
    // The corpse closes for good, with both named and neither judged.
    host.use = (g) => { host.sent.push(`use ${g.toString(16)}`); open = true; openedAt = host.t; tracker.clear(); tracker.viewContents(CORPSE, [A, B].map((guid) => ({ guid, containerType: 0 }))); pending = []; return true; };
    close();
    hold = false;
    await tick(6000);
    expect(picks(A)).toBe(0);
    expect(picks(B)).toBe(1);
    expect(r!.message).toMatch(/^took 1: Gold Ring; left 1: Fire K'nath Essence \(80\)$/);
  });

  it('an item someone else took meanwhile is neither waited for nor picked', async () => {
    corpse([{ ...ESSENCE, at: Infinity }, { ...RING, at: 1500 }]);
    let r: { message: string } | null = null;
    void api.loot(CORPSE, null, () => 'take').then((x) => { r = x; });
    await tick(2500);
    tracker.remove(A);
    tracker.remove(B);
    await tick(500);
    expect(picks(A) + picks(B)).toBe(0);
    expect(r!.message).toMatch(/^took 0; 2 no longer in there when their turn came$/);
  });
});

describe('a pack in the corpse', () => {
  it('taken, its contents leave the listing with it and are still picked out of it, as before', async () => {
    corpse([{ guid: A, name: 'Sack', itemType: 0x200 }, RING]);
    const take = host.pickUp;
    host.pickUp = (g) => { const r = take(g); if (g === A) tracker.remove(B); return r; };
    const r = await lootFor(8000, null, () => 'take');
    expect(picks(B)).toBe(1);
    expect(r!.message).toMatch(/^took 2: Sack, Gold Ring$/);
  });
});

describe('/vt testitem', () => {
  it('judges the selected corpse item by the name it has when its examination is in, and says when it has none', async () => {
    corpse([{ ...ESSENCE, at: 2000 }]);
    host.use(CORPSE);
    host.target = A;
    const first = api.routine.testItem([{ label: 'All', action: 'keep', match: {} }]);
    await tick(1000);
    expect(await first).toEqual([expect.stringMatching(/^TestItem: the server has not sent this item's name yet/)]);
    await tick(2000);
    const second = api.routine.testItem(RULES);
    await tick(1000);
    expect((await second).join()).toContain("Fire K'nath Essence (80)");
  });
});
