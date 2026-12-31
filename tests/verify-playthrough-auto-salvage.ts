/**
 * webac#37 (BUG.auto-salvage-no-material) as a play-through step: auto-salvage. A VTank Salvage loot rule takes a
 * Rusted Dirk off a spawned chest ("Loot this Container") and the routine puts it into the Ust. The pure verdicts, the
 * routine profile (through the engine's own lootRuleFor and normalizeRoutineProfile), where the step runs, and the
 * step against a fake page (the step itself runs live: the lead).
 */
import { describe, expect, it } from 'vitest';
import type { AgentItem } from '../packages/renderer/src/agent/types.ts';
import { lootRuleFor } from '../packages/renderer/src/agent/RoutineEngine.ts';
import { normalizeRoutineProfile } from '../packages/shared/src/routines/index.ts';
import {
  type ClientProbe, type PlaythroughDriver, type Signals, type StepContext, emptySignals, eraPlan, freshState, playthroughSteps, runPlaythrough, selectSteps,
} from '../tools/lib/playthrough.ts';
import {
  AUTO_SALVAGE, judgeBagName, ERA_REGRESSION_STEP_IDS, REGRESSION_STEP_IDS, TINKERING_MATERIAL, autoSalvageProfile, autoSalvageStep, autoSalvageSupported,
  judgeAutoSalvage, newSalvageBag, regressionSteps, salvageSaid, withRegressionSteps,
} from '../tools/lib/playthrough-regressions.ts';

const plan = (era: string, admin = false) => withRegressionSteps(playthroughSteps(eraPlan(era), { admin }), regressionSteps(eraPlan(era), { admin }));
const NAME = AUTO_SALVAGE.item.name;

describe('auto-salvage: where it runs', () => {
  it('the ACE eras only: end of retail and ClassicACE (AC1999 has no salvaging, no @ci / @createliveops)', () => {
    expect(autoSalvageSupported(eraPlan('eor'))).toBe(true);
    expect(autoSalvageSupported(eraPlan('classicace-customdm'))).toBe(true);
    expect(autoSalvageSupported(eraPlan('ac1999-retail'))).toBe(false);
    expect(plan('eor').map((s) => s.id)).toContain('auto-salvage');
    expect(plan('classicace-customdm').map((s) => s.id)).toContain('auto-salvage');
    expect(plan('ac1999-retail').map((s) => s.id)).not.toContain('auto-salvage');
    expect(ERA_REGRESSION_STEP_IDS).toEqual(['aetheria-slot-live', 'auto-salvage']);
    expect(REGRESSION_STEP_IDS).not.toContain('auto-salvage' as never);
  });
  it('runs after shield-relog and before running-jump-coast; --only picks it alone (with the world entry and pack space)', () => {
    for (const e of ['eor', 'classicace-customdm']) {
      const ids = plan(e).map((s) => s.id);
      expect(ids.indexOf('auto-salvage')).toBe(ids.indexOf('shield-relog') + 1);
      expect(ids.indexOf('auto-salvage') + 1).toBe(ids.indexOf('running-jump-coast'));
    }
    expect(selectSteps(plan('eor', true), ['auto-salvage']).map((s) => s.id)).toEqual(['enter-world', 'pack-space', 'admin-home', 'auto-salvage']);
  });
});

describe('auto-salvage: the routine profile is a player\'s VTank Salvage rule', () => {
  it('survives the engine\'s normalizer with looting on and the rule intact', () => {
    const p = normalizeRoutineProfile(autoSalvageProfile(NAME));
    expect(p.modules.looting).toBe(true);
    expect(p.modules.combat).toBe(false);
    expect(p.macro).toBeFalsy();
    expect(p.loot).toHaveLength(1);
    expect(p.loot[0].action).toBe('salvage');
  });
  it('the rule matches exactly the item (the engine\'s lootRuleFor), not a longer name', () => {
    const rules = autoSalvageProfile(NAME).loot;
    expect(lootRuleFor(rules, { name: 'Rusted Dirk', type: 'Melee Weapon' })?.action).toBe('salvage');
    expect(lootRuleFor(rules, { name: 'Rusted Dirk of Doom' })).toBeNull();
    expect(lootRuleFor(rules, { name: 'Dirk' })).toBeNull();
    // A name with regex characters is matched literally.
    expect(lootRuleFor(autoSalvageProfile('Axe (rusty)').loot, { name: 'Axe (rusty)' })?.action).toBe('salvage');
  });
});

