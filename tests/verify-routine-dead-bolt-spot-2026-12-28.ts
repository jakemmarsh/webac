/**
 * BUG.routine-stays-on-dead-bolt-spot (production 2026-12-28, JawnTide, ACE): a routine sent five bolts in 31 s from one
 * spot where the server ended each as it made it (`born_blocked`: ACE WorldObject_Magic.cs IsProjectileVisible), at 24 m,
 * 24 m and 1.7 m, before it stepped. Such a bolt never flew, so two of them make the place dead, at any distance.
 *
 * The shipped AgentApi / VtMacro on the fake host, with the shipped BoltOutcomeReporter reading each bolt's messages.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PhysicsState, PlayScript } from '@ac/shared';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { BoltOutcomeReporter } from '../packages/renderer/src/telemetry/BoltOutcomeReporter.ts';
import { ALL_MODULES_OFF, emptyVtankData, type RoutineProfile } from '../packages/shared/src/routines/index.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

const FAR = 0x80020001, FAR2 = 0x80020002, NEAR = 0x80020003;
const FLYING = PhysicsState.Missile | PhysicsState.ReportCollisions;
const ENDED = PhysicsState.Missile | PhysicsState.Ethereal | PhysicsState.NoDraw;
/**
 * What the server does with a bolt. blocked: solid, ended in the tick it was made (ACE). ethereal: the same where
 * spell_projectile_ethereal is on. hidden: made already ended, its Explode never told (the GDL family, AC1999). late: a
 * page 1.4 s behind reads a whole flight at once. flew: flies 10 m into something. unsent: words and mana, no bolt.
 */
type Fate = 'blocked' | 'ethereal' | 'hidden' | 'late' | 'flew' | 'unsent' | 'hit' | 'etherealHit' | 'resist' | 'other' | 'kill' | 'otherKill';

let host: FakeHost, api: AgentApi, rep: BoltOutcomeReporter;
let fate: Map<number, Fate>, shots: Array<{ t: number; at: number; x: number; y: number; fate: Fate }>;
let behind = 0, nextBolt = 0x80030000, bolt = 1;

