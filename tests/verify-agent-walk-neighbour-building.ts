/**
 * BUG.walk-neighbour-building-stall (AC1999, South Rithwic Outpost, 2026-12-18): two walks in a row stood still for a
 * minute and more, their task still "walking to …", with no task-done and no stuck report.
 *  1. walk_to "7.6N, 58.4E" from 600 m: stood 51 m short in outdoor cell 0xC889001A. The point is inside an outpost
 *     building of landblock 0xC888, 12 m over the border.
 *  2. walk_to Brentsella the Collector (indoor cell 0xC8880112, behind a shut Aluvian-Door) from 0xC8890011: stood 29 m
 *     short. A walk to the door itself arrived at once.
 * Cause: from the landscape, a goal in a building of ANOTHER landblock had no doorway route (planRoute returned none
 * until you stood in the building's landblock, and coordsCell looked for rooms only in your own landblock), so the
 * last leg was a straight line into the building's wall and the walk stood through the whole search ladder (30 s,
 * 30 s, 60 s, 30 s) before any door was tried.
 *
 * The world here: you stand in landblock 0xA9B4; a walled 8 m building with one shut door in its north wall stands in
 * 0xA9B3 (the landblock south), 8–16 m over the border, as the outpost building does. Only 0xA9B3's cell graph knows
 * its doorway (the fake's route answers only in that landblock's frame, as cellPath's graph of a landblock does).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, type AgentHost } from '../packages/renderer/src/agent/AgentApi.ts';
import { PathSearch } from '../packages/renderer/src/agent/navPlanner.ts';
import { FakeHost, HOLTBURG } from './_harness/agentFake.ts';

const NORTH_LB = (HOLTBURG & 0xffff0000) >>> 0; // 0xA9B4
const SOUTH_LB = 0xa9b30000;
const ROOM = 0xa9b30100;
const outdoorCell = (lb: number, x: number, y: number): number => (lb | (Math.floor(x / 24) * 8 + Math.floor(y / 24) + 1)) >>> 0;

/** A FakeHost whose body crosses from 0xA9B4 into 0xA9B3 (its cell and landblock-local position follow it). */
class TwoBlockHost extends FakeHost {
  /** Metres a second with W held (a run; a body at its burden limit walks far slower). */
  speed = 4;
  doorOpen = false;
  /** Every route asked: the frame's cell and where you stood in it. */
  asked: Array<{ fromCell: number; from: { x: number; y: number; z: number }; toCell: number }> = [];
  constructor() {
    super();
    // Walls in 0xA9B4-local metres (the fake's probe frame); the building is at 0xA9B3-local x 80–88, y 176–184.
    this.wall = (x, hy) => {
      const y = hy + 192;
      const band = (v: number, c: number): boolean => Math.abs(v - c) < 0.4;
      const onWall = ((band(x, 80) || band(x, 88)) && y > 175.6 && y < 184.4) || ((band(y, 176) || band(y, 184)) && x > 79.6 && x < 88.4);
      const doorway = Math.abs(y - 184) < 0.5 && Math.abs(x - 84) < 0.6;
      return onWall && !(doorway && this.doorOpen);
    };
    this.route = ((fromCell: number, from: { x: number; y: number; z: number }, toCell: number, to: { x: number; y: number; z: number }) => {
      this.asked.push({ fromCell: fromCell >>> 0, from: { ...from }, toCell: toCell >>> 0 });
      if (((fromCell & 0xffff0000) >>> 0) !== SOUTH_LB) return null; // another landblock's graph has no such room
      if ((toCell & 0xffff) < 0x100) return (fromCell & 0xffff) < 0x100 ? [to] : null;
      if ((fromCell >>> 0) === ROOM) return [to];
      return [{ x: 84, y: 185.5, z: 94 }, { x: 84, y: 184, z: 94 }, to]; // the doorstep, the doorway, the goal
    }) as unknown as typeof this.route;
    this.floorsAt = (lb, x, y) => ((lb >>> 0) === SOUTH_LB && x > 80.4 && x < 87.6 && y > 176.4 && y < 183.6 ? [{ cell: ROOM, z: 94 }] : []);
    this.cellSealed = (cell) => ((cell & 0xffff) < 0x100 ? false : (cell >>> 0) === ROOM ? false : null);
    const use = this.use;
    this.use = (g: number) => { if (g === DOOR) { this.doorOpen = true; this.objs.get(DOOR)!.physicsState = 0x4; } return use(g); };
  }
  /** Where the body is, in 0xA9B4-local metres. */
  get at(): { x: number; y: number } {
    return { x: this.me.x, y: ((this.me.cell & 0xffff0000) >>> 0) === SOUTH_LB ? this.me.y - 192 : this.me.y };
  }
  place(x: number, hy: number): void {
    const south = hy < 0;
    const lb = south ? SOUTH_LB : NORTH_LB, y = south ? hy + 192 : hy;
    const inside = south && x > 80.4 && x < 87.6 && y > 176.4 && y < 183.6;
    this.me.cell = inside ? ROOM : outdoorCell(lb, x, y);
    this.me.x = x; this.me.y = y;
  }
  override physics(dtMs: number): void {
    if (!this.keys.has('KeyW')) return;
    const speed = this.keys.has('ShiftLeft') === this.runDefault ? this.speed * 0.78 : this.speed;
    const p = this.at;
    // 5 cm steps, so a slow frame never carries the body through a wall.
    const n = Math.max(1, Math.ceil(((speed * dtMs) / 1000) / 0.05));
    let x = p.x, y = p.y;
    for (let i = 0; i < n; i++) {
      const nx = x + (-Math.sin(this.me.yaw) * speed * dtMs) / 1000 / n, ny = y + (-Math.cos(this.me.yaw) * speed * dtMs) / 1000 / n;
      if (this.wall?.(nx, ny)) break;
      x = nx; y = ny;
    }
    this.place(x, y);
  }
}

