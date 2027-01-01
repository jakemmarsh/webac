/**
 * BUG.agent-server-walk-through-portal. Two ways an agent's action by Portal to Arwic (Town Network, 0x00070163) took a
 * body through it:
 * - a Player Killer's walk (ac_walk_to or ac_loot, JawnTide 2027-01-01, a build before 68b922120): the agent slowed to a walk
 *   and told the server nothing, so the server's own copy of the body (ACE Player_Tick.cs FastTick) ran on into the portal;
 * - the server's walk to what a request names (Player.CreateMoveToChain, Player_Move.cs: a straight line, no key held, so
 *   the portal sentinel has nothing to let go of), ended UseRadius from it between the two bodies' edges
 *   (Position.CylinderDistance): 3.36 m, centre to centre, for a player's corpse, 1.4 m for a thing on the floor.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, type AgentHost } from '../packages/renderer/src/agent/AgentApi.ts';
import { serverWalkThreat, standSpot, type AvoidDisk } from '../packages/renderer/src/agent/portalAvoid.ts';
import type { AgentItem, AgentResult } from '../packages/renderer/src/agent/types.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';
import type { DungeonNav } from './_harness/dungeonNav.ts';
import { DungeonHost } from './_harness/dungeonWalk.ts';
import { ServerCopy } from './_harness/serverCopy.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const PORTAL_BITS = { itemType: 0x10000, objectDescFlags: 0x40000 };
const P = 0x7000707d, THING = 0x80000c0e, KIT = 0x80001000;
/** A human body's radius (Setup 0x02000001), a player's corpse's too. */
const BODY_M = 0.6788225;
/** The client's answer for a Use's range (ACE's cylinder distance), for an object `r` in radius. */
const ranges = (h: FakeHost, r: (g: number) => number): NonNullable<AgentHost['useRange']> => (g) => {
  const o = h.objs.get(g);
  return o?.cell ? { radius: h.useRadii.get(g) ?? 0.6, distance: Math.hypot(o.x - h.me.x, o.y - h.me.y) - BODY_M - r(g) } : null;
};
/** Where a stock portal's sphere (1.357 m) meets the player's (0.48 m). */
const TOUCH_M = 1.84;

describe('the line the server walks', () => {
  const disk = (x: number, y: number, r = 2.55): AvoidDisk => ({ x, y, z: 0, r });
  it('through a portal on the way, not one past its end, beside it or on another floor; none when in reach already', () => {
    const me = { x: 0, y: 0, z: 0 }, to = { x: 0, y: 10 };
    expect(serverWalkThreat(me, to, 2, [disk(1, 5)])).not.toBeNull();
    expect(serverWalkThreat(me, to, 2, [disk(0, 12)])).toBeNull();
    expect(serverWalkThreat(me, to, 2, [disk(3, 5)])).toBeNull();
    expect(serverWalkThreat(me, to, 2, [{ ...disk(1, 5), z: 6 }])).toBeNull();
    expect(serverWalkThreat(me, { x: 0, y: 1.9 }, 2, [disk(0, 3)])).toBeNull();
  });
  it('a stand spot is in reach, outside the portal, nearest first; none when the portal covers the reach', () => {
    const keep = [disk(0, 0, 2.72)], touch = [disk(0, 0)];
    const p = standSpot({ x: 0, y: 1.7, z: 0 }, 2.6, { x: 0, y: -10 }, keep, touch, () => true)!;
    expect(Math.hypot(p.x, p.y)).toBeGreaterThan(2.72);
    expect(Math.hypot(p.x, p.y - 1.7)).toBeLessThanOrEqual(2.6);
    expect(standSpot({ x: 0, y: 1.7, z: 0 }, 2.6, { x: 0, y: -10 }, keep, touch, (q) => q.y < 0)).toBeNull();
  });
});