function setUp(): void {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  behind = 0;
  fate = new Map(); shots = [];
  host = new FakeHost();
  host.me = { ...host.me, combatMode: 'magic', health: { current: 200, max: 200 }, mana: { current: 5000, max: 5000 } };
  host.spells = () => [{ id: bolt, name: 'Flame Bolt I', school: 'War', level: 1, category: 117, power: 1, duration: 0, projectile: true }] as unknown as ReturnType<FakeHost['spells']>;
  (host as unknown as { skillList: () => unknown[] }).skillList = () => [{ id: 34, name: 'War Magic', training: 'trained', base: 150, buffed: 150 }];
  host.lineOfFire = (g) => { const o = host.objs.get(g); return o ? { dist: Math.hypot(o.x - host.me.x, o.y - host.me.y), blockedAt: null } : null; };
  const flying = new Map<number, { x: number; y: number; z: number }>();
  const seen = (g: number) => {
    const b = flying.get(g);
    if (b) return { ...b, name: 'Flame Bolt', creature: false, corpse: false, dying: false };
    const o = host.objs.get(g);
    return o ? { x: o.x, y: o.y, z: o.z, name: o.name, creature: true, corpse: false, dying: host.isDying(g) } : null;
  };
  rep = new BoltOutcomeReporter({
    endpoint: null, build: 'b', trace: '0123456789abcdef', era: () => 'eor', server: () => 'local', speechTyped: () => true, now: () => host.t,
    world: () => ({
      body: () => ({ x: host.me.x, y: host.me.y, z: host.me.z, heading: 0 }), object: seen,
      objects: () => [...host.objs.keys()].map((guid) => ({ guid, ...seen(guid)! })),
      mana: () => host.me.mana.current, echo: () => null, cell: () => host.me.cell, sincePortalMs: () => null, linkQuietMs: () => 0,
      linesMuted: () => false, hidden: () => false, behindMs: () => behind,
    }),
  });
  host.boltDiedAtBirth = (g) => rep.diedAtBirth(g);
  const say = (text: string): void => { rep.serverLine(text); api.pushChat(text, 0x11); };
  host.cast = (id, t) => {
    if (t === null) return true;
    const f = fate.get(t) ?? 'hit', name = host.objs.get(t)!.name;
    shots.push({ t: host.t, at: t, x: host.me.x, y: host.me.y, fate: f });
    rep.castSent({ spellId: id, target: t, projectile: true, agent: true, move: rep.lastMove });
    host.me.mana.current -= 5;
    rep.mana(host.me.mana.current);
    rep.ownSpeech(0x11);
    api.pushChat('You say, "Zojak Quavosh"', 0x11);
    if (f !== 'unsent') {
      const g = nextBolt++, o = host.objs.get(t)!, d = Math.hypot(o.x - host.me.x, o.y - host.me.y) || 1;
      const ux = (o.x - host.me.x) / d, uy = (o.y - host.me.y) / d, at = { x: host.me.x + ux, y: host.me.y + uy, z: host.me.z + 1 };
      const end = (): void => { rep.state(g, ENDED); rep.script(g, PlayScript.Explode, true); };
      flying.set(g, at);
      if (f === 'late') behind = 1400;
      rep.objectCreated({ guid: g, state: f === 'hidden' ? ENDED : f.startsWith('ethereal') ? FLYING | PhysicsState.Ethereal : FLYING, ...at, vx: ux * 15, vy: uy * 15, vz: 0 });
      rep.script(g, PlayScript.Launch, true);
      if (f === 'late') behind = 400; // its end came in a second later, and is read in the same go
      if (f === 'flew') setTimeout(() => { flying.set(g, { ...at, x: at.x + ux * 10, y: at.y + uy * 10 }); end(); }, 700);
      else if (f !== 'hidden') end();
      behind = 0;
    }
    if (f === 'hit' || f === 'etherealHit') say(`You scorch ${name} for 1 points with Flame Bolt I.`);
    if (f === 'resist') say(`${name} resists your spell`);
    if (f === 'other') say('You scorch Drudge Slinker for 9 points with Flame Bolt I.');
    if (f === 'kill') { host.objs.delete(t); rep.killed(); }
    if (f === 'otherKill') host.objs.delete(t);
    rep.useDone(0);
    return true;
  };
  api = new AgentApi(host);
}
const monster = (guid: number, name: string, dx: number, dy: number, f: Fate): void => {
  host.add({ guid, name, itemType: 0x10, objectDescFlags: 0x10, level: 60, x: 80 + dx, y: 20 + dy, z: 94 });
  fate.set(guid, f);
};
const step = async (ms: number, each?: () => void): Promise<void> => {
  for (let t = 0; t < ms; t += 100) { each?.(); run(api, host, 100); rep.tick(); await vi.advanceTimersByTimeAsync(100); }
};
const cast = async (g: number, f?: Fate): Promise<Awaited<ReturnType<AgentApi['cast']>>> => {
  if (f) fate.set(g, f);
  let out: Awaited<ReturnType<AgentApi['cast']>> | undefined;
  void api.cast(bolt, g).then((r) => { out = r; });
  for (let t = 0; t < 12_000 && !out; t += 100) await step(100);
  expect(out, 'no answer').toBeDefined();
  return out!;
};
const wander = (g: number): void => { host.objs.get(g)!.y += 1; }; // so its own count (boltRefused) never stands

