/**
 * DreamWeave fork, auto-play MVP task 5B: Patrol ground markers (autoplay/PatrolMarkerOverlay.ts and the controller's
 * onRouteProgress).
 *
 * - The overlay shows the next 3 points from `next` (wrapping), the next one brighter; a second setPoints reuses the pooled
 *   meshes; clear() hides all; dispose() frees geometry and materials.
 * - The controller says the route and its next point on start, again only when the engine's waypoint changes (polled at
 *   most every 250 ms), and `[]` when the run stops.
 */
import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { AgentApi, parseMapCoords } from '../packages/renderer/src/agent/AgentApi.ts';
import type { LoadoutInput } from '../packages/renderer/src/agent/macro/defaultLoadout.ts';
import { AutoPlayController, ROUTE_POLL_MS, type RoutePoint } from '../packages/renderer/src/dreamweave/autoplay/controller.ts';
import { PATROL_LATER_OPACITY, PATROL_MARKERS_SHOWN, PATROL_NEXT_OPACITY, PatrolMarkerOverlay } from '../packages/renderer/src/dreamweave/autoplay/PatrolMarkerOverlay.ts';
import { routePointsToRender, type RouteRenderCtx } from '../packages/renderer/src/dreamweave/autoplay/routeRender.ts';
import { outdoorPatrolPlan, patrolRing } from '../packages/renderer/src/dreamweave/autoplay/patrolRing.ts';
import { FakeHost } from './_harness/agentFake.ts';

const pts = (n: number) => Array.from({ length: n }, (_, i) => ({ x: i * 10, y: i, z: i * -10 }));
const meshes = (o: PatrolMarkerOverlay) => o.group.children as THREE.Mesh[];
const shown = (o: PatrolMarkerOverlay) => meshes(o).filter((m) => m.visible);
const opacity = (m: THREE.Mesh) => (m.material as THREE.MeshBasicMaterial).opacity;

describe('PatrolMarkerOverlay', () => {
  it('shows the next 3 points from `next`, wrapping, the next one brighter', () => {
    expect(PATROL_MARKERS_SHOWN).toBe(3);
    const scene = new THREE.Group();
    const o = new PatrolMarkerOverlay(scene);
    const p = pts(8);
    o.setPoints(p, 6);
    const v = shown(o);
    expect(v).toHaveLength(3);
    // Points 6, 7, 0 (x = 60, 70, 0), a little above each one's height.
    expect(v.map((m) => [m.position.x + 0, m.position.z + 0])).toEqual([[60, -60], [70, -70], [0, 0]]);
    for (const [i, m] of v.entries()) { expect(m.position.y).toBeGreaterThan(p[(6 + i) % 8].y); expect(m.position.y).toBeLessThan(p[(6 + i) % 8].y + 0.5); }
    expect(opacity(v[0])).toBe(PATROL_NEXT_OPACITY);
    expect(opacity(v[1])).toBe(PATROL_LATER_OPACITY);
    expect(opacity(v[2])).toBe(PATROL_LATER_OPACITY);
    expect(opacity(v[0])).toBeGreaterThan(opacity(v[1]));
    expect(scene.children).toContain(o.group);
    o.dispose();
  });

  it('a second setPoints reuses the pooled meshes (no new children), moving the bright one', () => {
    const o = new PatrolMarkerOverlay(new THREE.Group());
    const p = pts(8);
    o.setPoints(p, 6);
    const before = [...meshes(o)];
    o.setPoints(p, 2);
    expect(meshes(o)).toHaveLength(before.length);
    expect(meshes(o)).toEqual(before);
    const v = shown(o);
    expect(v.map((m) => m.position.x)).toEqual([20, 30, 40]);
    expect(opacity(v[0])).toBe(PATROL_NEXT_OPACITY);
    // Geometry and materials are shared, not made per update.
    expect(new Set(meshes(o).map((m) => m.geometry)).size).toBe(1);
    o.dispose();
  });

  it('fewer points than the window show only those; clear() hides everything; no points clears', () => {
    const o = new PatrolMarkerOverlay(new THREE.Group());
    o.setPoints(pts(2), 1);
    expect(shown(o).map((m) => m.position.x)).toEqual([10, 0]);
    o.clear();
    expect(shown(o)).toHaveLength(0);
    expect(o.group.visible).toBe(false);
    o.setPoints(pts(5), 0);
    expect(shown(o)).toHaveLength(3);
    o.setPoints([], 0);
    expect(shown(o)).toHaveLength(0);
    o.dispose();
  });

  it('dispose frees the shared geometry and both materials and leaves the scene', () => {
    const scene = new THREE.Group();
    const o = new PatrolMarkerOverlay(scene);
    o.setPoints(pts(4), 0);
    const geo = shown(o)[0].geometry;
    const mats = new Set(meshes(o).map((m) => m.material as THREE.Material));
    const gd = vi.fn(); geo.addEventListener('dispose', gd);
    const md = vi.fn(); for (const m of mats) m.addEventListener('dispose', md);
    o.dispose();
    expect(gd).toHaveBeenCalledTimes(1);
    expect(md).toHaveBeenCalledTimes(2);
    expect(scene.children).not.toContain(o.group);
  });
});

