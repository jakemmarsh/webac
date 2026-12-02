/**
 * DreamWeave tutorial tips: the catalog. Data only - a new tip is a row here, not code.
 *
 * The copy is the owner's, verbatim (plain ASCII; do not reword it or fix its grammar). Titles are short labels.
 * A tip fires from one of its `triggers`:
 *   - `{ on: 'worldEntered' }`        the player's first entry into the world (and the chain's resume point);
 *   - `{ after, delayMs?, anchor? }`  when tip `after` is dismissed in this session, optionally after a delay and
 *                                     pointing at another anchor than the tip's own;
 *   - `{ on: <event type>, ... }`     a game event the upstream hook sites report through `notify`.
 */
import { CombatMode } from '@ac/shared';
import type { ArtKind } from './art.js';

export type TipId =
  | 'welcome' | 'camera' | 'chat' | 'radar' | 'vitals' | 'inventory'
  | 'combat-melee' | 'combat-missile' | 'combat-magic' | 'spellbook'
  | 'vendor' | 'death' | 'levelup' | 'help';

/** Where a card points. `none` is the game view itself: the card sits centred in its lower third, with no pointer. */
export type AnchorKey =
  | 'none' | 'chat' | 'radar' | 'vitals' | 'inventoryButton' | 'combatButton'
  | 'spellbookButton' | 'spellbookPanel' | 'characterButton' | 'vendorWindow' | 'gfxTiers';

/**
 * The CSS selector of each anchor, all checked against GameUI.ts / LayoutRenderer.ts:
 *   #hud-vitals, #hud-radar, #hud-chat, #combat-mode-btn, #tb-inv, #tb-magic, #tb-char (toolbar tab buttons);
 *   [data-panel="0x21000034"] is the spellbook panel (LayoutRenderer.renderPanel sets data-panel to the layout id);
 *   [data-dock-panel="vendor"] is the vendor window (GameUI.createTransactionDockHost).
 */
export const ANCHOR_SELECTORS: Readonly<Record<Exclude<AnchorKey, 'none'>, string>> = {
  chat: '#hud-chat',
  radar: '#hud-radar',
  vitals: '#hud-vitals',
  inventoryButton: '#tb-inv',
  combatButton: '#combat-mode-btn',
  spellbookButton: '#tb-magic',
  spellbookPanel: '[data-panel="0x21000034"]',
  characterButton: '#tb-char',
  vendorWindow: '[data-dock-panel="vendor"]',
  /** The Options Config page's graphics tier buttons (gfx/tierButtons.ts); only the slow-machine notice points here. */
  gfxTiers: '[data-dw-gfx-tiers]',
};

export type TipTrigger =
  | { on: 'worldEntered' }
  | { after: TipId; delayMs?: number; anchor?: AnchorKey }
  | { on: 'itemReceived' }
  | { on: 'panel'; key: string }
  | { on: 'combatMode'; mode: number }
  | { on: 'vendorOpened' }
  | { on: 'died' }
  | { on: 'levelUp' }
  | { on: 'chatSent' };

export interface TipDef {
  id: TipId;
  triggers: readonly TipTrigger[];
  anchor: AnchorKey;
  title: string;
  body: string;
  /** An illustration drawn between the title and the body (art.ts); its keys come from the live bindings. */
  art?: ArtKind;
}

/** Milliseconds from the `camera` tip being dismissed to the `chat` tip. */
export const CHAT_AFTER_WELCOME_MS = 20000;

