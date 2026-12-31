/**
 * webac#47 (BUG.own-public-property-dropped) as a play-through step: aetheria-slot-live. With the inventory open, a
 * public AetheriaBitfield update naming the character draws the slot, and one that clears it takes the slot away.
 * The page-side reader runs against a real document; the step runs against a fake page (live: the lead).
 */
import { describe, expect, it } from 'vitest';
import {
  type ClientProbe, type PlaythroughDriver, type Signals, type StepContext, emptySignals, eraPlan, freshState, playthroughSteps, runPlaythrough,
} from '../tools/lib/playthrough.ts';
import {
  AETHERIA_JS, AETHERIA_SLOTS, type AetheriaSeen, aetheriaSlotLiveStep, judgeAetheria, regressionSteps, withRegressionSteps,
} from '../tools/lib/playthrough-regressions.ts';
import { scopeFor, stepsForEra } from '../tools/lib/live-gate-scope.ts';
import { aetheriaSigilVisible } from '../packages/renderer/src/ui/GameUI.js';
import { EquipMask } from '@ac/shared';
import { loadDomWindow } from './_harness/dom.js';

const planIds = (era: string): string[] =>
  withRegressionSteps(playthroughSteps(eraPlan(era), { admin: true }), regressionSteps(eraPlan(era), { admin: true })).map((s) => s.id);

describe('aetheria-slot-live: where it runs', () => {
  it('end of retail only, right after pack-bars', () => {
    const ids = planIds('eor');
    expect(ids.indexOf('aetheria-slot-live')).toBe(ids.indexOf('pack-bars') + 1);
    expect(planIds('classicace-customdm')).not.toContain('aetheria-slot-live');
    expect(planIds('ac1999-retail')).not.toContain('aetheria-slot-live');
  });
  it('the fast tier plays it for the handlers, the shared UI and the paperdoll', () => {
    for (const p of ['packages/renderer/src/network/OwnPublicProperties.ts', 'packages/renderer/src/main.ts', 'packages/renderer/src/ui/GameUI.ts', 'packages/renderer/src/ui/PaperDollRenderer.ts']) {
      expect(stepsForEra(scopeFor([p]).steps, planIds('eor')), p).toContain('aetheria-slot-live');
      expect(stepsForEra(scopeFor([p]).steps, planIds('ac1999-retail')), p).not.toContain('aetheria-slot-live');
    }
  });
});

describe('aetheria-slot-live: what it reads and how it judges', () => {
  it('its bits are the ones the paperdoll draws each slot for', () => {
    const masks = [EquipMask.SigilOne, EquipMask.SigilTwo, EquipMask.SigilThree];
    AETHERIA_SLOTS.forEach((s, i) => masks.forEach((m, j) => expect(aetheriaSigilVisible(m, s.bit)).toBe(i === j)));
  });
  it('AETHERIA_JS counts a slot only when it is what the player sees at its centre', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 800, innerHeight: 600 });
    const doc = win.document;
    const at = new Map<number, unknown>();
    const slot = (label: string, x: number, coveredBy?: unknown): void => {
      const el = doc.createElement('div');
      el.setAttribute('data-equip-slot', label);
      el.getBoundingClientRect = () => ({ x, y: 0, width: 32, height: 32 });
      doc.body.appendChild(el);
      at.set(x + 16, coveredBy ?? el);
    };
    slot('Blue Aetheria', 0);
    slot('Red Aetheria', 64, doc.body);
    const page = { __ac: { gameUI: { inventoryVisible: true } } };
    const document = { querySelector: (q: string) => doc.querySelector(q), elementFromPoint: (x: number) => at.get(x) ?? null };
    const run = new Function('window', 'document', `return ${AETHERIA_JS}`) as (w: unknown, d: unknown) => AetheriaSeen | null;
    expect(run(page, document)).toEqual({ open: true, bits: 1, covered: ['Red Aetheria'] });
    expect(run({}, document)).toBeNull();
  });
  it('judgeAetheria', () => {
    expect(judgeAetheria(1, { open: true, bits: 1, covered: [] })).toEqual([]);
    expect(judgeAetheria(1, { open: true, bits: 0, covered: [] })).toEqual(['slots drawn: none; the server sent Blue Aetheria']);
    expect(judgeAetheria(0, { open: true, bits: 3, covered: [] })[0]).toContain('Blue Aetheria, Yellow Aetheria; the server sent none');
    expect(judgeAetheria(1, { open: false, bits: 1, covered: [] })).toEqual(['the inventory closed']);
    expect(judgeAetheria(1, null).length).toBe(1);
  });
});