describe('auto-salvage: reading what the routine said', () => {
  it('the engine\'s report and note wording', () => {
    expect(salvageSaid(['Salvaged Rusted Dirk'], NAME)).toMatchObject({ salvaged: true, kept: null });
    expect(salvageSaid(['12:00:01 salvage Rusted Dirk: salvaged Rusted Dirk'], NAME)).toMatchObject({ salvaged: true });
    expect(salvageSaid(['[VTank] Salvaged Rusted Dirk'], NAME).salvaged).toBe(true);
    expect(salvageSaid(['12:00:01 salvage Rusted Dirk: no answer to salvaging Rusted Dirk'], NAME).salvaged).toBe(false);
    expect(salvageSaid(['Kept Rusted Dirk unsalvaged: it has no material'], NAME).kept).toBe('it has no material');
    expect(salvageSaid(['12:00:01 salvage: kept Rusted Dirk: it has been tinkered'], NAME).kept).toBe('it has been tinkered');
    expect(salvageSaid(['No Ust in your inventory: items marked for salvage are kept until you carry one.'], NAME).noUst).toBe(true);
    expect(salvageSaid(['Took to salvage Rusted Dirk (rule: Salvage Rusted Dirk)'], NAME).took).toBe(true);
    // Another item's lines say nothing about this one.
    expect(salvageSaid(['Salvaged Iron Sword', 'Kept Iron Sword unsalvaged: it is worn'], NAME)).toEqual({ salvaged: false, kept: null, noUst: false, took: false });
  });
  it('newSalvageBag: a new bag of the material, or a held one that grew; never another material or a non-bag', () => {
    const bag = (guid: number, material: number, structure: number): AgentItem => ({ guid, name: 'Salvage', where: 'pack', itemType: TINKERING_MATERIAL, materialType: material, structure });
    const dirk: AgentItem = { guid: 9, name: NAME, where: 'pack', itemType: 0x1, materialType: 62 };
    expect(newSalvageBag([], [bag(1, 62, 3)], 62)?.guid).toBe(1);
    expect(newSalvageBag([bag(1, 62, 3)], [bag(1, 62, 3)], 62)).toBeNull();
    expect(newSalvageBag([bag(1, 62, 3)], [bag(1, 62, 5)], 62)?.guid).toBe(1);
    expect(newSalvageBag([], [bag(2, 61, 3)], 62)).toBeNull();
    expect(newSalvageBag([], [dirk], 62)).toBeNull();
  });
  it('judgeAutoSalvage: a kept line fails at once (webac#37 named); gone + a bag or "Salvaged" passes; otherwise it waits, then says what was missing', () => {
    const none = salvageSaid([], NAME);
    const base = { name: NAME, said: none, carried: false, seenCarried: false, bag: null, final: false };
    const bagItem: AgentItem = { guid: 1, name: 'Salvaged Pyreal', where: 'pack', itemType: TINKERING_MATERIAL, materialType: 62, structure: 2 };
    const noMat = judgeAutoSalvage({ ...base, said: salvageSaid(['Kept Rusted Dirk unsalvaged: it has no material'], NAME) });
    expect(noMat.status).toBe('fail');
    expect(noMat.detail).toContain('webac#37');
    expect(judgeAutoSalvage({ ...base, said: salvageSaid(['No Ust in your inventory: x'], NAME) }).status).toBe('fail');
    // Still in the chest (not carried, never seen carried): waiting, even with a bag of the material from elsewhere.
    expect(judgeAutoSalvage({ ...base, bag: bagItem }).status).toBe('pending');
    expect(judgeAutoSalvage({ ...base, seenCarried: true, bag: bagItem }).status).toBe('ok');
    expect(judgeAutoSalvage({ ...base, said: salvageSaid(['Salvaged Rusted Dirk'], NAME) }).status).toBe('ok');
    // Looted, still carried: waiting; at the end a fail naming it.
    expect(judgeAutoSalvage({ ...base, carried: true, seenCarried: true }).status).toBe('pending');
    expect(judgeAutoSalvage({ ...base, carried: true, seenCarried: true, final: true }).detail).toMatch(/looted but never salvaged/);
    expect(judgeAutoSalvage({ ...base, final: true }).detail).toMatch(/never took Rusted Dirk off the chest/);
    expect(judgeAutoSalvage({ ...base, seenCarried: true, final: true }).detail).toMatch(/no salvage bag/);
  });
});

