/**
 * OBS.arrival-held-by-server, AGENT.arrival-held-says-blocked, BUG.login-complete-valve-next-teleport,
 * MON.attacker-unheld-wcid0-classic (2026-12-25).
 *
 * Prod, end of retail on an ACE server: out of a portal, a character stayed in the purple bubbles for good. Nothing was
 * reported, and the agent playing it read "stuck 15.0 m short (blocked)". Only a relog freed it; the cause is unproven.
 *
 * Drives the real PortalUseReporter + TeleportLedger, bridge validator, LoginCompleteNotifier, GameUI teleport loop,
 * AgentApi surface and RoutineEngine.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ARRIVAL_HELD_MS, MAX_ARRIVAL_HELD_EVENTS, PORTAL_ARRIVAL_HELD, PORTAL_ARRIVAL_HELD_END, PortalUseReporter,
  type PortalArrivalHeldEvent, type PortalEvent,
} from '../packages/renderer/src/telemetry/PortalUseReporter.js';
import { UnheldAttackerReporter, type UnheldAttackerEvent } from '../packages/renderer/src/telemetry/UnheldAttackerReporter.js';
import { LoginCompleteNotifier, type LoginCompleteVia } from '../packages/renderer/src/network/LoginCompleteNotifier.js';
import { GameUI } from '../packages/renderer/src/ui/GameUI.js';
import { TeleportAnimation, TeleportAnimState } from '../packages/renderer/src/effects/PortalSpaceModel.js';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.js';
import { formatObservation } from '../packages/renderer/src/agent/format.js';
import { normalizeRoutineProfile } from '@ac/shared';
import type { AgentEvent, AgentObservation, AgentResult } from '../packages/renderer/src/agent/types.js';
import { sanitizeClientPortal, sanitizeClientUnheldAttacker } from '../services/ws-tcp-bridge/src/clientWorld.js';
import { FakeHost, run } from './_harness/agentFake.js';

describe('the held-arrival telemetry', () => {
  function rig() {
    const clock = { t: 1000 };
    const events: PortalEvent[] = [];
    const r = new PortalUseReporter({
      endpoint: 'http://x/client-preworld', build: 'b1', trace: '0123456789abcdef', era: () => 'eor', server: () => 'local',
      snapshot: () => null, now: () => clock.t, send: (_u, body) => { events.push(JSON.parse(body) as PortalEvent); },
      arrivalContext: () => ({ cell: 0xda75002b, nearObjects: 0, objects: 3, parked: 2 }),
    });
    r.setNetDiagnostics(() => ({ rxAgoMs: 120 }));
    const tick = (ms: number): void => { for (let t = 0; t < ms; t += 100) { clock.t += 100; r.tick(false); } };
    const teleport = (): void => { r.teleported(); r.ownHidden(true); r.teleportArrived(); tick(4000); r.loginCompleteSent('anim'); r.teleportAnimationEnded(); };
    const held = (): PortalArrivalHeldEvent[] => events.filter((e): e is PortalArrivalHeldEvent => /arrival_held/.test(e.outcome));
    r.reset();
    r.ownHidden(false);
    return { r, clock, tick, teleport, held };
  }

  it('says it once, 16 s after the animation, with the ledger; and once when the server lets go', () => {
    const { r, tick, teleport, held } = rig();
    teleport();
    tick(ARRIVAL_HELD_MS - 200);
    expect(held()).toEqual([]);
    tick(60_000);
    expect(held()).toHaveLength(1);
    expect(held()[0]).toMatchObject({
      outcome: PORTAL_ARRIVAL_HELD, heldMs: ARRIVAL_HELD_MS, login: false, cell: 'da75002b', nearObjects: 0, objects: 3, parked: 2,
      tp: { tpRecv: 1, tpPlaced: 1, lcOwed: false, lcVia: 'anim', hidden: true }, net: { rxAgoMs: 120 },
    });
    r.ownHidden(false);
    r.ownHidden(false);
    expect(held()).toHaveLength(2);
    expect(held()[1]).toMatchObject({ outcome: PORTAL_ARRIVAL_HELD_END, endedBy: 'unhidden', tp: { hidden: false } });
    expect(held()[1].heldMs).toBeGreaterThan(70_000);
    // The bridge keeps every field of both, and nothing it was not told of.
    for (const e of held()) expect(sanitizeClientPortal({ ...e, name: 'nobody' })).toEqual(e);
    expect(sanitizeClientPortal({ ...held()[1], endedBy: 'x', cell: 'zz', heldMs: -1 })).toMatchObject({ endedBy: null, cell: null, heldMs: null });
  });

  it('a normal arrival, a hidden player with no arrival, and a server that un-hid before the animation ended say nothing', () => {
    const { r, tick, teleport, held } = rig();
    teleport(); tick(300); r.ownHidden(false); tick(60_000);
    r.teleported(); r.ownHidden(true); r.teleportArrived(); tick(1000); r.ownHidden(false); r.teleportAnimationEnded(); tick(60_000);
    r.ownHidden(true); tick(60_000);
    expect(r.arrivalHeldMs()).toBeNull();
    expect(held()).toEqual([]);
  });

  it('the ledger says whether the server still runs the player: objects since the teleport, its last Age update, its last echo', () => {
    const { r, tick, teleport, held } = rig();
    r.ageUpdated(); r.worldObjectCreated(); r.worldObjectCreated(); r.serverEcho({ x: 1, y: 2, z: 3 });
    tick(1000);
    teleport(); // 4 s of tunnel: nothing after it
    tick(20_000);
    expect(held()[0].tp).toMatchObject({ coTp: 0, coMs: 21_000, ageMs: 21_000, echoMs: 21_000 });
    r.ageUpdated(); r.worldObjectCreated();
    tick(1000);
    r.ownHidden(false);
    expect(held()[1].tp).toMatchObject({ coTp: 1, coMs: 1000, ageMs: 1000 });
    for (const e of held()) expect(sanitizeClientPortal(e)).toEqual(e);
    r.reset();
    expect(r.teleportState()).toMatchObject({ coTp: 0, coMs: null, ageMs: null });
  });

  it('another teleport or leaving the world ends it; the next arrival is judged afresh; the login counts; capped a page', () => {
    const { r, tick, teleport, held } = rig();
    teleport(); tick(20_000);
    teleport();
    expect(held().map((e) => e.endedBy ?? 'start')).toEqual(['start', 'teleport']);
    tick(20_000);
    r.worldLeft();
    expect(held().map((e) => e.endedBy ?? 'start')).toEqual(['start', 'teleport', 'start', 'left_world']);
    r.teleportAnimationEnded(); // a logoff's fade
    tick(20_000);
    expect(held()).toHaveLength(4);
    r.reset(); r.ownHidden(true); r.teleportAnimationEnded(); tick(20_000);
    expect(held()[4]).toMatchObject({ outcome: PORTAL_ARRIVAL_HELD, login: true, tp: { lcOwed: true, tpRecv: 0 } });
    for (let i = 0; i < 6; i++) { teleport(); tick(20_000); }
    expect(held().filter((e) => e.outcome === PORTAL_ARRIVAL_HELD)).toHaveLength(MAX_ARRIVAL_HELD_EVENTS);
    // An end only for a start that was sent.
    expect(held().filter((e) => e.outcome === PORTAL_ARRIVAL_HELD_END)).toHaveLength(MAX_ARRIVAL_HELD_EVENTS);
  });
});

describe('attacker_unheld names the server\'s own "A mysterious source"', () => {
  const event = (name: string): UnheldAttackerEvent => {
    const events: UnheldAttackerEvent[] = [];
    new UnheldAttackerReporter({
      endpoint: 'http://x/client-preworld', build: 'b1', trace: '0123456789abcdef', era: () => 'dm', server: () => 'local', now: () => 0,
      census: () => ({ live: 0, dying: 0, lost: 0, released: 0, creatures: 4, wcid: 0, goneMs: null, goneBy: null, others: 0, loose: 0 }),
      context: () => ({ cell: 1, parked: 0, revived: 0, sincePortalMs: null }), send: (_u, b) => { events.push(JSON.parse(b) as UnheldAttackerEvent); },
    }).attacked(name, 'hit');
    return events[0];
  };
  it('nameless true for it in any case, false for a creature; through the bridge, absent from an older page', () => {
    for (const n of ['A mysterious source', 'a MYSTERIOUS source', 'Unknown']) expect(event(n).nameless).toBe(true);
    const e = event('Drudge Slave');
    expect(e.nameless).toBe(false);
    expect(JSON.stringify(event('A mysterious source'))).not.toMatch(/mysterious/i);
    expect(sanitizeClientUnheldAttacker(e)).toEqual(e);
    const { nameless: _n, ...old } = e;
    expect(sanitizeClientUnheldAttacker(old)).not.toHaveProperty('nameless');
    expect(sanitizeClientUnheldAttacker({ ...e, nameless: 'A mysterious source' })).toMatchObject({ nameless: null });
  });
});

describe('the LoginComplete path', () => {
  it('a valve armed at one arrival never sends the next teleport\'s LoginComplete from inside its tunnel', () => {
    const sent: LoginCompleteVia[] = [];
    const n = new LoginCompleteNotifier({ send: (v) => { sent.push(v); } });
    n.notePlayerCreated();
    n.notePlayerDescription([7]); // an item the server never creates
    n.teleportStarted();
    n.sendLoginCompleteNotification();
    const first = n.arrivalToken;
    n.teleportStarted(); // a second teleport inside the 15 s
    expect(n.forceSendIfPending(first)).toBeNull();
    expect(sent).toEqual([]);
    n.sendLoginCompleteNotification(); // its own animation end: still pending, its own valve
    expect(n.isPending).toBe(true);
    expect(n.forceSendIfPending(n.arrivalToken)).toEqual([7]);
    expect(sent).toEqual(['valve']);
    // A timer left from a session that ended.
    n.sendLoginCompleteNotification();
    const old = n.arrivalToken;
    n.reset();
    n.notePlayerCreated(); n.notePlayerDescription([8]); n.sendLoginCompleteNotification();
    expect(n.forceSendIfPending(old)).toBeNull();
    expect(sent).toEqual(['valve']);
  });

  /** The real GameUI portal-space loop and notifier, wired as main.ts wires them; a hidden tab gets no frames, only the pump. */
  function tunnel(hidden = false) {
    let now = 100;
    const frames: Array<() => void> = [];
    vi.stubGlobal('requestAnimationFrame', (f: () => void) => frames.push(f));
    vi.stubGlobal('cancelAnimationFrame', () => { frames.length = 0; });
    const log: string[] = [];
    const n = new LoginCompleteNotifier({ send: () => { log.push('lc'); } });
    n.notePlayerCreated(); n.notePlayerDescription([]);
    const ui = Object.create(GameUI.prototype) as Record<string, unknown>;
    Object.assign(ui, {
      uiManager: { currentScreen: 'gameplay' }, teleportAnim: new TeleportAnimation(() => 0.5), teleportLoopId: null, portalClock: () => now,
      logOffFadeRunning: false, playUISound: () => {}, displayErrorText: () => {}, mountPortalSpaceTunnel: () => {}, unmountPortalSpaceTunnel: () => {}, tunnelAnimFrame: () => 0,
      callbacks: { onTeleportAnimationFinished: () => n.sendLoginCompleteNotification(), onTeleportInProgressChanged: (on: boolean) => { if (on) n.teleportStarted(); log.push(on ? 'in' : 'out'); } },
    });
    const g = ui as unknown as GameUI;
    const pass = (s: number): void => { for (let t = 0; t < s - 1e-9; t += 0.1) { now += 0.1; if (hidden) g.pumpTeleportLoop(); else frames.shift()?.(); } };
    return { log, pass, teleport: (loadS = 0) => { log.push('tp'); g.showPortalSpace(); pass(loadS); g.endPortalSpace(); } };
  }

  it('two portal trips at any spacing: a LoginComplete always follows the last teleport, and "arrived" never comes without one', () => {
    try {
      for (const hidden of [false, true]) for (const loadS of [0, 0.7, 3]) for (let gap = 0; gap <= 12; gap += 0.1) {
        const { log, pass, teleport } = tunnel(hidden);
        teleport(loadS); pass(gap); teleport(loadS); pass(12);
        const what = `${hidden} ${loadS} ${gap.toFixed(1)}: ${log.join(' ')}`;
        expect(log.lastIndexOf('lc'), what).toBeGreaterThan(log.lastIndexOf('tp'));
        for (let i = 0; i < log.length; i++) if (log[i] === 'out') expect(log[i - 1], what).toBe('lc');
        expect(log.at(-1), what).toBe('out');
      }
    } finally { vi.unstubAllGlobals(); }
  });

  it('a teleport pass that throws does not end the loop: the animation still finishes', () => {
    const frames: Array<() => void> = [];
    vi.stubGlobal('requestAnimationFrame', (f: () => void) => frames.push(f));
    let now = 100, passes = 0, finished = 0;
    // The real loop over the real animation; only the drawing half of a pass is left out.
    const ui = Object.create(GameUI.prototype) as Record<string, unknown>;
    const anim = new TeleportAnimation(() => 0.5);
    Object.assign(ui, { teleportAnim: anim, teleportLoopId: null, portalClock: () => now, teleportTick(t: number) {
      if (++passes === 3) throw new Error('context lost');
      if (anim.update(t, 0, false).finished) finished++;
    } });
    anim.begin(TeleportAnimState.Tunnel, now);
    anim.end(now);
    (ui.startTeleportLoop as () => void)();
    let threw = 0;
    for (let i = 0; i < 400 && frames.length; i++) { now += 0.1; try { frames.shift()!(); } catch { threw++; } }
    vi.unstubAllGlobals();
    expect(threw).toBe(1);
    expect(finished).toBe(1);
    expect(anim.state).toBe(TeleportAnimState.Off);
  });
});