const HEALTHY: ClientProbe = { screen: 'world', inventoryRequest: null, busy: 0, dead: false, health: 1, character: 'Tester' };

/** An ACE page: the server keeps the bits; `live` = the client draws an update at once, else only what it logged in with. */
class FakePage implements PlaythroughDriver {
  t = 0; server: number; drawn: number; open = false; typed: string[] = []; freshProfile = true;
  constructor(public live: boolean, start = 0) { this.server = start; this.drawn = start; }
  enterWorld() { return Promise.resolve({ ok: true, detail: 'in' }); }
  async call<T>(m: string): Promise<T> { if (m === 'press') { this.open = true; return { ok: true, message: '' } as T; } throw new Error(`unexpected call ${m}`); }
  probe() { return Promise.resolve(HEALTHY); }
  uiState() { return Promise.resolve({}); }
  async chat(text: string) {
    this.typed.push(text);
    const m = /^@enable-aetheria (\d)$/.exec(text);
    if (m) { this.server = Number(m[1]); if (this.live) this.drawn = this.server; }
  }
  peek(): Signals { return emptySignals(); }
  drain(): Signals { return emptySignals(); }
  npcCreatures(g: number[]) { return Promise.resolve(g); }
  vendorStock() { return Promise.resolve(null); }
  placeOf() { return Promise.resolve({ me: 'outdoors' as const, objects: {} }); }
  magicFacts() { return Promise.resolve({ skills: [], mana: {} }); }
  clickIndicator() { return Promise.resolve({ found: false, lit: false }); }
  screenshot(name: string) { return Promise.resolve(`${name}.png`); }
  sleep(ms: number) { this.t += ms; return Promise.resolve(); }
  now() { return this.t; }
  async evaluate<T>(js: string): Promise<T> {
    if (js === AETHERIA_JS) return { open: this.open, bits: this.drawn, covered: [] } as T;
    if (js.includes('sidePackGuids')) return { packs: [1], items: [], equipped: [], mainCapacity: 102, selectedPack: 0, open: this.open } as T;
    return null as T;
  }
  async click() { /* none */ }
  async drag() { /* none */ }
  async key() { /* none */ }
  consoleLines() { return []; }
}
const ctxOf = (driver: PlaythroughDriver, era = 'eor'): StepContext => ({ driver, era: eraPlan(era), facts: null, state: { ...freshState(), character: 'Tester' }, log: () => undefined });
const play = async (page: FakePage, admin = true, era = 'eor') => (await runPlaythrough([aetheriaSlotLiveStep({ admin })], ctxOf(page, era))).records[0];

describe('aetheria-slot-live: the step against a fake page', () => {
  it('passes on a client that follows, from no slots and from all three, and leaves the character as it was', async () => {
    for (const start of [0, 7]) {
      const page = new FakePage(true, start);
      const rec = await play(page);
      expect(rec.status, rec.detail).toBe('ok');
      expect(page.server).toBe(start);
      expect(page.typed.slice(0, 4)).toEqual([0, 1, 3, 0].map((b) => `@enable-aetheria ${b}`));
    }
  });
  it('webac#47 as it was (right only after a relog) fails, whatever the character started with', async () => {
    const none = await play(new FakePage(false, 0));
    expect(none.status).toBe('fail');
    expect(none.detail).toMatch(/after @enable-aetheria 1: slots drawn: none; the server sent Blue Aetheria/);
    const all = new FakePage(false, 7);
    const rec = await play(all);
    expect(rec.status).toBe('fail');
    expect(rec.detail).toMatch(/after @enable-aetheria 0/);
    expect(all.server).toBe(7);
  });
  it('skips without --admin and outside end of retail, typing nothing', async () => {
    for (const [admin, era] of [[false, 'eor'], [true, 'classicace-customdm'], [true, 'ac1999-retail']] as const) {
      const page = new FakePage(true);
      expect((await play(page, admin, era)).status).toBe('skipped');
      expect(page.typed).toEqual([]);
    }
  });
});