const DOOR = 0x7a9b3003, NPC = 0x7a9b3000, CHEST = 0x7a9b3001;

/** Run the walk to its end (or `ms`), noting the longest the body stood still and the task line while it did. */
async function drive<T>(api: AgentApi, host: TwoBlockHost, p: Promise<T>, ms: number): Promise<{ r: T | null; took: number; longestStill: number; taskLines: Set<string> }> {
  let r: T | null = null, done = false;
  void p.then((v) => { r = v; done = true; });
  let stillSince = host.t, longestStill = 0, last = host.at;
  const taskLines = new Set<string>();
  const t0 = host.t;
  for (let t = 0; t < ms && !done; t += 100) {
    host.t += 100;
    await vi.advanceTimersByTimeAsync(100);
    host.physics(100);
    api.tick();
    const now = host.at;
    if (Math.hypot(now.x - last.x, now.y - last.y) > 0.01) stillSince = host.t;
    longestStill = Math.max(longestStill, host.t - stillSince);
    last = now;
    const task = api.observe().me?.task;
    if (task) taskLines.add(task.replace(/\d+ m [A-Z]+ to go/, 'N m to go').replace(/standing \d+ s/, 'standing N s'));
  }
  await vi.advanceTimersByTimeAsync(0);
  return { r, took: host.t - t0, longestStill, taskLines };
}