/** Open ground, and a server that walks the body straight to what a request names, as ACE does. */
class ServerWalkHost extends FakeHost {
  through = false;
  /** Requests carried out once the server's walk was within reach. */
  done = 0;
  /** The object's own radius (a thing on the floor 0.1, a body 0.68). */
  size = BODY_M;
  override get useRange(): AgentHost['useRange'] { return ranges(this, () => this.size); }
  private walk: { guid: number; stop: number } | null = null;
  constructor() {
    super();
    this.wall = () => false;
    this.objectReach = (g) => (classifyPortal(this, g) ? 1.92 : 0);
    const ask = (g: number): boolean => { if (this.objs.get(g)?.cell) this.walk = { guid: g, stop: classifyPortal(this, g) ? 0 : BODY_M + this.size + (this.useRadii.get(g) ?? 0.6) }; return true; };
    this.use = (g) => { this.sent.push(`use ${g.toString(16)}`); return ask(g); };
    this.pickUp = (g) => { this.sent.push(`pickup ${g.toString(16)}`); return ask(g); };
    this.give = (t) => { this.sent.push('give'); return ask(t); };
    this.useWithTarget = (_s, t) => { this.sent.push('usewith'); return ask(t); };
    this.swearAllegiance = () => { this.sent.push('swear'); ask(this.target!); return null; };
    this.busy = () => this.walk !== null;
  }
  override physics(ms: number): void {
    for (let i = 0; i < 6; i++) {
      if (this.keys.size) { this.walk = null; super.physics(ms / 6); }
      else if (this.walk) {
        const o = this.objs.get(this.walk.guid)!, dx = o.x - this.me.x, dy = o.y - this.me.y, d = Math.hypot(dx, dy);
        if (d <= this.walk.stop) {
          this.done++;
          if (this.sent[this.sent.length - 1]!.startsWith('use ')) this.container = { guid: this.walk.guid, items: [] };
          this.walk = null;
        } else { const m = Math.min(d, (8 * ms) / 6000); this.me.x += (dx / d) * m; this.me.y += (dy / d) * m; }
      }
      for (const o of this.objs.values()) if (classifyPortal(this, o.guid) && Math.hypot(o.x - this.me.x, o.y - this.me.y) < TOUCH_M) this.through = true;
    }
  }
}
function classifyPortal(h: FakeHost, g: number): boolean { return ((h.objs.get(g)?.objectDescFlags ?? 0) & 0x40000) !== 0; }

const ITEM: AgentItem = { guid: KIT, name: 'Trade Note', stack: 1, where: 'pack' } as unknown as AgentItem;
type Act = { name: string; at: { itemType: number; objectDescFlags?: number }; radius: number; size?: number; go: (api: AgentApi) => Promise<AgentResult> };
const ACTS: Act[] = [
  { name: 'loot', at: { itemType: 0x200, objectDescFlags: 0x2000 }, radius: 2, go: (a) => a.loot(THING, null) },
  { name: 'use (a chest)', at: { itemType: 0x200 }, radius: 2, go: (a) => a.use(THING) },
  { name: 'use (a vendor)', at: { itemType: 0x10, objectDescFlags: 0x200 }, radius: 3, go: (a) => a.use(THING) },
  { name: 'use (a lifestone)', at: { itemType: 0x10000000, objectDescFlags: 0x4000 }, radius: 2, go: (a) => a.use(THING) },
  { name: 'pick_up', at: { itemType: 0x1 }, radius: 0.6, size: 0.1, go: (a) => a.pickUp(THING) },
  { name: 'give', at: { itemType: 0x10, objectDescFlags: 0x8 }, radius: 0.6, go: (a) => a.give(KIT, THING, null) },
  { name: 'use_on', at: { itemType: 0x10, objectDescFlags: 0x8 }, radius: 0.6, go: (a) => a.useOnReported(KIT, THING) },
  { name: 'the macro\'s use of a kit on a fellow', at: { itemType: 0x10, objectDescFlags: 0x8 }, radius: 0.6, go: (a) => a.useCarried(KIT, THING) },
  { name: 'swear allegiance', at: { itemType: 0x10, objectDescFlags: 0x8 }, radius: 0.6, go: (a) => a.swearAllegiance(THING) },
];

