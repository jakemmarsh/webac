/**
 * AGENT.spell-bars — ac_spell_bar: an agent reads and edits the character's
 * spell bars, so the spells it learns are on a bar when the human plays
 * (Jake, 2026-12-20).
 *
 * Ground truth:
 *  - Retail: a drop on a tab is SpellCastSubMenu::AddFavorite @ 0x004c7060
 *    (RemoveSpellFromMenu @ 0x004c68f0 first, so a spell already on the tab
 *    moves and is never doubled; insert at the index, the rest shift right;
 *    Event_AddSpellFavorite); picking a shortcut up is RemoveSpellFromMenu
 *    (Event_RemoveSpellFavorite).
 *  - Servers: ACE Player_Character.cs HandleActionAddSpellFavorite (bar ≤ 7,
 *    SpellIsKnown, Character.AddSpellToBar clamps the index to the end and
 *    shifts the rest; a spell already on the bar is left) /
 *    HandleActionRemoveSpellFavorite; ClassicACE the same; the GDL family's
 *    PlayerModule::AddSpellFavorite (favorite_spells_[8], remove then
 *    InsertAt); the AC1999 server's ADD_TO_SPELLBAR with the bar fixed at 0
 *    (favorite_spells_[0]). Every era stores them; 1999 has one bar.
 *
 * Drives the real chain: the ac_spell_bar / ac_spells tools (local and hosted
 * callers) → AgentApi → the real GameUI spell bar (happy-dom) → its
 * callbacks → the real GameActions → the bytes sent, replayed into a model
 * of ACE's stored bars.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { FakeHost } from './_harness/agentFake';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi';
import { READ_METHODS } from '../packages/renderer/src/agent/claudeControl';
import { closestSpellNames, spellBarsText } from '../packages/renderer/src/agent/spellBars';
import { spellsOffBar } from '../packages/renderer/src/agent/format';
import type { AgentSpell } from '../packages/renderer/src/agent/types';
import { eraProfile } from '../packages/renderer/src/era/EraProfiles.js';
import { eraClientRules } from '../packages/renderer/src/era/EraFeatures.js';
import { GameActions, type SendGameAction } from '../packages/renderer/src/network/GameActions.js';
import { PingLatencyTracker } from '../packages/renderer/src/network/PingLatencyTracker.js';
import { GameActionType } from '../packages/network/src/index.js';
import { LOCAL_ONLY_TOOLS, SPELL_BAR_ACTIONS, TOOLS, TOOL_CALLER, type ToolCaller } from '../tools/ac-agent/tools';
import { handle } from '../tools/ac-agent/mcp-server';
import { HOSTED_GUIDE } from '../tools/ac-agent/hostedGuide';

const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'HTMLCanvasElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'] as const;

const BOOK: Array<[number, string, string]> = [
  [27, 'Flame Bolt I', 'War'], [28, 'Flame Bolt II', 'War'], [6, 'Heal Self I', 'Life'], [2, 'Strength Self I', 'Creature'],
  [24, 'Armor Self I', 'Life'], [51, 'Blade Bane I', 'Item'],
];
const uiSpell = (id: number, name: string) => ({ id, name, school: 1, level: 1, power: 10, manaCost: 10, difficulty: 10, duration: 1800, components: [1], targetType: 0, iconId: 0x06001000 + id, desc: '' });
const agentSpell = ([id, name, school]: [number, string, string]): AgentSpell => ({ id, name, school, level: /II$/.test(name) ? 2 : 1 });

/** ACE's stored bars (Character.AddSpellToBar / TryRemoveSpellFromBar), fed the bytes the client sent. */
class StoredBars {
  bars: number[][] = Array.from({ length: 8 }, () => []);
  log: string[] = [];
  apply(type: GameActionType, payload: Uint8Array): void {
    const v = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const u = (i: number) => v.getUint32(i * 4, true);
    if (type === GameActionType.AddSpellFavorite) {
      const [spell, pos, bar] = [u(0), u(1), u(2)];
      this.log.push(`add ${spell} @${pos} bar ${bar}`);
      if (bar > 7 || this.bars[bar].includes(spell)) return;
      this.bars[bar].splice(Math.min(pos, this.bars[bar].length), 0, spell);
    } else if (type === GameActionType.RemoveSpellFavorite) {
      const [spell, bar] = [u(0), u(1)];
      this.log.push(`remove ${spell} bar ${bar}`);
      const i = this.bars[bar]?.indexOf(spell) ?? -1;
      if (i !== -1) this.bars[bar].splice(i, 1);
    }
  }
}