describe('a walk from the landscape to a goal in a building of the next landblock (BUG.walk-neighbour-building-stall)', () => {
  let host: TwoBlockHost;
  let api: AgentApi;
  let lines: string[];
  beforeEach(() => {
    vi.useFakeTimers();
    host = new TwoBlockHost();
    api = new AgentApi(host);
    host.place(64, 30); // 0xA9B4, 46 m from the room's middle: within a last leg (no 35 m stretch first)
    host.add({ guid: DOOR, name: 'Aluvian-Door', objectDescFlags: 0x1000, physicsState: 0, cell: outdoorCell(SOUTH_LB, 84, 184.7), x: 84, y: 184.7 });
    host.add({ guid: NPC, name: 'Brentsella the Collector', itemType: 0x10, cell: ROOM, x: 84, y: 180 });
    host.add({ guid: CHEST, name: 'Chest', itemType: 0x200, cell: ROOM, x: 86, y: 178 });
    lines = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(String(m)); });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  /** The walk went by the doorway route (door opened once, no search for a way through the wall), never standing long. */
  const wentByTheDoor = (d: { r: unknown; took: number; longestStill: number }): void => {
    const log = lines.join('\n');
    expect(d.r, log).toMatchObject({ ok: true });
    // The route was asked in the BUILDING's landblock frame, from where you stood out in 0xA9B4 (y past 192 there).
    const first = host.asked.find((a) => a.toCell === ROOM)!;
    expect(first.fromCell).toBe((SOUTH_LB | 1) >>> 0);
    expect(first.from.x).toBeCloseTo(64, 1);
    expect(first.from.y).toBeCloseTo(222, 1);
    expect(host.sent.filter((s) => s === `use ${DOOR.toString(16)}`), log).toHaveLength(1);
    // No search toward a goal behind the wall (the ladder the live walks stood through).
    expect(lines.filter((l) => /walk leg blocked straight|searching wider|searching \d+ m round|no way on foot/.test(l)), log).toEqual([]);
    expect(d.longestStill, log).toBeLessThan(8000); // the door's swing, not a search ladder
    expect(d.took, log).toBeLessThan(45_000);
    expect(host.me.cell >>> 0).toBe(ROOM);
  };

  it('walk_to an NPC inside it, behind a shut door: to the doorstep, the door opened, in', async () => {
    const d = await drive(api, host, api.walkTo(NPC, { within: 1.5 }), 240_000);
    wentByTheDoor(d);
    expect(Math.hypot(host.me.x - 84, host.me.y - 180)).toBeLessThan(1.6);
    expect([...d.taskLines].filter((t) => /standing/.test(t))).toEqual([]);
  });

  it('walk_to map coordinates inside its footprint: the room under the point, by the same doorway', async () => {
    // The 24 m coordinate cell whose middle is the room's middle: 0xA9B3-local (84, 180).
    expect(api.observe().me?.cell).toMatch(/A9B4/i);
    const d = await drive(api, host, api.walkTo('42.0N, 33.6E', { within: 1.5 }), 240_000);
    wentByTheDoor(d);
    expect(Math.hypot(host.me.x - 84, host.me.y - 180)).toBeLessThan(1.6);
  });

  it('a chest indoors is reached the same way (the sweep: any object in a room of the next landblock)', async () => {
    const d = await drive(api, host, api.walkTo(CHEST, { within: 1.5 }), 240_000);
    wentByTheDoor(d);
    expect(Math.hypot(host.me.x - 86, host.me.y - 178)).toBeLessThan(1.6);
  });

  it('ac_use of the NPC runs up by the same doorway route (the run-ups share the walk)', async () => {
    const d = await drive(api, host, api.use(NPC), 240_000);
    const log = lines.join('\n');
    expect(d.r, log).toMatchObject({ ok: true });
    expect(host.asked.some((a) => a.toCell === ROOM && a.fromCell === ((SOUTH_LB | 1) >>> 0)), log).toBe(true);
    expect(host.sent, log).toContain(`use ${DOOR.toString(16)}`);
    expect(host.sent, log).toContain(`use ${NPC.toString(16)}`);
    expect(lines.filter((l) => /walk leg blocked straight|searching wider|no way on foot/.test(l)), log).toEqual([]);
  });

  it('map coordinates far off resolve once the next landblock is reached, and the route is planned then', async () => {
    // From 150 m north (two landblock-widths of stretches would be more; one border crossing is what matters): the
    // point is the landscape until 0xA9B3's cells are asked for from a landblock away, here from the start.
    host.place(84, 150);
    const d = await drive(api, host, api.walkTo('42.0N, 33.6E', { within: 1.5 }), 400_000);
    const log = lines.join('\n');
    expect(d.r, log).toMatchObject({ ok: true });
    expect(host.sent.filter((s) => s === `use ${DOOR.toString(16)}`), log).toHaveLength(1);
    expect(host.me.cell >>> 0).toBe(ROOM);
    expect(d.longestStill, log).toBeLessThan(8000);
  });

  it('a dungeon cell under the point is never taken for a building (the point stays the landscape)', async () => {
    host.cellSealed = (cell) => (cell & 0xffff) >= 0x100; // sealed: a dungeon's room under the land
    host.wall = null; // open ground: the point is walked to as the landscape
    const d = await drive(api, host, api.walkTo('42.0N, 33.6E', { within: 4 }), 240_000);
    expect(d.r, lines.join('\n')).toMatchObject({ ok: true });
    expect(host.asked.filter((a) => a.toCell === ROOM)).toEqual([]);
    expect(host.sent.filter((x) => x.startsWith('use '))).toEqual([]);
  });

  // ── unchanged ──

  it('unchanged: an ordinary outdoor walk across the border goes straight, with no doorway route asked of the next landblock', async () => {
    host.add({ guid: 0x7a9b3009, name: 'Signpost', objectDescFlags: 0, cell: outdoorCell(SOUTH_LB, 60, 170), x: 60, y: 170 });
    const d = await drive(api, host, api.walkTo(0x7a9b3009, { within: 2 }), 240_000);
    const log = lines.join('\n');
    expect(d.r, log).toMatchObject({ ok: true });
    expect(host.asked.filter((a) => (a.toCell & 0xffff) >= 0x100)).toEqual([]);
    expect(host.sent.filter((s) => s.startsWith('use '))).toEqual([]);
    expect(lines.filter((l) => /search/.test(l)), log).toEqual([]);
    expect(d.longestStill).toBeLessThan(1000);
    expect(d.took).toBeLessThan(20_000); // 52 m at a run
  });

  it('unchanged: a walk to the door itself arrives beside it and does not open it', async () => {
    const d = await drive(api, host, api.walkTo(DOOR, { within: 2 }), 240_000);
    expect(d.r, lines.join('\n')).toMatchObject({ ok: true });
    expect(host.sent.filter((s) => s.startsWith('use '))).toEqual([]);
    expect(host.doorOpen).toBe(false);
    const p = host.at;
    expect(Math.hypot(p.x - 84, p.y - (184.7 - 192))).toBeLessThan(2.1);
    expect(d.longestStill).toBeLessThan(1000);
  });

  // ── the other direction: nothing new ends or flags a slow walk ──

  it('a slow walker (a body at its burden limit, 1 m/s) still gets there by the door; the task line never says "standing"', async () => {
    host.speed = 1;
    host.place(84, 12); // 20 m from the doorstep
    const d = await drive(api, host, api.walkTo(NPC, { within: 1.5 }), 240_000);
    const log = lines.join('\n');
    expect(d.r, log).toMatchObject({ ok: true });
    expect(host.me.cell >>> 0).toBe(ROOM);
    expect([...d.taskLines].filter((t) => /standing/.test(t)), log).toEqual([]);
    expect(lines.filter((l) => /stuck|timed out/.test(l)), log).toEqual([]);
  });

  it('a walk standing through a search says so on its task line (and only then)', async () => {
    // A goal walled in with no door and no route (the room unknown to every graph): the search for a way round runs.
    host.route = (() => null) as typeof host.route;
    host.objs.delete(DOOR);
    host.add({ guid: 0x7a9b300a, name: 'Walled Statue', objectDescFlags: 0, cell: outdoorCell(SOUTH_LB, 84, 180), x: 84, y: 180 });
    // The search held open (it never finishes on its own here), as a long one is live.
    const step = vi.spyOn(PathSearch.prototype, 'step').mockReturnValue(null);
    const p = api.walkTo(0x7a9b300a, { within: 1 });
    const seen: string[] = [];
    for (let t = 0; t < 12_000; t += 100) {
      host.t += 100;
      await vi.advanceTimersByTimeAsync(100);
      host.physics(100);
      api.tick();
      const task = api.observe().me?.task;
      if (task) seen.push(task);
    }
    expect(step).toHaveBeenCalled();
    // Walking up to the wall: the plain line. Then, 3 s into standing for the search, it says so with the seconds.
    expect(seen[0]).toMatch(/^walking to Walled Statue \(\d+ m [A-Z]+ to go\)$/);
    const standing = seen.filter((s) => /standing/.test(s));
    expect(standing.length).toBeGreaterThan(10);
    expect(standing[0]).toMatch(/^walking to Walled Statue \(\d+ m [A-Z]+ to go; standing 3 s while it searches for a way round\)$/);
    expect(standing[standing.length - 1]).toMatch(/standing ([5-9]|1\d) s while it searches for a way round/);
    step.mockRestore();
    api.stopMoving();
    await vi.advanceTimersByTimeAsync(0);
    void p.catch(() => {});
  });
});
