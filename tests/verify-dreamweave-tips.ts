/**
 * DreamWeave tutorial tips: the engine and the store (pure; no DOM, no dats).
 *
 * Covers: once-only, the welcome -> chat (20 s) -> radar -> vitals chain, the gap between tips, waiting for a
 * missing anchor, the blocked states, disabling (clears and stops), the reset, the combat-magic -> spellbook chain,
 * the level-up ignoring the login load, death waiting for the revive, logout and resume, and a corrupt store.
 */
import { describe, expect, it } from 'vitest';
import { CombatMode } from '@ac/shared';
import { ANCHOR_SELECTORS, TIPS, CHAT_AFTER_WELCOME_MS, type AnchorKey, type TipId } from '../packages/renderer/src/dreamweave/tips/catalog.js';
import { GAP_MS, ITEM_SETTLE_MS, TipEngine, WORLD_ENTRY_DELAY_MS, type EngineEnv } from '../packages/renderer/src/dreamweave/tips/engine.js';
import { TIPS_STORE_KEY, freshTipsState, loadTipsState, saveTipsState, type TipsState } from '../packages/renderer/src/dreamweave/tips/store.js';

const everywhere = (blocked = false): ((now: number) => EngineEnv) => (now) => ({ now, blocked, anchorVisible: () => true });

/** An engine in the world with a recorder for what it persisted. */
function world(init?: TipsState) {
  const saved: TipsState[] = [];
  const e = new TipEngine(init, (s) => saved.push(s));
  e.event({ type: 'worldEntered' }, 0);
  return { e, saved };
}
const shownId = (e: TipEngine, env: EngineEnv): TipId | null => e.update(env)?.id ?? null;

describe('catalog', () => {
  it('has the owner\'s eleven tips as thirteen rows (the combat tip is three), ASCII only, each with a registered anchor', () => {
    const ids = TIPS.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(['welcome', 'chat', 'radar', 'vitals', 'inventory', 'combat-melee', 'combat-missile', 'combat-magic', 'spellbook', 'vendor', 'death', 'levelup', 'help']);
    for (const t of TIPS) {
      expect(t.title.length, t.id).toBeGreaterThan(0);
      expect(t.title.length, t.id).toBeLessThanOrEqual(16);
      expect(/^[\x20-\x7e]+$/.test(t.title + t.body), `${t.id} is plain ASCII`).toBe(true);
      if (t.anchor !== 'none') expect(ANCHOR_SELECTORS[t.anchor], t.id).toBeTruthy();
    }
    expect(TIPS.find((t) => t.id === 'welcome')!.body).toBe('Welcome to Dereth. Move with W A S D and hold the middle mouse button to look around. Num pad can also change camera view, with Numpad0 returning to default');
  });
  it('maps the three combat modes (melee 2, missile 4, magic 8) and gives peace none', () => {
    const modeOf = (id: TipId): number[] => TIPS.find((t) => t.id === id)!.triggers.flatMap((tr) => ('on' in tr && tr.on === 'combatMode' ? [tr.mode] : []));
    expect(modeOf('combat-melee')).toEqual([CombatMode.Melee]);
    expect(modeOf('combat-missile')).toEqual([CombatMode.Missile]);
    expect(modeOf('combat-magic')).toEqual([CombatMode.Magic]);
    expect([CombatMode.Melee, CombatMode.Missile, CombatMode.Magic]).toEqual([2, 4, 8]);
    expect(TIPS.flatMap((t) => t.triggers).some((tr) => 'on' in tr && tr.on === 'combatMode' && tr.mode === CombatMode.NonCombat)).toBe(false);
  });
});