describe('the agent tools while the server holds the arrival', () => {
  const MONSTER = 0x80006001;
  type Surface = Record<string, (...a: unknown[]) => unknown>;
  let host: FakeHost & { heldAt: number | null; kills: boolean; logoutSays: 'mid-air' | 'sent' };
  let api: AgentApi;
  let s: Surface;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = Object.assign(new FakeHost(), { heldAt: null as number | null, kills: false, logoutSays: 'mid-air' as const });
    Object.assign(host, {
      arrivalHeldMs: () => (host.heldAt === null ? null : host.t - host.heldAt),
      lifestoneKills: () => host.kills, logout: () => host.logoutSays,
    });
    api = new AgentApi(host);
    s = api.surface() as Surface;
    host.add({ guid: MONSTER, name: 'Drudge Slinker', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x, y: host.me.y + 15, z: host.me.z, level: 5 });
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  const HELD = /the server has not finished your arrival/;
  const step = (ms: number): void => run(api, host, ms, { physics: host.heldAt === null });
  const portalEvents = (): string[] => (api.eventsSince(0) as AgentEvent[]).filter((e) => e.type === 'portal').map((e) => e.text);
  const settle = async (p: unknown, ms: number): Promise<AgentResult | null> => {
    let out: AgentResult | null = null;
    void Promise.resolve(p).then((x) => { out = x as AgentResult; });
    for (let t = 0; t < ms && !out; t += 100) { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); if (!out) step(100); }
    return out;
  };
  /** Through a portal; the body stays held from the arrival. */
  const arriveHeld = (): void => {
    host.screenName = 'portal-space'; step(3000);
    host.screenName = 'world'; host.heldAt = host.t; step(100);
  };

  it('a walk begun just after the arrival ends saying the server holds you, never "stuck … (blocked)"', async () => {
    arriveHeld();
    const r = (await settle(s.walkTo('15m north'), 40_000))!;
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(HELD);
    expect(r.message).not.toMatch(/stuck|blocked/);
    expect(r.message).toMatch(/ac_wait types=portal/);
  });

  it('nothing that acts on the world is begun; coming back in is advised only once waiting has gone on too long', async () => {
    arriveHeld(); step(6000);
    const sent = host.sent.length;
    for (const [k, a] of [['walkTo', ['5m north']], ['move', ['forward', 1]], ['jump', []], ['turn', [90]], ['cast', ['Flame Bolt I', MONSTER]], ['use', [MONSTER]], ['attack', [MONSTER]], ['loot', [MONSTER, null]]] as Array<[string, unknown[]]>) {
      const r = (await settle(s[k](...a), 1000))!;
      expect(r, k).toMatchObject({ ok: false });
      expect(r.message, k).toMatch(HELD);
      expect(r.message, k).not.toMatch(/lifestone|ac_logout/);
    }
    expect(host.sent.length).toBe(sent);
    // One that still goes out, and fails, says it beside its own reason.
    expect((await settle(s.equip('No Such Sword'), 1000))!.message).toMatch(/No Such Sword[\s\S]*\(the server has not finished your arrival/);
    expect(host.keys.size).toBe(0);
    step(30_000);
    expect(((await settle(s.walkTo('5m north'), 500))!).message).toMatch(/coming back in: ac_logout, then ac_enter_world\. Some places allow no login \(the Town Network.*at your lifestone instead\. If the logout is refused as mid-air, the game page has to be reloaded.*Don't count on a recall/);
    // Asked for, a recall still goes out.
    expect(await settle(s.say('/lifestone'), 500)).toMatchObject({ ok: true });
    expect(host.chats).toContain('/lifestone');
    host.kills = true; // AC1999: /lifestone is a suicide
    const m = ((await settle(s.walkTo('5m north'), 500))!).message;
    expect(m).toMatch(/Not \/lifestone: in this era it kills you/);
  });

  it('observe, the events and a refused logout say it; the release is said and restarts the portal cooldown', async () => {
    arriveHeld(); step(6000);
    const obs = s.observe() as AgentObservation;
    expect(formatObservation(obs)).toMatch(/HELD: the server has not finished your arrival/);
    const out = (await settle(s.leaveWorld(), 1000))!;
    expect(out.message).toMatch(/not logged out: .*mid-air.*you can't land: the server has not finished your arrival/);
    expect(out.message).not.toMatch(/Land, then/);
    step(60_000);
    expect(portalEvents().filter((t) => HELD.test(t))).toHaveLength(2); // once, and again with the advice to come back in
    host.heldAt = null; step(100);
    expect(portalEvents().at(-1)).toMatch(/^the server has let you into the world, about 66 s after your arrival/);
    expect((api as unknown as { portalCooldownLeftMs(): number }).portalCooldownLeftMs()).toBeGreaterThan(3000);
    expect((s.observe() as AgentObservation).arrivalHeld).toBeUndefined();
  });

  it('a normal arrival (2 s Hidden) and a free character never read it: the walk goes on and gets there', async () => {
    arriveHeld();
    const p = settle(s.walkTo('6m north'), 30_000);
    setTimeout(() => { host.heldAt = null; }, 2000);
    const r = (await p)!;
    expect(r).toMatchObject({ ok: true });
    expect(r.message).toMatch(/arrived/);
    expect(portalEvents().some((t) => HELD.test(t) || /let you into/.test(t))).toBe(false);
    host.busy = () => false;
    const miss = (await settle(s.walkTo('Nobody Here'), 1000))!;
    expect(miss.message).not.toMatch(HELD);
    expect((await settle(s.leaveWorld(), 500))!.message).toMatch(/Land, then ac_logout again/);
  });

  it('a walk asked for in portal space waits for the arrival instead of reading as walled in', async () => {
    host.screenName = 'portal-space'; step(500);
    let r: AgentResult | null = null;
    void Promise.resolve(s.walkTo('6m north')).then((x) => { r = x as AgentResult; });
    run(api, host, 5000, { physics: false });
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(r).toBeNull();
    host.screenName = 'world';
    const end = await settle(new Promise((res) => { const i = setInterval(() => { if (r) { clearInterval(i); res(r); } }, 100); }), 20_000);
    expect(end, end?.message).toMatchObject({ ok: true });
    // A trip that goes on and on: said, not walked.
    host.screenName = 'portal-space';
    const long = (await settle(s.walkTo('6m north'), 60_000))!;
    expect(long.message).toMatch(/still in portal space/);
    expect(long.message).not.toMatch(/stuck|blocked/);
  });

  it('a running macro holds still while held and carries on after', () => {
    const p = normalizeRoutineProfile({ name: 'Hold', initial: 'Default', states: [{ name: 'Default', rules: [] }], macro: true })!;
    const look = vi.spyOn(api, 'look');
    const macroLooks = (): number => look.mock.calls.filter(([o]) => o?.max === 30).length;
    arriveHeld(); step(6000);
    expect(api.routine.start(p).ok).toBe(true);
    look.mockClear();
    step(5000);
    expect(macroLooks()).toBe(0); // its rules still run (a meta may recall): only the macro stands
    host.heldAt = null; step(2000);
    expect(macroLooks()).toBeGreaterThan(0);
  });
});