describe('AutoPlayController.onRouteProgress', () => {
  const SWORD = 0x50000301;
  const HEAVY = 44;
  const setup = () => {
    const host = new FakeHost();
    const api = new AgentApi(host);
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [{ id: HEAVY, name: 'Heavy Weapons', training: 'trained', base: 200, buffed: 200 }];
    host.inv = [{ guid: SWORD, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 }] as never;
    host.appraisalDatas.set(SWORD, { int: { 48: HEAVY }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(SWORD);
    host.me.x = 96; host.me.y = 96;
    const anchor = { x: 96 + ((0 >>> 0)), y: 96 };
    const said: string[] = [];
    let clock = 0;
    const input = (): LoadoutInput => ({ items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: HEAVY } }], skills: api.skillList() });
    const calls: Array<{ points: ReadonlyArray<RoutePoint>; next: number }> = [];
    const c = new AutoPlayController({
      startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => 'outside',
      engage: () => true, say: (l) => { said.push(l); }, patrolPlan: async () => outdoorPatrolPlan(anchor), now: () => clock,
    });
    c.onRouteProgress = (points, next) => { calls.push({ points, next }); };
    return { api, c, calls, anchor, advance: (ms: number) => { clock += ms; } };
  };

  it('start: the ring (global metres) and the engine\'s current point; a changed waypoint says again, an unchanged one does not', async () => {
    const { api, c, calls, anchor, advance } = setup();
    await c.setPatrol(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].points).toHaveLength(8);
    patrolRing(anchor).forEach((g, i) => {
      const back = parseMapCoords(outdoorPatrolPlan(anchor).route.points[i])!;
      expect(calls[0].points[i].x).toBeCloseTo(back.x, 6);
      expect(calls[0].points[i].z).toBeCloseTo(back.y, 6);
      expect(calls[0].points[i].x).toBeCloseTo(g.x, 1);
      expect(Number.isNaN(calls[0].points[i].y)).toBe(true);
    });
    const first = calls[0].next;
    expect(first).toBe(api.routine.status().nav?.point);
    // Inside the poll interval, and with the waypoint unchanged: silent.
    c.tick({ teleporting: false });
    advance(ROUTE_POLL_MS);
    c.tick({ teleporting: false });
    expect(calls).toHaveLength(1);
    // The engine moves on; the next poll (not before ROUTE_POLL_MS) says it.
    const spy = vi.spyOn(api.routine, 'status').mockReturnValue({ nav: { route: 'DreamWeave Patrol', point: (first + 1) % 8, done: false } } as never);
    advance(ROUTE_POLL_MS - 1);
    c.tick({ teleporting: false });
    expect(calls).toHaveLength(1);
    advance(1);
    c.tick({ teleporting: false });
    expect(calls).toHaveLength(2);
    expect(calls[1].next).toBe((first + 1) % 8);
    advance(ROUTE_POLL_MS);
    c.tick({ teleporting: false });
    expect(calls).toHaveLength(2);
    spy.mockRestore();
    await c.setFight(false);
  });

  it('stop(takeover) delivers []; so does Patrol off with Fight kept, and Fight alone says nothing', async () => {
    const a = setup();
    await a.c.setPatrol(true);
    a.c.stop('takeover');
    expect(a.calls[a.calls.length - 1]).toEqual({ points: [], next: 0 });
    const b = setup();
    await b.c.setPatrol(true);
    await b.c.setPatrol(false);
    expect(b.calls[b.calls.length - 1].points).toEqual([]);
    expect(b.c.state).toEqual({ fight: true, patrol: false });
    await b.c.setFight(false);
    const f = setup();
    await f.c.setFight(true);
    expect(f.calls).toEqual([]);
    await f.c.setFight(false);
    expect(f.calls).toEqual([]);
  });
});