describe('ac_spell_bar: the character\'s spell bars through the game\'s own bar', () => {
  const saved: Record<string, unknown> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let domWindow: any; let GameUI: any;
  beforeAll(async () => {
    domWindow = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
    installDomGlobals(domWindow, DOM_GLOBALS as never, saved);
    GameUI = (await import('../packages/renderer/src/ui/GameUI.js')).GameUI;
  });
  afterAll(() => { restoreDomGlobals(DOM_GLOBALS as never, saved); });

  /** A game page: the real GameUI bar wired as main.ts wires it, and the tools calling its agent surface. */
  function page(o: { era?: string; hosted?: boolean; bars?: Record<number, number[]>; withBars?: boolean } = {}) {
    domWindow.localStorage.clear();
    domWindow.document.body.innerHTML = '';
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const rules = eraClientRules(eraProfile(o.era ?? 'eor'));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ui: any = new GameUI(container);
    ui.setSpellBarTabCount(rules.spellBarTabs);
    const server = new StoredBars();
    const send: SendGameAction = (type, payload) => { server.apply(type, payload); return true; };
    const actions = new GameActions(() => send, new PingLatencyTracker(() => 1000));
    actions.spellBarTabs = rules.spellBarTabs;
    ui.setSpellCallbacks({
      onAddSpellFavorite: (s: number, i: number, b: number) => actions.addSpellFavorite(s, i, b),
      onRemoveSpellFavorite: (s: number, b: number) => actions.removeSpellFavorite(s, b),
    });
    const known = BOOK.map(([id, name]) => uiSpell(id, name));
    const pageOf = (ids: number[]) => { const p: Array<ReturnType<typeof uiSpell> | null> = ids.map((id) => known.find((k) => k.id === id)!); while (p.length < 9) p.push(null); return p; };
    ui.setSpellData(known, Array.from({ length: 8 }, (_, t) => pageOf(o.bars?.[t] ?? [])));
    for (const [t, ids] of Object.entries(o.bars ?? {})) server.bars[Number(t)] = [...ids];

    const host = new FakeHost();
    host.spells = () => BOOK.map(agentSpell);
    if (o.withBars !== false) {
      Object.assign(host, {
        spellBars: () => ui.agentSpellBars(),
        spellBarAdd: (t: number, id: number, slot: number) => ui.agentSpellBarAdd(t, id, slot),
        spellBarRemove: (t: number, id: number) => ui.agentSpellBarRemove(t, id),
      });
    }
    const api = new AgentApi(host);
    const surface = api.surface() as Record<string, (...a: unknown[]) => unknown>;
    const calls: string[] = [];
    const c: ToolCaller = {
      notice: null,
      ...(o.hosted ? { maxWaitMs: 20_000, connection: () => ({ account: 'tester', characters: 'any' as const, tab: 'on' as const, character: host.me.name, screen: 'world' }) } : {}),
      call: async <T>(m: string, args: unknown[] = []) => { calls.push(m); const f = surface[m]; if (typeof f !== 'function') throw new Error(`unknown method ${m}`); return (await f(...args)) as T; },
    } as ToolCaller;
    const run = (name: string, a: Record<string, unknown> = {}) => TOOL_CALLER.run(c, () => TOOLS.find((t) => t.name === name)!.run(a));
    const bar = (a: Record<string, unknown> = {}) => run('ac_spell_bar', a);
    /** The UI's tabs, which the server's stored bars must equal after every edit. */
    const inStep = (): number[][] => {
      const tabs = ui.agentSpellBars().tabs as number[][];
      expect(server.bars.slice(0, tabs.length)).toEqual(tabs);
      return tabs;
    };
    return { ui, host, server, calls, run, bar, inStep, rules };
  }

  it('list: every tab in order with its slots by name, the open tab marked, and the count on no bar', async () => {
    const p = page({ bars: { 0: [27, 6], 2: [2] } });
    const r = await p.bar();
    expect(r.isError).toBeFalsy();
    expect(r.text.split('\n')).toEqual([
      'tab 1 (open): 1 Flame Bolt I, 2 Heal Self I',
      'tab 2: empty',
      'tab 3: 1 Strength Self I',
      'tab 4: empty', 'tab 5: empty', 'tab 6: empty', 'tab 7: empty', 'tab 8: empty',
      '3 of your 6 known spells are on no bar (ac_spells off_bar=true lists them).',
    ]);
    expect(p.calls).toEqual(['spellBars']);
    expect(p.server.log).toEqual([]);
  });

  it('add: to the end of the open tab by default, to a named tab, and at a slot (the rest move right); the server stays in step', async () => {
    const p = page({ bars: { 0: [27, 6] } });
    expect((await p.bar({ action: 'add', spell: 'Strength Self I' })).text).toBe('added Strength Self I to tab 1 at slot 3. tab 1 (open): 1 Flame Bolt I, 2 Heal Self I, 3 Strength Self I');
    expect(p.inStep()[0]).toEqual([27, 6, 2]);
    expect((await p.bar({ action: 'add', spell: 'Armor Self I', slot: 1 })).text).toMatch(/^added Armor Self I to tab 1 at slot 1\. tab 1 \(open\): 1 Armor Self I, 2 Flame Bolt I, 3 Heal Self I, 4 Strength Self I$/);
    expect(p.inStep()[0]).toEqual([24, 27, 6, 2]);
    expect((await p.bar({ action: 'add', spell: 'Blade Bane I', tab: 4, slot: 9 })).text).toBe('added Blade Bane I to tab 4 at slot 1. tab 4: 1 Blade Bane I');
    expect((await p.bar({ action: 'add', spell: '28', tab: 4, slot: 1 })).text).toBe('added Flame Bolt II to tab 4 at slot 1. tab 4: 1 Flame Bolt II, 2 Blade Bane I');
    const tabs = p.inStep();
    expect(tabs[3]).toEqual([28, 51]);
    // the open tab is still the player's, and the visible bar draws from the same lists
    expect(p.ui.openSpellBarTabIndex).toBe(0);
    expect(p.ui.spellBarTabSpellIds(3)).toEqual([28, 51]);
    expect(p.server.log.every((l) => l.startsWith('add '))).toBe(true);
  });

  it('a spell already on the tab is not doubled: nothing changes without a slot, and a new slot moves it (retail\'s drop)', async () => {
    const p = page({ bars: { 0: [27, 6, 2] } });
    const same = await p.bar({ action: 'add', spell: 'Heal Self I' });
    expect(same.isError).toBeFalsy();
    expect(same.text).toBe('Heal Self I is already on tab 1 at slot 2: nothing changed. tab 1 (open): 1 Flame Bolt I, 2 Heal Self I, 3 Strength Self I');
    expect((await p.bar({ action: 'add', spell: 'Heal Self I', slot: 2 })).text).toMatch(/already on tab 1 at slot 2: nothing changed/);
    expect((await p.bar({ action: 'add', spell: 'Strength Self I', slot: 7 })).text).toMatch(/already on tab 1 at slot 3: nothing changed/);
    expect(p.server.log).toEqual([]);
    // forward and backward moves land on the slot asked for
    expect((await p.bar({ action: 'add', spell: 'Flame Bolt I', slot: 3 })).text).toBe('moved Flame Bolt I from slot 1 to slot 3 on tab 1. tab 1 (open): 1 Heal Self I, 2 Strength Self I, 3 Flame Bolt I');
    expect(p.inStep()[0]).toEqual([6, 2, 27]);
    expect((await p.bar({ action: 'add', spell: 'Flame Bolt I', slot: 2 })).text).toMatch(/^moved Flame Bolt I from slot 3 to slot 2 on tab 1\./);
    expect(p.inStep()[0]).toEqual([6, 27, 2]);
    expect((await p.bar({ action: 'add', spell: 'Heal Self I', slot: 2 })).text).toMatch(/^moved Heal Self I from slot 1 to slot 2 on tab 1\./);
    expect(p.inStep()[0]).toEqual([27, 6, 2]);
    expect(p.server.log.filter((l) => l.startsWith('remove')).length).toBe(3);
    // the same spell on another tab is its own favourite
    expect((await p.bar({ action: 'add', spell: 'Heal Self I', tab: 2 })).text).toBe('added Heal Self I to tab 2 at slot 1. tab 2: 1 Heal Self I');
    expect(p.inStep()[0]).toEqual([27, 6, 2]);
  });

  it('remove: off the tab named (default the open one), the rest closing up; a spell not there says where it is', async () => {
    const p = page({ bars: { 0: [27, 6, 2], 5: [6] } });
    expect((await p.bar({ action: 'remove', spell: 'Heal Self I' })).text).toBe('removed Heal Self I from tab 1. tab 1 (open): 1 Flame Bolt I, 2 Strength Self I');
    expect(p.inStep()[5]).toEqual([6]);
    const miss = await p.bar({ action: 'remove', spell: 'Heal Self I' });
    expect(miss.isError).toBe(true);
    expect(miss.text).toBe('Heal Self I is not on tab 1 (it is on tab 6: pass tab=). tab 1 (open): 1 Flame Bolt I, 2 Strength Self I');
    expect((await p.bar({ action: 'remove', spell: 'heal self i', tab: 6 })).text).toBe('removed Heal Self I from tab 6. tab 6: empty');
    expect((await p.bar({ action: 'remove', spell: 'Blade Bane I' })).text).toMatch(/^Blade Bane I is not on tab 1 \(it is on no tab\)/);
    // a name short of a level means the one on the tab
    expect((await p.bar({ action: 'remove', spell: 'Flame Bolt' })).text).toBe('removed Flame Bolt I from tab 1. tab 1 (open): 1 Strength Self I');
    expect(p.inStep()[0]).toEqual([2]);
    expect(p.server.log).toEqual(['remove 6 bar 0', 'remove 6 bar 5', 'remove 27 bar 0']);
  });

  it('only spells you know: an unknown name is refused with the closest known names, and nothing is sent', async () => {
    const p = page({ bars: { 0: [27] } });
    const r = await p.bar({ action: 'add', spell: 'Flame Arc III' });
    expect(r.isError).toBe(true);
    expect(r.text).toBe('you don\'t know a spell matching "Flame Arc III": only spells in your spellbook go on a bar; the closest you know: Flame Bolt II, Flame Bolt I');
    const far = await p.bar({ action: 'add', spell: 'Zzzyx Quorv' });
    expect(far.isError).toBe(true);
    expect(far.text).toMatch(/only spells in your spellbook go on a bar \(ac_spells lists yours\)$/);
    expect((await p.bar({ action: 'add', spell: '9999' })).isError).toBe(true);
    expect((await p.bar({ action: 'add' })).text).toMatch(/action=add needs spell=/);
    expect((await p.bar({ action: 'swap', spell: 'Heal Self I' })).text).toBe(`unknown action "swap": ${SPELL_BAR_ACTIONS.join(' | ')}`);
    expect((await p.bar({ action: 'add', spell: 'Heal Self I', tab: 9 })).text).toBe('no spell-bar tab 9: the tabs are 1 to 8');
    expect((await p.bar({ action: 'add', spell: 'Heal Self I', slot: 0 })).text).toMatch(/slots count from 1/);
    // the game UI itself refuses a spell that is not in the spellbook, whoever asks
    expect(p.ui.agentSpellBarAdd(0, 9999, -1)).toBe(false);
    expect(p.server.log).toEqual([]);
    expect(p.inStep()[0]).toEqual([27]);
    expect(closestSpellNames(BOOK.map(agentSpell), 'Armour Self')).toEqual(['Armor Self I']);
    expect(closestSpellNames(BOOK.map(agentSpell), 'Imperil Other')).toEqual([]);
  });

  it('AC1999 has one bar and no tabs: the list says so, tab= past it is refused in words, edits send bar 0', async () => {
    const p = page({ era: 'ac1999-retail', bars: { 0: [27] } });
    expect(p.rules.spellBarTabs).toBe(1);
    expect((await p.bar()).text.split('\n')).toEqual([
      'spell bar: 1 Flame Bolt I',
      'This era has one spell bar and no tabs.',
      '5 of your 6 known spells are on no bar (ac_spells off_bar=true lists them).',
    ]);
    const r = await p.bar({ action: 'add', spell: 'Heal Self I', tab: 2 });
    expect(r.isError).toBe(true);
    expect(r.text).toBe('this era has one spell bar and no tabs (tab=2): leave tab out');
    expect(p.server.log).toEqual([]);
    expect((await p.bar({ action: 'add', spell: 'Heal Self I' })).text).toBe('added Heal Self I to the spell bar at slot 2. spell bar: 1 Flame Bolt I, 2 Heal Self I');
    expect((await p.bar({ action: 'add', spell: 'Heal Self I', tab: 1, slot: 1 })).text).toMatch(/^moved Heal Self I from slot 2 to slot 1 on the spell bar\./);
    expect((await p.bar({ action: 'remove', spell: 'Flame Bolt I' })).text).toBe('removed Flame Bolt I from the spell bar. spell bar: 1 Heal Self I');
    expect(p.inStep()).toEqual([[6]]);
    expect(p.server.log.every((l) => l.endsWith('bar 0'))).toBe(true);
  });

  it('every classic (Dark Majesty) era has end of retail\'s eight tabs', async () => {
    for (const era of ['classicace-customdm', 'classicace-infiltration', 'classic-dereth']) {
      const p = page({ era });
      expect((await p.bar({ action: 'add', spell: 'Heal Self I', tab: 8 })).text).toBe('added Heal Self I to tab 8 at slot 1. tab 8: 1 Heal Self I');
      expect(p.inStep()[7]).toEqual([6]);
    }
  });

  it('ac_spells says which tabs each spell is on, and off_bar=true lists the ones on none', async () => {
    const p = page({ bars: { 0: [27, 6], 3: [6] } });
    const all = (await p.run('ac_spells')).text;
    expect(all).toMatch(/^ {2}27 {2}Flame Bolt I {2}\[War L1\] {2}on bar tab 1$/m);
    expect(all).toMatch(/^ {2}6 {2}Heal Self I {2}\[Life L1\] {2}on bar tab 1, 4$/m);
    expect(all).toMatch(/^ {2}28 {2}Flame Bolt II {2}\[War L2\]$/m);
    const off = (await p.run('ac_spells', { off_bar: true })).text;
    expect(off.split('\n')[0]).toBe('4 of 6 known spells on no spell bar:');
    expect(off).not.toMatch(/Flame Bolt I {2}\[|Heal Self I/);
    for (const n of ['Flame Bolt II', 'Strength Self I', 'Armor Self I', 'Blade Bane I']) expect(off).toContain(n);
    expect((await p.run('ac_spells', { off_bar: true, filter: 'flame' })).text.split('\n')[0]).toBe('1 of 2 matching known spells on no spell bar:');
    for (const [, name] of BOOK) await p.bar({ action: 'add', spell: name, tab: 2 });
    expect((await p.run('ac_spells', { off_bar: true })).text).toBe('every spell you know is on a spell bar');
    expect((await p.bar()).text).toMatch(/0 of your 6 known spells are on no bar\.$/);
  });

  it('a page that cannot read the bars, or not in the world yet, says so plainly', async () => {
    const old = page({ withBars: false });
    for (const a of [{}, { action: 'add', spell: 'Heal Self I' }, { action: 'remove', spell: 'Heal Self I' }]) expect((await old.bar(a)).text).toMatch(/^the spell bars can't be read here/);
    expect((await old.run('ac_spells', { off_bar: true })).isError).toBe(true);
    expect((await old.run('ac_spells')).text).not.toMatch(/on bar tab/);
    expect(spellsOffBar(BOOK.map(agentSpell))).toBeNull();
    const p = page({ bars: { 0: [27] } });
    p.host.screenName = 'character-select';
    expect((await p.bar({ action: 'add', spell: 'Heal Self I' })).isError).toBe(true);
    expect(p.server.log).toEqual([]);
  });

  it('the list is a read (answered while the player has control); the edits are acting calls', () => {
    expect(READ_METHODS.has('spellBars')).toBe(true);
    expect(READ_METHODS.has('spellBarAdd')).toBe(false);
    expect(READ_METHODS.has('spellBarRemove')).toBe(false);
  });

  it('through the hosted connector the same tool edits the same bar', async () => {
    const p = page({ hosted: true, bars: { 1: [6] } });
    expect((await p.bar({ action: 'add', spell: 'Flame Bolt II', tab: 2, slot: 1 })).text).toBe('added Flame Bolt II to tab 2 at slot 1. tab 2: 1 Flame Bolt II, 2 Heal Self I');
    expect(p.inStep()[1]).toEqual([28, 6]);
    expect(p.calls).toEqual(['spellBarAdd']);
  });

  it('spellBarsText names a bar spell the book no longer has by its id', () => {
    expect(spellBarsText({ tabs: [[27, 400]], open: 0 }, [agentSpell(BOOK[0])]).split('\n')[0]).toBe('spell bar: 1 Flame Bolt I, 2 spell 400');
  });
});

describe('ac_spell_bar is in both tool sets, and the guide says to keep the bars current', () => {
  const names = async (hosted: boolean) => {
    const r = (await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' } as never, { hosted })) as { result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> } };
    return r.result.tools;
  };
  it('local and hosted tools/list both carry it, with action / spell / tab / slot', async () => {
    expect(LOCAL_ONLY_TOOLS.has('ac_spell_bar')).toBe(false);
    for (const hosted of [false, true]) {
      const t = (await names(hosted)).find((x) => x.name === 'ac_spell_bar');
      expect(t).toBeTruthy();
      expect(Object.keys(t!.inputSchema.properties)).toEqual(expect.arrayContaining(['action', 'spell', 'tab', 'slot', hosted ? 'account' : 'profile']));
    }
    expect(Object.keys(((await names(true)).find((x) => x.name === 'ac_spells')!).inputSchema.properties)).toContain('off_bar');
  });
  it('the hosted guide: after learning spells, put them on a bar', () => {
    expect(HOSTED_GUIDE).toMatch(/Keep the spell bars current/);
    expect(HOSTED_GUIDE).toContain('ac_spell_bar action=add');
    expect(HOSTED_GUIDE).toContain('ac_spells off_bar=true');
  });
});