describe('engine: once-only, the chain, the gap', () => {
  it('inventory shows from the first pack open, is seen after Got it, and a second trigger never re-shows it', () => {
    const { e, saved } = world({ v: 1, disabled: false, seen: ['welcome', 'chat', 'radar', 'vitals'] });
    const env = everywhere();
    e.event({ type: 'panel', key: 'inventory', show: true }, 100);
    expect(shownId(e, env(100))).toBe('inventory');
    e.dismiss(200);
    expect(e.isSeen('inventory')).toBe(true);
    expect(saved.at(-1)!.seen).toContain('inventory');
    e.event({ type: 'panel', key: 'inventory', show: true }, 10_000);
    e.event({ type: 'itemReceived' }, 10_000);
    expect(shownId(e, env(10_000))).toBeNull();
    expect(e.queuedIds()).toEqual([]);
  });

  it('runs welcome -> chat (20 s after Got it) -> radar -> vitals, each after the previous is dismissed', () => {
    const { e } = world();
    const env = everywhere();
    expect(shownId(e, env(WORLD_ENTRY_DELAY_MS - 1))).toBeNull();
    expect(shownId(e, env(WORLD_ENTRY_DELAY_MS))).toBe('welcome');
    const t = 30_000;
    e.dismiss(t);
    expect(shownId(e, env(t + CHAT_AFTER_WELCOME_MS - 1))).toBeNull();
    expect(shownId(e, env(t + CHAT_AFTER_WELCOME_MS))).toBe('chat');
    const t2 = t + CHAT_AFTER_WELCOME_MS + 5000;
    e.dismiss(t2);
    expect(shownId(e, env(t2 + GAP_MS - 1))).toBeNull();
    expect(shownId(e, env(t2 + GAP_MS))).toBe('radar');
    const t3 = t2 + GAP_MS + 1000;
    e.dismiss(t3);
    expect(shownId(e, env(t3 + GAP_MS))).toBe('vitals');
    e.dismiss(t3 + GAP_MS + 1);
    expect(e.update(env(1e9))).toBeNull();
    expect(e.queuedIds()).toEqual([]);
  });

  it('keeps a minimum gap between two due tips, and shows one at a time', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'chat', 'radar', 'vitals'] });
    const env = everywhere();
    e.event({ type: 'panel', key: 'inventory', show: true }, 1000);
    e.event({ type: 'vendorOpened' }, 1000);
    expect(shownId(e, env(1000))).toBe('inventory');
    expect(shownId(e, env(1001))).toBe('inventory'); // still the same one: never two at once
    e.dismiss(5000);
    expect(shownId(e, env(5000 + GAP_MS - 1))).toBeNull();
    expect(shownId(e, env(5000 + GAP_MS))).toBe('vendor');
  });

  it('ignores item-received until the login inventory has settled, then shows the pack tip', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'itemReceived' }, ITEM_SETTLE_MS - 1); // the login CreateObjects
    expect(e.queuedIds()).toEqual([]);
    e.event({ type: 'itemReceived' }, ITEM_SETTLE_MS);
    expect(shownId(e, everywhere()(ITEM_SETTLE_MS))).toBe('inventory');
  });

  it('ignores every event until the world is entered, and after leaving it', () => {
    const e = new TipEngine();
    e.event({ type: 'itemReceived' }, 0);
    e.event({ type: 'panel', key: 'inventory', show: true }, 0);
    expect(e.queuedIds()).toEqual([]);
    e.event({ type: 'worldEntered' }, 0);
    e.event({ type: 'worldLeft' }, 10);
    e.event({ type: 'chatSent' }, 20);
    expect(e.queuedIds()).toEqual([]);
  });
});

describe('engine: anchors and blocked states', () => {
  it('a tip whose anchor is absent waits, is never dropped, and shows once the anchor is there', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'chat', 'radar', 'vitals'] });
    let present = false;
    const env = (now: number): EngineEnv => ({ now, blocked: false, anchorVisible: (a: AnchorKey) => a !== 'vendorWindow' || present });
    e.event({ type: 'vendorOpened' }, 0);
    e.event({ type: 'panel', key: 'inventory', show: true }, 0);
    // The vendor tip cannot show without its window, but the pack tip behind it can overtake.
    expect(shownId(e, env(10))).toBe('inventory');
    e.dismiss(20);
    expect(shownId(e, env(20 + GAP_MS))).toBeNull();
    expect(e.queuedIds()).toEqual(['vendor']);
    present = true;
    expect(shownId(e, env(20 + GAP_MS + 1))).toBe('vendor');
  });

  it('a shown tip whose anchor disappears goes back to the queue unseen', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'vendorOpened' }, 0);
    expect(shownId(e, everywhere()(1))).toBe('vendor');
    e.anchorLost(50);
    expect(e.shown).toBeNull();
    expect(e.isSeen('vendor')).toBe(false);
    expect(e.queuedIds()).toEqual(['vendor']);
    expect(shownId(e, everywhere()(60))).toBe('vendor');
  });

  it('shows nothing while target/use selection or a modal dialog is up, then shows it', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'panel', key: 'inventory', show: true }, 0);
    expect(shownId(e, everywhere(true)(10))).toBeNull();
    expect(e.queuedIds()).toEqual(['inventory']);
    expect(shownId(e, everywhere(false)(11))).toBe('inventory');
  });

  it('does not block on combat mode: the combat tips fire on it', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'combatMode', mode: CombatMode.Melee }, 0);
    expect(shownId(e, everywhere()(1))).toBe('combat-melee');
  });

  it('never fires a combat tip for peace mode, and one tip per mode', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'combatMode', mode: CombatMode.NonCombat }, 0);
    expect(e.queuedIds()).toEqual([]);
    e.event({ type: 'combatMode', mode: CombatMode.Missile }, 0);
    expect(shownId(e, everywhere()(1))).toBe('combat-missile');
    e.dismiss(2);
    e.event({ type: 'combatMode', mode: CombatMode.Magic }, 3);
    expect(shownId(e, everywhere()(3 + GAP_MS))).toBe('combat-magic');
  });
});

