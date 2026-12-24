import { describe, expect, it } from 'vitest';
import {
  type ClientProbe, type HomeFacts, type Place, type PlaythroughDriver, type Signals, type StepContext, type VendorSpot,
  HOME_HEAL_BELOW, HOME_VENDOR_M, adminHomeStep, emptySignals, eraPlan, freshState, homeCommand, planHomeReturn, playthroughSteps, selectSteps,
} from '../tools/lib/playthrough.ts';
import { withRegressionSteps, regressionSteps } from '../tools/lib/playthrough-regressions.ts';
import { IMPLICIT_STEPS } from '../tools/lib/live-gate-scope.ts';
import { LEDGE_ERAS, tripHome } from '../tools/lib/ledge-drop.ts';
import { relog } from '../tools/lib/playthrough-regressions.ts';

// The live gate's persistent character drifted into a dungeon (+Firsthour Dvyme, cell 0x01D20291) and for weeks every
// gate run skipped the vendor, kill, corpse and running-jump steps. With --admin the admin-home step sends an
// ACE-family era's character back to Holtburg when it is in a dungeon or far from any general vendor.

const DUNGEON_CELL = 0x01d20291;
/** Holtburg's POI destination (ACE points_of_interest 'Holtburg' → weenie 42820 → 0xA9B40019 [84 7.1 94]). */
const HOLTBURG_CELL = 0xa9b40019;
const HOLTBURG = { x: 0xa9 * 192 + 84, y: 0xb4 * 192 + 7.1 };
const SPOTS: VendorSpot[] = [
  { name: 'Shopkeeper Renald', wcid: 1, cell: 0xa9b40150, x: HOLTBURG.x + 60, y: HOLTBURG.y + 80, general: true },
  { name: 'Ladim the Bowyer', wcid: 2, cell: 0xa9b40160, x: HOLTBURG.x + 20, y: HOLTBURG.y, general: false },
];

const facts = (f: Partial<HomeFacts>): HomeFacts => ({ place: 'outdoors', cell: HOLTBURG_CELL, generalVendorM: 100, vendorData: true, health: 1, ...f });

describe('admin home: the decision', () => {
  it('ACE-family eras go home with @telepoi Holtburg; AC1999 has none', () => {
    expect(homeCommand(eraPlan('eor'))).toBe('@telepoi Holtburg');
    expect(homeCommand(eraPlan('classicace-customdm'))).toBe('@telepoi Holtburg');
    expect(homeCommand(eraPlan('ac1999-retail'))).toBeNull();
  });
  it('a character in a dungeon cell is teleported, and the reason names the cell', () => {
    const p = planHomeReturn(eraPlan('eor'), facts({ place: 'dungeon', cell: DUNGEON_CELL, generalVendorM: null }));
    expect(p.teleport).toBe('@telepoi Holtburg');
    expect(p.why).toMatch(/in a dungeon \(cell 0x01D20291\)/);
    expect(p.heal).toBeNull();
  });
  it('outdoors or in a building far from any general vendor (the world data knows its vendors): teleported', () => {
    for (const place of ['outdoors', 'building', 'unknown'] as Place[]) {
      const p = planHomeReturn(eraPlan('eor'), facts({ place, cell: 0x12340021, generalVendorM: null }));
      expect(p.teleport, place).toBe('@telepoi Holtburg');
      expect(p.why).toContain(`no general vendor within ${HOME_VENDOR_M} m`);
    }
  });
  it('home already: nothing typed (idempotent)', () => {
    const p = planHomeReturn(eraPlan('eor'), facts({ generalVendorM: 100 }));
    expect(p).toEqual({ teleport: null, heal: null, money: null, why: expect.stringMatching(/home already .*a general vendor 100 m off.*nothing typed/) });
    expect(planHomeReturn(eraPlan('eor'), facts({ place: 'building', cell: 0xa9b40150, generalVendorM: 5 })).teleport).toBeNull();
  });
  it('an era with no vendor data (ClassicACE CustomDM) goes home only from a dungeon', () => {
    const dm = eraPlan('classicace-customdm');
    expect(planHomeReturn(dm, facts({ vendorData: false, generalVendorM: null })).teleport).toBeNull();
    expect(planHomeReturn(dm, facts({ place: 'dungeon', cell: DUNGEON_CELL, vendorData: false, generalVendorM: null })).teleport).toBe('@telepoi Holtburg');
  });
  it('AC1999 is left where it is, even in a dungeon', () => {
    const p = planHomeReturn(eraPlan('ac1999-retail'), facts({ place: 'dungeon', cell: DUNGEON_CELL, health: 0.2 }));
    expect(p).toMatchObject({ teleport: null, heal: null });
    expect(p.why).toMatch(/no admin teleport home in ac1999-retail/);
  });
  it('low health at the start gets @heal (the kill step backs off below half); full or unknown health does not', () => {
    expect(planHomeReturn(eraPlan('eor'), facts({ health: HOME_HEAL_BELOW - 0.05 })).heal).toBe('@heal');
    expect(planHomeReturn(eraPlan('eor'), facts({ place: 'dungeon', health: 0.3 }))).toMatchObject({ teleport: '@telepoi Holtburg', heal: '@heal' });
    expect(planHomeReturn(eraPlan('eor'), facts({ health: 1 })).heal).toBeNull();
    expect(planHomeReturn(eraPlan('eor'), facts({ health: null })).heal).toBeNull();
  });
});

