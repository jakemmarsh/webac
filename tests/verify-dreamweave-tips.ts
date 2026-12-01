/**
 * DreamWeave tutorial tips: the engine and the store (pure; no DOM, no dats).
 *
 * Covers: once-only, the welcome -> camera -> chat (20 s) -> radar -> vitals chain, the gap between tips, waiting for a
 * missing anchor, the blocked states, disabling (clears and stops), the reset, the combat-magic -> spellbook chain,
 * the level-up ignoring the login load, death waiting for the revive, logout and resume, and a corrupt store.
 */
import { describe, expect, it } from 'vitest';
import { CombatMode } from '@ac/shared';
import { ANCHOR_SELECTORS, TIPS, CHAT_AFTER_WELCOME_MS, type AnchorKey, type TipId } from '../packages/renderer/src/dreamweave/tips/catalog.js';
import { GAP_MS, ITEM_SETTLE_MS, TipEngine, WORLD_ENTRY_DELAY_MS, type EngineEnv } from '../packages/renderer/src/dreamweave/tips/engine.js';
import { RETAIL_DEFAULT_KEYBINDS } from '../packages/renderer/src/input/KeybindDefaults.generated.js';
import { RADAR_RGBA } from '../packages/renderer/src/ui/RadarBlips.js';
import { ACTION, ICON_PATH, cap, esc, keyLabel, legendRow, renderArt, svg as svgWrap, type KeyLookup } from '../packages/renderer/src/dreamweave/tips/art.js';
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
  it('has the owner\'s tips as fourteen rows (the combat tip is three, the camera tip is its own), ASCII only, each with a registered anchor', () => {
    const ids = TIPS.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(['welcome', 'camera', 'chat', 'radar', 'vitals', 'inventory', 'combat-melee', 'combat-missile', 'combat-magic', 'spellbook', 'vendor', 'death', 'levelup', 'help']);
    for (const t of TIPS) {
      expect(t.title.length, t.id).toBeGreaterThan(0);
      expect(t.title.length, t.id).toBeLessThanOrEqual(16);
      expect(/^[\x20-\x7e]+$/.test(t.title + t.body), `${t.id} is plain ASCII`).toBe(true);
      if (t.anchor !== 'none') expect(ANCHOR_SELECTORS[t.anchor], t.id).toBeTruthy();
    }
    expect(TIPS.find((t) => t.id === 'welcome')!.body).toBe('Welcome to Dereth. These keys move you around and examine or use whatever you have selected. The gold ones are the ones you will use most.');
    expect(TIPS.find((t) => t.id === 'camera')!.body).toBe('Hold the middle mouse button and move the mouse to look around. The number pad turns the camera too, and the gold key puts it back behind you.');
    expect(TIPS.filter((t) => t.art).map((t) => [t.id, t.art])).toEqual([['welcome', 'move'], ['camera', 'camera'], ['chat', 'chat'], ['radar', 'radar']]);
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
    const { e, saved } = world({ v: 1, disabled: false, seen: ['welcome', 'camera', 'chat', 'radar', 'vitals'] });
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

  it('runs welcome -> camera -> chat (20 s after Got it) -> radar -> vitals, each after the previous is dismissed', () => {
    const { e } = world();
    const env = everywhere();
    expect(shownId(e, env(WORLD_ENTRY_DELAY_MS - 1))).toBeNull();
    expect(shownId(e, env(WORLD_ENTRY_DELAY_MS))).toBe('welcome');
    e.dismiss(10_000);
    expect(shownId(e, env(10_000 + GAP_MS - 1))).toBeNull();
    expect(shownId(e, env(10_000 + GAP_MS))).toBe('camera'); // the normal gap, no long wait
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
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'camera', 'chat', 'radar', 'vitals'] });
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
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'camera', 'chat', 'radar', 'vitals'] });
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
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'camera', 'chat', 'radar', 'vitals'] });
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
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'camera', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'vendorOpened' }, 0);
    expect(shownId(e, everywhere()(1))).toBe('vendor');
    e.anchorLost(50);
    expect(e.shown).toBeNull();
    expect(e.isSeen('vendor')).toBe(false);
    expect(e.queuedIds()).toEqual(['vendor']);
    expect(shownId(e, everywhere()(60))).toBe('vendor');
  });

  it('shows nothing while target/use selection or a modal dialog is up, then shows it', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'camera', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'panel', key: 'inventory', show: true }, 0);
    expect(shownId(e, everywhere(true)(10))).toBeNull();
    expect(e.queuedIds()).toEqual(['inventory']);
    expect(shownId(e, everywhere(false)(11))).toBe('inventory');
  });

  it('does not block on combat mode: the combat tips fire on it', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'camera', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'combatMode', mode: CombatMode.Melee }, 0);
    expect(shownId(e, everywhere()(1))).toBe('combat-melee');
  });

  it('never fires a combat tip for peace mode, and one tip per mode', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'camera', 'chat', 'radar', 'vitals'] });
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
    expect(e.queuedIds()).toEqual(['camera']); // the next unseen chain step
    e.resetSeen(10_000);
    expect(saved.at(-1)).toEqual({ v: 1, disabled: false, seen: [] });
    expect(e.isSeen('welcome')).toBe(false);
    expect(e.isSeen('inventory')).toBe(false);
    expect(shownId(e, everywhere()(10_000 + WORLD_ENTRY_DELAY_MS))).toBe('welcome');
  });
});

