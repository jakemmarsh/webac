/**
 * BUG.attacker-reach-while-running (2026-12-26): a monster chasing a runner stands beside where the server was last told
 * the player is (an AutonomousPosition or a MoveToState, about one a second), and hits from there. The client measured it
 * to where the player is drawn, so `attacker_far` fired and the agent was "hit by a … you can't see".
 *
 * Over the shipped MovementSync, SentPlaces, ServerObjectManager, UnheldAttackerReporter and AgentApi. The four cases are
 * a local ACE server's, a Direland Rat after a character at about 14 m/s.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, type AgentHostObject } from '../packages/renderer/src/agent/AgentApi.ts';
import { motionSigns } from '../packages/renderer/src/agent/motionSigns.ts';
import { MovementSync, type MovementState, type PlayerPosition } from '../packages/renderer/src/network/MovementSync.js';
import { serverFramePoint } from '../packages/renderer/src/telemetry/PortalUseReporter.js';
import { UnheldAttackerReporter, type UnheldAttackerEvent } from '../packages/renderer/src/telemetry/UnheldAttackerReporter.js';
import { swingFrom, swingReach } from '../packages/renderer/src/world/AttackReach.js';
import { SentPlaces } from '../packages/renderer/src/world/SentPlaces.js';
import { sanitizeClientUnheldAttacker } from '../services/ws-tcp-bridge/src/clientWorld.js';
import { FakeHost } from './_harness/agentFake.ts';
import { LB, ME, MOB, OTHER, X0, Y0, creatureWorld } from './_harness/creatureWorld.ts';

const NAME = 'Direland Rat', LINE = `You evaded ${NAME}!`;
beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

/** The player at y 90 of the world's landblock, 10 up; everything on one north-south line. */
function scene() {
  const host = new FakeHost();
  host.me.guid = ME;
  host.t = 1_000_000;
  const w = creatureWorld(() => host.t);
  const places = new SentPlaces(() => host.t);
  w.som.playerSentPlaces = () => places.recent();
  Object.assign(host.me, { cell: LB, x: 100, y: 90, z: 10 });
  Object.assign(host, { sentPlaces: () => places.recent(), wielded: () => [] });
  const api = new AgentApi(host);
  const events: UnheldAttackerEvent[] = [];
  const reporter = new UnheldAttackerReporter({
    endpoint: 'http://x/client-preworld', build: 'b1', trace: '0123456789abcdef', era: () => 'eor', server: () => 'local',
    census: (n) => w.som.attackerCensus(n), context: () => ({ cell: LB, parked: 0, revived: 0, sincePortalMs: null }),
    send: (_u, body) => { events.push(JSON.parse(body) as UnheldAttackerEvent); },
  });
  const sync = (): void => {
    for (const [guid, o] of w.som.getAllObjects()) host.objs.set(guid, { guid, name: o.name, itemType: 0x10, objectDescFlags: 0x10, level: 60, cell: LB, x: 100, y: o.worldZ - Y0, z: o.worldY, radius: o.collisionRadius, heardAt: o.serverPlaceAt, ...motionSigns(o) } as AgentHostObject);
  };
  return {
    host, w, places, api, events, sync,
    /** A rat `back` metres behind the player (negative: ahead). */
    rat: (back: number, guid = MOB, over: { radius?: number; z?: number } = {}) => {
      const o = w.spawn(guid, 90 - back, { name: NAME });
      if (over.radius) o.collisionRadius = over.radius;
      if (over.z) o.worldY = 10 + over.z;
      sync();
      return o;
    },
    /** A position sent `ago` ms before now, `back` metres behind where the player is drawn now. */
    sentAt: (...list: Array<[ago: number, back: number]>) => {
      const now = host.t;
      for (const [ago, back] of [...list].sort((a, b) => b[0] - a[0])) { host.t = now - ago; places.sent({ x: X0 + 100, y: Y0 + 90 - back, z: 10.005 }); }
      host.t = now;
    },
    hit: () => { sync(); api.pushChat(LINE, 0x15); return { far: reporter.attacked(NAME, 'evade'), on: [...api.attackersOfMe().keys()], unplaced: api.attackersUnplaced() }; },
  };
}
const placedBy = (guid: number) => ({ far: false, on: [guid], unplaced: [] });
const unseen = { far: true, on: [], unplaced: [{ name: NAME, count: 1 }] };

describe('measured on a local ACE: [ms ago at the swing motion, metres from the rat to the place sent]', () => {
  const CASES: Array<{ drawn: number; sent: Array<[number, number]> }> = [
    { drawn: 10.6, sent: [[988, 1.8], [1008, 1.0], [1927, 12.1]] },
    { drawn: 9.7, sent: [[528, 2.2], [727, 1.1]] },
    { drawn: 13.5, sent: [[841, 1.8], [1897, 13.9]] },
    { drawn: 26.1, sent: [[959, 12.1], [1015, 11.1], [2040, 1.6]] },
  ];
  for (const c of CASES) for (const late of [0, 367]) it(`drawn ${c.drawn} m off, the line ${late} ms after the motion`, () => {
    const s = scene();
    s.rat(c.drawn);
    s.sentAt(...c.sent.map(([ago, off]): [number, number] => [ago + late, c.drawn - off]));
    if (late) s.sentAt([50, 0]); // a newer one gone out meanwhile
    expect(s.hit()).toEqual(placedBy(MOB));
  });
  it('with nothing sent they read as they did', () => {
    for (const c of CASES) { const s = scene(); s.rat(c.drawn); expect(s.hit()).toEqual(unseen); vi.restoreAllMocks(); }
  });
});

