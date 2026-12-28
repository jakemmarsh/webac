/**
 * BUG.routine-use-in-flight (prod 2026-12-08 19:50Z, end of retail / ACE, trace 3259f25a00880b83): a portal used from
 * 22 m while a macro ran never took the player through. ACE walked the player toward it and three item actions sent
 * during the walk (two Uses, one PutItemInContainer) each stopped ACE's move-to chain (Player_Use.cs
 * HandleActionUseItem → StopExistingMoveToChains; the chain's callback(false) → UseDone(0)).
 *
 * Retail's client gates a use only on a pending inventory request (ItemHolder::UseObject @ 00588a80 →
 * ACCWeenieObject::IsPlayerReadyToMakeInventoryRequest @ 0058d050) plus a 0.2 s repeat gate, never on m_cBusy
 * (ClientUISystem::IncrementBusyCount @ 00564870, released by Handle_Item__UseDone @ 00564900), so the player's own
 * clicks stay as they are. The automation now waits: BusyCount.useInFlightMs (a Use / UseWithTarget whose busy count
 * has not come back to 0), AgentApi.useInFlight (capped at BUSY_WAIT_MS), the routine engine's step gate, the tidy,
 * the sync item sends (useOn / placeItem / splitStack), Mag-Tools' Autopack and the VTank expression item lane.
 *
 * Every era: the UseDone (GameEvent 0x1C7) is the same event in ACE, GDLE and the AC1999 server (Movement1999's
 * pass-through to the shared handler), so the same release applies everywhere.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GameActionType } from '@ac/network';
import { BusyCount, TeleportBusy } from '../packages/renderer/src/ui/BusyCount.ts';
import { InventoryRequestTracker } from '@ac/shared';
import { gateInventoryRequestSend } from '../packages/renderer/src/inventory/InventoryRequests.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { InventoryTidy, type InvItem } from '../packages/renderer/src/agent/macro/inventoryPlan.ts';
import { vtankExprHost } from '../packages/renderer/src/agent/VtankExprHost.ts';
import { normalizeRoutineProfile, type RoutineProfile } from '../packages/shared/src/routines/index.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

function clocked() {
  let t = 0;
  const busy = new BusyCount(() => {}, () => t);
  return { busy, at: (ms: number) => { t = ms; } };
}

describe('BusyCount.useInFlightMs: a Use / UseWithTarget until its UseDone', () => {
  it('a Use is in flight from its send until the UseDone brings the count back to 0', () => {
    const { busy, at } = clocked();
    expect(busy.useInFlightMs()).toBeNull();
    at(1000);
    busy.noteActionSent(GameActionType.Use);
    at(2500);
    expect(busy.useInFlightMs()).toBe(1500);
    busy.decrement(); // Handle_Item__UseDone
    expect(busy.useInFlightMs()).toBeNull();
  });

  it('a UseWithTarget counts too; a cast, a Buy or an attack alone does not', () => {
    const { busy } = clocked();
    busy.noteActionSent(GameActionType.CastTargetedSpell);
    busy.noteActionSent(GameActionType.Buy);
    busy.increment(); // HandleCommenceAttackEvent
    expect(busy.busy).toBe(true);
    expect(busy.useInFlightMs()).toBeNull();
    busy.noteActionSent(GameActionType.UseWithTarget);
    expect(busy.useInFlightMs()).toBe(0);
  });

  it('held while anything else keeps the count up, cleared when it reaches 0 (a cast answered first does not clear it)', () => {
    const { busy, at } = clocked();
    busy.noteActionSent(GameActionType.CastTargetedSpell);
    busy.noteActionSent(GameActionType.Use);
    at(300);
    busy.decrement(); // the cast's UseDone
    expect(busy.useInFlightMs()).toBe(300);
    busy.decrement(); // the use's
    expect(busy.useInFlightMs()).toBeNull();
  });

  it('a portal use through to the arrival: the teleport holds it, the fade-in releases it', () => {
    const { busy } = clocked();
    const tp = new TeleportBusy(busy);
    busy.noteActionSent(GameActionType.Use);
    tp.set(true); // portal space
    busy.decrement(); // the use's UseDone during the teleport
    expect(busy.useInFlightMs()).not.toBeNull();
    tp.set(false); // TAS_WORLD_FADE_IN ends
    expect(busy.useInFlightMs()).toBeNull();
  });

  it('the session ending (OnEndCharacterSession: logout, a resume) clears it', () => {
    const { busy } = clocked();
    busy.noteActionSent(GameActionType.Use);
    busy.reset();
    expect(busy.useInFlightMs()).toBeNull();
    expect(busy.busy).toBe(false);
  });

  it("the player's own second use is not gated by it (retail's UseObject asks only IsPlayerReadyToMakeInventoryRequest)", () => {
    const { busy } = clocked();
    const tracker = new InventoryRequestTracker();
    busy.noteActionSent(GameActionType.Use);
    expect(busy.useInFlightMs()).not.toBeNull();
    const lines: string[] = [];
    expect(gateInventoryRequestSend(tracker, GameActionType.Use, (t) => lines.push(t))).toBe(true);
    expect(gateInventoryRequestSend(tracker, GameActionType.PutItemInContainer, (t) => lines.push(t))).toBe(true);
    expect(lines).toEqual([]);
  });
});

describe('AgentApi: the automation waits for a use in flight', () => {
  let host: FakeHost;
  let api: AgentApi;
  let inFlight: number | null;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    inFlight = null;
    host.useInFlightMs = () => inFlight;
    api = new AgentApi(host);
  });
  afterEach(() => vi.useRealTimers());

  it('useInFlight holds up to BUSY_WAIT_MS after the send, then lets go (a UseDone that never comes wedges nothing)', () => {
    expect(api.useInFlight()).toBe(false);
    inFlight = 0;
    expect(api.useInFlight()).toBe(true);
    inFlight = AgentApi.BUSY_WAIT_MS - 1;
    expect(api.useInFlight()).toBe(true);
    inFlight = AgentApi.BUSY_WAIT_MS;
    expect(api.useInFlight()).toBe(false);
  });

  it('a host that cannot say is never in flight', () => {
    delete (host as { useInFlightMs?: unknown }).useInFlightMs;
    expect(new AgentApi(host).useInFlight()).toBe(false);
  });

  it('the sync item sends (useOn, placeItem, splitStack) are not sent while a use waits, and are once it is answered', () => {
    const moves: string[] = [];
    host.placeItem = (g, to) => { moves.push(`place ${g} ${JSON.stringify(to)}`); return true; };
    host.splitStack = (g, n) => { moves.push(`split ${g} ${n}`); return true; };
    host.inv = [{ guid: 0x7001, name: 'Encapsulated Spirit', where: 'pack' } as never];
    inFlight = 500;
    const u = api.useOn(0x7001, 'self');
    expect(u.ok).toBe(false);
    expect(u.message).toMatch(/waiting for the server's answer/);
    expect(api.placeItem(0x7001, { packSlot: 1 }).ok).toBe(false);
    expect(api.splitStack(0x7001, 1).ok).toBe(false);
    expect(host.sent).toEqual([]);
    expect(moves).toEqual([]);
    inFlight = null;
    expect(api.placeItem(0x7001, { packSlot: 1 }).ok).toBe(true);
    expect(api.splitStack(0x7001, 1).ok).toBe(true);
    expect(moves).toEqual(['place 28673 {"packSlot":1}', 'split 28673 1']);
  });
});

describe('InventoryTidy (Autostack / Autocram): no move while a use waits, and nothing counted against the items', () => {
  it('waits, then moves once the use is answered', () => {
    const items: InvItem[] = [
      { guid: 30, name: 'Taper', packSlot: 0, stack: 3, maxStack: 100, wcid: 5, isPack: false, equipped: false },
      { guid: 31, name: 'Taper', packSlot: 1, stack: 7, maxStack: 100, wcid: 5, isPack: false, equipped: false },
    ];
    const moves: string[] = [];
    let inFlight = true;
    const tidy = new InventoryTidy({
      itemSlots: () => items, packs: () => [{ slot: 0, guid: 1, capacity: 102, count: 1 }, { slot: 1, guid: 2, capacity: 24, count: 1 }],
      placeItem: (g, to) => { moves.push(`${g} → ${JSON.stringify(to)}`); return { ok: true, message: 'sent' }; },
      useInFlight: () => inFlight,
    }, () => 0, { abandonAfter: 1 });
    for (let i = 0; i < 5; i++) expect(tidy.step({ autostack: true, autocram: false })).toEqual({ kind: 'waiting' });
    expect(moves).toEqual([]);
    expect(tidy.ignored.size).toBe(0);
    inFlight = false;
    expect(tidy.step({ autostack: true, autocram: false })).toMatchObject({ kind: 'moved' });
    expect(moves).toEqual(['30 → {"onto":31}']);
  });
});

// Mag-Tools Autopack through MagToolsRuntime's own wiring: tests/verify-magtools-wiring.ts.
describe("the VTank expression item lane waits for it", () => {
  let host: FakeHost;
  let api: AgentApi;
  let inFlight: number | null;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    inFlight = null;
    host.useInFlightMs = () => inFlight;
    api = new AgentApi(host);
  });
  afterEach(() => vi.useRealTimers());

  it("an expression's actiontryuseitem is not attempted while a use waits (as VTank's while busy)", () => {
    const expr = vtankExprHost(api, api.routine, () => {});
    host.inv = [{ guid: 0x7002, name: 'Mana Potion', where: 'pack' } as never];
    inFlight = 100;
    expect(expr.useItem!(0x7002)).toBe(false);
    inFlight = null;
    expect(expr.useItem!(0x7002)).toBe(true);
  });
});

describe('RoutineEngine: no new step while a use waits for its UseDone', () => {
  let host: FakeHost;
  let api: AgentApi;
  let inFlight: number | null;
  const profile = (): RoutineProfile => normalizeRoutineProfile({
    name: 'Say', initialState: 'S', settings: { EnableMeta: true },
    states: [{ name: 'S', rules: [{ label: 'speak', when: [{ kind: 'always' }], do: [{ kind: 'say', text: 'step' }] }] }],
  });
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    inFlight = null;
    host.useInFlightMs = () => inFlight;
    api = new AgentApi(host);
  });
  afterEach(() => vi.useRealTimers());

  it('holds while the use waits (your portal click, or its own), says so once, and acts at the UseDone', () => {
    inFlight = 0;
    expect(api.routine.start(profile(), 'player').ok).toBe(true);
    run(api, host, 3000, { physics: false });
    expect(host.chats).toEqual([]);
    expect(api.routine.status().last.filter((l) => /a use is waiting for the server's answer/.test(l))).toHaveLength(1);
    inFlight = null; // the UseDone
    run(api, host, 1000, { physics: false });
    expect(host.chats).toEqual(['step']);
    // BUG.routine-use-hold-no-end-line: the log says the hold is over, once, whether or not anything follows it.
    expect(api.routine.status().last.filter((l) => /carrying on: the use was answered \(\d+\.\d s\)/.test(l))).toHaveLength(1);
    expect(api.routine.status().last.join('\n')).not.toMatch(/no answer to the use/);
  });

  it('a run stopped while a use waited leaves no end line for the next run', () => {
    inFlight = 0;
    api.routine.start(profile(), 'player');
    run(api, host, 1000, { physics: false });
    api.routine.stop('stopped');
    inFlight = null;
    api.routine.start(profile(), 'player');
    run(api, host, 1000, { physics: false });
    expect(api.routine.status().last.filter((l) => /carrying on/.test(l))).toEqual([]);
  });

  it('a use never answered holds no longer than BUSY_WAIT_MS', () => {
    const sentAt = host.t;
    host.useInFlightMs = () => host.t - sentAt;
    expect(api.routine.start(profile(), 'player').ok).toBe(true);
    run(api, host, AgentApi.BUSY_WAIT_MS - 1000, { physics: false });
    expect(host.chats).toEqual([]);
    run(api, host, 2000, { physics: false });
    expect(host.chats).toEqual(['step']);
    expect(api.routine.status().last.filter((l) => /carrying on: no answer to the use after 10 s/.test(l))).toHaveLength(1);
  });

  it('StopMacroOnDeath is not held by a use the death ended', () => {
    inFlight = 0;
    expect(api.routine.start({ ...profile(), settings: { EnableMeta: true, StopMacroOnDeath: true } }, 'player').ok).toBe(true);
    host.me.dead = true;
    run(api, host, 1000, { physics: false });
    expect(api.routine.status().running).toBe(false);
  });
});