describe('an action the server walks you to, with a portal by what it names', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => vi.useRealTimers());
  const act = async (a: Act, from: { x: number; y: number }, to: { x: number; y: number }, portals: Array<{ x: number; y: number }>): Promise<{ h: ServerWalkHost; r: AgentResult | null; asked: number }> => {
    const h = new ServerWalkHost(), api = new AgentApi(h);
    h.me.x = from.x; h.me.y = from.y;
    h.inv = [ITEM];
    h.add({ guid: THING, name: 'Thing', ...a.at, ...to });
    h.useRadii.set(THING, a.radius);
    h.size = a.size ?? BODY_M;
    portals.forEach((p, i) => h.add({ guid: P + i, name: 'Portal to Arwic', ...PORTAL_BITS, ...p }));
    let r: AgentResult | null = null;
    void a.go(api).then((x) => { r = x; });
    for (let t = 0; t < 60_000 && !(r && !h.busy()) && !h.done; t += 100) { run(api, h, 100); await vi.advanceTimersByTimeAsync(0); }
    return { h, r, asked: h.sent.filter((s) => /^(use|pickup|give|swear)/.test(s)).length };
  };
  const ring = (c: { x: number; y: number }, r: number, n: number): Array<{ x: number; y: number }> =>
    Array.from({ length: n }, (_, i) => ({ x: c.x + r * Math.sin((i * 2 * Math.PI) / n), y: c.y + r * Math.cos((i * 2 * Math.PI) / n) }));
  const C = { x: 80, y: 60 };

  it.each(ACTS.map((a) => [a.name, a] as const))('%s: never through the portal, and done all the same, from every side', async (_n, a) => {
    for (const off of [1.7, 3]) for (const from of [...ring(C, 9, 8), ...ring(C, 4.5, 8)]) {
      const { h, r } = await act(a, from, { x: C.x + 0.3, y: C.y + off }, [C]);
      const where = `${off} m N of it, from (${from.x.toFixed(1)}, ${from.y.toFixed(1)}): ${r?.message ?? ''}`;
      expect(h.through, where).toBe(false);
      expect(h.done, where).toBe(1);
    }
  }, 120_000);

  it('an object in the middle of the portal: refused at once, naming the portal and how near it is, nothing sent', async () => {
    for (const a of ACTS.filter((x) => x.radius < 2)) {
      const { h, r, asked } = await act(a, { x: 80, y: 50 }, { x: 80, y: 60.2 }, [C]);
      expect(asked, a.name).toBe(0);
      expect(h.through, a.name).toBe(false);
      expect(r, a.name).toMatchObject({ ok: false });
      expect(r!.message, a.name).toMatch(/nothing was sent: Thing #80000c0e is 0\.2 m from Portal to Arwic #7000707d \(a portal, 10\.0 m N of you\)/);
    }
  });

  it('a kit by a call that cannot walk (useOn) is not sent through the portal either', () => {
    const h = new ServerWalkHost(), api = new AgentApi(h);
    h.me.x = 80; h.me.y = 50; h.inv = [ITEM];
    h.add({ guid: THING, name: 'Thing', itemType: 0x10, objectDescFlags: 0x8, x: 80, y: 68 });
    expect(api.useOn(KIT, THING).ok).toBe(true);
    h.add({ guid: P, name: 'Portal to Arwic', ...PORTAL_BITS, ...C });
    expect(api.useOn(KIT, THING)).toMatchObject({ ok: false, message: expect.stringMatching(/Portal to Arwic #7000707d/) });
    expect(h.sent).toEqual(['usewith']);
  });

  describe('the inverse: no detour, no refusal', () => {
    it.each([['5 m beside the line', { x: 85, y: 55 }], ['behind what is used, past the walk\'s end', { x: 80, y: 65.5 }]])('a portal %s: the Use goes at once from where you stand', async (_n, p) => {
      const h = new ServerWalkHost(), api = new AgentApi(h);
      h.me.x = 80; h.me.y = 52;
      h.add({ guid: THING, name: 'Shopkeeper', itemType: 0x10, objectDescFlags: 0x200, ...C });
      h.useRadii.set(THING, 2);
      h.add({ guid: P, name: 'Portal to Arwic', ...PORTAL_BITS, ...p });
      void api.use(THING);
      let pressed = false;
      for (let t = 0; t < 10_000 && !h.done; t += 100) { run(api, h, 100); pressed ||= h.keys.size > 0; await vi.advanceTimersByTimeAsync(0); }
      expect(h.sent).toEqual(['use 80000c0e']);
      expect(pressed).toBe(false);
      expect(h.through).toBe(false);
    });
    it('a door with a portal 1 m behind it: used from where you stand', async () => {
      const h = new ServerWalkHost(), api = new AgentApi(h);
      h.me.x = 80; h.me.y = 52;
      h.add({ guid: THING, name: 'Door', itemType: 0x80, objectDescFlags: 0x1000, ...C });
      h.useRadii.set(THING, 2); // weenie 412
      h.add({ guid: P, name: 'Portal to Arwic', ...PORTAL_BITS, x: 80, y: 61 });
      void api.use(THING);
      for (let t = 0; t < 10_000 && !h.done; t += 100) { run(api, h, 100); await vi.advanceTimersByTimeAsync(0); }
      expect(h.done).toBe(1);
      expect(h.through).toBe(false);
    });
    it('in the middle of a ring of seven portals (0xABB1): looted from inside and from outside it', async () => {
      const around = ring(C, 6.5, 7);
      for (const from of [{ x: 80, y: 58 }, { x: 80, y: 72 }, { x: 68, y: 56 }]) {
        const { h, r } = await act(ACTS[0]!, from, C, around);
        expect(h.through, r?.message).toBe(false);
        expect(h.done, r?.message).toBe(1);
      }
    });
    it('a portal used on purpose is walked into, its duplicate on the spot no bar', async () => {
      const h = new ServerWalkHost(), api = new AgentApi(h);
      h.me.x = 80; h.me.y = 50;
      h.add({ guid: P, name: 'Portal to Arwic', ...PORTAL_BITS, ...C });
      h.add({ guid: P + 1, name: 'Portal to Arwic', ...PORTAL_BITS, ...C });
      void api.use(P);
      for (let t = 0; t < 20_000 && !h.through; t += 100) { run(api, h, 100); await vi.advanceTimersByTimeAsync(0); }
      expect(h.through).toBe(true);
    });
  });
});

describe('a melee target within 4 m with a portal between', () => {
  const FOE = 0x80002cff;
  const fight = (server: 'ace' | 'gdle'): { h: FakeHost; r: AgentResult } => {
    vi.useFakeTimers();
    const h = new FakeHost();
    h.fallFamily = server;
    h.me.combatMode = 'melee';
    h.objectReach = (g) => (g === P ? 1 : 0);
    h.lineOfFire = (() => ({ blockedAt: null })) as unknown as FakeHost['lineOfFire'];
    h.add({ guid: FOE, name: 'Dread', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 23.8, level: 5 });
    h.add({ guid: P, name: 'Surface', ...PORTAL_BITS, x: 80.9, y: 22.3 });
    const api = new AgentApi(h);
    const r = api.attack(FOE) as AgentResult;
    run(api, h, 600);
    vi.useRealTimers();
    return { h, r };
  };
  // ACE swings from there (Player_Melee.cs: StickyDistance 4 m); GDLE and AC1999 walk you to 1 m first (AttackEventData.cpp).
  it('ACE: swings at once', () => { expect(fight('ace').h.sent.some((s) => s.startsWith('attack'))).toBe(true); });
  it('GDLE / AC1999: not sent', () => { const { h, r } = fight('gdle'); expect(h.sent.filter((s) => s.startsWith('attack')), r.message).toEqual([]); });
});

const AX = 86.8562, AY = -39.9966;
describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('the Town Network\'s Arwic alcove (0x00070163, end-of-retail cell DAT)', () => {
  let nav: DungeonNav;
  beforeAll(async () => {
    const { dungeonNav } = await import('./_harness/dungeonNav.ts');
    nav = await dungeonNav(0x00070000, { bodySpeed: 11 } as Parameters<typeof dungeonNav>[1]);
  }, 200_000);
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
  afterEach(() => vi.useRealTimers());

  /** Two ac_loot calls, as the report's, on a corpse 1.45 m from the portal at `deg`, from the middle of the Network. */
  const lootTwice = async (deg: number): Promise<Array<{ message: string; ms: number; closest: number; sent: number; opened: boolean }>> => {
    const h = new DungeonHost(nav, { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) }, 0x00070000, { rooms: true });
    h.objectReach = (g) => (g === THING ? BODY_M : 1.92);
    Object.defineProperty(h, 'useRange', { value: ranges(h, (g) => (g === THING ? BODY_M : 1.92)) });
    h.useRadii.set(THING, 2); // weenie 21, Corpse
    h.add({ guid: P, name: 'Portal to Arwic', cell: 0x00070163, x: AX, y: AY, z: -0.063, ...PORTAL_BITS });
    h.add({ guid: 0x7000707c, name: 'Portal to Rithwic', cell: 0x00070162, x: 86.2406, y: -30, z: -0.063, ...PORTAL_BITS });
    const c = { x: AX + 1.45 * Math.sin((deg * Math.PI) / 180), y: AY + 1.45 * Math.cos((deg * Math.PI) / 180) };
    h.add({ guid: THING, name: 'Corpse of Claude', cell: 0x00070163, ...c, z: 0, itemType: 0x200, objectDescFlags: 0x2000 });
    // The server's walk: DungeonHost's own (straight, sliding along walls), for a corpse too, looked at 60 times a second.
    const s = h as unknown as { pendingUse: { guid: number; at: number } | null; serverUseStep(): void };
    s.serverUseStep = () => {};
    let closest = Infinity;
    const body = h.physics.bind(h);
    h.use = () => { h.sent.push('use'); s.pendingUse = { guid: THING, at: h.t }; return true; };
    h.physics = (ms) => {
      for (let i = 0; i < 6; i++) {
        if (s.pendingUse && Math.hypot(c.x - h.me.x, c.y - h.me.y) <= 2 + 2 * BODY_M) { s.pendingUse = null; h.container = { guid: THING, items: [] }; }
        body(ms / 6);
        closest = Math.min(closest, Math.hypot(h.me.x - AX, h.me.y - AY));
      }
    };
    const out = [];
    for (let n = 0; n < 2; n++) {
      const t0 = h.t, at = n ? { cell: h.me.cell, x: h.me.x, y: h.me.y, z: h.me.z } : { cell: 0x00070146, x: 70.5, y: -92, z: 0 };
      closest = Infinity; h.sent.length = 0; h.container = null;
      const r = await h.run(at.cell, at, (api) => api.loot(THING, null), { maxMs: 90_000 });
      out.push({ message: r.message, ms: h.t - t0, closest, sent: h.sent.length, opened: !!h.container });
      s.pendingUse = null;
    }
    h.dispose();
    return out;
  };

  it.each([0, 45, 135, 180, 200, 225, 250, 270, 290, 315, 340])('a corpse at %d° of the portal, in reach from the room: opened both times, clear of the portal', async (deg) => {
    for (const c of await lootTwice(deg)) {
      expect(c.opened, c.message).toBe(true);
      expect(c.closest).toBeGreaterThan(2.4);
      expect(c.ms).toBeLessThan(12_000);
    }
  }, 60_000);
  it.each([90])('a corpse behind it (%d°): refused at once both times, naming the portal, nothing sent', async (deg) => {
    for (const c of await lootTwice(deg)) {
      expect(c.sent, c.message).toBe(0);
      expect(c.closest).toBeGreaterThan(TOUCH_M);
      expect(c.ms).toBeLessThan(1000);
      expect(c.message).toMatch(/^Corpse of Claude not looted: nothing was sent: Corpse of Claude #80000c0e is 1\.[45] m from Portal to Arwic #7000707d/);
    }
  }, 60_000);

  /** A Player Killer's ac_walk_to a corpse behind the portal, the server running its own copy of the body. */
  const asPk = async (corpse: { x: number; y: number }, from: { cell: number; x: number; y: number }, pace: boolean): Promise<{ sc: ServerCopy; message: string; used: number }> => {
    const h = new DungeonHost(nav, { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) }, 0x00070000, { rooms: true });
    h.objectReach = (g) => (g === THING ? BODY_M : 1.92);
    h.useRadii.set(THING, 2);
    Object.defineProperty(h, 'useRange', { value: ranges(h, (g) => (g === THING ? BODY_M : 1.92)) });
    h.add({ guid: P, name: 'Portal to Arwic', cell: 0x00070163, x: AX, y: AY, z: -0.063, ...PORTAL_BITS });
    h.add({ guid: THING, name: 'Corpse of Claude', cell: 0x00070163, ...corpse, z: 0, itemType: 0x200, objectDescFlags: 0x2000 });
    h.use = () => { h.sent.push('use'); return true; };
    const sc = new ServerCopy(h, nav, { x: AX, y: 7 * 192 + AY, z: -0.063, touch: TOUCH_M, to: { cell: 0xc6a90009, x: 30, y: 10, z: 42 } }, () => 80, pace);
    const r = await h.run(from.cell, { ...from, z: 0 }, (api) => api.walkTo(THING, { within: 3 }), { maxMs: 12_000 });
    h.dispose();
    return { sc, message: r.message, used: h.sent.filter((x) => x === 'use').length };
  };
  const BEHIND = { x: 88, y: -40 }, HALL = { cell: 0x00070154, x: 78.3, y: -40 };
  it('a PK\'s walk to a corpse behind it: the server\'s copy of the body stays out too', async () => {
    const { sc, message } = await asPk(BEHIND, HALL, true);
    expect(sc.teleported, message).toBe(false);
    expect(sc.copyMin).toBeGreaterThan(TOUCH_M);
  }, 120_000);
  it('the control: with no word of the slow-down (the reported build) that copy runs into it, the body 5 m off and no Use sent', async () => {
    const { sc, message } = await asPk(BEHIND, HALL, false);
    expect(sc.teleported, message).toBe(true);
    expect(sc.bodyMin).toBeGreaterThan(4);
  }, 120_000);

  /** ac_walk_to 0x0046023E (Yanshi Lower Undermine), as traced live: from (305.7, -369.2), the portal at the cell's middle. */
  const undermine = async (pace: boolean): Promise<{ sc: ServerCopy; message: string }> => {
    const { dungeonNav } = await import('./_harness/dungeonNav.ts');
    const mine = await dungeonNav(0x00460000, { bodySpeed: 12.4, statics: true });
    const h = new DungeonHost(mine, { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) }, 0x00460000, { rooms: true });
    h.objectReach = () => 1.92;
    h.add({ guid: 0x70046017, name: 'Yanshi Upper Undermine', cell: 0x0046023e, x: 324, y: -370, z: 11.937, ...PORTAL_BITS });
    const sc = new ServerCopy(h, mine, { x: 324, y: 0x46 * 192 - 370, z: 11.937, touch: TOUCH_M, to: { cell: 0xc6a90009, x: 30, y: 10, z: 42 } }, () => 80, pace);
    const r = await h.run(0x0046023d, { x: 305.7, y: -369.2, z: 12 }, (api) => api.walkTo(0x0046023e, {}), { maxMs: 60_000 });
    h.dispose();
    return { sc, message: r.message };
  };
  it('a PK\'s walk to a cell with a portal in its middle (Undermine 0x0046023E): arrives, the copy clear of it', async () => {
    const { sc, message } = await undermine(true);
    expect(message).toMatch(/^arrived/);
    expect(sc.copyMin).toBeGreaterThan(4);
  }, 120_000);
  it('the control: with no word of the slow-down it goes through, the body 6 m short, as traced', async () => {
    const { sc } = await undermine(false);
    expect(sc.teleported).toBe(true);
    expect(sc.bodyMin).toBeGreaterThan(6);
  }, 120_000);
});