describe('the other way round', () => {
  it('a place left over 3 s ago, or one before a teleport, says nothing', () => {
    const old = scene();
    old.rat(20);
    old.sentAt([3100, 20], [900, 5]);
    expect(old.hit()).toEqual(unseen);
    vi.restoreAllMocks();
    const ported = scene();
    ported.rat(20);
    ported.sentAt([900, 20]);
    ported.places.placed({ x: X0 + 100, y: Y0 + 90, z: 10 });
    expect(ported.hit()).toEqual(unseen);
    vi.restoreAllMocks();
    const relogged = scene();
    relogged.rat(20);
    relogged.sentAt([900, 20]);
    relogged.places.clear();
    expect(relogged.hit()).toEqual(unseen);
  });
  it('one of the name beside the player wins, though it aims at nobody and the other at the player', () => {
    const s = scene();
    s.rat(14);
    s.w.chase(ME);
    s.rat(-6, MOB + 1);
    s.sentAt([900, 14]);
    expect(s.hit()).toEqual(placedBy(MOB + 1));
  });
  it('of two beside the place left, the one after the player', () => {
    const s = scene();
    s.rat(14);
    s.w.chase(OTHER);
    s.rat(16, MOB + 1);
    s.w.chase(ME, MOB + 1);
    s.sentAt([900, 14]);
    expect(s.hit()).toEqual(placedBy(MOB + 1));
  });
  it('one beside neither, and one a storey over the place left, are not named', () => {
    const s = scene();
    s.rat(30);
    s.sentAt([900, 14]);
    expect(s.hit()).toEqual(unseen);
    vi.restoreAllMocks();
    const up = scene();
    up.rat(14, MOB, { z: 5 });
    up.sentAt([900, 14]);
    expect(up.hit()).toEqual(unseen);
  });
});

describe('a wide body', () => {
  it('reaches farther by what it is wider than 1.5 m; an ordinary one is as it was, an absurd one is capped', () => {
    for (const r of [undefined, 0, 0.5, 1.41, 1.5]) expect(swingReach(r)).toBe(8);
    expect(swingReach(9.9)).toBeCloseTo(16.4, 5);
    expect(swingReach(198)).toBe(16.5);
    const at = (y: number, radius?: number) => swingFrom({ x: 0, y, z: 0, radius }, { x: 0, y: 0, z: 0 }, []);
    expect(at(8)).toEqual({ from: 'drawn', dist: 8 });
    expect(at(8.1, 1.41)).toBeNull();
    expect(at(12, 9.9)).toEqual({ from: 'drawn', dist: 12 });
  });
  it('a Tremendous Monouga at 12 m is the attacker, a rat there is not', () => {
    const big = scene();
    big.rat(12, MOB, { radius: 9.9 });
    expect(big.hit()).toEqual(placedBy(MOB));
    vi.restoreAllMocks();
    const small = scene();
    small.rat(12);
    expect(small.hit()).toEqual(unseen);
  });
});

describe('SentPlaces, fed by MovementSync', () => {
  const STILL: MovementState = { forward: false, backward: false, turnLeft: false, turnRight: false, strafeLeft: false, strafeRight: false, running: true };
  const at = (x: number, y: number): PlayerPosition => ({ worldX: x, worldZ: y, groundY: 10, playerYaw: 0, landblock: 0, localX: 0, localY: 0, localZ: 0, inDungeon: false, onGround: true });
  it('takes both kinds of message, across a landblock line, and lets them go after 3 s but the newest', () => {
    let t = 1000, seq = 0;
    const places = new SentPlaces(() => t);
    const ms = new MovementSync({ sendMessage: () => {} } as never, () => ++seq);
    const kinds: string[] = [];
    ms.onPositionSent = (f) => { kinds.push(f.kind); places.sent(serverFramePoint(f.cellId, f.x, f.y, f.z)); };
    const line = 0xb5 * 192;
    ms.update(STILL, at(X0 + 100, line - 5), t);
    t += 500;
    ms.sendMovementEventNow({ ...STILL, forward: true }, at(X0 + 100, line - 2), t);
    t += 200;
    ms.update({ ...STILL, forward: true }, at(X0 + 100, line + 3), t);
    expect(kinds).toEqual(['ap', 'mts', 'ap']);
    const got = places.recent();
    expect(got.map((p) => [Math.round(p.y - line), p.agoMs])).toEqual([[3, 0], [-2, 200], [-5, 700]]);
    t += 2900;
    expect(places.recent()).toHaveLength(1);
    t += 60_000;
    expect(places.recent()).toEqual([expect.objectContaining({ agoMs: 62_900 })]);
  });
});

describe('the telemetry', () => {
  it('what is left says how far the nearest place sent is, its age, and the run since; the bridge keeps them', () => {
    const s = scene();
    s.rat(30);
    s.sentAt([1800, 19.96], [700, 9]);
    expect(s.hit().far).toBe(true);
    expect(s.events[0]).toMatchObject({ outcome: 'attacker_far', drawnM: 30, sentM: 10, sentMs: 1800, movedM: 20 });
    expect(sanitizeClientUnheldAttacker(s.events[0])).toMatchObject({ sentM: 10, sentMs: 1800, movedM: 20 });
    expect(sanitizeClientUnheldAttacker({ ...s.events[0], sentM: -1, sentMs: 'x', movedM: 'far' })).toMatchObject({ sentM: null, sentMs: null, movedM: null });
    vi.restoreAllMocks();
    const none = scene();
    none.rat(30);
    none.hit();
    expect(none.events[0]).toMatchObject({ sentM: null, sentMs: null, movedM: null });
  });
});
