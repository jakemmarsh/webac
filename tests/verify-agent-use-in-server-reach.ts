/**
 * An action whose own walk falls short still goes when the server would take it from there, and only then
 * (AgentApi.serverReach / orFromHere). Fort Tethana, 2026-12-24: the Sentry (ACE weenie 24493, UseRadius 20) stood 3.1 m
 * off and 4 m up on the wall walk; ac_use walked 96 m, said "couldn't reach" and sent nothing, while a plain Use from
 * that spot opened the gate. ACE Player_Move.cs CreateMoveToChain asks WorldObject_Use.cs IsWithinUseRadiusOf
 * (Position.CylinderDistance, height included, no line of sight) before it moves you at all; GDLE and the AC1999 server
 * ask CUseEventData::InUseRange, with 1.0 m for a give or a use-with-target. And what may open a gate no hand opens: the
 * NPCs near it, said as a possibility. Driven through the real AgentApi on the fake host.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { bodyCylinderDistance } from '../packages/renderer/src/world/ObjectRangeChecks.ts';
import { USEABLE_NO } from '../packages/renderer/src/input/UseObject.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const SENTRY = 0x72581050;
const GATE = 0x72581042;
const LEVER = 0x72581044;
const KIT = 0x80006002;
const REMOTE = 32; // ItemUseable Remote, as the Sentry's

async function settle<T>(api: AgentApi, host: FakeHost, p: Promise<T>, ms = 240_000): Promise<T> {
  let out: T | undefined;
  let done = false;
  void p.then((x) => { out = x; done = true; });
  for (let t = 0; t < ms && !done; t += 100) { run(api, host, 100); for (let i = 0; i < 6; i++) await Promise.resolve(); }
  expect(done).toBe(true);
  return out as T;
}

describe('an action goes from where you stand when the server reaches its target', () => {
  let host: FakeHost;
  let api: AgentApi;
  let sentFrom: number[];
  const dist = (g: number): number => { const o = host.objs.get(g)!; return Math.hypot(o.x - host.me.x, o.y - host.me.y); };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    api = new AgentApi(host);
    sentFrom = [];
    host.me.y = 3;
    // A closed fort round (80, 40): its south wall's face is at y 37.
    host.wall = (x, y) => Math.abs(x - 80) < 5 && y > 37 && y < 45;
    host.use = (g: number) => {
      host.sent.push(`use ${g.toString(16)}`);
      sentFrom.push(dist(g));
      if (g === SENTRY) api.pushChat('Fort Tethana Sentry tells you, "You may pass through the gate."', 0x03);
      return true;
    };
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  const sentry = (o: Record<string, unknown> = {}) => host.add({ guid: SENTRY, name: 'Fort Tethana Sentry', itemType: 0x10, useability: REMOTE, x: 80, y: 40, z: 98, ...o });

  it('the walk stops at the wall, 3 m below him: the Use goes from there, and the answer says why', async () => {
    sentry();
    host.useRadii.set(SENTRY, 20);
    const r = await settle(api, host, api.use(SENTRY));
    expect(host.sent).toEqual([`use ${SENTRY.toString(16)}`]);
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/You may pass through the gate/);
    expect(r.message).toMatch(/the walk up to it fell short .* its use radius is 20\.0 m\), so it went from there/);
  });

  it('within his reach already, wall between: no walk at all, and 15 m off is no failure', async () => {
    sentry();
    host.useRadii.set(SENTRY, 20);
    host.me.y = 25;
    const r = await settle(api, host, api.use(SENTRY));
    expect(sentFrom).toEqual([15]);
    expect(r.ok).toBe(true);
    expect(r.message).not.toMatch(/didn't arrive/);
  });

  it('out of reach where the walk stops (UseRadius 3): nothing is sent, as before', async () => {
    sentry();
    host.useRadii.set(SENTRY, 3);
    const r = await settle(api, host, api.use(SENTRY));
    expect(host.sent).toEqual([]);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/^couldn't reach Fort Tethana Sentry/);
  });

  it('height counts as ACE counts it: 3 m off on the flat is in a 5 m radius, 12 m up is not', async () => {
    host.useRadii.set(SENTRY, 5);
    sentry({ z: 94 });
    expect((await settle(api, host, api.use(SENTRY))).ok).toBe(true);
    host.sent.length = 0;
    host.me.y = 3;
    sentry({ z: 106 });
    expect((await settle(api, host, api.use(SENTRY))).ok).toBe(false);
    expect(host.sent).toEqual([]);
  });

  it('a host that knows no use radius: nothing is sent, as before', async () => {
    sentry();
    const r = await settle(api, host, api.use(SENTRY));
    expect(host.sent).toEqual([]);
    expect(r.ok).toBe(false);
  });

  it('a walk another order replaced sends no Use, though the target is in reach by then', async () => {
    sentry();
    host.useRadii.set(SENTRY, 34);
    host.me.y = 3; // 37 m off: out of reach, so it walks
    const p = api.use(SENTRY);
    for (let t = 0; t < 3000; t += 100) { run(api, host, 100); await Promise.resolve(); }
    expect(dist(SENTRY)).toBeLessThan(33);
    api.stopMoving();
    const r = await settle(api, host, p);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/interrupted/);
    expect(host.sent).toEqual([]);
  });

  it('a portal, a lifestone, a door and a monster are walked up to as before, whatever their radius', async () => {
    const kinds: Array<[string, Record<string, unknown>]> = [
      ['Portal', { objectDescFlags: 0x40000, itemType: 0x10000 }],
      ['Life Stone', { objectDescFlags: 0x4000, itemType: 0x10000000 }],
      ['Door', { objectDescFlags: 0x1000, itemType: 0x80 }],
      ['Drudge', { objectDescFlags: 0x10, itemType: 0x10 }],
    ];
    for (const [name, o] of kinds) {
      host.objs.clear();
      host.sent.length = 0;
      host.me.y = 3;
      host.add({ guid: SENTRY, name, x: 80, y: 40, z: 98, ...o });
      host.useRadii.set(SENTRY, 20);
      const r = await settle(api, host, api.use(SENTRY));
      expect(host.sent, name).toEqual([]);
      expect(r.ok, name).toBe(false);
    }
  }, 60_000);

  it('use_on and give go from reach too on ACE; GDLE and AC1999 reach 1 m for them', async () => {
    host.inv = [{ guid: KIT, name: 'Token', stack: 1 } as never];
    sentry();
    host.useRadii.set(SENTRY, 20);
    await settle(api, host, api.useOnReported(KIT, SENTRY));
    expect(host.sent).toEqual([`usewith ${KIT.toString(16)} ${SENTRY.toString(16)}`]);
    host.sent.length = 0;
    host.me.y = 3;
    const g = await settle(api, host, api.give(KIT, SENTRY, null));
    expect(host.sent, g.message).toContain(`give ${KIT.toString(16)} to ${SENTRY.toString(16)} x1`);
    host.fallFamily = 'gdle';
    host.sent.length = 0;
    host.me.y = 3;
    expect((await settle(api, host, api.useOnReported(KIT, SENTRY))).ok).toBe(false);
    host.me.y = 3;
    expect((await settle(api, host, api.give(KIT, SENTRY, null))).ok).toBe(false);
    expect(host.sent).toEqual([]);
    // Their plain Use goes by the UseRadius, as ACE's does.
    host.me.y = 3;
    expect((await settle(api, host, api.use(SENTRY))).ok).toBe(true);
  }, 60_000);

  it('a pick-up and a loot go from reach too; out of it nothing is sent', async () => {
    const ITEM = 0x80006003, CORPSE = 0x80006004;
    host.add({ guid: ITEM, name: 'Apple', itemType: 0x20, x: 80, y: 41 });
    host.add({ guid: CORPSE, name: 'Corpse of Drudge', itemType: 0x200, objectDescFlags: 0x2000, x: 80, y: 41 });
    for (const [radius, sent] of [[5, true], [0.6, false]] as const) {
      host.useRadii.set(ITEM, radius).set(CORPSE, radius);
      host.sent.length = 0;
      host.me.y = 3;
      await settle(api, host, api.pickUp(ITEM));
      expect(host.sent.includes(`pickup ${ITEM.toString(16)}`), `pick-up, radius ${radius}`).toBe(sent);
      host.me.y = 3;
      await settle(api, host, api.loot(CORPSE, null));
      expect(host.sent.includes(`use ${CORPSE.toString(16)}`), `loot, radius ${radius}`).toBe(sent);
    }
  }, 60_000);

  it('hit on the way without flee: the walk\'s stop is the answer, not a Use', async () => {
    sentry();
    host.useRadii.set(SENTRY, 30);
    const p = api.use(SENTRY);
    for (let t = 0; t < 20_000 && dist(SENTRY) > 28; t += 100) { run(api, host, 100); await Promise.resolve(); }
    host.me.health.current = 5;
    const r = await settle(api, host, p);
    expect(dist(SENTRY)).toBeGreaterThan(20);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/you're losing health \(5\/50\)/);
    expect(host.sent).toEqual([]);
  });

  it('the distance is ACE\'s Position.CylinderDistance: the 3D line less both radii, and the gap above your head', () => {
    const b = (x: number, y: number, z: number) => ({ x, y, z, radius: 0.3, height: 1.8 });
    expect(bodyCylinderDistance(b(3, 0, 0), b(0, 0, 0))).toBeCloseTo(2.4, 6);
    // 3.1 m off, 4 m up: reach √(3.1² + 4²) − 0.6, 2.2 m over your head.
    expect(bodyCylinderDistance(b(3.1, 4, 0), b(0, 0, 0))).toBeCloseTo(Math.hypot(Math.hypot(3.1, 4) - 0.6, 2.2), 6);
  });

  describe('a gate no hand opens', () => {
    beforeEach(() => {
      host.me.y = 28;
      host.add({ guid: GATE, name: 'Gate', objectDescFlags: 0x1000, physicsState: 0, useability: USEABLE_NO, x: 80, y: 37 });
      host.add({ guid: LEVER, name: 'Lever', itemType: 0x80, x: 80, y: 41 });
    });

    it('names the NPCs near it as a possibility, beside the lever', async () => {
      sentry();
      const r = await settle(api, host, api.use(GATE));
      expect(r.message).toMatch(/nearby: Lever #72581044/);
      expect(r.message).toMatch(/only a possibility: in view near it Fort Tethana Sentry #72581050 12 m N up 4 m \(ac_use one to try\)/);
      expect(host.sent).toEqual([]);
    });

    it('names none that is far from it, a vendor, a monster or unusable', async () => {
      sentry({ y: 80 });
      host.add({ guid: 0x101, name: 'Shopkeeper', itemType: 0x10, objectDescFlags: 0x200, x: 82, y: 36 });
      host.add({ guid: 0x102, name: 'Drudge', itemType: 0x10, objectDescFlags: 0x10, x: 78, y: 36 });
      host.add({ guid: 0x103, name: 'Statue', itemType: 0x10, useability: USEABLE_NO, x: 79, y: 36 });
      const r = await settle(api, host, api.use(GATE));
      expect(r.message).not.toMatch(/possibility|Sentry|Shopkeeper|Drudge|Statue/);
    });
  });
});
