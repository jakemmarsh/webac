/**
 * BUG.agent-walk-nook-npc (live gate, AC1999, 2026-12-07): after the vendor step the character stood in a shop's corner
 * pressed against the Merchant it had used. The step's probe (the movement collision alone) said SW 4.2 m open; walk_to
 * keeps round NPC bodies (npcBodyDisks), so "3.6m SW" said "no way on SW from here past 2 m (walls)" and, needing a
 * 4 m gain for any partial walk, moved 0 m. Now the agent API's probe is walk_to's own view (portals and NPC bodies as
 * walls; raw=true for the collision alone), and an offset walk goes as far as the way goes once that is half the offset.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { FakeHost, HOLTBURG, run } from './_harness/agentFake.ts';

const OX = ((HOLTBURG >>> 24) & 0xff) * 192, OY = ((HOLTBURG >>> 16) & 0xff) * 192;

async function settle<T>(api: AgentApi, host: FakeHost, p: Promise<T>, ms: number): Promise<T | null> {
  let out: T | null = null;
  let done = false;
  void p.then((x) => { out = x; done = true; });
  for (let t = 0; t < ms && !done; t += 100) { run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
  return out;
}

describe('BUG.agent-walk-nook-npc: the probe and walk_to agree about NPC bodies; a short offset walks its partial way', () => {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  const MERCHANT = 0x7abb3000;
  // A vendor (ObjectDescriptionFlag Vendor 0x200, a creature) 0.85 m SW of you: inside its body's disk (0.48 + 0.45 m).
  const merchant = (): void => { host.add({ guid: MERCHANT, name: 'Merchant', itemType: 0x10, objectDescFlags: 0x200, x: 80 - 0.6, y: 20 - 0.6 }); };
  const probe = (to: { x: number; y: number }, o?: { raw?: boolean }) =>
    (api.surface().probe as (t: { x: number; y: number }, o?: { raw?: boolean }) => { x: number; y: number } | null)(to, o);
  const reach = (p: { x: number; y: number } | null): number => (p ? Math.hypot(p.x - (OX + 80), p.y - (OY + 20)) : 0);
  const along = (deg: number, m: number) => ({ x: OX + 80 + m * Math.sin((deg * Math.PI) / 180), y: OY + 20 + m * Math.cos((deg * Math.PI) / 180) });

  it('the probe stops at the Merchant\'s body as walk_to does; raw=true is the collision alone (the live gate\'s SW 4.2 m)', () => {
    // A corner: wall 0.3 m north; open floor elsewhere within 8 m.
    host.wall = (_x, y) => y > 20.3;
    merchant();
    expect(reach(probe(along(225, 8), { raw: true }))).toBeGreaterThan(7.9);
    expect(reach(probe(along(225, 8)))).toBeLessThan(0.1);
    // Away from the Merchant both views agree: open.
    expect(reach(probe(along(90, 8)))).toBeGreaterThan(7.9);
    expect(reach(probe(along(45, 8)))).toBeGreaterThan(0.2);
    // Walls stay walls in both (never more open than the collision).
    for (const b of [0, 45, 90, 135, 180, 225, 270, 315]) expect(reach(probe(along(b, 8)))).toBeLessThanOrEqual(reach(probe(along(b, 8), { raw: true })) + 1e-6);
    expect(reach(probe(along(0, 8)))).toBeLessThan(0.35);
  });

  it('with no NPC near, the probe is the collision\'s own answer', () => {
    host.wall = (x) => x > 83;
    const raw = probe(along(90, 8), { raw: true });
    expect(probe(along(90, 8))).toEqual(raw);
    expect(reach(raw)).toBeGreaterThan(2.9);
    expect(reach(raw)).toBeLessThan(3.01);
  });

  describe('a use\'s straight line through another NPC\'s body (straightStopsShort, the walk view)', () => {
    const TARGET = 0x7abb3002, BYSTANDER = 0x7abb3003;
    let from: number[];
    beforeEach(() => {
      host.wall = () => false;
      from = [];
      host.use = (g: number) => { host.sent.push(`use ${g.toString(16)}`); const o = host.objs.get(g)!; from.push(Math.hypot(o.x - host.me.x, o.y - host.me.y)); return true; };
      host.add({ guid: TARGET, name: 'Shopkeeper', itemType: 0x10, objectDescFlags: 0x200, x: 80, y: 32 });
    });
    it('clear line, 12 m: the Use goes at once (the server walks it)', async () => {
      await settle(api, host, api.use(TARGET), 15_000);
      expect(from[0]).toBeGreaterThan(11.9);
    });
    it('a townsperson on the line 6 m out: the page walks round first, the Use goes from beside the target', async () => {
      host.add({ guid: BYSTANDER, name: 'Town Crier', itemType: 0x10, x: 80, y: 26 });
      await settle(api, host, api.use(TARGET), 60_000);
      expect(from[0]).toBeLessThan(4);
    });
    it('a townsperson beside the line, clear of it: the Use goes at once', async () => {
      host.add({ guid: BYSTANDER, name: 'Town Crier', itemType: 0x10, x: 82, y: 26 });
      await settle(api, host, api.use(TARGET), 15_000);
      expect(from[0]).toBeGreaterThan(11.9);
    });
  });

  it('partialMinGainM: half the offset when that is under half STRETCH_MIN_GAIN_M; long offsets and other walks unchanged', () => {
    expect(AgentApi.partialMinGainM(3.6)).toBeCloseTo(1.8);
    expect(AgentApi.partialMinGainM(5)).toBe(2.5);
    expect(AgentApi.partialMinGainM(20)).toBe(AgentApi.STRETCH_MIN_GAIN_M / 2);
    expect(AgentApi.partialMinGainM(undefined)).toBe(AgentApi.STRETCH_MIN_GAIN_M / 2);
  });

  it('"5m east" with a wall 3 m east: walks the 3 m it has (it stood still before: 3 m < the 4 m gain it wanted)', async () => {
    host.wall = (x) => x > 83;
    const r = (await settle(api, host, api.walkTo('5m east'), 20_000))!;
    expect(r).not.toBeNull();
    expect(r.ok).toBe(false);
    expect(host.me.x).toBeGreaterThan(82);
    expect(host.me.x).toBeLessThanOrEqual(83);
    expect(r.message).toMatch(/went \d+ m and stopped [\d.]+ m short: no way on toward it past there/);
  });

  it('the other way round: "3m east" into a wall 0.3 m off still stands (no walk into the wall), naming the open ways', async () => {
    host.wall = (x) => x > 80.3;
    const r = (await settle(api, host, api.walkTo('3m east'), 20_000))!;
    expect(r).not.toBeNull();
    expect(r.ok).toBe(false);
    expect(host.me.x).toBeLessThanOrEqual(80.3);
    expect(r.message).toMatch(/no way on E from here past where you stand \(walls\)\. Open ways from here: /);
    expect(r.message).not.toMatch(/Open ways from here: [^\n]*\bE \d/);
  });
});