// ── The step against a fake page ────────────────────────────────────────────

const HEALTHY: ClientProbe = { screen: 'world', inventoryRequest: null, busy: 0, dead: false, health: 1, character: 'Tester' };
const UST = 0x80000101, DIRK = 0x80000102, CHEST = 0x7a000103, BAG = 0x80000104;

type Mode = 'ok' | 'no-material' | 'row-without-material' | 'never-looted';

/** A page with an ACE admin's spawns, a chest, the VTank hotkey and a routine that loots and salvages as `mode` says. */
class FakePage implements PlaythroughDriver {
  t = 0;
  sig: Signals = emptySignals();
  freshProfile = true;
  inv: AgentItem[] = [];
  chests: Array<{ guid: number; name: string; kind: string; dist: number }> = [];
  inChest: number[] = [];
  open = false;
  notes: string[] = ['11:59:00 salvage: kept Rusted Dirk: an earlier run'];
  typed: string[] = [];
  calls: string[] = [];
  routine: 'off' | 'running' | 'stopped' = 'off';
  lootAt = -1;
  /** The server's open after a Use (its walk), its Uses that never open, and the Uses sent. */
  openDelayMs = 0;
  openAt = -1;
  lostUses = 0;
  uses = 0;
  puts = 0;
  constructor(public mode: Mode) {}
  enterWorld() { return Promise.resolve({ ok: true, detail: 'in' }); }
  async call<T>(method: string, args: unknown[] = []): Promise<T> {
    this.calls.push(method);
    const r = ((): unknown => {
      switch (method) {
        case 'inventory': return this.inv.map((i) => ({ ...i }));
        case 'where': return { x: 100, y: 100, z: 0, heading: 0, cell: 0xa9b40019 };
        case 'probe': return args[0];
        case 'turn': return { ok: true, message: 'turned' };
        case 'observe': {
          const o = args[0] as { max?: number };
          return o.max === 0 ? { nearby: [], windows: this.open ? ['Container: Chest'] : [] } : { nearby: this.chests };
        }
        case 'use': {
          // The server walks you there, then ActOnUse: Open (its ViewContents) after openDelayMs; a Use of a container
          // open to you closes it; a lost Use does nothing.
          this.uses++;
          if (args[0] !== CHEST) return { ok: false, message: 'no such thing' };
          if (this.open) { this.open = false; return { ok: true, message: 'closed the Chest' }; }
          if (this.lostUses > 0) { this.lostUses--; return { ok: true, message: 'Using the Chest' }; }
          this.openAt = this.t + this.openDelayMs;
          if (this.openDelayMs === 0) { this.open = true; this.openAt = -1; }
          return { ok: true, message: 'Using the Chest' };
        }
        case 'routineStatus': return { last: [...this.notes] };
        case 'routineStart': this.routine = 'running'; this.notes.push('12:00:00 started "Play-through salvage" in "Default"'); return { ok: true, message: 'running' };
        case 'routineStop': this.routine = 'stopped'; return { ok: true, message: 'stopped' };
        case 'close': this.open = false; return { ok: true, message: 'closed' };
        case 'drop': this.inv = this.inv.filter((i) => i.guid !== args[0]); return { ok: true, message: 'dropped' };
        default: throw new Error(`unexpected call ${method}`);
      }
    })();
    return r as T;
  }
  probe() { return Promise.resolve(HEALTHY); }
  uiState() { return Promise.resolve({}); }
  async chat(text: string) {
    this.typed.push(text);
    if (text === `@ci ${AUTO_SALVAGE.ust.wcid}`) this.inv.push({ guid: UST, name: 'Ust', where: 'pack', wcid: AUTO_SALVAGE.ust.wcid, itemType: 0x20000000 });
    if (text === `@ci ${AUTO_SALVAGE.item.wcid}`) {
      this.inv.push({ guid: DIRK, name: NAME, where: 'pack', wcid: AUTO_SALVAGE.item.wcid, itemType: 0x1, workmanship: 3, ...(this.mode === 'row-without-material' ? {} : { materialType: 62 }) });
    }
    if (text.startsWith(`@createliveops ${AUTO_SALVAGE.chest.wcid} `)) this.chests.push({ guid: CHEST, name: 'Chest', kind: 'object', dist: 2 });
  }
  peek(): Signals { return this.sig; }
  drain(): Signals { const s = this.sig; this.sig = emptySignals(); return s; }
  npcCreatures(g: number[]) { return Promise.resolve(g); }
  vendorStock() { return Promise.resolve(null); }
  placeOf() { return Promise.resolve({ me: 'outdoors' as const, objects: {} }); }
  magicFacts() { return Promise.resolve({ skills: [], mana: {} }); }
  clickIndicator() { return Promise.resolve({ found: false, lit: false }); }
  screenshot(name: string) { return Promise.resolve(`${name}.png`); }
  sleep(ms: number) {
    this.t += ms;
    if (this.openAt >= 0 && this.t >= this.openAt) { this.open = true; this.openAt = -1; }
    // The routine: the loot takes the dirk back into the pack, then salvageUpkeep runs on it.
    if (this.routine === 'running' && this.lootAt >= 0 && this.mode !== 'never-looted') {
      const since = this.t - this.lootAt;
      if (since >= 1000 && this.inChest.includes(DIRK)) {
        this.inChest = this.inChest.filter((g) => g !== DIRK);
        this.inv.push({ guid: DIRK, name: NAME, where: 'pack', wcid: AUTO_SALVAGE.item.wcid, itemType: 0x1, workmanship: 3, materialType: 62 });
        this.sig.chat.push('Took to salvage Rusted Dirk (rule: Salvage Rusted Dirk)');
        this.open = false;
      } else if (since >= 3000 && this.inv.some((i) => i.guid === DIRK)) {
        if (this.mode === 'no-material') {
          this.notes.push('12:00:03 salvage: kept Rusted Dirk: it has no material');
          this.sig.chat.push('Kept Rusted Dirk unsalvaged: it has no material');
        } else {
          this.inv = this.inv.filter((i) => i.guid !== DIRK);
          this.inv.push({ guid: BAG, name: 'Salvage', where: 'pack', itemType: TINKERING_MATERIAL, materialType: 62, structure: 1, workmanship: 3 });
          this.notes.push('12:00:03 salvage Rusted Dirk: salvaged Rusted Dirk');
          this.sig.chat.push('Salvaged Rusted Dirk');
        }
      }
    }
    return Promise.resolve();
  }
  now() { return this.t; }
  async evaluate<T>(js: string): Promise<T> {
    if (js.includes('sidePackGuids')) {
      const items = this.inv.map((i) => ({ guid: i.guid, name: i.name, wcid: i.wcid ?? 0, container: 1, itemType: i.itemType ?? 0, validLocations: 0 }));
      return { packs: [1], items, equipped: [], mainCapacity: 102, selectedPack: 0, open: true } as T;
    }
    if (js.includes('openContainerGuid')) return (this.open ? CHEST : 0) as T;
    if (js.includes('putInPack')) {
      const m = /putInPack\((\d+), (\d+)\)/.exec(js)!;
      this.puts++;
      // The server refuses a put into a chest not open to you (Player_Inventory.cs: TheContainerIsClosed): the message goes out.
      if (Number(m[2]) !== CHEST || !this.open) { this.sig.spew.push('The Rusted Dirk can\'t be put in the container - the container is closed'); return true as T; }
      this.inv = this.inv.filter((i) => i.guid !== Number(m[1]));
      this.inChest.push(Number(m[1]));
      return true as T;
    }
    if (js.includes('lootThis')) {
      if (this.routine !== 'running') return { ok: false, message: 'no routine is running' } as T;
      if (!this.open) return { ok: false, message: 'Open or select a corpse or chest first.' } as T;
      this.lootAt = this.t;
      return { ok: true, message: 'looting this container' } as T;
    }
    if (js.includes('acTooltipText')) { // the pack cell's tooltip, with the material in front
      const i = this.inv.find((x) => js.includes(`"${x.guid}"`));
      return (i ? this.shownName(i.name) : null) as T;
    }
    return null as T;
  }
  /** What a cell shows for a name; a test makes it the bare one. */
  shownName = (name: string): string => `Pyreal ${name}`;
  async click() { /* none */ }
  async drag() { /* none */ }
  async key() { /* none */ }
  consoleLines() { return []; }
}