describe('routePointsToRender (the render-frame conversion main.ts uses)', () => {
  const out3 = (): RoutePoint[] => [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }];
  const ctx = (over: Partial<RouteRenderCtx> = {}): RouteRenderCtx => ({
    inDungeon: false, lbX: 0, lbY: 0, offX: 0, offY: 0, groundY: () => null, feetY: 7, ...over,
  });
  const route: RoutePoint[] = Array.from({ length: 5 }, (_, i) => ({ x: 1000 + i, y: Number.NaN, z: 2000 + i }));

  it('outdoors: global x, z unchanged; NaN height is the terrain height there; wraps from next', () => {
    const out = out3();
    const n = routePointsToRender(route, 4, ctx({ groundY: (x, z) => x / 100 + z / 1000 }), out);
    expect(n).toBe(3);
    expect(out.map((p) => [p.x, p.z])).toEqual([[1004, 2004], [1000, 2000], [1001, 2001]]);
    expect(out[0].y).toBeCloseTo(1004 / 100 + 2004 / 1000, 9);
  });

  it('a dungeon: the landblock origin and the stream offset are subtracted; a finite route height is kept', () => {
    const out = out3();
    const pts: RoutePoint[] = [{ x: 5000, y: 3.5, z: 6000 }];
    expect(routePointsToRender(pts, 0, ctx({ inDungeon: true, lbX: 4608, lbY: 5760, offX: 10, offY: -20 }), out)).toBe(1);
    expect(out[0]).toEqual({ x: 5000 - 4608 - 10, y: 3.5, z: 6000 - 5760 + 20 });
  });

  it('a dungeon NaN height asks the dungeon floor resolver at the converted x, z; none answering falls back to the feet', () => {
    const asked: Array<[number, number]> = [];
    const out = out3();
    const pts: RoutePoint[] = [{ x: 5000, y: Number.NaN, z: 6000 }, { x: 5001, y: Number.NaN, z: 6001 }];
    routePointsToRender(pts, 0, ctx({ inDungeon: true, lbX: 4608, lbY: 5760, groundY: (x, z) => { asked.push([x, z]); return x === 392 ? -12 : null; } }), out);
    expect(asked).toEqual([[392, 240], [393, 241]]);
    expect(out[0].y).toBe(-12);
    expect(out[1].y).toBe(7);
  });

  it('outdoors, no terrain loaded there (null) falls back to the feet height', () => {
    const out = out3();
    routePointsToRender(route, 0, ctx(), out);
    expect(out.map((p) => p.y)).toEqual([7, 7, 7]);
  });

  it('output is always finite: a NaN ground or position leaves that point out; fewer points than slots write only those', () => {
    const out = out3();
    const n = routePointsToRender(route, 0, ctx({ groundY: (x) => (x === 1001 ? Number.NaN : 1) }), out);
    expect(n).toBe(2);
    expect(out.slice(0, n).every((p) => [p.x, p.y, p.z].every(Number.isFinite))).toBe(true);
    expect(out.slice(0, n).map((p) => p.x)).toEqual([1000, 1002]);
    expect(routePointsToRender([{ x: Number.NaN, y: 1, z: 1 }], 0, ctx(), out)).toBe(0);
    expect(routePointsToRender([], 0, ctx(), out)).toBe(0);
    expect(routePointsToRender(route.slice(0, 2), 1, ctx(), out)).toBe(2);
  });
});