describe('engine: spellbook, level, death', () => {
  it('queues the spellbook at the toolbar button when combat-magic is dismissed and the spellbook is unseen', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'camera', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'combatMode', mode: CombatMode.Magic }, 0);
    expect(shownId(e, everywhere()(1))).toBe('combat-magic');
    e.dismiss(100);
    const next = e.update(everywhere()(100 + GAP_MS));
    expect(next).toEqual({ id: 'spellbook', anchor: 'spellbookButton' });
  });

  it('does not chain the spellbook when it was already seen, and the panel opening shows it at the panel', () => {
    const seenSpell = world({ v: 1, disabled: false, seen: ['welcome', 'camera', 'chat', 'radar', 'vitals', 'spellbook'] });
    seenSpell.e.event({ type: 'combatMode', mode: CombatMode.Magic }, 0);
    seenSpell.e.update(everywhere()(1));
    seenSpell.e.dismiss(100);
    expect(seenSpell.e.queuedIds()).toEqual([]);

    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'camera', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'panel', key: 'magic', show: true }, 0);
    expect(e.update(everywhere()(1))).toEqual({ id: 'spellbook', anchor: 'spellbookPanel' });
  });

  it('a panel closing is not an opening', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'camera', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'panel', key: 'inventory', show: false }, 0);
    expect(e.queuedIds()).toEqual([]);
  });

  it('level-up fires on a real increase only: not on the login load, not on a repeat or a drop', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'camera', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'level', oldLevel: 0, newLevel: 12 }, 0); // the initial property load
    e.event({ type: 'level', oldLevel: 12, newLevel: 12 }, 0);
    e.event({ type: 'level', oldLevel: 12, newLevel: 11 }, 0);
    expect(e.queuedIds()).toEqual([]);
    e.event({ type: 'level', oldLevel: 12, newLevel: 13 }, 0);
    expect(e.update(everywhere()(1))).toEqual({ id: 'levelup', anchor: 'characterButton' });
  });

  it('death waits for the revive: nothing shows while dead, then the tip shows', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'camera', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'died' }, 0);
    expect(e.queuedIds()).toEqual(['death']);
    expect(shownId(e, everywhere()(10))).toBeNull();
    e.event({ type: 'revived' }, 20);
    expect(shownId(e, everywhere()(21))).toBe('death');
  });

  it('a tip showing when the player dies is put back, not lost', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'camera', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'vendorOpened' }, 0);
    expect(shownId(e, everywhere()(1))).toBe('vendor');
    e.event({ type: 'died' }, 2);
    expect(e.shown).toBeNull();
    expect(e.queuedIds()).toEqual(['vendor', 'death']);
  });

  it('help follows the first chat message sent', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'camera', 'chat', 'radar', 'vitals'] });
    e.event({ type: 'chatSent' }, 0);
    expect(shownId(e, everywhere()(1))).toBe('help');
  });
});