const ctxOf = (driver: PlaythroughDriver, era = 'eor'): StepContext => ({ driver, era: eraPlan(era), facts: null, state: { ...freshState(), character: 'Tester' }, log: () => undefined });

describe('auto-salvage: the step against a fake page', () => {
  it('passes when the loot rule took the dirk and the routine salvaged it into a bag; stops the routine and drops the bag, keeps the Ust', async () => {
    const page = new FakePage('ok');
    const res = await runPlaythrough([autoSalvageStep({ admin: true })], ctxOf(page));
    const rec = res.records[0];
    expect(rec.status, rec.detail + rec.problems.join('; ')).toBe('ok');
    expect(rec.detail).toMatch(/^Rusted Dirk went into the Ust: Salvage \(material 62, 1 units\)/);
    expect(page.typed).toEqual(['@ci 20646', '@ci 23320', '@createliveops 143 1 300']);
    expect(page.routine).toBe('stopped');
    expect(page.inv.map((i) => i.guid)).toEqual([UST]);
    expect(rec.detail).toContain('dropped Salvage');
    // The earlier run's kept line in the routine's log is not this run's.
    expect(rec.detail).not.toMatch(/KEPT/);
  });
  it('ClassicACE gate run 2026-12-06: the server opens the chest only after its walk; the put waits for the ViewContents (no "container is closed")', async () => {
    const page = new FakePage('ok');
    page.openDelayMs = 4000;
    const res = await runPlaythrough([autoSalvageStep({ admin: true })], ctxOf(page, 'classicace-customdm'));
    const rec = res.records[0];
    expect(rec.status, rec.detail + rec.problems.join('; ')).toBe('ok');
    expect(page.uses).toBe(1);
    expect(page.puts).toBe(1);
    expect(rec.signals.spew).toEqual([]);
    expect(rec.detail).toMatch(/opened it \(use 1: its ViewContents came 4\.0 s after the use answered\)/);
  });
  it('a Use that never opens the chest is sent once more; the item goes in after the second', async () => {
    const page = new FakePage('ok');
    page.lostUses = 1;
    const res = await runPlaythrough([autoSalvageStep({ admin: true })], ctxOf(page, 'classicace-customdm'));
    expect(res.records[0].status).toBe('ok');
    expect(page.uses).toBe(2);
    expect(page.puts).toBe(1);
    expect(res.records[0].detail).toMatch(/use 1 \(Using the Chest\): no ViewContents in 10 s \(open container: none\); use 2: its ViewContents came/);
  });
  it('a chest that never opens fails naming both Uses, puts nothing in, and drops the dirk again', async () => {
    const page = new FakePage('ok');
    page.lostUses = 5;
    const res = await runPlaythrough([autoSalvageStep({ admin: true })], ctxOf(page));
    expect(res.records[0].status).toBe('fail');
    expect(res.records[0].detail).toMatch(/^the Chest did not open: use 1 .*; use 2 .*no ViewContents/);
    expect(page.uses).toBe(2);
    expect(page.puts).toBe(0);
    expect(page.inv.map((i) => i.guid)).toEqual([UST]);
    expect(page.calls).not.toContain('routineStart');
  });
  it('a Ust already held is not spawned again', async () => {
    const page = new FakePage('ok');
    page.inv.push({ guid: UST, name: 'Ust', where: 'pack', wcid: AUTO_SALVAGE.ust.wcid, itemType: 0x20000000 });
    const res = await runPlaythrough([autoSalvageStep({ admin: true })], ctxOf(page, 'classicace-customdm'));
    expect(res.records[0].status).toBe('ok');
    expect(page.typed).toEqual(['@ci 23320', '@createliveops 143 1 300']);
  });
  it('webac#37 as it was: "Kept Rusted Dirk unsalvaged: it has no material" fails the step, and the dirk is dropped again', async () => {
    const page = new FakePage('no-material');
    const res = await runPlaythrough([autoSalvageStep({ admin: true })], ctxOf(page));
    const rec = res.records[0];
    expect(rec.status).toBe('fail');
    expect(rec.detail).toMatch(/^KEPT UNSALVAGED: "Kept Rusted Dirk unsalvaged: it has no material" \(webac#37/);
    expect(page.routine).toBe('stopped');
    expect(page.inv.map((i) => i.guid)).toEqual([UST]);
  });
  it('a pack row without materialType fails before any routine runs (the shape main.ts\'s inventory() regressed to)', async () => {
    const page = new FakePage('row-without-material');
    const res = await runPlaythrough([autoSalvageStep({ admin: true })], ctxOf(page));
    expect(res.records[0].status).toBe('fail');
    expect(res.records[0].detail).toMatch(/pack row says materialType none, not 62/);
    expect(page.calls).not.toContain('routineStart');
    expect(page.inv.map((i) => i.guid)).toEqual([UST]);
  });
  it('a loot that never takes the dirk fails at the end, naming it', async () => {
    const page = new FakePage('never-looted');
    const res = await runPlaythrough([autoSalvageStep({ admin: true })], ctxOf(page));
    expect(res.records[0].status).toBe('fail');
    expect(res.records[0].detail).toMatch(/never took Rusted Dirk off the chest/);
    expect(page.routine).toBe('stopped');
  });
  it('skips without --admin and in AC1999, typing nothing', async () => {
    for (const [era, admin, why] of [['eor', false, /needs --admin/], ['ac1999-retail', true, /no salvaging/]] as const) {
      const page = new FakePage('ok');
      const res = await runPlaythrough([autoSalvageStep({ admin })], ctxOf(page, era));
      expect(res.records[0].status).toBe('skipped');
      expect(res.records[0].detail).toMatch(why);
      expect(page.typed).toEqual([]);
    }
  });
});

describe('auto-salvage: the bag is shown with its material (webac#41)', () => {
  const okV = { status: 'ok', detail: 'salvaged' };
  it('the material passes; the bare server name or no cell fails', () => {
    expect(judgeBagName(okV, 'Salvage (12)', 76, 'Pine Salvage (12)').status).toBe('ok');
    expect(judgeBagName(okV, 'Salvage (12)', 76, 'Salvage (12)')).toEqual({ status: 'fail', detail: 'the bag\'s tooltip says "Salvage (12)", not "Pine Salvage (12)"' });
    expect(judgeBagName(okV, 'Salvage (12)', 76, null).status).toBe('fail');
  });
});