afterEach(() => { api.routine.stop(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('the count of a dead spot', () => {
  beforeEach(setUp);

  for (const f of ['blocked', 'ethereal', 'hidden'] as const) {
    it(`two bolts that ended where they were made (${f}), at one monster 24 m off: the spot is dead`, async () => {
      monster(FAR, 'Tumerok Priest', 0, 24, f);
      const r = await cast(FAR);
      expect(r.boltNoHit).toBe(true);
      expect(r.message).toMatch(/it ended where it began, about a metre in front of you/);
      expect(r.message).toMatch(/Step aside \(walk_to "3m \w+"\), then cast/);
      expect(api.boltSpotDead()).toBeNull();
      wander(FAR);
      await cast(FAR);
      expect(api.boltRefused(FAR)).toBe(false);
      expect(api.boltSpotDead()).toEqual({ n: 2, targets: 1, born: true });
      host.me.x += 1;
      expect(api.boltSpotDead()).toBeNull();
    });
  }

  for (const f of ['flew', 'late', 'unsent'] as const) {
    it(`${f}: today's rules. Far off it never counts; close by it takes three, at two monsters`, async () => {
      monster(FAR, 'Tumerok Priest', 0, 24, f); monster(FAR2, 'Tumerok Priest', 24, 0, f);
      for (const g of [FAR, FAR2, FAR, FAR2]) { const r = await cast(g); wander(g); expect(r.boltNoHit).toBe(true); expect(r.message).not.toMatch(/ended where it began/); }
      expect(api.boltSpotDead()).toBeNull();
      monster(NEAR, 'Tumerok Major', 0, 2, f); monster(NEAR + 1, 'Tumerok Major', 2, 0, f);
      await cast(NEAR); await cast(NEAR + 1);
      expect(api.boltSpotDead()).toBeNull();
      wander(NEAR);
      await cast(NEAR);
      expect(api.boltSpotDead()).toEqual({ n: 3, targets: 2 });
    });
  }

  it('point blank where every bolt is Ethereal: a hit, a resist, or another monster struck is no dead spot, and starts the count again', async () => {
    monster(NEAR, 'Tumerok Major', 0, 1.5, 'etherealHit');
    for (const f of ['etherealHit', 'resist', 'other'] as const) {
      for (let i = 0; i < 3; i++) { expect((await cast(NEAR, f)).boltNoHit).toBeUndefined(); expect(api.boltSpotDead()).toBeNull(); }
      await cast(NEAR, 'ethereal');
      wander(NEAR); await cast(NEAR, f);
      wander(NEAR); await cast(NEAR, 'ethereal');
      expect(api.boltSpotDead(), f).toBeNull();
      wander(NEAR); await cast(NEAR, 'etherealHit');
      host.objs.get(NEAR)!.y = 21.5;
    }
  });

  it('a kill, ours or someone else\'s, between two such bolts starts them again', async () => {
    for (const f of ['kill', 'otherKill'] as const) {
      monster(FAR, 'Tumerok Priest', 0, 24, 'blocked');
      await cast(FAR);
      monster(FAR2, 'Tumerok Priest', 24, 0, f);
      expect((await cast(FAR2)).boltNoHit).toBeUndefined();
      wander(FAR);
      await cast(FAR);
      expect(api.boltSpotDead(), f).toBeNull();
      host.me.x += 2;
    }
  });

  it('a damage line just behind the answer, about another monster, takes it back', async () => {
    monster(FAR, 'Tumerok Priest', 0, 24, 'blocked');
    await cast(FAR); wander(FAR); await cast(FAR);
    expect(api.boltSpotDead()).not.toBeNull();
    api.pushChat('You scorch Drudge Slinker for 9 points with Flame Bolt I.', 0x11);
    expect(api.boltSpotDead()).toBeNull();
  });

  it('a volley counts only when every bolt of it ended there; an unwatched or older cast says nothing', () => {
    monster(FAR, 'Tumerok Priest', 0, 24, 'blocked');
    const made = (g: number, state = FLYING): void => rep.objectCreated({ guid: g, state, x: 80, y: 21, z: 95, vx: 0, vy: 15, vz: 0 });
    const send = (target = FAR): void => rep.castSent({ spellId: 1, target, projectile: true, agent: true, move: rep.lastMove });
    send();
    expect(rep.diedAtBirth(FAR)).toBe(false);
    made(1); rep.script(1, PlayScript.Explode, true);
    expect(rep.diedAtBirth(FAR)).toBe(true);
    expect(rep.diedAtBirth(FAR2)).toBe(false);
    made(2);
    expect(rep.diedAtBirth(FAR)).toBe(false);
    rep.state(2, ENDED);
    expect(rep.diedAtBirth(FAR)).toBe(true);
    rep.useDone(0);
    host.t += 100;
    send(0x1234); // at nothing the client holds: not watched
    expect(rep.diedAtBirth(FAR)).toBe(false);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('a routine on a dead spot', () => {
  type Table = { spells: Map<number, { name: string; category: number; power: number }> };
  let table: Table;
  beforeAll(async () => {
    const { SpellTable } = await import('../packages/dat-parser/src/file-types/SpellTable.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    table = new SpellTable(new DatReader(openDat(DAT_PATHS.portal).getFileData(0x0e00000e)!)) as unknown as Table;
  });
  beforeEach(() => {
    bolt = [...table.spells].find(([, s]) => s.name === 'Flame Bolt I')![0];
    setUp();
    (host as unknown as { spellTableData: () => Table }).spellTableData = () => table;
  });
  const vt = (settings: Record<string, string | number | boolean> = {}): RoutineProfile => ({
    name: 'hunt', modules: { ...ALL_MODULES_OFF, combat: true },
    initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [], buffSets: [], routes: [], macro: true, ruleFiring: 'once',
    settings: { AttackDistance: 30, UseBreakableTurnTo: false, ...settings }, vtank: emptyVtankData(),
  });
  const log = (): string => api.routine.history().join('\n');
  const moved = (): number => Math.hypot(host.me.x - 80, host.me.y - 20);
  /** The monsters shift about as they come, so no one target's count stands. */
  const stir = (): (() => void) => { let n = 0; return () => { n++; for (const o of host.objs.values()) if (o.guid >= FAR && o.guid <= NEAR + 1) o.x += n % 20 < 10 ? 0.09 : -0.09; }; };

  it('steps aside after the second bolt, its targets 24 m off; the bolts work there and it stays', async () => {
    monster(FAR, 'Tumerok Priest', 0, 24, 'blocked');
    api.routine.start(vt());
    const stirs = stir();
    await step(20_000, () => { stirs(); if (moved() > 2) fate.set(FAR, 'hit'); });
    expect(log()).toMatch(/combat: 2 bolts from here ended where they began: stepping 3 m \w+ of you to try again \(SeekLineOfFire\)/);
    expect(shots.filter((s) => s.fate === 'blocked'), log()).toHaveLength(2);
    expect(shots.length).toBeGreaterThan(6);
    expect(log().match(/stepping/g)).toHaveLength(1);
  });

  for (const f of ['hit', 'etherealHit', 'resist', 'other', 'flew'] as const) {
    it(`${f}: no step`, async () => {
      monster(FAR, 'Tumerok Priest', 0, 24, f); monster(NEAR, 'Tumerok Major', 0, f === 'flew' ? 20 : 1.5, f);
      api.routine.start(vt());
      await step(30_000, stir());
      expect(shots.length, log()).toBeGreaterThan(5);
      expect(log()).not.toMatch(/ended where they began/);
      // Bolts that flew keep the rule for one target's own count (boltRefused), which may step.
      if (f !== 'flew') expect(moved()).toBeLessThan(0.1);
    });
  }

  for (const [why, settings, open] of [['the setting off', { SeekLineOfFire: false }, true], ['no room to step', {}, false]] as const) {
    it(`${why}: it casts on from here`, async () => {
      (host as unknown as { roomAhead: () => boolean }).roomAhead = () => open;
      monster(FAR, 'Tumerok Priest', 0, 24, 'blocked'); monster(FAR2, 'Tumerok Priest', 24, 0, 'blocked');
      api.routine.start(vt(settings));
      await step(30_000, stir());
      expect(shots.length, log()).toBeGreaterThan(4);
      expect(log()).not.toMatch(/stepping/);
      expect(moved()).toBeLessThan(0.1);
    });
  }

  /** A wall the room check does not see (BUG.dead-spot-step-same-wall, JawnTide 2026-12-31 01:37Z). */
  const wallTo = (dead: (x: number, y: number) => boolean): void => { host.wall = dead; };
  const ways = (): string[] => [...log().matchAll(/stepping [\d.]+ m (\w+) of you/g)].map((m) => m[1]);

  it('a step that got nowhere is not taken again from there: the next goes another way, and the bolts work', async () => {
    monster(FAR, 'Tumerok Priest', 0, 24, 'blocked');
    wallTo((_x, y) => y < 19.6);
    api.routine.start(vt());
    const stirs = stir();
    for (let i = 0; i < 40 && fate.get(FAR) !== 'hit'; i++) await step(1000, () => { stirs(); if (moved() > 0.75) fate.set(FAR, 'hit'); });
    await step(5000, stirs);
    expect(ways()[0], log()).toBe('south');
    expect(ways().filter((w) => w === 'south'), log()).toHaveLength(1);
    expect(moved(), log()).toBeGreaterThan(0.75);
    expect(shots.at(-1)!.fate).toBe('hit');
  });

  it('walled in on every side: each way is tried, then it casts on from here', async () => {
    monster(NEAR, 'Tumerok Major', 0, 1.7, 'blocked');
    wallTo((x, y) => Math.abs(x - 80) > 0.4 || Math.abs(y - 20) > 0.4);
    api.routine.start(vt());
    await step(50_000, stir());
    expect(new Set(ways()).size, log()).toBe(ways().length);
    expect(shots.length, log()).toBeGreaterThan(4);
  });

  it('a step cut short by another order does not shut its way; one that failed is forgotten a step away', async () => {
    monster(NEAR, 'Tumerok Major', 0, 1.7, 'blocked');
    const first = api.boltStepAside(NEAR)!;
    void api.walkStepAside(first);
    await step(100);
    void api.walkTo('3m east', { flee: true });
    await step(200);
    host.me.x = 80; host.me.y = 20;
    expect(api.boltStepAside(NEAR)).toEqual(first);
    await step(9000);
    host.me.x = 80; host.me.y = 20;
    wallTo((_x, y) => y < 19.6);
    void api.walkStepAside(first);
    await step(12_000);
    expect(api.boltStepAside(NEAR)?.walk).not.toBe(first.walk);
    host.me.x += 2; host.objs.get(NEAR)!.x += 2;
    expect(api.boltStepAside(NEAR)).toEqual(first);
  });

  /**
   * BUG.dead-spot-no-room-walk-out (JawnTide 2026-12-30, 0x011C02A7 and 0x011C01E1): a corridor nook with two monsters at
   * 1.5 m leaves no step, and the routine cast from it for 50 s. The nook opens south into a room, which the way in crossed.
   */
  const inNook = (x: number, y: number): boolean => Math.abs(x - 80) < 0.9 && y > 13 && y < 21;
  const inRoom = (x: number, y: number): boolean => x > 70 && x < 90 && y > 2 && y <= 13;
  const nook = async (o: { from?: [number, number]; f?: Fate } = {}): Promise<void> => {
    wallTo((x, y) => !inNook(x, y) && !inRoom(x, y));
    (host as unknown as { roomAhead: () => boolean }).roomAhead = () => false;
    if (o.from) { host.me.x = o.from[0]; host.me.y = o.from[1]; await step(1000); host.me.x = 80; host.me.y = 20; }
    monster(NEAR, 'Tumerok Major', 0, 1.5, o.f ?? 'blocked'); monster(NEAR + 1, 'Tumerok Major', 0.5, 1.6, o.f ?? 'blocked');
  };
  const nav = (settings: Record<string, string | number | boolean> = {}): RoutineProfile => ({ ...vt({ EnableNav: true, ...settings }), modules: { ...ALL_MODULES_OFF, combat: true, navigation: true } });
  const walks = (): number => (log().match(/no room to step aside: walking to/g) ?? []).length;
  const live = (): void => { const v = host.me.y < 14 ? 'hit' : 'blocked'; fate.set(NEAR, v); fate.set(NEAR + 1, v); };

  it('no room for any step: it walks back to open floor and fights from there', async () => {
    await nook({ from: [80, 7] });
    api.routine.start(nav());
    const stirs = stir();
    await step(40_000, () => { stirs(); live(); });
    expect(log()).toMatch(/no room to step aside: walking to open floor 13 m south of you to fight from there \(SeekLineOfFire\)/);
    expect(walks(), log()).toBe(1);
    expect(shots.filter((s) => s.fate === 'blocked').length, log()).toBeLessThanOrEqual(3);
    expect(shots.filter((s) => s.fate === 'hit').length, log()).toBeGreaterThan(5);
    expect(inRoom(host.me.x, host.me.y)).toBe(true);
  });

  it('a routine that only stands and fights (navigation off) leaves the nook too', async () => {
    await nook({ from: [80, 7] });
    api.routine.start(vt());
    const stirs = stir();
    await step(40_000, () => { stirs(); live(); });
    expect(walks(), log()).toBe(1);
    expect(shots.at(-1)!.fate).toBe('hit');
    expect(inRoom(host.me.x, host.me.y)).toBe(true);
  });

  it('one monster that stands still, refused at two bolts: the same walk', async () => {
    await nook({ from: [80, 7] });
    host.objs.delete(NEAR + 1);
    api.routine.start(nav());
    await step(40_000, live);
    expect(walks(), log()).toBe(1);
    expect(shots.at(-1)!.fate).toBe('hit');
  });

  for (const [why, start] of [
    ['a held position', () => { api.routine.start(nav()); (api.routine as unknown as { hold: unknown }).hold = { ...((s) => ({ x: s.x, y: s.y }))(api.self()!.pos), meters: 30 }; }],
    ['SeekLineOfFire off', () => { api.routine.start(nav({ SeekLineOfFire: false })); }],
  ] as Array<[string, () => void]>) {
    it(`${why}: no walk, it casts on from the nook`, async () => {
      await nook({ from: [80, 7] });
      start();
      await step(30_000, stir());
      expect(walks(), log()).toBe(0);
      expect(moved()).toBeLessThan(0.1);
      expect(shots.length, log()).toBeGreaterThan(4);
    });
  }

  it('the Follow leash bounds it: no place farther than that from the leader, nor with the leader out of sight', async () => {
    await nook({ from: [80, 7] });
    await cast(NEAR); wander(NEAR); await cast(NEAR);
    expect(api.boltSpotDead()).not.toBeNull();
    const at = (within: number) => api.boltStepAside(NEAR, 0, { stayNear: { name: 'Leader', within } });
    expect(at(30)).toBeNull();
    host.add({ guid: 0x50000077, name: 'Leader', itemType: 0x10, objectDescFlags: 0x8, x: 80, y: 19, z: 94 });
    expect(at(8)).toBeNull();
    expect(at(30)?.place).toBeDefined();
  });

  it('every place dead: a few walks, each to another place, then it casts on where it stands', async () => {
    await nook({ from: [80, 7] });
    host.me.x = 74; host.me.y = 5; await step(600); host.me.x = 86; await step(600); host.me.y = 11; await step(600); host.me.x = 74; await step(600);
    host.me.x = 80; host.me.y = 20;
    api.routine.start(nav());
    await step(150_000, stir());
    expect(walks(), log()).toBeGreaterThan(1);
    expect(walks(), log()).toBeLessThanOrEqual(3);
    const n = shots.length;
    await step(20_000, stir());
    expect(shots.length, log()).toBeGreaterThan(n);
  });

  it('no walk where the bolts work, after one dead bolt, or while a step has room', async () => {
    await nook({ from: [80, 7], f: 'resist' });
    api.routine.start(nav());
    const stirs = stir();
    await step(15_000, () => { stirs(); if (shots.length === 2) fate.set(NEAR, 'blocked'); else fate.set(NEAR, 'resist'); });
    expect(walks(), log()).toBe(0);
    api.routine.stop();
    await cast(NEAR, 'blocked'); await cast(NEAR, 'blocked');
    const roam = {};
    expect(api.boltStepAside(NEAR, 0, roam)?.place).toBeDefined();
    (host as unknown as { roomAhead: () => boolean }).roomAhead = () => true;
    expect(api.boltStepAside(NEAR, 0, roam)).toEqual(api.boltStepAside(NEAR));
    expect(api.boltStepAside(NEAR, 0, roam)?.place).toBeUndefined();
  });

  it('never a place beside a portal, nor among monsters not on you yet', async () => {
    await nook({ from: [80, 7] });
    await cast(NEAR); await cast(NEAR);
    expect(api.boltStepAside(NEAR, 0, {})?.place).toBeDefined();
    host.add({ guid: 0x70000009, name: 'Surface Portal', itemType: 0x10000, objectDescFlags: 0x40000, x: 80, y: 7, z: 94 });
    expect(api.boltStepAside(NEAR, 0, {})).toBeNull();
    host.objs.delete(0x70000009);
    monster(FAR, 'Tumerok Priest', 3, -13, 'hit');
    expect(api.boltStepAside(NEAR, 0, {})).toBeNull();
  });

  for (const [why, cut] of [
    ['your own hand', () => { api.routine.handOver('walk'); }],
    ['a pause', () => { api.routine.pause(); }],
    ['a stop', () => { api.routine.stop(); }],
    ['low health', () => { host.me.health = { current: 60, max: 200 }; }],
    ['death', () => { host.me.dead = true; }],
  ] as Array<[string, () => void]>) {
    it(`${why} ends the walk where it is`, async () => {
      await nook({ from: [80, 7] });
      api.routine.start(nav());
      const stirs = stir();
      for (let i = 0; i < 400 && moved() < 3; i++) await step(100, stirs);
      expect(moved(), log()).toBeGreaterThan(2.9);
      cut();
      await step(3000);
      expect(host.me.y, log()).toBeGreaterThan(12);
    });
  }

  for (const roams of [true, false]) {
    it(`a rules routine's attack: ${roams ? 'walks out to open floor too' : 'without leave to, it stays'}`, async () => {
      await nook({ from: [80, 7] });
      api.attack(NEAR, { far: true, ...(roams ? { roams } : {}) });
      await step(20_000, () => { live(); wander(NEAR); host.objs.get(NEAR)!.y = 21.5 + (shots.length % 2); });
      expect(inRoom(host.me.x, host.me.y)).toBe(roams);
      if (roams) expect(shots.at(-1)!.fate).toBe('hit');
    });
  }

  it('an attack from a held position takes no step at all, though there is room', async () => {
    monster(FAR, 'Tumerok Priest', 0, 24, 'blocked');
    const x = host.me.x, y = host.me.y;
    api.attack(FAR, { far: true, stays: true });
    let n = 0;
    await step(20_000, () => { if (shots.length > n) { n = shots.length; wander(FAR); } });
    expect(shots.length).toBeGreaterThan(1);
    expect(Math.hypot(host.me.x - x, host.me.y - y)).toBeLessThan(0.1);
  });

  it('attack with a wand steps aside after two, though the monster moves', async () => {
    monster(FAR, 'Tumerok Priest', 0, 24, 'blocked');
    api.attack(FAR);
    let n = 0;
    await step(20_000, () => { if (shots.length > n) { n = shots.length; wander(FAR); } });
    expect(shots.length).toBeGreaterThan(2);
    expect(Math.hypot(shots[1].x - shots[0].x, shots[1].y - shots[0].y)).toBeLessThan(0.1);
    expect(Math.hypot(shots[2].x - shots[1].x, shots[2].y - shots[1].y)).toBeGreaterThan(2);
  });
});