describe('engine: a chain whose next link is already seen', () => {
  it('an old-chain player (welcome, chat seen) gets camera and then radar, not a stall', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'chat'] });
    expect(shownId(e, everywhere()(WORLD_ENTRY_DELAY_MS))).toBe('camera');
    e.dismiss(5000);
    expect(e.queuedIds()).toEqual(['radar']);
    expect(shownId(e, everywhere()(5000 + GAP_MS - 1))).toBeNull();
    expect(shownId(e, everywhere()(5000 + GAP_MS))).toBe('radar');
    e.dismiss(20_000);
    expect(shownId(e, everywhere()(20_000 + GAP_MS))).toBe('vitals');
  });

  it('with radar seen too, camera leads to vitals', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'chat', 'radar'] });
    expect(shownId(e, everywhere()(WORLD_ENTRY_DELAY_MS))).toBe('camera');
    e.dismiss(5000);
    expect(shownId(e, everywhere()(5000 + GAP_MS))).toBe('vitals');
  });

  it('with everything after it seen, the last link queues nothing', () => {
    const { e } = world({ v: 1, disabled: false, seen: ['welcome', 'chat', 'radar', 'vitals'] });
    e.update(everywhere()(WORLD_ENTRY_DELAY_MS));
    e.dismiss(5000);
    expect(e.queuedIds()).toEqual([]);
  });
});

