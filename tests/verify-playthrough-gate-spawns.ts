import { describe, expect, it } from 'vitest';
import {
  type ClientProbe, type MagicFacts, type Place, type PlaythroughDriver, type Signals, type StepContext, type VendorStockRow,
  HOME_MIN_PYREALS, PREY_LIMITS, PREY_SPAWN, SELL_SPAWNS, adminSpawn, emptySignals, eraPlan, freshState, killStep, mergeCreatureFacts,
  OPEN_TURNS, PREY_SPAWN_TRIES, planHomeReturn, preySpawnCommand, preyVerdict, probeOpen, sellSpawnCommand, sellSpawnFor, vendorSellStep,
  FRAGILE_MAX_HEALTH, FRAGILE_MAX_HIT, NO_DATA_FACTS, corpseOpenStep, isOutdoorCell, judgeFact, placeByCell,
  type RefusalSeen, CANCEL_ATTACK_ACTION, answersCancelAttack, assessHealth, giveDefended,
} from '../tools/lib/playthrough.ts';
import { type HeldItem, EQUIP_HELD, EQUIP_MELEE, EQUIP_MISSILE, REGRESSION_WCIDS, SHIELD_SLOT, outdoorCellAt, outdoorCellsAround, pickShield, shieldHandPlan } from '../tools/lib/playthrough-regressions.ts';
import type { AgentItem, AgentObject } from '../packages/renderer/src/agent/types.ts';

// Run 14218e6444aa (2026-12-02): with the gate character home at Holtburg, five end-of-retail steps (and four
// ClassicACE ones) still skipped on the persistent character's state. With --admin each now supplies what it lacks.

const HEALTHY: ClientProbe = { screen: 'world', inventoryRequest: null, busy: 0, dead: false, health: 1, character: 'Firsthour Dvyme' };

class FakeDriver implements PlaythroughDriver {
  t = 0;
  sig: Signals = emptySignals();
  chats: string[] = [];
  constructor(public handlers: Record<string, (...a: any[]) => unknown> = {}) {}
  enterWorld() { return Promise.resolve({ ok: true, detail: 'in' }); }
  async call<T>(method: string, args: unknown[] = []): Promise<T> {
    const h = this.handlers[method];
    if (!h) throw new Error(`unexpected call ${method}`);
    return (await h(...args)) as T;
  }
  probe() { return Promise.resolve(HEALTHY); }
  uiState() { return Promise.resolve({}); }
  async chat(text: string) { this.chats.push(text); this.handlers.onChat?.(text); }
  peek(): Signals { return { ...this.sig, chat: [...this.sig.chat] }; }
  drain(): Signals { const s = this.sig; this.sig = emptySignals(); return s; }
  npcCreatures(g: number[]) { return Promise.resolve(g); }
  vendorStock(): Promise<VendorStockRow[] | null> { return Promise.resolve(null); }
  placeOf(): Promise<{ me: Place; objects: Record<number, Place> }> { return Promise.resolve({ me: 'outdoors', objects: {} }); }
  magicFacts(): Promise<MagicFacts> { return Promise.resolve({ skills: [], mana: {} }); }
  clickIndicator() { return Promise.resolve({ found: false, lit: false }); }
  screenshot(n: string) { return Promise.resolve(`${n}.png`); }
  sleep(ms: number) { this.t += ms; return Promise.resolve(); }
  now() { return this.t; }
  evaluate<T>(): Promise<T> { return Promise.resolve(null as T); }
  click() { return Promise.resolve(); }
  drag() { return Promise.resolve(); }
  key() { return Promise.resolve(); }
  consoleLines(): string[] { return []; }
  freshProfile = true;
}
const ctxOf = (d: FakeDriver, era: string, extra: Partial<StepContext> = {}): StepContext => ({ driver: d, era: eraPlan(era), facts: null, state: freshState(), log: () => undefined, ...extra });

