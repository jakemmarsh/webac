/**
 * BUG.agent-line-from-stale-server-place (production 2026-12-31 13:58Z, JawnTide, ACE): a routine and a hand cast refused
 * a monster beside the mage ("19.4 m away, where the server has it"): its line was checked to an old placement. ACE's
 * melee swing (Monster_Melee.cs DoSwingMotion, StickToObject at its target, within Monster_Navigation.cs MaxMeleeRange)
 * is a later word on where it is. A place sent since the swing, and any place of one that has not swung, still counts:
 * bolts fly at where the server has the monster.
 *
 * The shipped ServerObjectManager on the server's movement bytes; the shipped AgentApi and routine over its answers.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { Adapter1999, emptyCodecs } from '../packages/network/src/era1999/Adapter1999.js';
import { registerMovement1999 } from '../packages/network/src/era1999/codecs/Movement1999.js';
import { Writer1999 } from '../packages/network/src/era1999/Wire1999.js';
import { ALL_MODULES_OFF, emptyVtankData, type RoutineProfile } from '../packages/shared/src/routines/index.ts';
import { LB, ME, MOB, NAME, OTHER, Y0, creatureWorld } from './_harness/creatureWorld.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

type V = { x: number; y: number; z: number };
/** A wall across the way 4 m south of the player, over a flat floor at z 10. */
const WALL_Y = Y0 + 86;
const sweep = (from: V, to: V) => {
  if (from.x === to.x && from.y === to.y) return from.z > 10 && to.z < 10 ? { t: (from.z - 10.2) / (from.z - to.z), normal: { x: 0, y: 0, z: 1 } } : null;
  return (from.y - WALL_Y) * (to.y - WALL_Y) < 0 ? { t: (from.y - WALL_Y) / (from.y - to.y), normal: { x: 0, y: 1, z: 0 } } : null;
};

/** The server placed it 19.4 m south, beyond the wall; its chase then ran on here, to the player's side, with no placement. */
function chasedHere() {
  const w = creatureWorld();
  w.som.missileEnvironmentSweep = sweep as never;
  w.som.missileLocalPlayer = () => ({ x: w.me.x, y: w.me.y, z: 10, radius: 0.45, height: 1.8 });
  const o = w.spawn(MOB, 70.6);
  w.place(70.6);
  w.chase(ME);
  w.tick(8);
  const off = (): number => Math.hypot(o.worldX - w.me.x, o.worldZ - w.me.y);
  expect(off()).toBeLessThan(3);
  expect(o.worldZ).toBeGreaterThan(WALL_Y);
  return { w, o };
}

beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('the line of fire to a monster whose last placement is old', () => {
  it('its swing at you from beside you: the line is to where it stands', () => {
    const { w } = chasedHere();
    const before = w.som.lineOfFire(MOB)!;
    expect(before.serverSpot).toMatchObject({ dist: 19.4, dz: 0 });
    expect(before.serverSpot!.agoMs).toBeGreaterThan(7_900);
    w.swing(ME);
    expect(w.som.lineOfFire(MOB)!.blockedAt).toBeNull();
    // Stuck to you as you walk, swinging: ACE places it nowhere (Monster_Tick UpdatePosition(false)).
    for (let i = 0; i < 6; i++) { w.me.y += 2; w.tick(1); w.swing(ME); }
    expect(w.som.lineOfFire(MOB)!.blockedAt).toBeNull();
  });

  it('drawn beside you with no swing (the server holds it elsewhere): refused, and no step near you is said to open it', () => {
    const { w } = chasedHere();
    expect(w.som.lineOfFire(MOB)!.blockedAt).toBeCloseTo(4, 0);
    expect(w.som.openLineSpot(MOB)).toBeNull();
    w.swing(ME);
    expect(w.som.openLineSpot(MOB)).not.toBeNull();
  });

  it('a place far off sent since the swing counts again', () => {
    const { w, o } = chasedHere();
    w.swing(ME);
    w.tick(1);
    w.place(70.6);
    // Our copy still beside you, as while a correction is slid in.
    Object.assign(o, { worldZ: Y0 + 89 });
    expect(w.som.lineOfFire(MOB)!.serverSpot).toMatchObject({ dist: 19.4, agoMs: 0 });
    // The server's other position message too.
    w.swing(ME);
    expect(w.som.lineOfFire(MOB)!.blockedAt).toBeNull();
    w.som.applyPublicLocationUpdate(MOB, LB, 100, 70.6, 10, 1, 0, 0, 0);
    Object.assign(o, { worldZ: Y0 + 89 });
    expect(w.som.lineOfFire(MOB)!.serverSpot).toMatchObject({ dist: 19.4 });
  });

  it('a swing at somebody else, a turn to you before a shot, a motion of its own: no word on where it stands', () => {
    for (const act of [
      (w: ReturnType<typeof creatureWorld>) => w.swing(OTHER),
      (w: ReturnType<typeof creatureWorld>) => w.face(ME),
      // Type 0, style 0x3f (bow), no sticky flag: ACE Monster_Missile's motion.
      (w: ReturnType<typeof creatureWorld>) => w.motion('00000000000000003f0000000000'),
    ]) {
      const { w } = chasedHere();
      act(w);
      expect(w.som.lineOfFire(MOB)!.serverSpot).toMatchObject({ dist: 19.4 });
    }
  });

  it('a swing at you by one drawn out of a swing\'s reach says nothing of where it is drawn', () => {
    const { w, o } = chasedHere();
    w.me.y += 12;
    w.swing(ME);
    expect(o.swungAt?.guid).toBe(ME);
    expect(ServerObjectManager.serverWord(o)!.place).toBe(o.serverPlace);
  });

  it('AC1999 sends its swing in the same form (the GDL family\'s sticky flag, 0x100): read the same', () => {
    const { w } = chasedHere();
    const c = emptyCodecs();
    registerMovement1999(c);
    const body = (sticky: boolean): Uint8Array => {
      const b = new Writer1999().u32(0xf74c).u32(MOB).u16(1).u16(5).u16(2).u8(0).align4().u16(sticky ? 0x100 : 0).u16(0x3d).u32(0);
      if (sticky) b.u32(ME);
      return new Adapter1999(c, { account: 'x', log: () => {} }).inbound(b.toBytes(), 3)[0].subarray(10);
    };
    w.som.handleMovementEvent({ guid: MOB, movementData: body(false) } as never);
    expect(w.som.lineOfFire(MOB)!.serverSpot).toBeDefined();
    w.som.handleMovementEvent({ guid: MOB, movementData: body(true) } as never);
    expect(w.som.lineOfFire(MOB)!.blockedAt).toBeNull();
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('the mage it stands beside', () => {
  type Table = { spells: Map<number, { name: string; category: number; power: number }> };
  let table: Table, bolt = 0;
  beforeAll(async () => {
    const { SpellTable } = await import('../packages/dat-parser/src/file-types/SpellTable.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    table = new SpellTable(new DatReader(openDat(DAT_PATHS.portal).getFileData(0x0e00000e)!)) as unknown as Table;
    bolt = [...table.spells].find(([, s]) => s.name === 'Flame Bolt I')![0];
  });
  let w: ReturnType<typeof creatureWorld>, host: FakeHost, api: AgentApi, shots: number;
  beforeEach(() => {
    vi.useFakeTimers();
    ({ w } = chasedHere());
    host = new FakeHost();
    host.me = { ...host.me, combatMode: 'magic', health: { current: 200, max: 200 }, mana: { current: 5000, max: 5000 } };
    host.spells = () => { const s = table.spells.get(bolt)!; return [{ id: bolt, name: s.name, school: 'War', level: 1, category: s.category, power: s.power, duration: 0, projectile: true }] as never; };
    Object.assign(host, { spellTableData: () => table, skillList: () => [{ id: 34, name: 'War Magic', training: 'trained', base: 150, buffed: 150 }] });
    host.lineOfFire = (g) => w.som.lineOfFire(g);
    host.lineOfFireOpenSpot = (g) => w.som.openLineSpot(g);
    shots = 0;
    host.cast = () => { shots++; host.me.mana.current -= 5; api.pushChat('You say, "Zojak Quavosh"', 0x11); api.pushChat(`You scorch ${NAME} for 1 points with Flame Bolt I.`, 0x11); return true; };
    api = new AgentApi(host);
    host.add({ guid: MOB, name: NAME, itemType: 0x10, objectDescFlags: 0x10, level: 60, x: host.me.x, y: host.me.y - 1.5, z: host.me.z });
  });
  afterEach(() => { api.routine.stop(); });
  const step = async (ms: number, each?: (t: number) => void): Promise<void> => {
    for (let t = 0; t < ms; t += 100) { each?.(t); run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
  };
  const castNow = async (): Promise<{ ok: boolean; message: string }> => {
    let out: { ok: boolean; message: string } | undefined;
    void api.cast('Flame Bolt I', MOB).then((r) => { out = r; });
    for (let i = 0; i < 100 && !out; i++) await step(100);
    return out!;
  };
  const hits = (swings: boolean) => (t: number): void => {
    if (t % 2000) return;
    if (swings) w.swing(ME);
    api.pushChat(`${NAME} hits you for 3 points of bludgeoning damage!`, 0x15);
  };
  const vt = (): RoutineProfile => ({
    name: 'hunt', modules: { ...ALL_MODULES_OFF, combat: true }, initialState: 'Default', states: [{ name: 'Default', rules: [] }],
    loot: [], buffSets: [], routes: [], macro: true, ruleFiring: 'once',
    settings: { AttackDistance: 30, UseBreakableTurnTo: false, UseProjectileAwareness: true, EnableNav: false }, vtank: emptyVtankData(),
  });

  it('a hand cast goes out once it has swung; before, it is refused with the age of the server\'s place', async () => {
    const no = await castNow();
    expect(no.ok).toBe(false);
    expect(no.message).toMatch(/19\.4 m away, where the server has it: 19\.4 m off as of 8 s ago; your view shows it elsewhere/);
    expect(shots).toBe(0);
    w.swing(ME);
    expect((await castNow()).message).not.toMatch(/no line of fire/);
    expect(shots).toBe(1);
  });

  it('the routine fights it where it stands, with no step for a line', async () => {
    api.routine.start(vt());
    await step(20_000, hits(true));
    const log = api.routine.history().join('\n');
    expect(shots, log).toBeGreaterThan(2);
    expect(log).not.toMatch(/no line of fire|SeekLineOfFire/);
  });

  // The hit lines name a kind: another of the name may be the one landing them.
  it('hit lines alone, without its own swing, do not move the server\'s place: no bolts, no steps for nothing', async () => {
    api.routine.start(vt());
    const { x, y } = host.me;
    await step(20_000, hits(false));
    const log = api.routine.history().join('\n');
    expect(shots, log).toBe(0);
    expect(log).toMatch(/no line of fire to/);
    expect(log).not.toMatch(/stepping/);
    expect(Math.hypot(host.me.x - x, host.me.y - y)).toBeLessThan(0.1);
  });
});
