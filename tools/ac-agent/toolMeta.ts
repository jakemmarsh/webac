/**
 * What an AI app shows and asks about each tool (MCP `title` and `annotations`): a readable name, and whether the
 * tool only reads. ChatGPT and Codex ask the player before every call of a tool that doesn't say, so each says.
 *
 * - read: looks, and changes nothing in the game.
 * - act: plays the game in ways a player undoes or repeats freely (walk, fight, equip).
 * - spend: gives something up for good (an item, money, XP, a skill credit).
 * `people`: other players see it or are party to it.
 */
type Kind = 'read' | 'act' | 'spend';
export interface ToolMeta { title: string; kind: Kind; people?: true; /** An acting call that can take a while: the hosted connector offers wait=true. */ long?: true }

export const TOOL_META: Readonly<Record<string, ToolMeta>> = {
  ac_start: { title: 'Start a local game session', kind: 'act' },
  ac_stop: { title: 'Stop the local game session', kind: 'act' },
  ac_sessions: { title: 'List local game sessions', kind: 'read' },
  ac_click: { title: 'Click the game window', kind: 'act' },
  ac_guide: { title: 'How to play', kind: 'read' },
  ac_status: { title: 'Connection and character status', kind: 'read' },
  ac_observe: { title: 'Look around', kind: 'read' },
  ac_look: { title: 'Look around with a screenshot', kind: 'read' },
  ac_screenshot: { title: 'Take a screenshot', kind: 'read' },
  ac_map: { title: 'Show the map', kind: 'read' },
  ac_wait: { title: 'Wait for something to happen', kind: 'read' },
  ac_inventory: { title: 'List inventory', kind: 'read' },
  ac_gear: { title: 'Show worn gear', kind: 'read' },
  ac_spells: { title: 'List known spells', kind: 'read' },
  ac_character: { title: 'Show the character sheet', kind: 'read' },
  ac_journal: { title: 'Read the journal', kind: 'read' },
  ac_keys: { title: 'Look up key bindings', kind: 'read' },
  ac_trace: { title: 'Show the recent path', kind: 'read' },
  ac_appraise: { title: 'Examine an object', kind: 'act' },
  ac_note: { title: 'Write a journal note', kind: 'act' },
  ac_goal: { title: 'Tell the player the goal', kind: 'act' },
  ac_enter_world: { title: 'Enter the world', kind: 'act' },
  ac_logout: { title: 'Log out to character select', kind: 'act' },
  ac_fellowship: { title: 'Manage the fellowship', kind: 'act', people: true },
  ac_allegiance: { title: 'Manage the allegiance', kind: 'spend', people: true },
  ac_say: { title: 'Chat', kind: 'act', people: true },
  ac_select: { title: 'Select a target', kind: 'act' },
  ac_use: { title: 'Use an object', kind: 'act', long: true },
  ac_use_on: { title: 'Use an item on something', kind: 'act', long: true },
  ac_heal: { title: 'Heal with a healing kit', kind: 'act', long: true },
  ac_walk_to: { title: 'Walk somewhere', kind: 'act', long: true },
  ac_follow: { title: 'Follow a player', kind: 'act' },
  ac_turn: { title: 'Turn', kind: 'act' },
  ac_move: { title: 'Move by hand', kind: 'act' },
  ac_jump: { title: 'Jump', kind: 'act' },
  ac_stop_moving: { title: 'Stop moving', kind: 'act' },
  ac_dialog: { title: 'Answer a dialog', kind: 'act' },
  ac_close: { title: 'Close a window', kind: 'act' },
  ac_press: { title: 'Press a key binding', kind: 'act' },
  ac_combat_mode: { title: 'Change combat stance', kind: 'act' },
  ac_attack: { title: 'Attack', kind: 'act' },
  ac_hunt: { title: 'Fight one monster and loot it', kind: 'act', long: true },
  ac_cast: { title: 'Cast a spell', kind: 'act', long: true },
  ac_pick_up: { title: 'Pick up an item', kind: 'act', long: true },
  ac_loot: { title: 'Loot a corpse or chest', kind: 'act', long: true },
  ac_equip: { title: 'Equip an item', kind: 'act', long: true },
  ac_unequip: { title: 'Take off an item', kind: 'act', long: true },
  ac_move_item: { title: 'Rearrange packs', kind: 'act', long: true },
  ac_spell_bar: { title: 'Edit the spell bars', kind: 'act' },
  ac_vendor: { title: 'See what a vendor sells', kind: 'act', long: true },
  ac_buy: { title: 'Buy from a vendor', kind: 'spend', long: true },
  ac_sell: { title: 'Sell to a vendor', kind: 'spend', long: true },
  ac_trade: { title: 'Trade with a player', kind: 'spend', people: true },
  ac_give: { title: 'Give an item', kind: 'spend', people: true, long: true },
  ac_drop: { title: 'Drop an item', kind: 'spend' },
  ac_raise: { title: 'Spend experience', kind: 'spend' },
  ac_train_skill: { title: 'Train a skill', kind: 'spend' },
  ac_routine: { title: 'Run an automation routine', kind: 'act' },
  ac_routines: { title: 'Edit automation routines', kind: 'spend' },
};

/** `title` and `annotations` for a tools/list entry; a tool missing above is described as acting for good. */
export function toolPresentation(name: string): { title: string; annotations: { title: string; readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean } } {
  const m = TOOL_META[name] ?? { title: name, kind: 'spend' as const };
  return { title: m.title, annotations: { title: m.title, readOnlyHint: m.kind === 'read', destructiveHint: m.kind === 'spend', idempotentHint: m.kind === 'read', openWorldHint: !!m.people } };
}