describe('admin home: where it runs', () => {
  const plan = (era: string, admin: boolean) => withRegressionSteps(playthroughSteps(eraPlan(era), { admin }), regressionSteps(eraPlan(era), { admin }));
  it('with --admin in ACE-family eras, before the panels, vendors, prey and running jump; never without --admin or in AC1999', () => {
    for (const era of ['eor', 'classicace-customdm']) {
      const ids = plan(era, true).map((s) => s.id);
      const at = ids.indexOf('admin-home');
      expect(at, era).toBeGreaterThan(0);
      for (const later of ['panel-inventory', 'vendor-buy', 'kill', 'corpse-open', 'running-jump-coast', 'toolbar-relog', 'logout-relogin']) expect(ids.indexOf(later), `${era} ${later}`).toBeGreaterThan(at);
      expect(plan(era, false).some((s) => s.id === 'admin-home')).toBe(false);
    }
    expect(plan('ac1999-retail', true).some((s) => s.id === 'admin-home')).toBe(false);
  });
  it('runs with any --only (the live gate\'s --fast scope), and the gate never passes it itself', () => {
    expect(selectSteps(plan('eor', true), ['vendor-buy']).map((s) => s.id)).toEqual(['enter-world', 'pack-space', 'admin-home', 'vendor-buy']);
    expect(IMPLICIT_STEPS.has('admin-home')).toBe(true);
  });
});

const HEALTHY: ClientProbe = { screen: 'world', inventoryRequest: null, busy: 0, dead: false, health: 1, character: 'Firsthour Dvyme' };

/** A client whose @telepoi goes through portal space for `portalSeconds`, then lands at Holtburg (unless `reply` says no). */
class HomeDriver implements Partial<PlaythroughDriver> {
  t = 0;
  sig: Signals = emptySignals();
  chats: string[] = [];
  at: { x: number; y: number; cell: number; place: Place } = { x: 192 + 69, y: 0xd2 * 192 - 27, cell: DUNGEON_CELL, place: 'dungeon' };
  health = 1;
  portalUntil = -1;
  constructor(public opts: { portalSeconds?: number; reply?: string; never?: boolean } = {}) {}
  async call<T>(method: string): Promise<T> {
    if (method === 'where') return { x: this.at.x, y: this.at.y, z: 0, cell: this.at.cell } as T;
    throw new Error(`unexpected call ${method}`);
  }
  async placeOf() { return { me: this.at.place, objects: {} }; }
  async probe(): Promise<ClientProbe> { return { ...HEALTHY, health: this.health, screen: this.t < this.portalUntil ? 'portal-space' : 'world' }; }
  async chat(text: string) {
    this.chats.push(text);
    if (text === '@heal') { this.health = 1; return; }
    if (this.opts.reply) { this.sig.chat.push(this.opts.reply); return; }
    if (this.opts.never) return;
    this.portalUntil = this.t + (this.opts.portalSeconds ?? 4) * 1000;
    this.at = { ...HOLTBURG, cell: HOLTBURG_CELL, place: 'outdoors' };
  }
  peek(): Signals { return { ...this.sig, chat: [...this.sig.chat] }; }
  async sleep(ms: number) { this.t += ms; }
  now() { return this.t; }
}