describe('engine: logout and resume', () => {
  it('leaving clears the card and queue, keeps what was seen, and the next entry resumes at the next unseen step', () => {
    const { e, saved } = world();
    expect(shownId(e, everywhere()(WORLD_ENTRY_DELAY_MS))).toBe('welcome');
    e.dismiss(5000);
    expect(e.queuedIds()).toEqual(['camera']);
    e.event({ type: 'vendorOpened' }, 6000);
    e.event({ type: 'worldLeft' }, 7000);
    expect(e.shown).toBeNull();
    expect(e.queuedIds()).toEqual([]);
    expect(saved.at(-1)!.seen).toEqual(['welcome']);
    e.event({ type: 'worldEntered' }, 100_000);
    expect(e.queuedIds()).toEqual(['camera']); // not welcome again
    expect(shownId(e, everywhere()(100_000 + WORLD_ENTRY_DELAY_MS))).toBe('camera');
  });

  it('a stored state with welcome seen but not camera gets camera on the next entry, and chat follows it', () => {
    const e = new TipEngine({ v: 1, disabled: false, seen: ['welcome'] });
    e.event({ type: 'worldEntered' }, 0);
    expect(e.queuedIds()).toEqual(['camera']);
    expect(shownId(e, everywhere()(WORLD_ENTRY_DELAY_MS))).toBe('camera');
    e.dismiss(5000);
    expect(shownId(e, everywhere()(5000 + CHAT_AFTER_WELCOME_MS - 1))).toBeNull();
    expect(shownId(e, everywhere()(5000 + CHAT_AFTER_WELCOME_MS))).toBe('chat');
  });

  it('a stored state from an earlier session never re-shows a seen tip', () => {
    const e = new TipEngine({ v: 1, disabled: false, seen: ['welcome', 'camera', 'chat', 'radar', 'vitals'] });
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

describe('art: the illustrations draw the live bindings', () => {
  const defaults: KeyLookup = (id) => RETAIL_DEFAULT_KEYBINDS[id] ?? [];
  const rebound = (over: Record<number, string[]>): KeyLookup => (id) => over[id] ?? defaults(id);
  /** The label printed on the cap that carries a given icon path (the slot is fixed by the action). */
  const capWithIcon = (svg: string, iconPath: string): string | null => {
    const i = svg.indexOf(`d="${iconPath}"`);
    if (i < 0) return null;
    const m = [...svg.slice(0, i).matchAll(/<text [^>]*>([^<]*)<\/text>/g)].pop();
    return m ? m[1] : null;
  };
  const UP = 'M8 13V3M4 7l4-4 4 4';
  const DOWN = 'M8 3v10M4 9l4 4 4-4';
  const legend = (svg: string, what: string): string | null => svg.match(new RegExp(`<tspan[^>]*>([^<]*)</tspan><tspan[^>]*>${what}</tspan>`))?.[1] ?? null;

  it('the move art shows the bound labels, forward and back in their slots', () => {
    const svg = renderArt('move', defaults);
    expect(capWithIcon(svg, UP)).toBe('W');
    expect(legend(svg, 'forward')).toBe('W');
    expect(legend(svg, 'stop')).toBe('S');
    expect(legend(svg, 'strafe')).toBe('Z C');
    expect(legend(svg, 'turn')).toBe('A D');
  });

  it('a lookup that rebinds forward and back to KeyI and KeyK shows I and K in those slots', () => {
    const svg = renderArt('move', rebound({ [ACTION.forward]: ['KeyI'], [ACTION.backward]: ['KeyK'] }));
    expect(capWithIcon(svg, UP)).toBe('I');
    expect(capWithIcon(svg, DOWN)).toBe('K');
    expect(legend(svg, 'forward')).toBe('I');
    expect(legend(svg, 'back')).toBe('K');
  });

  it('the move art carries Examine and Use on the top row, from their live bindings', () => {
    const svg = renderArt('move', defaults);
    expect(legend(svg, 'examine')).toBe('E');
    expect(legend(svg, 'use')).toBe('R');
    expect(capWithIcon(svg, ICON_PATH.examine)).toBe('E');
    expect(capWithIcon(svg, ICON_PATH.use)).toBe('R');
    const moved = renderArt('move', rebound({ [ACTION.examine]: ['KeyV'], [ACTION.use]: ['KeyG'] }));
    expect(legend(moved, 'examine')).toBe('V');
    expect(legend(moved, 'use')).toBe('G');
  });

  it('the camera art heads its two groups MOUSE and NUMBER PAD', () => {
    const svg = renderArt('camera', defaults);
    expect(svg).toContain('>MOUSE</text>');
    expect(svg).toContain('>NUMBER PAD</text>');
  });

  it('an unbound command shows ?, and a modifier or mouse binding is only the fallback', () => {
    expect(keyLabel(() => [], ACTION.forward)).toBe('?');
    expect(capWithIcon(renderArt('move', rebound({ [ACTION.forward]: [] })), UP)).toBe('?');
    expect(keyLabel(() => ['Ctrl+KeyW', 'KeyQ'], ACTION.forward)).toBe('Q');
    expect(keyLabel(() => ['MouseButton2', 'KeyQ'], ACTION.forward)).toBe('Q');
    expect(keyLabel(() => ['Ctrl+KeyW'], ACTION.forward)).not.toBe('?');
  });

  it('the camera art lights the numpad keys bound to camera actions and leaves an unbound one dim', () => {
    const lit = renderArt('camera', defaults);
    // Dim keys print their digit; a lit key prints an icon instead of its digit.
    for (const digit of ['7', '9', '1', '3']) expect(lit).toContain(`text-anchor="middle">${digit}</text>`);
    for (const digit of ['8', '4', '6', '2', '5', '0']) expect(lit).not.toContain(`text-anchor="middle">${digit}</text>`);
    // Numpad8 (camera up) rebound to a letter: that key goes dim.
    const moved = renderArt('camera', rebound({ [ACTION.camUp]: ['KeyU'] }));
    expect(moved).toContain('text-anchor="middle">8</text>');
    // The mouse button that holds mouselook is the lit one.
    expect(lit).toContain('hold');
    expect(renderArt('camera', rebound({ [ACTION.mouselook]: [] }))).toContain('unbound');
  });

  it('the radar dots are filled with the client radar table colours', () => {
    const svg = renderArt('radar', defaults);
    const rgb = (c: { r: number; g: number; b: number }): string => `rgb(${Math.round(c.r * 255)},${Math.round(c.g * 255)},${Math.round(c.b * 255)})`;
    for (const c of [RADAR_RGBA.Gold, RADAR_RGBA.Yellow, RADAR_RGBA.White, RADAR_RGBA.Purple, RADAR_RGBA.BrightGreen]) {
      expect(svg, rgb(c)).toContain(`fill="${rgb(c)}"`);
    }
  });

  it('escapes a label that contains markup', () => {
    expect(esc('<b>&"')).toBe('&lt;b&gt;&amp;&quot;');
    const html = cap({ x: 0, y: 0, w: 40, h: 40, label: '<img src=x>' });
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x&gt;');
  });

  it('the chat art shows the chat key and always says Enter sends', () => {
    expect(renderArt('chat', defaults)).toContain('Enter');
    expect(renderArt('chat', rebound({ [ACTION.chat]: ['KeyT'] }))).toContain('type, then press Enter to send');
  });

  /** The fill of the left button, the right button and the wheel of the mouse picture. */
  const mouseFills = (svg: string): { left: string; right: string; wheel: string } => ({
    left: svg.match(/<path d="[^"]*A26 26 0 0 0[^"]*" fill="([^"]+)"/)![1],
    right: svg.match(/<path d="[^"]*A26 26 0 0 1[^"]*" fill="([^"]+)"/)![1],
    wheel: svg.match(/<rect [^>]*rx="5" fill="([^"]+)"/)![1],
  });
  const HOT = '#3a2f17'; const CAP = '#1b2a45';

  it('lights exactly the mouse button bound to mouselook: left, right or wheel', () => {
    const at = (code: string) => mouseFills(renderArt('camera', rebound({ [ACTION.mouselook]: [code] })));
    expect(at('MouseButton0')).toEqual({ left: HOT, right: CAP, wheel: CAP });
    expect(at('MouseButton1')).toEqual({ left: CAP, right: HOT, wheel: CAP });
    expect(at('MouseButton2')).toEqual({ left: CAP, right: CAP, wheel: HOT });
  });

  it('a modified mouselook button still lights its button; one it cannot draw lights none and is named', () => {
    const mod = renderArt('camera', rebound({ [ACTION.mouselook]: ['Ctrl+MouseButton2'] }));
    expect(mouseFills(mod).wheel).toBe(HOT);
    expect(mod).toContain('>hold</text>');
    const side = renderArt('camera', rebound({ [ACTION.mouselook]: ['MouseButton3'] }));
    expect(mouseFills(side)).toEqual({ left: CAP, right: CAP, wheel: CAP });
    expect(side).toContain('hold Button 3');
    expect(side).not.toContain('unbound');
    expect(renderArt('camera', rebound({ [ACTION.mouselook]: [] }))).toContain('>unbound</text>');
  });

  it('escapes in every place a label is written: the legend rows, the aria label and the markup of a hostile lookup', () => {
    expect(legendRow(0, 0, '<img src=x>', '<b>')).not.toMatch(/<img|<b>/);
    expect(svgWrap(10, 10, '', '"><script>')).not.toContain('<script>');
    expect(renderArt('move', () => ['<img src=x>'])).not.toContain('<img');
    expect(renderArt('camera', () => ['<img src=x>'])).not.toContain('<img');
  });
});