describe('admin spawns: the commands per era', () => {
  it('ACE and ClassicACE: @ci into the pack, @createliveops with a lifespan into the world; AC1999 none', () => {
    for (const e of ['eor', 'classicace-customdm']) {
      expect(adminSpawn(eraPlan(e))!.inPack(258)).toBe('@ci 258');
      expect(adminSpawn(eraPlan(e))!.inPack(273, 500)).toBe('@ci 273 500');
      expect(preySpawnCommand(eraPlan(e), true)).toBe('@createliveops 2567 1 600');
    }
    expect(adminSpawn(eraPlan('ac1999-retail'))).toBeNull();
    expect(preySpawnCommand(eraPlan('ac1999-retail'), true)).toBeNull();
    expect(preySpawnCommand(eraPlan('eor'), false)).toBeNull();
  });
});

describe('vendor-sell: something the vendor buys', () => {
  it('by the vendor\'s trade: a Grocer (food) or ClassicACE\'s Renald (0xdc466a0) an Apple, a weaponsmith a Dagger, an armourer nothing', () => {
    expect(sellSpawnFor({ itemTypes: 0x20 })?.name).toBe('Apple');
    expect(sellSpawnFor({ itemTypes: 0xdc466a0 })?.name).toBe('Apple');
    expect(sellSpawnFor({ itemTypes: 0x1 })?.name).toBe('Dagger');
    expect(sellSpawnFor({ itemTypes: 0x2 })).toBeNull();
    expect(sellSpawnFor(undefined)).toBe(SELL_SPAWNS[0]);
    expect(sellSpawnCommand(eraPlan('eor'), true, { itemTypes: 0x20 })).toEqual({ text: '@ci 258', name: 'Apple', wcid: 258 });
    expect(sellSpawnCommand(eraPlan('eor'), false, { itemTypes: 0x20 })).toBeNull();
    expect(sellSpawnCommand(eraPlan('ac1999-retail'), true, { itemTypes: 0x20 })).toBeNull();
  });
  const grocer = (admin: boolean) => {
    const inv: AgentItem[] = [{ guid: 7, name: 'Water', where: 'pack', value: 2, itemType: 0x20 } as AgentItem];
    const sold: number[] = [];
    const d = new FakeDriver({
      vendorAt: () => ({ ok: true, message: 'open' }),
      vendorData: () => ({ guid: 6, buys: { itemTypes: 0x20, minValue: 0, maxValue: -1 } }),
      appraise: (g: number) => { const i = inv.findIndex((x) => x.guid === g); if (g === 7) inv[i] = { ...inv[i], unsellable: true }; return { ok: true, message: 'appraised' }; },
      inventory: () => inv.map((i) => ({ ...i })),
      onChat: (t: string) => { if (t === '@ci 258') inv.push({ guid: 9, name: 'Apple', where: 'pack', value: 7, itemType: 0x20 } as AgentItem); },
      sell: (g: number) => { sold.push(g); return { ok: true, message: `sold #${g}` }; },
      close: () => ({ ok: true, message: 'closed' }),
    });
    const ctx = ctxOf(d, 'eor', { admin });
    ctx.state.vendor = { guid: 6, name: 'Fispur Ansel the Grocer' };
    ctx.state.bought = { guid: 7, name: 'Water' };
    return { d, ctx, sold };
  };
  it('run 14218e6444aa: only the Grocer\'s Water held; --admin spawns an Apple and sells it', async () => {
    const { d, ctx, sold } = grocer(true);
    const r = await vendorSellStep.run(ctx);
    expect(d.chats).toEqual(['@ci 258']);
    expect(r.status).toBe('ok');
    expect(sold).toEqual([9]);
    expect(r.detail).toMatch(/sold Apple #9 .*passed over: Water \(unsellable\).*spawned Apple #9 with @ci 258/);
  });
  it('without --admin it still skips, saying why', async () => {
    const { d, ctx, sold } = grocer(false);
    const r = await vendorSellStep.run(ctx);
    expect(d.chats).toEqual([]);
    expect(r.status).toBe('skipped');
    expect(r.detail).toBe('nothing held that Fispur Ansel the Grocer buys is sellable: Water (unsellable)');
    expect(sold).toEqual([]);
  });
});

describe('kill: a safe creature near Holtburg', () => {
  // The flat PREY_LIMITS.maxHit 8 passed over Holtburg's chickens (The Chicken 25578: level 4, 3 health, hits up to
  // 10.5 = body part damage 7 x (1 + 0.5 variance)). Not the gate character's health or vitae. A creature with at most
  // FRAGILE_MAX_HEALTH dies to the first blow that lands, so it may hit up to FRAGILE_MAX_HIT.
  const facts = mergeCreatureFacts([
    { name: 'The Chicken', level: 4, maxHealth: 3, casts: false, maxHit: 10.5, armed: false },
    { name: 'Brown Rabbit', level: 2, maxHealth: 5, casts: false, maxHit: 7, armed: false },
    { name: 'Tough Rat', level: 3, maxHealth: 20, casts: false, maxHit: 10.5, armed: false },
  ]);
  it('a frail creature may hit a little harder: The Chicken is prey now; a 20-health one hitting the same is not', () => {
    expect(PREY_LIMITS.maxHit).toBe(8);
    expect(FRAGILE_MAX_HEALTH).toBe(5);
    expect(preyVerdict({ name: 'The Chicken', level: 4 }, facts).ok).toBe(true);
    expect(preyVerdict({ name: 'Tough Rat', level: 3 }, facts)).toEqual({ ok: false, why: 'hits up to 10.5' });
    expect(judgeFact({ level: 1, maxHealth: 1, maxHit: FRAGILE_MAX_HIT + 1, casts: false, armed: false }, 'x')).toEqual({ ok: false, why: `hits up to ${FRAGILE_MAX_HIT + 1}` });
    expect(preyVerdict({ name: PREY_SPAWN.name }, facts).ok).toBe(true);
  });
  it('Dark Majesty (no world SQL): Holtburg\'s Black Rabbit, Chick and Chicken are judged by ClassicACE\'s world DB values, even with no level sent', () => {
    // Run 1a3370d21: "Black Rabbit: level unknown; Chick / Chicken: not on the no-data allow list".
    for (const name of ['Black Rabbit', 'Chick', 'Chicken', 'Brown Rabbit']) {
      const v = preyVerdict({ name }, null);
      expect(v.ok, name).toBe(true);
      expect(v.why).toMatch(/level 1, \d health, hits up to (7|10\.5), no spells \(ClassicACE CustomDM world DB\)/);
    }
    expect(NO_DATA_FACTS.chick).toEqual({ level: 1, maxHealth: 1, maxHit: 10.5, casts: false, armed: false });
    expect(preyVerdict({ name: 'Chick', level: 30 }, null)).toEqual({ ok: false, why: 'level 30' }); // the server's level wins
    expect(preyVerdict({ name: 'Cow', level: 1 }, null).ok).toBe(false);
  });

  /**
   * Holtburg by the POI (ClassicACE run 4fb889296: cell 0xA9B40033): a wall 1 m to the north, open ground east.
   * `natural`: creatures already there. `walled`: the first spawned rabbit is behind the wall and never swung at.
   * `cell` / `exitTo`: where the character stands, and the cell a walk out of the building gets it to (none: stays).
   */
  const field = (admin: boolean, opts: { natural?: AgentObject[]; walled?: boolean; cell?: number; place?: Place; exitTo?: number | null; door?: number } = {}) => {
    const rat: AgentObject = { guid: 0x80000010, name: 'Tough Rat', kind: 'monster', dist: 30, bearing: 90, relBearing: 0, dz: 0, level: 3 };
    const natural = opts.natural ?? [rat];
    const rabbits: AgentObject[] = [];
    const turns: number[] = [];
    const walks: string[] = [];
    const at = { x: 0xa9 * 192 + 50, y: 0xb4 * 192 + 60, heading: 0, cell: opts.cell ?? 0xa9b40033 };
    const d = new FakeDriver({
      observe: (o: { filter?: string }) => {
        const all = [...rabbits, ...natural];
        // Without a filter, as the door look asks: a door `door` m off until the walk.
        if (!o.filter) return { me: null, nearby: opts.door ? [{ guid: 0x7a5b4003, name: 'Door', kind: 'door', dist: opts.door + walks.length * 10, bearing: 0, relBearing: 0, dz: 0 }] : [], remembered: [], dialogs: [] };
        return { me: null, nearby: o.filter === 'monster' ? all : o.filter === 'corpse' ? all.map((r) => ({ ...r, guid: r.guid + 1, name: `Corpse of ${r.name}`, kind: 'corpse' })) : [], remembered: [], dialogs: [] };
      },
      where: () => ({ ...at, z: 0 }),
      // The movement probe: north (heading 0) stops 1 m out at the wall; every other way is open.
      probe: (to: { x: number; y: number }) => (to.y > at.y + 1 && Math.abs(to.x - at.x) < 0.5 ? { x: at.x, y: at.y + 1 } : to),
      turn: (h: number) => { turns.push(h); at.heading = h; return { ok: true, message: `facing ${h}` }; },
      walkTo: (t: string) => {
        walks.push(t);
        if (/^0x/.test(t)) { if (opts.exitTo !== undefined && opts.exitTo !== null) at.cell = opts.exitTo; } else at.x += 10;
        return { ok: true, message: 'arrived' };
      },
      onChat: (t: string) => { if (t === '@createliveops 2567 1 600') rabbits.push({ guid: 0x80000099 + rabbits.length * 2, name: 'Brown Rabbit', kind: 'monster', dist: 5, bearing: at.heading, relBearing: 0, dz: 0 }); },
      inventory: () => [],
      attack: (g: number) => ({ ok: true, message: `attacking #${g.toString(16)}` }),
      waitFor: () => {
        const target = rabbits.at(-1) ?? natural[0];
        if (opts.walled && rabbits.length === 1) return [{ type: 'target-lost', text: 'Brown Rabbit #80000099: no swings either way for 20 s (a wall stands between you (1.0 m along the line to it))' }];
        return [{ type: 'target-died', text: `You killed the ${target.name}!`, guid: target.guid }];
      },
      self: () => ({ dead: false, health: { cur: 100, max: 100 } }),
    });
    d.placeOf = () => Promise.resolve({ me: opts.place ?? 'outdoors', objects: {} });
    return { d, ctx: ctxOf(d, 'classicace-customdm', { admin, facts }), turns, walks };
  };
  it('a natural safe creature near is fought first: nothing spawned', async () => {
    const chicken: AgentObject = { guid: 0x80000020, name: 'The Chicken', kind: 'monster', dist: 20, bearing: 90, relBearing: 0, dz: 0, level: 4 };
    const { d, ctx } = field(true, { natural: [chicken] });
    const r = await killStep.run(ctx);
    expect(d.chats).toEqual([]);
    expect(r.status).toBe('ok');
    expect(ctx.state.kill).toEqual({ name: 'The Chicken', guid: 0x80000020, corpse: 0x80000021 });
  });
  it('--admin, none safe near, outdoors: it faces open ground (not the wall ahead), spawns a Brown Rabbit there and kills it', async () => {
    const { d, ctx, turns, walks } = field(true);
    const r = await killStep.run(ctx);
    expect(d.chats).toEqual(['@createliveops 2567 1 600']);
    expect(turns).toEqual([90]);
    expect(walks).toEqual([]);
    expect(r.status).toBe('ok');
    expect(r.detail).toMatch(/killed Brown Rabbit \(no safe creature within 150 m \(passed over: Tough Rat: hits up to 10.5\); spawned a Brown Rabbit #80000099 5 m off with @createliveops 2567 1 600 \(faced 90° \(12 m open\)\)/);
    expect(ctx.state.kill).toEqual({ name: 'Brown Rabbit', guid: 0x80000099, corpse: 0x8000009a, spawned: true });
  });
  it('beside a door (a shop just left): 10 m of open ground first, then the spawn; a door farther off changes nothing', async () => {
    const near = field(true, { door: 1.8 });
    const r = await killStep.run(near.ctx);
    expect(near.walks).toEqual(['10m E']);
    expect(near.d.chats).toEqual(['@createliveops 2567 1 600']);
    expect(r.status).toBe('ok');
    expect(r.detail).toMatch(/walked 10 m E off a door/);
    const far = field(true, { door: 12 });
    await killStep.run(far.ctx);
    expect(far.walks).toEqual([]);
  });
  it('a spawned rabbit the attack never reaches: one more spawn from 10 m along open ground, and that one is killed', async () => {
    const { d, ctx, turns, walks } = field(true, { walled: true });
    const r = await killStep.run(ctx);
    expect(d.chats).toEqual(['@createliveops 2567 1 600', '@createliveops 2567 1 600']);
    expect(walks).toEqual(['10m E']);
    expect(turns).toEqual([90, 90]);
    expect(r.status).toBe('ok');
    expect(r.detail).toMatch(/spawned a Brown Rabbit #8000009b .*walked 10 m E to try again.*\(after no swings at Brown Rabbit\)/);
  });
  // Live gate 99e3fd3b667a / 20effad2d459 / 1a3370d21a8d / 48f899318dbc (ClassicACE): the give-up on the first rabbit
  // sent CancelAttack while the server was still running the character to it, and the server answered "Action
  // cancelled!" (WeenieError 0x36, the bridge's client_refusal action 439 = 0x1B7). Expected after the step's own give-up only.
  const cancelAnswer: RefusalSeen = { source: 'server', code: 'we:0x0036', text: 'Action cancelled!', context: 'weenie_error', sink: 'spew', action: CANCEL_ATTACK_ACTION };
  it('after a give-up, the server\'s "Action cancelled!" answering the CancelAttack is expected; nothing else is', async () => {
    const { ctx } = field(true, { walled: true });
    const r = await killStep.run(ctx);
    expect(r.status).toBe('ok');
    const s = { ...emptySignals(), spew: ['Action cancelled!'], chat: ['Action cancelled!'], refusals: [cancelAnswer] };
    expect(assessHealth(HEALTHY, s, r.allow, r.allowRefusal)).toEqual([]);
    // The same code answering something else (a movement packet, no request at all) is still a problem.
    for (const action of [0xf61c, null]) {
      expect(assessHealth(HEALTHY, { ...s, refusals: [{ ...cancelAnswer, action }] }, r.allow, r.allowRefusal)).toEqual([
        'unexpected refusal (spew): "Action cancelled!"', `client_refusal we:0x0036 (weenie_error, shown: spew): "Action cancelled!"`,
      ]);
    }
  });
  it('no give-up: the same "Action cancelled!" after a plain kill is a problem', async () => {
    const chicken: AgentObject = { guid: 0x80000020, name: 'The Chicken', kind: 'monster', dist: 20, bearing: 90, relBearing: 0, dz: 0, level: 4 };
    const { ctx } = field(true, { natural: [chicken] });
    const r = await killStep.run(ctx);
    expect(r.status).toBe('ok');
    expect(r.allowRefusal).toBeUndefined();
    const s = { ...emptySignals(), spew: ['Action cancelled!'], refusals: [cancelAnswer] };
    expect(assessHealth(HEALTHY, s, r.allow, r.allowRefusal)).toHaveLength(2);
  });
  it('the same shape on the give walk: a fight with an attacker the agent gives up says so (gaveUp), a kill does not', async () => {
    const chick: AgentObject = { guid: 0x80000030, name: 'Chick', kind: 'monster', dist: 3, bearing: 0, relBearing: 0, dz: 0, attackingYou: 1 };
    const giveWith = (ending: { type: string; text: string; guid?: number }) => new FakeDriver({
      give: () => ({ ok: false, message: "You're under attack!", attacked: true }),
      observe: () => ({ me: null, nearby: [chick], remembered: [], dialogs: [] }),
      attack: () => ({ ok: true, message: 'attacking' }),
      waitFor: () => [ending],
      self: () => ({ dead: false, health: { cur: 100, max: 100 } }),
    });
    const lostD = giveWith({ type: 'target-lost', text: 'Chick #80000030: no swings either way for 20 s (blocked)' });
    const lost = await giveDefended(ctxOf(lostD, 'classicace-customdm'), 1, 2, null);
    expect('skip' in lost && lost.gaveUp).toBe(true);
    let gives = 0;
    const killedD = giveWith({ type: 'target-died', text: 'You killed the Chick!', guid: chick.guid });
    killedD.handlers.give = () => (gives++ ? { ok: true, message: 'given' } : { ok: false, message: "You're under attack!", attacked: true });
    const killed = await giveDefended(ctxOf(killedD, 'classicace-customdm'), 1, 2, null);
    expect('skip' in killed).toBe(false);
    expect(killed.gaveUp).toBeUndefined();
  });
  it('an expected server refusal clears one spew line per posted refusal; a second line, or a roll-up alone, does not', () => {
    expect(answersCancelAttack(cancelAnswer)).toBe(true);
    expect(answersCancelAttack({ ...cancelAnswer, code: 'we:0x0037' })).toBe(false);
    expect(answersCancelAttack({ ...cancelAnswer, context: 'attack_done' })).toBe(false);
    expect(answersCancelAttack({ ...cancelAnswer, source: 'client' })).toBe(false);
    const two = { ...emptySignals(), spew: ['Action cancelled!', 'Action cancelled!'], refusals: [cancelAnswer] };
    expect(assessHealth(HEALTHY, two, [], answersCancelAttack)).toEqual(['unexpected refusal (spew): "Action cancelled!"']);
    const rolled = { ...emptySignals(), spew: ['Action cancelled!'], refusals: [{ ...cancelAnswer, rollup: true }] };
    expect(assessHealth(HEALTHY, rolled, [], answersCancelAttack)).toEqual(['unexpected refusal (spew): "Action cancelled!"']);
  });
  it('in the Grocer (0xA9B4016A, placeOf unknown): it walks out first, and spawns only once in an outdoor cell', async () => {
    const { d, ctx, walks } = field(true, { cell: 0xa9b4016a, place: 'unknown', exitTo: 0xa9b40033 });
    const r = await killStep.run(ctx);
    expect(walks[0]).toMatch(/^0xA9B400/);
    expect(d.chats).toEqual(['@createliveops 2567 1 600']);
    expect(r.status).toBe('ok');
    expect(r.detail).toMatch(/walked out of the building to 0xA9B400/);
  });
  it('never spawns indoors: a walk out that leaves it in the room spawns nothing and skips, saying why', async () => {
    const { d, ctx } = field(true, { cell: 0xa9b4016a, place: 'unknown', exitTo: null });
    const r = await killStep.run(ctx);
    expect(d.chats).toEqual([]);
    expect(r.status).toBe('skipped');
    expect(r.detail).toMatch(/not spawning a Brown Rabbit: the character is in a building \(0xA9B4016A\)/);
  });
  it('the cell decides indoors: a landscape cell is outdoors, an interior one a building unless placeOf says dungeon', () => {
    expect(isOutdoorCell(0xa9b40033)).toBe(true);
    expect(isOutdoorCell(0xa9b4016a)).toBe(false);
    expect(isOutdoorCell(null)).toBe(false);
    expect(placeByCell(0xa9b4016a, 'unknown')).toBe('building');
    expect(placeByCell(0x01d20291, 'dungeon')).toBe('dungeon');
    expect(placeByCell(0xa9b40033, 'unknown')).toBe('outdoors');
    expect(placeByCell(null, 'dungeon')).toBe('dungeon');
  });
  it('without --admin: none safe near is the same skip as before, nothing typed', async () => {
    const { d, ctx } = field(false);
    const r = await killStep.run(ctx);
    expect(d.chats).toEqual([]);
    expect(r).toMatchObject({ status: 'skipped', detail: 'no safe creature within 150 m (passed over: Tough Rat: hits up to 10.5)' });
  });
  it('the open-ground check: the probe has to end within 1 m of where it was sent', () => {
    expect(probeOpen({ x: 10, y: 10 }, { x: 10.5, y: 10.5 })).toBe(true);
    expect(probeOpen({ x: 10, y: 10 }, { x: 10, y: 1 })).toBe(false);
    expect(probeOpen({ x: 10, y: 10 }, null)).toBe(false);
    expect(OPEN_TURNS[0]).toBe(0);
    expect(PREY_SPAWN_TRIES).toBe(2);
  });
});

describe('corpse-open: the spawned prey\'s corpse gets one more use', () => {
  const corpseDriver = (opensOn: number) => {
    let uses = 0;
    const walks: unknown[] = [];
    const d = new FakeDriver({
      use: () => { uses++; return uses >= opensOn ? { ok: true, message: 'used Corpse of Brown Rabbit; container open' } : { ok: true, message: 'used Corpse of Brown Rabbit; no reply within 10 s' }; },
      observe: () => ({ me: null, nearby: [], remembered: [], dialogs: [], windows: uses >= opensOn ? ['Container: Corpse of Brown Rabbit'] : [] }),
      walkTo: (t: unknown) => { walks.push(t); return { ok: true, message: 'arrived' }; },
      close: () => ({ ok: true, message: 'closed' }),
    });
    return { d, walks, uses: () => uses };
  };
  it('spawned: no reply the first time, walks beside it and uses it again; it opens', async () => {
    const { d, walks, uses } = corpseDriver(2);
    const ctx = ctxOf(d, 'classicace-customdm');
    ctx.state.kill = { name: 'Brown Rabbit', guid: 0x80037b81, corpse: 0x80037b82, spawned: true };
    const r = await corpseOpenStep.run(ctx);
    expect(r.status).toBe('ok');
    expect(uses()).toBe(2);
    expect(walks).toEqual([0x80037b82]);
    expect(r.detail).toMatch(/first use: used Corpse of Brown Rabbit; no reply within 10 s; walked beside it/);
  });
  it('natural: no second try; a corpse that won\'t open fails at once', async () => {
    const { d, walks, uses } = corpseDriver(2);
    const ctx = ctxOf(d, 'classicace-customdm');
    ctx.state.kill = { name: 'Black Rabbit', guid: 0x80000050, corpse: 0x80000051 };
    const r = await corpseOpenStep.run(ctx);
    expect(r.status).toBe('fail');
    expect(uses()).toBe(1);
    expect(walks).toEqual([]);
  });
});

describe('admin home: pyreals for vendor-buy', () => {
  const at = { place: 'outdoors' as Place, cell: 0xa9b40019, generalVendorM: 100, vendorData: true, health: 1 };
  it('ClassicACE\'s character had 4 pyreals ("sells nothing 4 pyreals pay for"): topped up; enough, unknown or AC1999: not', () => {
    const p = planHomeReturn(eraPlan('classicace-customdm'), { ...at, vendorData: false, generalVendorM: null, pyreals: 4 });
    expect(p).toMatchObject({ teleport: null, money: '@ci 273 500' });
    expect(p.why).toMatch(/4 pyreals, so @ci 273 500/);
    expect(planHomeReturn(eraPlan('eor'), { ...at, pyreals: HOME_MIN_PYREALS }).money).toBeNull();
    expect(planHomeReturn(eraPlan('eor'), { ...at, pyreals: null }).money).toBeNull();
    expect(planHomeReturn(eraPlan('eor'), { ...at, place: 'dungeon', pyreals: 0 })).toMatchObject({ teleport: '@telepoi Holtburg', money: '@ci 273 500' });
    expect(planHomeReturn(eraPlan('ac1999-retail'), { ...at, pyreals: 0 }).money ?? null).toBeNull();
  });
});

describe('shield-relog: the shield hand', () => {
  const item = (guid: number, name: string, validLocations: number, itemType = 0): HeldItem => ({ guid, name, wcid: 0, container: 1, itemType, validLocations });
  const wand = item(1, 'Wand', EQUIP_HELD, 0x8000);
  const dagger = item(2, 'Dagger', EQUIP_MELEE, 0x1);
  it('a wielded Wand keeps the shield off: wield a held one-handed weapon in its place', () => {
    expect(shieldHandPlan({ equipped: [wand], items: [dagger] })).toEqual({ blocker: wand, weapon: dagger });
  });
  it('no one-handed weapon held: weapon null (the step spawns a Dagger)', () => {
    expect(shieldHandPlan({ equipped: [wand], items: [item(3, 'Orb', EQUIP_HELD, 0x8000)] })).toEqual({ blocker: wand, weapon: null });
    expect(REGRESSION_WCIDS.oneHanded).toBe(314);
  });
  it('a bow blocks too; a one-handed sword or bare hands do not', () => {
    expect(shieldHandPlan({ equipped: [item(4, 'Shortbow', EQUIP_MISSILE, 0x100)], items: [dagger] }).blocker?.name).toBe('Shortbow');
    expect(shieldHandPlan({ equipped: [item(5, 'Sword', EQUIP_MELEE, 0x1)], items: [] })).toEqual({ blocker: null, weapon: null });
    expect(shieldHandPlan({ equipped: [], items: [dagger] })).toEqual({ blocker: null, weapon: null });
    expect(shieldHandPlan(null)).toEqual({ blocker: null, weapon: null });
  });
});

describe('running-jump-coast: out of the building to open ground', () => {
  it('the landscape cell of a global position (Holtburg\'s POI landing is 0xA9B40019)', () => {
    expect(outdoorCellAt(0xa9 * 192 + 84, 0xb4 * 192 + 7.1)).toBe(0xa9b40019);
    expect(outdoorCellAt(0xa9 * 192, 0xb4 * 192)).toBe(0xa9b40001);
    expect(outdoorCellAt(0xa9 * 192 + 191.9, 0xb4 * 192 + 191.9)).toBe(0xa9b40040);
    expect(outdoorCellAt(-1, 5)).toBeNull();
  });
  it('the cell under you first, then the four beyond it, across a landblock edge where it falls', () => {
    const cells = outdoorCellsAround({ x: 0xa9 * 192 + 84, y: 0xb4 * 192 + 7.1 });
    expect(cells.map((c) => c.toString(16))).toEqual(['a9b40019', 'a9b4001a', 'a9b40021', 'a9b30020', 'a9b40011']);
  });
});

describe('shield-relog: a shield with no magic', () => {
  // ClassicACE run 4fb889296: the spawned Metal Round Shield (1313) carries spells there (6; 4 in ACE-World) and
  // equipping it drew "Your Arcane Lore is too low to use that item's magic" (we:0x04c9). Round Shield (93) has none in
  // any era's data and the same Setup (0x02000162), so webac#26's pose check covers the same model.
  const shield = (guid: number, wcid: number, name: string): HeldItem => ({ guid, name, wcid, container: 1, itemType: 0x2, validLocations: SHIELD_SLOT });
  it('the spawn is the plain Round Shield', () => {
    expect(REGRESSION_WCIDS.shield).toBe(93);
  });
  it('--admin uses only the plain one (worn first), else spawns it; without --admin any shield held', () => {
    const magic = shield(1, 1313, 'Metal Round Shield');
    const plain = shield(2, 93, 'Round Shield');
    expect(pickShield({ equipped: [magic], items: [] }, true)).toBeUndefined();
    expect(pickShield({ equipped: [magic], items: [plain] }, true)).toBe(plain);
    expect(pickShield({ equipped: [plain], items: [shield(3, 93, 'Round Shield')] }, true)).toBe(plain);
    expect(pickShield({ equipped: [magic], items: [plain] }, false)).toBe(magic);
    expect(pickShield(null, true)).toBeUndefined();
  });
});
