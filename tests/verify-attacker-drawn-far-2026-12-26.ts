/**
 * TELEM.attacker-far (2026-12-26, for BUG.charging-monster-stops-50m): a monster chasing the player on a server MoveTo
 * whose positions don't come runs on by itself, and retail's constraint (0x00556180) stops it by 50 m, while on the server
 * it may stand beside the player and hit. `attacker_far` reports a blow while live creatures of its name are held and none
 * stands where it could have come from, with what tells whether the server places its chasers that rarely. No server has
 * been shown to: the report that began this was a thrower (tests/verify-agent-thrower-between-throws-2026-12-26.ts).
 *
 * Over the real ServerObjectManager fed movement bytes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateObjectData } from '@ac/network';
import { drawnBehind, type ChaserPlacing } from '../packages/renderer/src/world/AttackReach.js';
import { UnheldAttackerReporter, MAX_UNHELD_EVENTS, UNHELD_REPEAT_MS, type UnheldAttackerEvent } from '../packages/renderer/src/telemetry/UnheldAttackerReporter.js';
import { sanitizeClientUnheldAttacker } from '../services/ws-tcp-bridge/src/clientWorld.js';
import { resolveBridgeConfig } from '../services/ws-tcp-bridge/src/bridgeUtil.js';
import { createBridgeServer } from '../services/ws-tcp-bridge/src/server.js';
import { LB, ME, MOB, NAME, OTHER, Y0, creatureWorld } from './_harness/creatureWorld.ts';

beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

// ── the rule ──

describe('drawnBehind', () => {
  const chased: ChaserPlacing = { drawn: 28, server: 79, placedAgoMs: 40_000, strayed: 50, constraint: { offset: 50, start: 10, max: 50 }, swungAgoMs: null, aimAgoMs: 1000 };
  it('held by its constraint, else unplaced for a while; a swing at you is proof by itself', () => {
    expect(drawnBehind(chased)).toBe('held');
    expect(drawnBehind({ ...chased, constraint: { offset: 8, start: 10, max: 50 }, strayed: 8, server: 36 })).toBe('stale');
    expect(drawnBehind({ ...chased, aimAgoMs: null, swungAgoMs: 1500 })).toBe('swung');
  });
  it('indoors by the figures the constraint itself carries (5 / 20 m)', () => {
    expect(drawnBehind({ ...chased, drawn: 15, server: 21, strayed: 6, constraint: { offset: 6, start: 5, max: 20 } })).toBe('held');
  });
  it('nothing for one in reach, not aimed at you, standing where the server put it, just placed, or too far to have run here', () => {
    expect(drawnBehind({ ...chased, drawn: 7 })).toBeNull();
    expect(drawnBehind({ ...chased, aimAgoMs: null })).toBeNull();
    expect(drawnBehind({ ...chased, aimAgoMs: 21_000 })).toBeNull();
    expect(drawnBehind({ ...chased, strayed: 0.5 })).toBeNull();
    expect(drawnBehind({ ...chased, placedAgoMs: 200, server: 29, strayed: 3.5, constraint: { offset: 1, start: 10, max: 50 } })).toBeNull();
    expect(drawnBehind({ ...chased, placedAgoMs: 3500 })).toBeNull();
    expect(drawnBehind({ ...chased, server: null, placedAgoMs: null })).toBeNull();
  });
  it('a swing does not outweigh a newer placement out of reach', () => {
    expect(drawnBehind({ ...chased, swungAgoMs: 2000, placedAgoMs: 500, server: 28 })).toBeNull();
    expect(drawnBehind({ ...chased, swungAgoMs: 2000, placedAgoMs: 500, server: 2 })).toBe('swung');
  });
});

// ── the telemetry, over the real object manager ──

function reporter(w: ReturnType<typeof creatureWorld>, over: { sincePortalMs?: number | null; pace?: { hidden: boolean; lastFrameMs: number | null; maxFrameMs: number | null; slowPart?: 'agent' | null; slowPartMs?: number | null; pageLagMs?: number | null } } = {}) {
  const events: UnheldAttackerEvent[] = [];
  const r = new UnheldAttackerReporter({
    endpoint: 'http://x/client-preworld', build: 'b1', trace: '0123456789abcdef', era: () => 'eor', server: () => 'local',
    census: (n) => w.som.attackerCensus(n), context: () => ({ cell: LB, parked: 0, revived: 0, sincePortalMs: over.sincePortalMs ?? null, pace: over.pace }),
    send: (_u, body) => { events.push(JSON.parse(body) as UnheldAttackerEvent); },
  });
  return { r, events };
}

describe('TELEM.attacker-far', () => {
  /** The local repro: the chase begun beside the player, who runs on ahead with the monster's positions dropped, and stops. */
  function stranded() {
    const w = creatureWorld();
    const o = w.spawn(MOB, 10);
    w.place(10);
    w.me.y = Y0 + 90;
    w.chase(ME);
    w.tick(30);
    return { w, o };
  }

  it('a chaser with no positions: drawn stopped by its constraint, its server place old, no placement since the chase began', () => {
    const { w, o } = stranded();
    expect(o.worldZ - (Y0 + 10)).toBeGreaterThan(45);
    expect(o.worldZ - (Y0 + 10)).toBeLessThan(50.5);
    const { r, events } = reporter(w);
    expect(r.attacked(NAME, 'hit')).toBe(true);
    const e = events[0];
    expect(e).toMatchObject({ outcome: 'attacker_far', live: 1, by: 'hit', evidence: 'held', moving: true, aims: true, aimMs: 0, swungMs: null, placements: 0, placementsSinceOrder: 0, holdStartM: 10, holdMaxM: 50, contact: true, queue: 0, stuck: false, cell: 'a9b40017' });
    expect(e.drawnM).toBeGreaterThan(28);
    expect(e.drawnM).toBeLessThan(36);
    expect(e.serverM).toBeCloseTo(80, 0);
    expect(e.strayedM).toBeGreaterThan(45);
    expect(e.heldM).toBeGreaterThan(45);
    expect(e.placedMs).toBeGreaterThanOrEqual(29_900);
    expect(e.chaseMs).toBeGreaterThanOrEqual(29_900);
    // Its swing cancels the MoveTo: the chase and when it last ran are kept.
    w.swing(ME);
    w.tick(1);
    const again = reporter(w);
    again.r.attacked(NAME, 'evade');
    expect(again.events[0]).toMatchObject({ evidence: 'swung', moving: false, aims: false, by: 'evade', placements: 0 });
    expect(again.events[0].swungMs).toBeGreaterThan(900);
    expect(again.events[0].aimMs).toBeGreaterThan(900);
  });

  it('counts the placements a chase gets, and since its last order', () => {
    const w = creatureWorld();
    w.spawn(MOB, 10);
    w.chase(ME);
    let y = 10;
    w.tick(2, () => w.place(y += 1.6));
    w.chase(ME);
    w.tick(1, () => w.place(y += 1.6));
    const far = w.som.attackerCensus(NAME).far!;
    expect(far).toMatchObject({ placements: 15, placementsSinceOrder: 5, evidence: null });
    // Aimed elsewhere, it is another chase; walked home, none.
    w.chase(OTHER);
    expect(w.som.attackerCensus(NAME).far).toMatchObject({ placements: null, aims: false, moving: true });
  });

  it('quiet while one of the name is near enough: in a swing\'s reach, or shooting or turned to face the player from afar', () => {
    const { w } = stranded();
    const near = w.spawn(MOB + 1, 88);
    const { r, events } = reporter(w);
    expect(r.attacked(NAME, 'hit')).toBe(false);
    w.som.deleteObject(near.guid);
    vi.spyOn(performance, 'now').mockReturnValue(9_000_000);
    w.me.x += 15; // off its heading, so the turn runs
    w.face(ME);
    expect(r.attacked(NAME, 'hit')).toBe(false);
    w.chase(ME);
    w.som.createObject({ ...(w.som.getObject(MOB)!.createData as CreateObjectData), guid: 0x80000999, name: 'Yumi', itemType: 0x100, wielderId: MOB });
    expect(r.attacked(NAME, 'hit')).toBe(false);
    expect(events).toEqual([]);
  });

  it('tells an archer that turned to somebody else, and one that has just put its bow away (2026-12-29)', () => {
    const { w } = stranded();
    const o = w.som.getObject(MOB)!;
    expect(w.som.attackerCensus(NAME).far).toMatchObject({ otherAimAgoMs: null, missileStyleAgoMs: null });
    w.chase(OTHER);
    o.motionStyle = 0x8000003f; // the walk order above names its own style
    w.tick(1);
    let far = w.som.attackerCensus(NAME).far!;
    expect(far.missileStyleAgoMs).toBe(0);
    expect(far.otherAimAgoMs).toBeGreaterThan(900);
    w.swing(OTHER); // a motion in another style
    w.tick(2);
    far = w.som.attackerCensus(NAME).far!;
    expect(far.missileStyleAgoMs).toBeGreaterThan(1900);
    const { r, events } = reporter(w);
    r.attacked(NAME, 'hit');
    expect(sanitizeClientUnheldAttacker(events[0])).toMatchObject({ missileStyleMs: events[0].missileStyleMs, otherAimMs: events[0].otherAimMs });
    expect(events[0].missileStyleMs).toBeGreaterThan(1900);
    const { otherAimMs: _o, ...older } = events[0] as unknown as Record<string, unknown>;
    expect(sanitizeClientUnheldAttacker(older)).not.toHaveProperty('otherAimMs');
  });

  it('names the likeliest of several: the one that swung at the player before a nearer one after somebody else', () => {
    const { w } = stranded();
    w.spawn(MOB + 1, 70);
    w.chase(OTHER, MOB + 1);
    const far = w.som.attackerCensus(NAME);
    expect(far.live).toBe(2);
    expect(far.far).toMatchObject({ evidence: 'held', aims: true });
  });

  it('keeps the caps and the portal settle window; the unheld event is as it was', () => {
    const { w } = stranded();
    expect(reporter(w, { sincePortalMs: 500 }).r.attacked(NAME, 'hit')).toBe(false);
    // A page running behind reads the old place's last blow that much later (Coldeve 2026-12-30); past the lag it counts.
    const pace = { hidden: false, lastFrameMs: 10, maxFrameMs: 647, pageLagMs: 645 };
    expect(reporter(w, { sincePortalMs: 2_559, pace }).r.attacked(NAME, 'evade')).toBe(false);
    expect(reporter(w, { sincePortalMs: 2_700, pace }).r.attacked(NAME, 'evade')).toBe(true);
    const { r, events } = reporter(w);
    expect(r.attacked(NAME, 'hit')).toBe(true);
    expect(r.attacked(NAME, 'hit')).toBe(false);
    for (let i = 0; i < MAX_UNHELD_EVENTS + 5; i++) r.attacked(`Nobody ${i}`, 'hit');
    expect(events).toHaveLength(MAX_UNHELD_EVENTS);
    expect(UNHELD_REPEAT_MS).toBe(60_000);
    expect(events[1]).toMatchObject({ outcome: 'attacker_unheld' });
    expect(events[1]).not.toHaveProperty('drawnM');
    expect(JSON.stringify(events[0])).not.toContain(NAME);
  });

  it('the bridge keeps its fields and nothing else, and logs them as client_world', async () => {
    const { w } = stranded();
    const { r, events } = reporter(w);
    r.attacked(NAME, 'hit');
    const kept = sanitizeClientUnheldAttacker({ ...events[0], name: NAME, target: 'x' })! as unknown as Record<string, unknown>;
    expect(kept).not.toHaveProperty('name');
    expect(kept).not.toHaveProperty('target');
    for (const k of ['live', 'drawnM', 'dzM', 'strayedM', 'serverM', 'placedMs', 'evidence', 'moving', 'aims', 'aimMs', 'swungMs', 'chaseMs', 'placements', 'orderMs', 'placementsSinceOrder', 'heldM', 'holdStartM', 'holdMaxM', 'style', 'contact', 'queue', 'stuck', 'serverDzM', 'fellM', 'fellMs'] as const) expect(kept[k], k).toEqual(events[0][k]);
    expect(sanitizeClientUnheldAttacker({ ...events[0], serverDzM: -0.2, fellM: 10.1, fellMs: 17000 })).toMatchObject({ serverDzM: -0.2, fellM: 10.1, fellMs: 17000 });
    const { fellM: _f, ...older } = events[0] as unknown as Record<string, unknown>;
    expect(sanitizeClientUnheldAttacker(older)).not.toHaveProperty('fellM'); // a page from before the field
    // OBS.gdl-chaser-left-behind-indoors: whether the page could keep up; the far report only, absent from older pages.
    const paced = reporter(w, { pace: { hidden: true, lastFrameMs: 1004, maxFrameMs: 1900, slowPart: 'agent', slowPartMs: 1870, pageLagMs: 47_939 } });
    paced.r.attacked(NAME, 'hit');
    paced.r.attacked('Nobody', 'hit');
    expect(sanitizeClientUnheldAttacker(paced.events[0])).toMatchObject({ outcome: 'attacker_far', hidden: true, lastFrameMs: 1004, maxFrameMs: 1900, slowPart: 'agent', slowPartMs: 1870, pageLagMs: 47_939 });
    expect(sanitizeClientUnheldAttacker({ ...paced.events[0], slowPart: 'a b;' })).toMatchObject({ slowPart: null });
    expect(paced.events[1]).not.toHaveProperty('maxFrameMs');
    expect(kept).not.toHaveProperty('maxFrameMs');
    expect(sanitizeClientUnheldAttacker({ ...events[0], evidence: 'x', drawnM: -4, heldM: 'a', placements: 1.5, dzM: 1e9 })).toMatchObject({ evidence: null, drawnM: null, heldM: null, placements: null, dzM: null });
    expect(sanitizeClientUnheldAttacker({ ...events[0], outcome: 'attacker_unheld' })).not.toHaveProperty('drawnM');
    vi.restoreAllMocks();
    const cfg = resolveBridgeConfig([], { BRIDGE_SERVERS_URL: 'none', BRIDGE_SERVERS_CACHE: 'none' });
    cfg.wsPort = 0;
    const logs: Array<[string, Record<string, unknown>]> = [];
    const bridge = createBridgeServer(cfg, { log: (_l, event, f) => { logs.push([event, f ?? {}]); } });
    const port = await bridge.listen();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/client-preworld`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(events[0]) });
      expect(res.status).toBe(204);
      expect(logs.find((l) => l[0] === 'client_world')?.[1]).toMatchObject({ outcome: 'attacker_far', evidence: 'held', placements: 0, holdMaxM: 50, drawnM: events[0].drawnM });
    } finally { await bridge.shutdown(); }
  });
});

// Prod 2026-12-26 18:51Z, AC1999: three drudges hit a player while the client held one of each name out of its room's
// sight. A blow through a wall (the server judges distance alone) and a wrong idea of the player's own room read alike
// without the hidden one's place.
describe('TELEM.attacker-lost-place', () => {
  const hide = (w: ReturnType<typeof creatureWorld>) => w.som.updateObjectMaint(() => false, 1);

  it('says where the nearest hidden one of the name is, when none is live', () => {
    const w = creatureWorld();
    w.spawn(MOB, 60);
    w.spawn(MOB + 1, 87);
    hide(w);
    w.tick(2);
    const { r, events } = reporter(w);
    expect(r.attacked(NAME, 'hit')).toBe(true);
    expect(events[0]).toMatchObject({ outcome: 'attacker_unheld', lost: 2, lostM: 3, lostDzM: 0, lostCell: 'a9b40017' });
    expect(events[0].lostPlacedMs).toBeGreaterThanOrEqual(1_900);
    expect(sanitizeClientUnheldAttacker(events[0])).toMatchObject({ lostM: 3, lostDzM: 0, lostCell: 'a9b40017', lostPlacedMs: events[0].lostPlacedMs });
  });

  it('says whether that one throws: a missile lands after the player has rounded a corner', () => {
    const w = creatureWorld();
    const o = w.spawn(MOB, 60);
    w.som.createObject({ ...(o.createData as CreateObjectData), guid: 0x80000999, name: 'Shuriken', itemType: 0x100, wielderId: MOB });
    w.som.updateObjectMaint(() => false, 1);
    const { r, events } = reporter(w);
    r.attacked(NAME, 'hit');
    expect(events[0]).toMatchObject({ lostM: 30, lostShoots: true });
    expect(sanitizeClientUnheldAttacker(events[0])).toMatchObject({ lostShoots: true });
    const melee = creatureWorld();
    melee.spawn(MOB, 60);
    hide(melee);
    const again = reporter(melee);
    again.r.attacked(NAME, 'hit');
    expect(again.events[0]).toMatchObject({ lostShoots: false });
  });

  it('beside the live far one too', () => {
    const w = creatureWorld();
    w.spawn(MOB, 88);
    hide(w);
    w.spawn(MOB + 1, 10);
    const { r, events } = reporter(w);
    expect(r.attacked(NAME, 'hit')).toBe(true);
    expect(events[0]).toMatchObject({ outcome: 'attacker_far', drawnM: 80, lost: 1, lostM: 2 });
  });

  it('null when none is hidden; a bad or missing field never fails the event', () => {
    const w = creatureWorld();
    w.spawn(MOB, 10);
    const { r, events } = reporter(w);
    r.attacked(NAME, 'hit');
    expect(events[0]).toMatchObject({ lost: 0, lostM: null, lostDzM: null, lostCell: null, lostPlacedMs: null });
    expect(sanitizeClientUnheldAttacker({ ...events[0], lostM: -2, lostCell: 'room', lostPlacedMs: 'x' })).toMatchObject({ lostM: null, lostCell: null, lostPlacedMs: null });
    const { lostM: _m, ...older } = events[0];
    expect(sanitizeClientUnheldAttacker(older)).not.toHaveProperty('lostCell');
  });
});