describe('engine: disabling and the reset', () => {
  it('ticking "do not show" hides the current tip, clears the queue, stops new ones and persists', () => {
    const { e, saved } = world();
    expect(shownId(e, everywhere()(WORLD_ENTRY_DELAY_MS))).toBe('welcome');
    e.event({ type: 'vendorOpened' }, 3000);
    expect(e.queuedIds()).toEqual(['vendor']);
    e.setDisabled(true, 3000);
    expect(e.shown).toBeNull();
    expect(e.queuedIds()).toEqual([]);
    expect(saved.at(-1)).toEqual({ v: 1, disabled: true, seen: [] });
    e.event({ type: 'itemReceived' }, 4000);
    e.event({ type: 'worldEntered' }, 5000);
    expect(shownId(e, everywhere()(1e9))).toBeNull();
    expect(e.queuedIds()).toEqual([]);
  });

  it('re-enabling alone keeps what was seen; the reset clears it, enables, and starts the welcome again', () => {
    const { e, saved } = world({ v: 1, disabled: true, seen: ['welcome', 'inventory'] });
    e.setDisabled(false, 0);
    expect(e.isSeen('welcome')).toBe(true);
    expect(e.queuedIds()).toEqual(['chat']); // the next unseen chain step
    e.resetSeen(10_000);
    expect(saved.at(-1)).toEqual({ v: 1, disabled: false, seen: [] });
    expect(e.isSeen('welcome')).toBe(false);
    expect(e.isSeen('inventory')).toBe(false);
    expect(shownId(e, everywhere()(10_000 + WORLD_ENTRY_DELAY_MS))).toBe('welcome');
  });
});

describe('engine: spellbook, level, death', () => {
  it('queues the spellbook at the toolbar button when combat-magic is dismissed and the spellbook is unseen', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'combatMode', mode: CombatMode.Magic }, 0);
    expect(shownId(e, everywhere()(1))).toBe('combat-magic');
    e.dismiss(100);
    const next = e.update(everywhere()(100 + GAP_MS));
    expect(next).toEqual({ id: 'spellbook', anchor: 'spellbookButton' });
  });

  it('does not chain the spellbook when it was already seen, and the panel opening shows it at the panel', () => {
    const seenSpell = world({ v: 1, disabled: false, seen: ['welcome', 'chat', 'radar', 'vitals', 'spellbook'] });
    seenSpell.e.event({ type: 'combatMode', mode: CombatMode.Magic }, 0);
    seenSpell.e.update(everywhere()(1));
    seenSpell.e.dismiss(100);
    expect(seenSpell.e.queuedIds()).toEqual([]);

    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'panel', key: 'magic', show: true }, 0);
    expect(e.update(everywhere()(1))).toEqual({ id: 'spellbook', anchor: 'spellbookPanel' });
  });

  it('a panel closing is not an opening', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'panel', key: 'inventory', show: false }, 0);
    expect(e.queuedIds()).toEqual([]);
  });

  it('level-up fires on a real increase only: not on the login load, not on a repeat or a drop', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'level', oldLevel: 0, newLevel: 12 }, 0); // the initial property load
    e.event({ type: 'level', oldLevel: 12, newLevel: 12 }, 0);
    e.event({ type: 'level', oldLevel: 12, newLevel: 11 }, 0);
    expect(e.queuedIds()).toEqual([]);
    e.event({ type: 'level', oldLevel: 12, newLevel: 13 }, 0);
    expect(e.update(everywhere()(1))).toEqual({ id: 'levelup', anchor: 'characterButton' });
  });

  it('death waits for the revive: nothing shows while dead, then the tip shows', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'died' }, 0);
    expect(e.queuedIds()).toEqual(['death']);
    expect(shownId(e, everywhere()(10))).toBeNull();
    e.event({ type: 'revived' }, 20);
    expect(shownId(e, everywhere()(21))).toBe('death');
  });

  it('a tip showing when the player dies is put back, not lost', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'vendorOpened' }, 0);
    expect(shownId(e, everywhere()(1))).toBe('vendor');
    e.event({ type: 'died' }, 2);
    expect(e.shown).toBeNull();
    expect(e.queuedIds()).toEqual(['vendor', 'death']);
  });

  it('help follows the first chat message sent', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'chatSent' }, 0);
    expect(shownId(e, everywhere()(1))).toBe('help');
  });
});