export const TIPS: readonly TipDef[] = [
  {
    id: 'welcome', triggers: [{ on: 'worldEntered' }], anchor: 'none', title: 'Moving', art: 'move',
    body: 'Welcome to Dereth. These keys move you around and examine or use whatever you have selected. The gold ones are the ones you will use most.',
  },
  {
    id: 'camera', triggers: [{ after: 'welcome' }], anchor: 'none', title: 'Looking around', art: 'camera',
    body: 'Hold the middle mouse button and move the mouse to look around. The number pad turns the camera too, and the gold key puts it back behind you.',
  },
  {
    id: 'chat', triggers: [{ after: 'camera', delayMs: CHAT_AFTER_WELCOME_MS }], anchor: 'chat', title: 'Chat', art: 'chat',
    body: 'Start a message with /general for the whole world to hear. World and combat events also appear here.',
  },
  {
    id: 'radar', triggers: [{ after: 'chat' }], anchor: 'radar', title: 'Radar', art: 'radar',
    body: 'The radar shows what is around you. Click a dot to select it.',
  },
  {
    id: 'vitals', triggers: [{ after: 'radar' }], anchor: 'vitals', title: 'Vitals',
    body: 'Your health, stamina and mana. Stamina drains while you fight.',
  },
  {
    id: 'inventory', triggers: [{ on: 'itemReceived' }, { on: 'panel', key: 'inventory' }], anchor: 'inventoryButton', title: 'Your pack',
    body: 'Your pack. Drag items onto your character to wear them.',
  },
  {
    // CombatMode flags: Melee 0x02, Missile 0x04, Magic 0x08 (shared/src/combat/CombatSystem.ts). Peace (NonCombat 0x01) has no tip.
    id: 'combat-melee', triggers: [{ on: 'combatMode', mode: CombatMode.Melee }], anchor: 'combatButton', title: 'Combat',
    body: 'Combat mode. Drag the attack bar to charge a stronger blow or quicker lighter attacks.',
  },
  {
    id: 'combat-missile', triggers: [{ on: 'combatMode', mode: CombatMode.Missile }], anchor: 'combatButton', title: 'Combat',
    body: 'Combat mode. Drag the attack bar for accuracy or speed.',
  },
  {
    id: 'combat-magic', triggers: [{ on: 'combatMode', mode: CombatMode.Magic }], anchor: 'combatButton', title: 'Combat',
    body: 'Combat mode. Choose the spell you want to cast with target selected.',
  },
  {
    id: 'spellbook',
    triggers: [{ on: 'panel', key: 'magic' }, { after: 'combat-magic', anchor: 'spellbookButton' }],
    anchor: 'spellbookPanel', title: 'Spellbook',
    body: 'Drag a spell to the spell bar, then select a target and click the spell to cast.',
  },
  {
    id: 'vendor', triggers: [{ on: 'vendorOpened' }], anchor: 'vendorWindow', title: 'Vendors',
    body: 'Drag items into the window to sell them, or double-click an item to buy it.',
  },
  {
    id: 'death', triggers: [{ on: 'died' }], anchor: 'vitals', title: 'You died',
    body: 'You return to your lifestone. Your corpse keeps some items after level 10, so go back and use it to recover them. 5% vitae is accrued per death. This reduces attributes and skills until you earn xp to eliminate the penalty.',
  },
  {
    id: 'levelup', triggers: [{ on: 'levelUp' }], anchor: 'characterButton', title: 'Level up',
    body: 'You gained a level. Spend experience on skills and attributes in the character panel.',
  },
  {
    id: 'help', triggers: [{ on: 'chatSent' }], anchor: 'chat', title: 'Need help?',
    body: 'Type /help for commands. The DreamWeave Discord is the fastest place to ask for help.',
  },
];

export function tipById(id: string): TipDef | undefined {
  return TIPS.find((t) => t.id === id);
}

/** What the upstream hook sites report. `levelUp` is derived by the engine from `level`. */
export type TipEvent =
  | { type: 'worldEntered' }
  | { type: 'worldLeft' }
  | { type: 'panel'; key: string; show: boolean }
  | { type: 'combatMode'; mode: number }
  | { type: 'itemReceived' }
  | { type: 'chatSent' }
  | { type: 'vendorOpened' }
  | { type: 'died' }
  | { type: 'revived' }
  | { type: 'level'; oldLevel: number; newLevel: number };