const ctxOf = (d: HomeDriver, era = 'eor', vendorSpots: VendorSpot[] | null = SPOTS) => {
  const lines: string[] = [];
  const ctx: StepContext = { driver: d as unknown as PlaythroughDriver, era: eraPlan(era), facts: null, vendorSpots, state: freshState(), log: (m) => lines.push(m) };
  return { ctx, lines };
};

describe('admin home: the step', () => {
  it('in a dungeon: types @telepoi Holtburg, waits out portal space, and reports the arrival and why', async () => {
    const d = new HomeDriver({ portalSeconds: 5 });
    const { ctx, lines } = ctxOf(d);
    const r = await adminHomeStep.run(ctx);
    expect(d.chats).toEqual(['@telepoi Holtburg']);
    expect(r.status).toBe('ok');
    expect(r.detail).toMatch(/in a dungeon \(cell 0x01D20291\): @telepoi Holtburg; arrived through portal space: outdoors, cell 0xA9B40019, a general vendor 100 m off/);
    expect(lines.join('\n')).toMatch(/home: in a dungeon.*\n.*home: arrived/);
    expect(d.t).toBeGreaterThanOrEqual(5000);
  });
  it('already home: nothing typed', async () => {
    const d = new HomeDriver();
    d.at = { ...HOLTBURG, cell: HOLTBURG_CELL, place: 'outdoors' };
    const r = await adminHomeStep.run(ctxOf(d).ctx);
    expect(d.chats).toEqual([]);
    expect(r.status).toBe('ok');
    expect(r.detail).toMatch(/home already/);
  });
  it('low health at home: only @heal', async () => {
    const d = new HomeDriver();
    d.at = { ...HOLTBURG, cell: HOLTBURG_CELL, place: 'outdoors' };
    d.health = 0.4;
    const r = await adminHomeStep.run(ctxOf(d).ctx);
    expect(d.chats).toEqual(['@heal']);
    expect(r.detail).toMatch(/@heal: health now 100%/);
  });
  it('a server that refuses the POI fails the step, quoting it', async () => {
    const d = new HomeDriver({ reply: 'Location: "Holtburg" not found. Use "list" to display all valid locations.' });
    const r = await adminHomeStep.run(ctxOf(d).ctx);
    expect(r.status).toBe('fail');
    expect(r.detail).toMatch(/the server said "Location: "Holtburg" not found/);
  });
  it('silence (no access) fails after 90 s instead of letting the location steps skip', async () => {
    const d = new HomeDriver({ never: true });
    const r = await adminHomeStep.run(ctxOf(d).ctx);
    expect(r.status).toBe('fail');
    expect(r.detail).toMatch(/still not home 90 s later/);
  });
});

// tools/probe-ledge-drop.ts teleports the same lgate* characters into Mountain Keep; its trip home is a cleanup that
// runs once from the normal end, a finally after an error, or a signal, and never hides the error that ended the run.
describe('ledge-drop probe: the trip home always runs', () => {
  const fake = (opts: { sendFails?: string } = {}) => {
    const sent: string[] = [];
    const lines: string[] = [];
    const slept: number[] = [];
    const home = tripHome(LEDGE_ERAS.eor.home, {
      send: async (cmd) => { sent.push(cmd); if (opts.sendFails) throw new Error(opts.sendFails); },
      settle: async (ms) => { slept.push(ms); },
      log: (m) => lines.push(m),
    });
    return { home, sent, lines, slept };
  };
  /** The probe's shape: work in a try, its error caught and logged, the trip home in the finally. */
  const probe = async (h: ReturnType<typeof fake>['home'], work: () => Promise<void>) => {
    let aborted: string | null = null;
    let code = 0;
    try { await work(); } catch (e) { aborted = (e as Error).message; code = 1; } finally {
      if (await h.run(code ? 'after the abort' : 'end of run')) code ||= 1;
    }
    return { aborted, code };
  };

  it('a probe that dies after the teleport still sends the character home, once', async () => {
    const f = fake();
    const r = await probe(f.home, async () => { f.home.arm(); throw new Error('the teleport never put the body at the spot'); });
    expect(f.sent).toEqual(['@telepoi Holtburg']);
    expect(f.slept).toEqual([8000]);
    expect(f.lines).toEqual(['  @telepoi Holtburg (after the abort)']);
    expect(r).toEqual({ aborted: 'the teleport never put the body at the spot', code: 1 });
    expect(await f.home.run('signal', 2000)).toBeNull();
    expect(f.sent).toHaveLength(1);
    expect(f.home.sent).toBe(true);
  });
  it('a failure sending it home is logged and returned, and the original error stays the reported one', async () => {
    const f = fake({ sendFails: 'Target page, context or browser has been closed' });
    const r = await probe(f.home, async () => { f.home.arm(); throw new Error('never entered the world in 6 min'); });
    expect(r.aborted).toBe('never entered the world in 6 min');
    expect(r.code).toBe(1);
    expect(f.lines.at(-1)).toBe('  the trip home (@telepoi Holtburg) failed: Target page, context or browser has been closed');
  });
  it('a failed trip home after a clean run fails the run', async () => {
    const f = fake({ sendFails: 'boom' });
    expect(await probe(f.home, async () => { f.home.arm(); })).toEqual({ aborted: null, code: 1 });
  });
  it('a signal mid-run sends it home with a short settle; the finally then does nothing more', async () => {
    const f = fake();
    f.home.arm();
    expect(await f.home.run('signal', 2000)).toBeNull();
    expect(f.slept).toEqual([2000]);
    expect(await f.home.run('end of run')).toBeNull();
    expect(f.sent).toEqual(['@telepoi Holtburg']);
  });
  it('before the world (never armed) nothing is typed', async () => {
    const f = fake();
    const r = await probe(f.home, async () => { throw new Error('never entered the world in 6 min'); });
    expect(f.sent).toEqual([]);
    expect(r.code).toBe(1);
  });
});

describe('relog: nothing near the gate character may kill it while it logs out', () => {
  const order = async (key: string, admin: boolean): Promise<string[]> => {
    const seen: string[] = [];
    let screen = 'world';
    const driver = {
      chat: async (t: string) => { seen.push(t); },
      call: async (m: string) => { seen.push(m); screen = m === 'logout' ? 'character-select' : 'world'; return { ok: true, message: '' }; },
      probe: async () => ({ screen }),
      sleep: async () => {},
    };
    const r = await relog({ driver, era: { key }, admin, state: { character: 'X' } } as unknown as Parameters<typeof relog>[0]);
    expect(r.ok).toBe(true);
    return seen;
  };
  it('kills what is near first, with the server\'s own command', async () => {
    expect(await order('eor', true)).toEqual(['@smite all', 'logout', 'enterWorld']);
    expect(await order('classicace-customdm', true)).toEqual(['@smite all', 'logout', 'enterWorld']);
    expect(await order('ac1999-retail', true)).toEqual(['@instakill 60', 'logout', 'enterWorld']);
  });
  it('types nothing without --admin', async () => {
    expect(await order('eor', false)).toEqual(['logout', 'enterWorld']);
  });
});