describe('engine: logout and resume', () => {
  it('leaving clears the card and queue, keeps what was seen, and the next entry resumes at the next unseen step', () => {
    const { e, saved } = world();
    expect(shownId(e, everywhere()(WORLD_ENTRY_DELAY_MS))).toBe('welcome');
    e.dismiss(5000);
    expect(e.queuedIds()).toEqual(['chat']);
    e.event({ type: 'vendorOpened' }, 6000);
    e.event({ type: 'worldLeft' }, 7000);
    expect(e.shown).toBeNull();
    expect(e.queuedIds()).toEqual([]);
    expect(saved.at(-1)!.seen).toEqual(['welcome']);
    e.event({ type: 'worldEntered' }, 100_000);
    expect(e.queuedIds()).toEqual(['chat']); // not welcome again
    expect(shownId(e, everywhere()(100_000 + WORLD_ENTRY_DELAY_MS))).toBe('chat');
  });

  it('a stored state from an earlier session never re-shows a seen tip', () => {
    const e = new TipEngine({ v: 1, disabled: false, seen: ['welcome', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'worldEntered' }, 0);
    expect(e.queuedIds()).toEqual([]);
    expect(e.update(everywhere()(1e9))).toBeNull();
  });
});

describe('store', () => {
  const memory = (initial?: string): { get: () => Storage; raw: () => string | null } => {
    const m = new Map<string, string>();
    if (initial !== undefined) m.set(TIPS_STORE_KEY, initial);
    const s = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } } as unknown as Storage;
    return { get: () => s, raw: () => m.get(TIPS_STORE_KEY) ?? null };
  };

  it('round-trips { v, disabled, seen } under dreamweave.tips.v1', () => {
    expect(TIPS_STORE_KEY).toBe('dreamweave.tips.v1');
    const m = memory();
    saveTipsState(m.get, { v: 1, disabled: true, seen: ['welcome', 'chat'] });
    expect(JSON.parse(m.raw()!)).toEqual({ v: 1, disabled: true, seen: ['welcome', 'chat'] });
    expect(loadTipsState(m.get)).toEqual({ v: 1, disabled: true, seen: ['welcome', 'chat'] });
  });

  it('reads corrupt, foreign or missing data as enabled with nothing seen, and never throws', () => {
    for (const bad of ['', 'not json', '{', 'null', '[]', '42', '{"v":2,"disabled":false,"seen":[]}', '{"v":1,"disabled":"no","seen":[]}', '{"v":1,"disabled":false,"seen":"x"}']) {
      expect(loadTipsState(memory(bad).get), bad).toEqual(freshTipsState());
    }
    expect(loadTipsState(memory('{"v":1,"disabled":false,"seen":["a",3,null,"b"]}').get).seen).toEqual(['a', 'b']);
    expect(loadTipsState(() => null)).toEqual(freshTipsState());
    expect(loadTipsState(() => { throw new Error('blocked'); })).toEqual(freshTipsState());
    const throwing = { getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('quota'); } } as unknown as Storage;
    expect(loadTipsState(() => throwing)).toEqual(freshTipsState());
    expect(() => saveTipsState(() => throwing, freshTipsState())).not.toThrow();
    expect(() => saveTipsState(() => { throw new Error('blocked'); }, freshTipsState())).not.toThrow();
  });

  it('an engine built on corrupt storage starts enabled with nothing seen', () => {
    const e = new TipEngine(loadTipsState(memory('garbage').get));
    e.event({ type: 'worldEntered' }, 0);
    expect(e.isDisabled).toBe(false);
    expect(e.queuedIds()).toEqual(['welcome']);
  });
});
