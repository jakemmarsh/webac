/**
 * AGENT.vtank-window — the automation UI's default: a window laid out as
 * VirindiTank's (Jake, 2026-10-10: "i would rather have the vtank-style
 * window and it should be the default"), so players coming from Decal find
 * every control where they left it. Reference: the virindi.net wiki's
 * screenshots of each tab (Virindi_Tank_Standard_Options, Virindi_Tank_Meta_
 * System). Tabs in VTank's order; settings under VTank's own option names
 * (profile.settings, vtankOptions.ts); a change applies to the running macro
 * at once and saves to the account, as VTank saves every change.
 *
 * The art is the game's: VVS draws portal.dat images, and the matching ids
 * (bullets 0x06004d15/17, dropdown 0x060012b1, arrows 0x060028fc/fd, set-
 * current 0x060011f7, delete 0x060011f8, scrollbar 0x06004c63/69/6c, frame
 * 0x06006129-2b) were found by pixel match against the screenshots
 * (docs/automation-vtank-window.md). No Virindi art or code is used.
 *
 * A control is drawn only when the engine does what it says (no dead-end UI).
 */
import {
  type RoutineAction, type RoutineCondition, type RoutineDoc, type RoutineProfile, type RoutineRule, type Route, type VtMonsterRow, type VtOption, type VtankProfileData,
  type VTankExport,
  ROUTINE_SCHEMA_VERSION, VT_DEFAULT_MONSTER, VT_MONSTER_COLUMNS, VT_OPTIONS, activeLoot, afToVTankText, emptyVtankData, importVTankFiles, vtankFileKind, exportMet, exportNav, exportUtl, exportVTank, validateRoutineDoc, vtankChatCommand, vtDisplayValue, vtFromVTank, vtLinkedSettings, vtOption, vtParseOption, vtStoredValue, vtToVTank, exportAf, exportNavAf, exportUsd, mergeRoutineDocs, startingProfile, type VtNames, type VtParsed,
} from '@ac/shared';
import type { RoutineStatus } from '../../agent/RoutineEngine.js';
import { matchMonsterRow } from '../../agent/macro/combatPlan.js';
import { addAllPeas } from '../../agent/macro/peaPlan.js';
import { dispelOptionsAvailable } from '../../agent/macro/vtMacro.js';
import { type AutomationKit, type AutomationSource, type MenuItem, keepKitText, newProfile } from './AutomationPanel.js';
import { metaCommand, type AutomationTools } from './metaCommands.js';
import { generateLoadout, type LoadoutInput } from '../../agent/macro/defaultLoadout.js';
import { VtActivity, vtStatusText } from './vtActivity.js';
import { VT_ACTION_HELP, VT_CONDITION_HELP } from './metaHelp.js';
import { renderVTankHistory, renderVTankRemote, VT_HISTORY_SIZE, VT_REMOTE_SIZE, VT_REMOTE_SWITCHES } from './VTankRemote.js';
import { VtLootEditor } from './lootEditor.js';
import { ubNetCommand, type UbNet } from '../../agent/ubNet.js';
import { VhsHotkeys, type RetailKeys, type VhsHotkey, type VhsStorage } from './vhsHotkeys.js';
import { pluginCommandActs } from '../../agent/ServerAutomationPolicy.js';
import { captureScroll, restoreScroll } from '../ScrollKeep.js';
import { renderVhsAddVvs, renderVhsWindow, VHS_ADD_VVS_SIZE, VHS_SIZE, vtankHotkeys } from './VhsWindow.js';

export type VtTab = 'options' | 'profiles' | 'vitals' | 'monsters' | 'items' | 'consumables' | 'buffs' | 'route' | 'meta';

/** VirindiTank's tabs, in its order. A tab whose engine support isn't built is left out (VT_TAB_READY). */
export const VT_TABS: Array<{ id: VtTab; label: string }> = [
  { id: 'options', label: 'Options' }, { id: 'profiles', label: 'Profiles' }, { id: 'vitals', label: 'Vitals' },
  { id: 'monsters', label: 'Monsters' }, { id: 'items', label: 'Items' }, { id: 'consumables', label: 'Consumables' },
  { id: 'buffs', label: 'Buffs' }, { id: 'route', label: 'Route' }, { id: 'meta', label: 'Meta' },
];
export const VT_TAB_READY: Record<VtTab, boolean> = {
  options: true, profiles: true, vitals: true, monsters: true, items: true, consumables: true, buffs: true, route: true, meta: true,
};

/** What the window needs beyond the panel's source: live settings and state, and live profile edits. */
export interface VTankSource extends AutomationSource {
  setting(name: string): string | number | boolean | undefined;
  setSetting(name: string, value: string | number | boolean): void;
  setState(name: string): { ok: boolean; message: string };
  update(profile: RoutineProfile): { ok: boolean; message: string };
  /**
   * The stored document only if it changed since the one stamped `since` (its updatedAt): another tab or device,
   * or Claude through the connector. Absent: the window re-checks with a whole load. (RoutineSync.check.)
   */
  check?(since: string): Promise<{ ok: true; unchanged: true } | { ok: true; doc: unknown } | { ok: false; message: string }>;
  /** /vt mexec: run a meta expression, its value as text. */
  mexec(expr: string): string;
  /** /vt jump [heading] [shift] [ms]. */
  jump(opts: { heading?: number; walk?: boolean; holdMs?: number }): { ok: boolean; message: string };
  /** /vt setattackbar [0 to 1]: the combat bar's power slider. */
  setAttackBar?(power: number): { ok: boolean; message: string };
  /** /vt fakedeath. */
  fakeDeath(): { ok: boolean; message: string };
  /** /vt reverseroute [true|false]: flip the loaded route's direction, or set it. */
  reverseRoute(on?: boolean): { ok: boolean; message: string };
  /** /vt reverseroutequery: whether the loaded route is walked backwards. */
  routeReversed?(): boolean;
  /** /vt testitem: what these loot rules would do with the selected item (RoutineEngine.testItem). */
  testItem?(rules: RoutineProfile['loot']): Promise<string[]>;
  /** /vt propertydump: the selected item's raw properties (RoutineEngine.propertyDump). */
  propertyDump?(): Promise<string[]>;
  /** VirindiTank's current-waypoint arrow: the running macro's loaded (circular) route walks next to its point nearest you. */
  setNearestWaypoint(): { ok: boolean; message: string };
  /** VirindiTank's Force Buff / Cancel Force Buff. */
  forceBuff(): { ok: boolean; message: string };
  cancelForceBuff(): { ok: boolean; message: string };
  /** VirindiTank's "Loot this Container" hotkey: the open (else selected) container, looted by the loot rules (RoutineEngine.lootThis). */
  lootThis?(): { ok: boolean; message: string };
  /** The active era's SpellTable (options that need a spell the era lacks are hidden); null while unknown. */
  spellTable?(): { spells: Map<number, { desc: string }> } | null;
  /** The selected object's name and kind (Route's Add Portal/NPC, Open Vendor; Items / Consumables' Add: an item you carry is kind 'item'), and its object id when known. */
  selection(): { name: string; kind: string; guid?: number } | null;
  /** Put text in the chat box for the player to finish (VTank's CopyTo / New paste a /vt command there). False when there is no chat box. */
  pasteChat?(text: string): boolean;
  /** What you carry and your skills, examined, for the generated [Default] / [By char] profile (agent/macro/defaultLoadout.ts). */
  loadout?(): Promise<LoadoutInput>;
  /**
   * Whether the active era's SkillTable (0x0E000004) has a skill, by name
   * ("Summoning", "Void Magic"); undefined when the table isn't loaded. Controls
   * for a skill the era lacks are not drawn (Dark Majesty and AC1999 have
   * neither Summoning nor Void Magic).
   */
  hasSkill?(name: string): boolean | undefined;
  /** Whether the active era's SpellTable has a spell id (Tusker Fists 2934 for the Fists damage type); undefined when unknown. */
  hasSpell?(id: number): boolean | undefined;
  /** The debug and inventory commands' game side (/vt dumpmetavars, testspell …; /ub autostack, count …: metaCommands.ts). */
  tools?: AutomationTools;
  /** Other plugins' hotkeys for the hotkey window (Mag-Tools' Pack Inventory and One Touch Heal; none without preview UI). */
  pluginHotkeys?(): VhsHotkey[];
}

/** The options that only mean something with the Summoning skill (Summon Pets and its settings). */
export const VT_PET_OPTIONS = new Set(['SummonPets', 'PetRangeMode', 'PetCustomRange', 'PetMonsterDensity', 'PetRefillCount-Idle', 'PetRefillCount-Normal']);
/** The Monsters-tab columns that cast Void Magic. */
export const VT_VOID_COLUMNS = new Set<string>(['WC', 'FC', 'Cp', 'DC', 'Cs']);

/** The window's extra parts (GameUI implements them from the DAT; tests fake them). */
export interface VTankKit extends AutomationKit {
  /** A portal.dat image, drawn `size` px square; clickable when given a handler. */
  icon(id: number, size: number, onClick?: () => void): HTMLElement;
  /** VVS's button: a label in a 1 px tan frame. */
  flatButton(label: string, onClick: () => void, width: number, height?: number): HTMLElement;
  /** VVS's dropdown: the value's text and the green arrow (0x060012b1); a click hands the anchor over. */
  dropdown(text: string, onClick: (anchor: HTMLElement) => void, width: number): HTMLElement;
  /** VVS's slider: a tan track and a knob; integer values min..max. */
  slider(value: number, min: number, max: number, width: number, onChange: (v: number) => void): HTMLElement;
  /** A tab label (VVS draws them as plain text, the open one gold). */
  textTab(label: string, on: boolean, onClick: () => void): HTMLElement;
  /** A list box with VVS's scrollbar (the retail blue track and gold caps). */
  list(host: HTMLElement): void;
  /** Hand the player a file (a browser download): an exported VirindiTank .met / .nav / .utl / .usd, or a metaf .af. */
  download(fileName: string, text: string): void;
  /** Put a command in the chat box for the player to finish, as VTank's New / CopyTo buttons do (CHG .172). */
  pasteChat?(text: string): void;
  /** The browser's file picker for one file (VTank's files are Windows-1252 text): the loot editor's File → Open, Import Ranges. */
  openFile?(accept: string, onFile: (f: { name: string; text: string }) => void): void;
  /**
   * The browser's file picker for VirindiTank files, several at once (a whole VirindiTank folder's): the
   * Profiles dropdowns' "Load from file…" and `/vt … load` of a name not here yet (vtankFileIn.ts). False
   * when the browser would not open it (no click or key press just before).
   */
  openFiles?(onFiles: (files: Array<{ name: string; text: string }>) => void): boolean;
  /** Names for a .usd's object and spell ids (the spell table, what you carry); vtankUsd.ts. */
  names?(): VtNames;
  /** This tab's UtilityBelt network client (/ub bc, bct, netclients; agent/ubNet.ts), null without one. */
  net?(): UbNet | null;
  /** Where the hotkeys are kept (browser storage), and the world they are kept under (vhsHotkeys.ts). */
  storage?(): VhsStorage | null;
  world?(): string;
  /** Retail's key bindings (the Keyboard Config's KeybindRegistry): a hotkey never takes one of its keys. */
  retailKeys?(): RetailKeys | null;
  /** The same parts as a Windows form draws them, for the plugins' desktop programs (VTClassic's loot editor). */
  desktop?(): VTankKit;
  /** A menu-strip entry (File, Edit, …) where the kit has one; else a text tab stands in. */
  menuLabel?(label: string, onClick: () => void): HTMLElement;
}

/** A second window (Edit Meta Rule) the host floats over the world. */
export interface VTankDialogs {
  /** `onClosed` runs however the dialog goes (its close box, another dialog taking its place, close()). */
  open(title: string, w: number, h: number, draw: (body: HTMLElement, redraw: () => void, close: () => void) => void, onClosed?: () => void): void;
  /** The same, in a Windows program's frame (the plugins' desktop programs: VTClassic's loot editor). */
  openDesktop?(title: string, w: number, h: number, draw: (body: HTMLElement, redraw: () => void, close: () => void) => void, onClosed?: () => void): void;
  close(): void;
  /** A window of its own (the Action History, the remote), by key; opening an open one brings it back as it is. */
  /**
   * `live`: what the window shows of the run, as plain data. The host's once-a-second tick redraws the window
   * only when it changed since the last draw; without it the tick leaves the window alone (it redraws itself
   * on its own changes).
   */
  window?(key: string, title: string, w: number, h: number, draw: (body: HTMLElement, redraw: () => void, close: () => void) => void, live?: () => unknown): void;
  closeWindow?(key: string): void;
  /** Show or hide the main window (the remote's M, the Options tab's Remote). */
  showMain?(on: boolean): void;
  /** Whether a window is open: 'main', or a window() key. */
  isOpen?(key: string): boolean;
}

/** VirindiTank's Options tab: each option's place (Vtank_Main.PNG). Drawn only when the engine acts on it. */
/** What Follow mode's Add takes as the follow target: a player or any creature (VTank: the selection). */
const FOLLOW_KINDS = new Set(['player', 'monster', 'npc', 'vendor']);

export const VT_OPTIONS_LAYOUT: Array<{ name: string; kind: 'range' | 'check' | 'field' | 'box'; x: number; y: number }> = [
  { name: 'AttackDistance', kind: 'range', x: 8, y: 2 }, { name: 'RingDistance', kind: 'range', x: 8, y: 36 },
  { name: 'ApproachDistance', kind: 'range', x: 8, y: 69 }, { name: 'NavCloseStopRange', kind: 'range', x: 8, y: 103 },
  { name: 'EnableBuffing', kind: 'check', x: 97, y: 69 }, { name: 'EnableCombat', kind: 'check', x: 97, y: 89 },
  { name: 'EnableNav', kind: 'check', x: 97, y: 109 }, { name: 'EnableLooting', kind: 'check', x: 97, y: 129 }, { name: 'EnableMeta', kind: 'check', x: 97, y: 149 },
  { name: 'AutoStack', kind: 'check', x: 228, y: 9 }, { name: 'AutoCram', kind: 'check', x: 228, y: 29 },
  { name: 'UseDispelItems', kind: 'check', x: 228, y: 49 }, { name: 'CastDispelSelf', kind: 'check', x: 228, y: 69 },
  // Show Nav Lines: the free slot under Cast Dispel Self (MOSS's Options tab puts it there; VTank 0.3.1.157 has the slot empty).
  { name: 'ShowNavLines', kind: 'check', x: 228, y: 89 },
  { name: 'AutoFellowManagement', kind: 'check', x: 228, y: 129 }, { name: 'ManaChargesWhenOff', kind: 'check', x: 228, y: 149 },
  { name: 'NavPriorityBoost', kind: 'check', x: 395, y: 9 }, { name: 'LootPriorityBoost', kind: 'check', x: 395, y: 29 },
  { name: 'LootOnlyRareCorpses', kind: 'check', x: 395, y: 49 }, { name: 'IdlePeaceMode', kind: 'check', x: 395, y: 69 }, { name: 'IdleBuffTopoff', kind: 'check', x: 395, y: 89 },
  { name: 'SummonPets', kind: 'check', x: 560, y: 9 }, { name: 'PetRangeMode', kind: 'check', x: 560, y: 29 }, { name: 'PetCustomRange', kind: 'box', x: 680, y: 27 }, { name: 'PetMonsterDensity', kind: 'field', x: 560, y: 51 },
];

/** The Vitals tab's sliders, in its three groups (an empty slot is the gap between groups). */
export const VT_VITALS_LAYOUT = ['Recharge-Norm-HitP', 'Recharge-Norm-Stam', 'Recharge-Norm-Mana', '', 'Recharge-NoTarg-HitP', 'Recharge-NoTarg-Stam', 'Recharge-NoTarg-Mana', '', 'Recharge-Helper-HitP', 'Recharge-Helper-Stam', 'Recharge-Helper-Mana'];
/** The Monsters tab's columns drawn in red (the attacks; Vtank_monsters.PNG). */
export const VT_ATTACK_COLUMNS = new Set<string>(['A', 'R', 'S', 'Cp', 'DC', 'Cs']);
const DAMAGE_NAMES: Record<number, string> = { 0: 'Pierce', 1: 'Bludgeon', 2: 'Slash', 3: 'Acid', 4: 'Lightning', 5: 'Cold', 6: 'Fire', 7: 'Harm', 8: 'Auto', 9: 'Void', 10: 'Drain Auto', 11: 'Prismatic', 12: 'Random', 13: 'Fists', 98: 'None', 99: 'Physical' };
export const vtDamageName = (v: number): string => DAMAGE_NAMES[v] ?? String(v);
/**
 * What a click on Dmg type / Ex. Vuln / PetDmg steps through (VTank cycles
 * them; its own order is not public). Only the types the combat planner acts
 * on. Prismatic (11) is Auto that shoots prismatic ammunition first (combatPlan
 * ammoFor). Void (9) needs Void Magic and Fists (13) Tusker Fists in the era's
 * tables (VTankWindow.damageCycle).
 */
export const VT_DAMAGE_CYCLE = [8, 0, 1, 2, 3, 4, 5, 6, 9, 7, 10, 11, 12, 13];
export const VT_EXVULN_CYCLE = [98, 8, 0, 1, 2, 3, 4, 5, 6];
/** PetDmg: PAuto, Auto, None, then the elements a summoning essence comes in (its UiEffects: acid, lightning, frost, fire). */
export const VT_PET_CYCLE = [101, 8, 98, 3, 4, 5, 6];
const PET_NAMES: Record<number, string> = { 101: 'PAuto' };
export const vtPetDamageName = (v: number): string => PET_NAMES[v] ?? vtDamageName(v);
const nextIn = (cycle: number[], v: number): number => cycle[(cycle.indexOf(v) + 1) % cycle.length];

/** Printed once when the macro first starts: each server sets its own rules on automation. */
export const VT_SERVER_RULES_NOTE = 'The macro plays this character for you. Each server has its own rules on macroing; check yours before leaving it running.';

export const VT_ICON = { up: 0x060028fc, down: 0x060028fd, current: 0x060011f7, remove: 0x060011f8 } as const;

const el = (tag: string, style: Partial<CSSStyleDeclaration> = {}, data: Record<string, string> = {}): HTMLElement => {
  const e = document.createElement(tag);
  Object.assign(e.style, style);
  for (const [k, v] of Object.entries(data)) e.dataset[k] = v;
  return e;
};
const at = (e: HTMLElement, x: number, y: number): HTMLElement => { Object.assign(e.style, { position: 'absolute', left: `${x}px`, top: `${y}px` }); return e; };
const tag = (e: HTMLElement, data: Record<string, string>): HTMLElement => { for (const [k, v] of Object.entries(data)) e.dataset[k] = v; return e; };
const row = (gap = 6): HTMLElement => el('div', { display: 'flex', alignItems: 'center', gap: `${gap}px`, position: 'relative' });

// ── Meta: VirindiTank's conditions and actions, in its order, under its names ──

type Param = { key: string; label: string; type: 'number' | 'text' | 'state' | 'route' };
export interface VtCondDef { id: string; label: string; make: () => RoutineCondition; is: (c: RoutineCondition) => boolean; params?: Param[]; get?: (c: RoutineCondition) => Record<string, string | number>; set?: (v: Record<string, string>) => RoutineCondition }
export interface VtActDef { id: string; label: string; make: (p: RoutineProfile) => RoutineAction[]; is: (a: RoutineAction[]) => boolean; params?: Param[]; get?: (a: RoutineAction[]) => Record<string, string | number>; set?: (v: Record<string, string>, p: RoutineProfile) => RoutineAction[] }

const n = (v: string | undefined, d = 0): number => { const x = Number(v); return Number.isFinite(x) ? x : d; };

/**
 * What one Meta value box accepts (the window's shared box, VTankWindow.box): a number box a plain number,
 * Set VT Option's Value one of the named option's values; any other text as typed.
 */
export function vtParamParse(prm: Param, values: () => Record<string, string | number>): (t: string) => VtParsed {
  if (prm.type === 'number') return (t) => (/^[-+]?(\d+(\.\d*)?|\.\d+)$/.test(t.trim()) ? { ok: true, value: Number(t.trim()) } : { ok: false, why: 'is not a number' });
  if (prm.key === 'value' && 'name' in values()) return (t) => vtParseOption(String(values().name ?? ''), t);
  return (t) => ({ ok: true, value: t });
}

/** One editable box: how it reads what's typed, keeps it, and shows what's kept. */
export interface VtBoxSpec {
  /** Named in the line a rejected entry prints. */
  label: string;
  parse(text: string): VtParsed;
  store(value: string | number | boolean, text: string): void;
  /** The stored value as the box shows it. */
  shown(): string;
  /** Prints why an entry was not kept. */
  say(message: string): void;
}
const isNever = (c: RoutineCondition) => c.kind === 'not' && c.condition.kind === 'always';

/** VirindiTank's condition list (the Edit Meta Rule dropdown, in the wiki's order), mapped to ours; "≤ n" is ours "below n + 1". */
export const VT_CONDITIONS: VtCondDef[] = [
  { id: 'never', label: 'Never', make: () => ({ kind: 'not', condition: { kind: 'always' } }), is: isNever },
  { id: 'always', label: 'Always', make: () => ({ kind: 'always' }), is: (c) => c.kind === 'always' },
  { id: 'any', label: 'Any', make: () => ({ kind: 'any', conditions: [] }), is: (c) => c.kind === 'any' },
  { id: 'all', label: 'All', make: () => ({ kind: 'all', conditions: [] }), is: (c) => c.kind === 'all' },
  { id: 'chat', label: 'Chat Message', make: () => ({ kind: 'chat-matches', pattern: '' }), is: (c) => c.kind === 'chat-matches',
    params: [{ key: 'pattern', label: 'Message (regex)', type: 'text' }], get: (c) => ({ pattern: (c as { pattern: string }).pattern }), set: (v) => ({ kind: 'chat-matches', pattern: v.pattern ?? '' }) },
  { id: 'slots', label: 'Pack Slots <=', make: () => ({ kind: 'free-slots-below', slots: 1 }), is: (c) => c.kind === 'free-slots-below',
    params: [{ key: 'slots', label: 'Slots', type: 'number' }], get: (c) => ({ slots: (c as { slots: number }).slots - 1 }), set: (v) => ({ kind: 'free-slots-below', slots: n(v.slots) + 1 }) },
  { id: 'secs', label: 'Seconds in State >=', make: () => ({ kind: 'seconds-in-state', seconds: 10 }), is: (c) => c.kind === 'seconds-in-state',
    params: [{ key: 'seconds', label: 'Seconds', type: 'number' }], get: (c) => ({ seconds: (c as { seconds: number }).seconds }), set: (v) => ({ kind: 'seconds-in-state', seconds: n(v.seconds) }) },
  { id: 'navempty', label: 'Navroute Empty', make: () => ({ kind: 'route-done' }), is: (c) => c.kind === 'route-done' },
  { id: 'death', label: 'Character Death', make: () => ({ kind: 'died' }), is: (c) => c.kind === 'died' },
  { id: 'vopen', label: 'Any Vendor Open', make: () => ({ kind: 'vendor-open' }), is: (c) => c.kind === 'vendor-open' },
  { id: 'vclosed', label: 'Vendor Closed', make: () => ({ kind: 'vendor-closed' }), is: (c) => c.kind === 'vendor-closed' },
  { id: 'countle', label: 'Inventory Item Count <=', make: () => ({ kind: 'item-count-below', item: '', count: 1 }), is: (c) => c.kind === 'item-count-below',
    params: [{ key: 'item', label: 'Item name', type: 'text' }, { key: 'count', label: 'Count', type: 'number' }],
    get: (c) => ({ item: (c as { item: string }).item, count: (c as { count: number }).count - 1 }), set: (v) => ({ kind: 'item-count-below', item: v.item ?? '', count: n(v.count) + 1 }) },
  { id: 'countge', label: 'Inventory Item Count >=', make: () => ({ kind: 'not', condition: { kind: 'item-count-below', item: '', count: 1 } }),
    is: (c) => c.kind === 'not' && c.condition.kind === 'item-count-below',
    params: [{ key: 'item', label: 'Item name', type: 'text' }, { key: 'count', label: 'Count', type: 'number' }],
    get: (c) => { const x = (c as { condition: { item: string; count: number } }).condition; return { item: x.item, count: x.count }; },
    set: (v) => ({ kind: 'not', condition: { kind: 'item-count-below', item: v.item ?? '', count: n(v.count) } }) },
  { id: 'moncount', label: 'Monster Name Count Within Distance', make: () => ({ kind: 'monster-count', pattern: '', count: 1, meters: 10 }),
    is: (c) => c.kind === 'monster-count' || (c.kind === 'monster-within' && !!c.names?.length),
    params: [{ key: 'pattern', label: 'Name (regex)', type: 'text' }, { key: 'count', label: 'Count', type: 'number' }, { key: 'meters', label: 'Distance', type: 'number' }],
    get: (c): Record<string, string | number> => c.kind === 'monster-count' ? { pattern: c.pattern, count: c.count, meters: c.meters } : c.kind === 'monster-within' ? { pattern: (c.names ?? []).join('|'), count: 1, meters: c.meters } : {},
    set: (v) => ({ kind: 'monster-count', pattern: v.pattern || '.', count: Math.max(1, n(v.count, 1)), meters: n(v.meters, 10) }) },
  { id: 'monprio', label: 'Monster Priority Count Within Distance', make: () => ({ kind: 'monster-priority-count', priority: 1, count: 1, meters: 10 }), is: (c) => c.kind === 'monster-priority-count',
    params: [{ key: 'priority', label: 'Priority', type: 'number' }, { key: 'count', label: 'Count', type: 'number' }, { key: 'meters', label: 'Distance', type: 'number' }],
    get: (c) => { const x = c as { priority: number; count: number; meters: number }; return { priority: x.priority, count: x.count, meters: x.meters }; },
    set: (v) => ({ kind: 'monster-priority-count', priority: Math.max(-1, Math.min(4, Math.round(n(v.priority, 1)))), count: Math.max(1, n(v.count, 1)), meters: n(v.meters, 10) }) },
  { id: 'needbuff', label: 'Need to Buff', make: () => ({ kind: 'need-buff' }), is: (c) => c.kind === 'need-buff' },
  { id: 'nomon', label: 'No Monsters Within Distance', make: () => ({ kind: 'no-monster-within', meters: 10 }), is: (c) => c.kind === 'no-monster-within',
    params: [{ key: 'meters', label: 'Distance', type: 'number' }], get: (c) => ({ meters: (c as { meters: number }).meters }), set: (v) => ({ kind: 'no-monster-within', meters: n(v.meters, 10) }) },
  { id: 'landblock', label: 'Landblock ==', make: () => ({ kind: 'landblock', landblock: 0 }), is: (c) => c.kind === 'landblock',
    params: [{ key: 'landblock', label: 'Landblock (hex)', type: 'text' }], get: (c) => ({ landblock: ((c as { landblock: number }).landblock >>> 0).toString(16).toUpperCase() }), set: (v) => ({ kind: 'landblock', landblock: (parseInt(v.landblock ?? '0', 16) >>> 0) || 0 }) },
  { id: 'landcell', label: 'Landcell ==', make: () => ({ kind: 'landcell', cell: 0 }), is: (c) => c.kind === 'landcell',
    params: [{ key: 'cell', label: 'Landcell (hex)', type: 'text' }], get: (c) => ({ cell: ((c as { cell: number }).cell >>> 0).toString(16).toUpperCase() }), set: (v) => ({ kind: 'landcell', cell: (parseInt(v.cell ?? '0', 16) >>> 0) || 0 }) },
  { id: 'pin', label: 'Portalspace Entered', make: () => ({ kind: 'portal-entered' }), is: (c) => c.kind === 'portal-entered' },
  { id: 'pout', label: 'Portalspace Exited', make: () => ({ kind: 'portal-exited' }), is: (c) => c.kind === 'portal-exited' },
  { id: 'not', label: 'Not', make: () => ({ kind: 'not', condition: { kind: 'died' } }), is: (c) => c.kind === 'not' },
  { id: 'psecs', label: 'Seconds in state (P) >=', make: () => ({ kind: 'seconds-in-state-persistent', seconds: 10 }), is: (c) => c.kind === 'seconds-in-state-persistent',
    params: [{ key: 'seconds', label: 'Seconds', type: 'number' }], get: (c) => ({ seconds: (c as { seconds: number }).seconds }), set: (v) => ({ kind: 'seconds-in-state-persistent', seconds: n(v.seconds) }) },
  { id: 'spelltime', label: 'Time Left On Spell >=', make: () => ({ kind: 'spell-time-at-least', spell: '', seconds: 60 }), is: (c) => c.kind === 'spell-time-at-least',
    params: [{ key: 'spell', label: 'Spell', type: 'text' }, { key: 'seconds', label: 'Seconds', type: 'number' }],
    get: (c) => { const x = c as { spell: string; spellId?: number; seconds: number }; return { spell: x.spell || (x.spellId ? `#${x.spellId}` : ''), seconds: x.seconds }; },
    set: (v) => { const id = /^#(\d+)$/.exec((v.spell ?? '').trim()); return id ? { kind: 'spell-time-at-least', spell: '', spellId: Number(id[1]), seconds: n(v.seconds) } : { kind: 'spell-time-at-least', spell: v.spell ?? '', seconds: n(v.seconds) }; } },
  { id: 'burden', label: 'Burden Percent >=', make: () => ({ kind: 'burden-above', percent: 99 }), is: (c) => c.kind === 'burden-above',
    params: [{ key: 'percent', label: 'Percent', type: 'number' }], get: (c) => ({ percent: (c as { percent: number }).percent + 1 }), set: (v) => ({ kind: 'burden-above', percent: Math.max(0, n(v.percent) - 1) }) },
  { id: 'routedist', label: 'Dist Any Route Pt >=', make: () => ({ kind: 'route-distance-at-least', meters: 20 }), is: (c) => c.kind === 'route-distance-at-least',
    params: [{ key: 'meters', label: 'Distance', type: 'number' }], get: (c) => ({ meters: (c as { meters: number }).meters }), set: (v) => ({ kind: 'route-distance-at-least', meters: n(v.meters, 20) }) },
  { id: 'expr', label: 'Expression', make: () => ({ kind: 'expression', expr: '' }), is: (c) => c.kind === 'expression',
    params: [{ key: 'expr', label: 'Expression', type: 'text' }], get: (c) => ({ expr: (c as { expr: string }).expr }), set: (v) => ({ kind: 'expression', expr: v.expr ?? '' }) },
  { id: 'capture', label: 'Chat Message Capture', make: () => ({ kind: 'chat-capture', pattern: '' }), is: (c) => c.kind === 'chat-capture',
    params: [{ key: 'pattern', label: 'Pattern (regex)', type: 'text' }, { key: 'colors', label: 'Color ids (;)', type: 'text' }],
    get: (c) => ({ pattern: (c as { pattern: string }).pattern, colors: ((c as { colors?: number[] }).colors ?? []).join(';') }),
    set: (v) => { const colors = (v.colors ?? '').split(';').map((x) => x.trim()).filter(Boolean).map(Number).filter((x) => Number.isFinite(x) && x >= 0); return { kind: 'chat-capture', pattern: v.pattern ?? '', ...(colors.length ? { colors } : {}) }; } },
  // Beyond VTank, Jake 2026-10-12 (agent/beyondVtank.ts): neither VirindiTank nor UtilityBelt had these; keep them in a parity audit.
  { id: 'attackers', label: 'Attacked By Count >=', make: () => ({ kind: 'attackers-at-least', count: 2 }), is: (c) => c.kind === 'attackers-at-least',
    params: [{ key: 'count', label: 'Count', type: 'number' }], get: (c) => ({ count: (c as { count: number }).count }), set: (v) => ({ kind: 'attackers-at-least', count: Math.max(1, Math.round(n(v.count, 1))) }) },
  { id: 'castat', label: 'Being Cast At', make: () => ({ kind: 'being-cast-at' }), is: (c) => c.kind === 'being-cast-at',
    params: [{ key: 'seconds', label: 'Within (s)', type: 'number' }], get: (c) => ({ seconds: (c as { seconds?: number }).seconds ?? 5 }),
    set: (v) => { const sec = Math.min(60, Math.max(1, n(v.seconds, 5))); return sec === 5 ? { kind: 'being-cast-at' } : { kind: 'being-cast-at', seconds: sec }; } },
  { id: 'nomonpt', label: 'No Monsters Near Point', make: () => ({ kind: 'no-monster-near', meters: 10, coords: '' }), is: (c) => c.kind === 'no-monster-near' && c.object === undefined,
    params: [{ key: 'coords', label: 'Point (42.1N, 33.6E)', type: 'text' }, { key: 'meters', label: 'Distance', type: 'number' }],
    get: (c) => ({ coords: (c as { coords?: string }).coords ?? '', meters: (c as { meters: number }).meters }), set: (v) => ({ kind: 'no-monster-near', meters: n(v.meters, 10), coords: v.coords ?? '' }) },
  { id: 'nomonobj', label: 'No Monsters Near Object', make: () => ({ kind: 'no-monster-near', meters: 10, object: '' }), is: (c) => c.kind === 'no-monster-near' && c.object !== undefined,
    params: [{ key: 'object', label: 'Object name', type: 'text' }, { key: 'meters', label: 'Distance', type: 'number' }],
    get: (c) => ({ object: (c as { object?: string }).object ?? '', meters: (c as { meters: number }).meters }), set: (v) => ({ kind: 'no-monster-near', meters: n(v.meters, 10), object: v.object ?? '' }) },
  { id: 'mycorpse', label: 'My Corpse Within Distance', make: () => ({ kind: 'my-corpse-within', meters: 30 }), is: (c) => c.kind === 'my-corpse-within',
    params: [{ key: 'meters', label: 'Distance', type: 'number' }], get: (c) => ({ meters: (c as { meters: number }).meters }), set: (v) => ({ kind: 'my-corpse-within', meters: n(v.meters, 30) }) },
];

const one = (a: RoutineAction[], kind: RoutineAction['kind']) => a.length === 1 && a[0].kind === kind;
/** How an imported Get VT Option reads (vtank.ts: setvar[variable,vtgetsetting[option]]). */
const GETOPT = /^setvar\[([^,\]]+),vtgetsetting\[([^\]]+)\]\]$/i;
/** VirindiTank's action list, mapped to our action lists (All = several in order). */
export const VT_ACTIONS: VtActDef[] = [
  { id: 'none', label: 'None', make: () => [], is: (a) => a.length === 0 },
  { id: 'state', label: 'Set Meta State', make: (p) => [{ kind: 'set-state', state: p.states[0]?.name ?? 'Default' }], is: (a) => one(a, 'set-state'),
    params: [{ key: 'state', label: 'State', type: 'state' }], get: (a) => ({ state: (a[0] as { state: string }).state }), set: (v) => [{ kind: 'set-state', state: v.state ?? '' }] },
  { id: 'chat', label: 'Chat Command', make: () => [{ kind: 'say', text: '' }], is: (a) => one(a, 'say'),
    params: [{ key: 'text', label: 'Command', type: 'text' }], get: (a) => ({ text: (a[0] as { text: string }).text }), set: (v, p) => vtankChatCommand(v.text ?? '', p.routes.map((r) => r.name)) },
  { id: 'all', label: 'All', make: () => [], is: (a) => a.length > 1 },
  { id: 'nav', label: 'Load Embedded Navroute', make: (p) => [{ kind: 'load-route', route: p.routes[0]?.name ?? '' }], is: (a) => one(a, 'load-route'),
    params: [{ key: 'route', label: 'Route', type: 'route' }], get: (a) => ({ route: (a[0] as { route: string }).route }), set: (v) => [{ kind: 'load-route', route: v.route ?? '' }] },
  { id: 'call', label: 'Call Meta State', make: (p) => [{ kind: 'call-state', state: p.states[0]?.name ?? 'Default', returnTo: p.states[0]?.name ?? 'Default' }], is: (a) => one(a, 'call-state'),
    params: [{ key: 'state', label: 'Call state', type: 'state' }, { key: 'returnTo', label: 'Return to', type: 'state' }],
    get: (a) => ({ state: (a[0] as { state: string }).state, returnTo: (a[0] as { returnTo: string }).returnTo }), set: (v) => [{ kind: 'call-state', state: v.state ?? '', returnTo: v.returnTo ?? '' }] },
  { id: 'return', label: 'Return From Call', make: () => [{ kind: 'return' }], is: (a) => one(a, 'return') },
  { id: 'expr', label: 'Expression Action', make: () => [{ kind: 'expression', expr: '' }], is: (a) => one(a, 'expression') && !/^chatbox\[/i.test((a[0] as { expr: string }).expr) && !GETOPT.test((a[0] as { expr: string }).expr),
    params: [{ key: 'expr', label: 'Expression', type: 'text' }], get: (a) => ({ expr: (a[0] as { expr: string }).expr }), set: (v) => [{ kind: 'expression', expr: v.expr ?? '' }] },
  { id: 'chatexpr', label: 'Chat Expression', make: () => [{ kind: 'expression', expr: 'chatbox[]' }], is: (a) => one(a, 'expression') && /^chatbox\[/i.test((a[0] as { expr: string }).expr),
    params: [{ key: 'expr', label: 'Expression', type: 'text' }], get: (a) => ({ expr: (a[0] as { expr: string }).expr.replace(/^chatbox\[([\s\S]*)\]$/i, '$1') }), set: (v) => [{ kind: 'expression', expr: `chatbox[${v.expr ?? ''}]` }] },
  { id: 'watchdog', label: 'Set Watchdog', make: (p) => [{ kind: 'set-watchdog', state: p.states[0]?.name ?? 'Default', meters: 5, seconds: 60 }], is: (a) => one(a, 'set-watchdog'),
    params: [{ key: 'state', label: 'State', type: 'state' }, { key: 'meters', label: 'Range', type: 'number' }, { key: 'seconds', label: 'Time (s)', type: 'number' }],
    get: (a) => { const x = a[0] as { state: string; meters: number; seconds: number }; return { state: x.state, meters: x.meters, seconds: x.seconds }; },
    set: (v) => [{ kind: 'set-watchdog', state: v.state ?? '', meters: n(v.meters, 5), seconds: Math.max(1, n(v.seconds, 60)) }] },
  { id: 'clearwd', label: 'Clear Watchdog', make: () => [{ kind: 'clear-watchdog' }], is: (a) => one(a, 'clear-watchdog') },
  { id: 'getopt', label: 'Get VT Option', make: () => [{ kind: 'expression', expr: 'setvar[range,vtgetsetting[AttackDistance]]' }],
    is: (a) => one(a, 'expression') && GETOPT.test((a[0] as { expr: string }).expr),
    params: [{ key: 'name', label: 'Option', type: 'text' }, { key: 'variable', label: 'Into variable', type: 'text' }],
    get: (a) => { const m = GETOPT.exec((a[0] as { expr: string }).expr)!; return { variable: m[1], name: m[2] }; },
    set: (v) => [{ kind: 'expression', expr: `setvar[${(v.variable ?? '').trim()},vtgetsetting[${(v.name ?? '').trim()}]]` }] },
  { id: 'setopt', label: 'Set VT Option', make: () => [{ kind: 'set-setting', name: 'EnableCombat', value: true }], is: (a) => one(a, 'set-setting'),
    params: [{ key: 'name', label: 'Option', type: 'text' }, { key: 'value', label: 'Value', type: 'text' }],
    get: (a) => { const x = a[0] as { name: string; value: string | number | boolean }; return { name: x.name, value: String(vtDisplayValue(x.name, x.value)) }; },
    // A value the option takes by name ("Yes" for UseArcs) is stored as its number.
    set: (v) => { const name = vtOption(v.name ?? '')?.name ?? (v.name ?? ''); const r = vtParseOption(name, v.value ?? ''); return [{ kind: 'set-setting', name, value: r.ok ? r.value : vtStoredValue(name, v.value ?? '') }]; } },
  { id: 'createview', label: 'Create View', make: () => [{ kind: 'create-view', name: 'View', xml: '<?xml version="1.0"?><view width="300" height="200" title="View"><control type="layout"></control></view>' }], is: (a) => one(a, 'create-view'),
    params: [{ key: 'name', label: 'View name', type: 'text' }, { key: 'xml', label: 'XML', type: 'text' }],
    get: (a) => ({ name: (a[0] as { name: string }).name, xml: (a[0] as { xml: string }).xml }), set: (v) => [{ kind: 'create-view', name: v.name ?? '', xml: v.xml ?? '' }] },
  { id: 'destroyview', label: 'Destroy View', make: () => [{ kind: 'destroy-view', name: 'View' }], is: (a) => one(a, 'destroy-view'),
    params: [{ key: 'name', label: 'View name', type: 'text' }], get: (a) => ({ name: (a[0] as { name: string }).name }), set: (v) => [{ kind: 'destroy-view', name: v.name ?? '' }] },
  { id: 'destroyall', label: 'Destroy All Views', make: () => [{ kind: 'destroy-all-views' }], is: (a) => one(a, 'destroy-all-views') },
  // Beyond VTank, Jake 2026-10-12 (agent/beyondVtank.ts): neither VirindiTank nor UtilityBelt had these; keep them in a parity audit.
  { id: 'pull', label: 'Pull Monster', make: () => [{ kind: 'pull', pattern: '', back: '' }], is: (a) => one(a, 'pull'),
    params: [{ key: 'pattern', label: 'Name (regex)', type: 'text' }, { key: 'meters', label: 'Within', type: 'number' }, { key: 'back', label: 'Back to (coords)', type: 'text' }, { key: 'holdMeters', label: 'Then hold (m)', type: 'number' }],
    get: (a) => { const x = a[0] as Extract<RoutineAction, { kind: 'pull' }>; return { pattern: x.pattern, meters: x.meters ?? 60, back: x.back, holdMeters: x.holdMeters ?? 0 }; },
    set: (v) => { const hold = n(v.holdMeters, 0); const m = n(v.meters, 60); return [{ kind: 'pull', pattern: v.pattern ?? '', back: v.back ?? '', ...(m !== 60 ? { meters: m } : {}), ...(hold > 0 ? { holdMeters: hold } : {}) }]; } },
  { id: 'hold', label: 'Hold Position', make: () => [{ kind: 'hold-position', meters: 15 }], is: (a) => one(a, 'hold-position'),
    params: [{ key: 'meters', label: 'Range', type: 'number' }, { key: 'coords', label: 'At (blank: here)', type: 'text' }],
    get: (a) => { const x = a[0] as Extract<RoutineAction, { kind: 'hold-position' }>; return { meters: x.meters, coords: x.coords ?? '' }; },
    set: (v) => { const at = (v.coords ?? '').trim(); return [{ kind: 'hold-position', meters: Math.max(1, n(v.meters, 15)), ...(at ? { coords: at } : {}) }]; } },
  { id: 'release', label: 'Release Position', make: () => [{ kind: 'release-position' }], is: (a) => one(a, 'release-position') },
  { id: 'lootcorpse', label: 'Loot Corpse', make: () => [{ kind: 'loot-corpse', name: 'Corpse of ' }], is: (a) => one(a, 'loot-corpse'),
    params: [{ key: 'name', label: 'Corpse name', type: 'text' }], get: (a) => ({ name: (a[0] as { name: string }).name }), set: (v) => [{ kind: 'loot-corpse', name: v.name ?? '' }] },
  { id: 'recall', label: 'Recall Unless Attacked', make: () => [{ kind: 'recall', via: '/ls' }], is: (a) => one(a, 'recall'),
    params: [{ key: 'via', label: 'Command or spell', type: 'text' }, { key: 'abortAttackers', label: 'Abort at attackers', type: 'number' }],
    get: (a) => { const x = a[0] as Extract<RoutineAction, { kind: 'recall' }>; return { via: x.via, abortAttackers: x.abortAttackers ?? 1 }; },
    set: (v) => { const k = Math.max(1, Math.round(n(v.abortAttackers, 1))); return [{ kind: 'recall', via: v.via ?? '', ...(k !== 1 ? { abortAttackers: k } : {}) }]; } },
  { id: 'flee', label: 'Flee To', make: () => [{ kind: 'flee-to', coords: '' }], is: (a) => one(a, 'flee-to'),
    params: [{ key: 'coords', label: 'Coords', type: 'text' }, { key: 'portal', label: 'Then portal', type: 'text' }],
    get: (a) => ({ coords: (a[0] as { coords: string }).coords, portal: (a[0] as { portal?: string }).portal ?? '' }),
    set: (v) => [{ kind: 'flee-to', coords: v.coords ?? '', ...(v.portal ? { portal: v.portal } : {}) }] },
];

export const vtCondDef = (c: RoutineCondition): VtCondDef | undefined => VT_CONDITIONS.find((d) => d.is(c));
export const vtActDef = (a: RoutineAction[]): VtActDef | undefined => VT_ACTIONS.find((d) => d.is(a));

/** A condition as VirindiTank's Meta list shows it: its name, then its values. */
export function vtConditionText(c: RoutineCondition): string {
  const d = vtCondDef(c);
  if (!d) return describeOther(c);
  if (c.kind === 'all' || c.kind === 'any') return c.conditions.length ? `${d.label}: ${c.conditions.map(vtConditionText).join(c.kind === 'all' ? ', ' : ' | ')}` : d.label;
  if (d.id === 'not' && c.kind === 'not') return `Not ${vtConditionText(c.condition)}`;
  const v = d.get?.(c);
  return v && Object.keys(v).length ? `${d.label} ${Object.values(v).join(', ')}` : d.label;
}
function describeOther(c: RoutineCondition): string {
  switch (c.kind) {
    case 'vital-below': return `${c.vital[0].toUpperCase()}${c.vital.slice(1)} below ${c.percent}%`;
    case 'vital-above': return `${c.vital[0].toUpperCase()}${c.vital.slice(1)} above ${c.percent}%`;
    case 'monster-within': return `Monsters within ${c.meters}`;
    case 'buff-missing': return `Buff not on: ${c.spell}`;
    case 'near': return `Near ${c.coords} (${c.meters})`;
    case 'unassigned-xp-above': return `Unassigned XP above ${c.xp}`;
    case 'unsupported': return `[can't run: ${c.what}]`;
    default: return c.kind;
  }
}

/** An action list as VirindiTank's Meta list shows it. */
export function vtActionText(a: RoutineAction[]): string {
  const d = vtActDef(a);
  if (d?.id === 'all') return `All: ${a.map((x) => vtActionText([x])).join('; ')}`;
  if (d) { const v = d.get?.(a); return v ? `${d.label}: ${d.id === 'setopt' ? `${v.name} = ${v.value}` : d.id === 'call' ? `${v.state} (return to ${v.returnTo})` : d.id === 'createview' ? v.name : Object.values(v).join(', ')}` : d.label; }
  const x = a[0];
  switch (x?.kind) {
    case 'cast': return `Cast: ${x.spell}`;
    case 'use-item': return `Use: ${x.item}`;
    case 'use-object': return `Use: ${x.name}`;
    case 'attack-nearest': return 'Attack nearest';
    case 'loot-nearby': return 'Loot';
    case 'walk-to': return `Walk to ${x.coords}`;
    case 'wait': return `Wait ${x.seconds} s`;
    case 'stop': return 'Stop';
    case 'load-loot': return `Load loot profile: ${x.set}`;
    case 'jump': return 'Jump';
    case 'train': return `Spend XP: ${x.plan.map((e) => `${e.stat} ${e.upTo}`).join(', ')}`;
    case 'cast-buffs': return `Cast buff set: ${x.set}`;
    case 'follow-route': return `Follow route: ${x.route}`;
    case 'sell-by-loot-rules': return x.vendor ? `Sell loot to: ${x.vendor}` : 'Sell loot';
    case 'give': return `Give: ${x.count ? `${x.count} ` : ''}${x.item} to ${x.to}`;
    case 'combat-mode': return `Combat mode: ${x.mode}`;
    case 'unsupported': return `[can't run: ${x.what}]`;
    default: return x?.kind ?? 'None';
  }
}

/** The Meta list: every rule, grouped by state as VirindiTank lists them (state name, case-insensitive), in rule order within a state. */
export function metaRows(p: RoutineProfile): Array<{ state: string; index: number; rule: RoutineRule; first: boolean; last: boolean }> {
  const states = [...p.states].sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
  return states.flatMap((s) => s.rules.map((rule, index) => ({ state: s.name, index, rule, first: index === 0, last: index === s.rules.length - 1 })));
}

/** A rule's condition as one VirindiTank condition (several of ours are an All). */
export function ruleCondition(r: RoutineRule): RoutineCondition {
  return r.when.length === 1 ? r.when[0] : { kind: 'all', conditions: r.when };
}
export function setRuleCondition(r: RoutineRule, c: RoutineCondition): void {
  r.when = c.kind === 'all' ? (c.conditions.length ? c.conditions : [{ kind: 'always' }]) : [c];
}

// ── Route: one VirindiTank waypoint per point, with its step ──

/** `z`: the point's VirindiTank height when it has one (an imported route), carried through edits for export. */
export interface Waypoint { coords: string; step: RoutineAction[] | null; z?: number | null }
export function routeWaypoints(r: Route): Waypoint[] {
  const z = r.z?.length === r.points.length ? r.z : null;
  return r.points.map((coords, i) => ({ coords, step: r.stops?.find((s) => s.at === i)?.do ?? null, ...(z ? { z: z[i] } : {}) }));
}
export function setRouteWaypoints(r: Route, wps: Waypoint[]): void {
  r.points = wps.map((w) => w.coords);
  const stops = wps.flatMap((w, i) => (w.step ? [{ at: i, do: w.step }] : []));
  if (stops.length) r.stops = stops; else delete r.stops;
  if (wps.some((w) => typeof w.z === 'number')) r.z = wps.map((w) => (typeof w.z === 'number' ? w.z : null)); else delete r.z;
}

/** The Decal object class VirindiTank's Use Portal/NPC records for a selection (portal 14, NPC 37, container 10, door 26, lifestone 28). */
const VT_OBJECT_CLASS: Record<string, number> = { portal: 14, npc: 37, vendor: 37, container: 10, door: 26, lifestone: 28 };
export function waypointText(w: Waypoint): string {
  const s = w.step?.[0];
  if (!s) return `Point ${w.coords}`;
  switch (s.kind) {
    case 'cast': return `Recall: ${s.spell}`;
    case 'wait': return `Pause ${s.seconds} s`;
    case 'say': return `Chat: ${s.text}`;
    case 'use-object': return `Use: ${s.name}`;
    case 'talk-to': return `NPC Talk: ${s.name}`;
    case 'sell-by-loot-rules': return `Vendor: ${s.vendor}`;
    case 'jump': return `Jump ${Math.round(s.heading ?? 0)}°${s.walk ? ' (walk)' : ''}${s.holdMs ? ` ${s.holdMs} ms` : ''}`;
    case 'checkpoint': return `Checkpoint ${w.coords}`;
    case 'use-portal': return `Portal #${(s.id >>> 0).toString(16)}`;
    default: return `${s.kind} (${w.coords})`;
  }
}
/** The Macro Settings dropdown's generated templates (VTank's [Default] and [By char]; BBG, STD). */
export const VT_DEFAULT_PROFILE = '[Default]';
export const VT_BY_CHAR = '[By char]';
/** The saved profile behind [By char] for a character. */
export const vtByCharName = (character: string): string => `${VT_BY_CHAR} ${character}`;

/** The recalls Add Recall offers (VirindiTank's list; ACE spell names). */
/** The Profiles dropdowns' last entry: the player's own VirindiTank files, through the browser's file picker. */
export const VT_LOAD_FROM_FILE = '\u0000load-from-file';
export const VT_LOAD_FROM_FILE_LABEL = 'Load from file…';
/** Where to go when the browser refused to open the picker (a command run without a key press, e.g. by a meta). */
export const VT_LOAD_FROM_FILE_HINT = 'Pick Load from file… in a Profiles dropdown (/automation), or drop your VirindiTank files on this window.';

type SalvageCombineBlock = NonNullable<RoutineProfile['salvageCombine']>;

/** The loot sets a profile's rules and route stops load (load-loot), wherever they nest. */
export function lootRefs(p: Pick<RoutineProfile, 'states' | 'routes'>): Set<string> {
  const out = new Set<string>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    if (!v || typeof v !== 'object') return;
    const o = v as Record<string, unknown>;
    if (o.kind === 'load-loot' && typeof o.set === 'string') out.add(o.set);
    for (const x of Object.values(o)) walk(x);
  };
  walk(p.states);
  walk(p.routes);
  return out;
}

/** A meta's own profile keeps only the loot sets (and their salvage bands) its rules load. */
function keepReferencedLoot(p: RoutineProfile): RoutineProfile {
  const refs = lootRefs(p);
  const pick = <T>(m: Record<string, T> | undefined) => Object.fromEntries(Object.entries(m ?? {}).filter(([k]) => refs.has(k)));
  const out: RoutineProfile = { ...p, lootSets: pick(p.lootSets), salvageCombineSets: pick(p.salvageCombineSets) };
  if (!Object.keys(out.lootSets!).length) delete out.lootSets;
  if (!Object.keys(out.salvageCombineSets!).length) delete out.salvageCombineSets;
  delete out.lootSet;
  return out;
}

/**
 * VTank's meta load: `to` runs `from`'s meta (its states), with the routes and loot sets its rules load
 * (else a "load route" / "load loot profile" rule names one the profile doesn't have and the account
 * refuses the save). `replaceRoutes`: `from`'s routes win over same-named ones (a .met file replacing the
 * meta it was saved from); otherwise `to` keeps its own.
 */
export function copyMeta(from: RoutineProfile, to: RoutineProfile, replaceRoutes = false): void {
  to.states = structuredClone(from.states);
  to.initialState = from.initialState;
  if (from.ruleFiring) to.ruleFiring = from.ruleFiring; else delete to.ruleFiring;
  for (const r of from.routes) {
    const i = to.routes.findIndex((x) => x.name === r.name);
    if (i < 0) to.routes.push(structuredClone(r));
    else if (replaceRoutes) to.routes[i] = structuredClone(r);
  }
  for (const k of lootRefs(from)) {
    if (to.lootSets?.[k] !== undefined || from.lootSets?.[k] === undefined) continue;
    to.lootSets = { ...(to.lootSets ?? {}), [k]: structuredClone(from.lootSets[k]) };
    const c = from.salvageCombineSets?.[k];
    if (c) to.salvageCombineSets = { ...(to.salvageCombineSets ?? {}), [k]: structuredClone(c) };
  }
}

export const VT_RECALLS = ['Primary Portal Recall', 'Secondary Portal Recall', 'Lifestone Recall', 'Lifestone Sending', 'Portal Recall', 'Recall the Sanctuary', 'Recall Aphus Lassel', 'Recall to the Singularity Caul', 'Glenden Wood Recall', 'Aerlinthe Recall', 'Mount Lethe Recall', "Ulgrim's Recall", 'Bur Recall', 'Call of the Mhoire Forge', 'Colosseum Recall', 'Facility Hub Recall', 'Return to the Keep'];

// ── the window ──

export class VTankWindow {
  tab: VtTab = 'options';
  private doc: RoutineDoc | null = null;
  private profileName: string | null = null;
  message = '';
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private routeName: string | null = null;
  private waypoint = -1;
  private insertMode: 'end' | 'above' | 'below' = 'end';
  private pauseSeconds = '5';
  private chatText = '/ls';
  private recall = VT_RECALLS[0];
  private advanced = false;
  /** The server-rules line has been printed (once per session). */
  private rulesNoted = false;
  /** The Meta rule being edited (state + index), or null. */
  private editing: { state: string; index: number } | null = null;

  /** VirindiTank Classic's loot editor (Profiles → Looting → New / Show Editor; lootEditor.ts). */
  readonly loot: VtLootEditor;
  /** The window's last redraw, for the loot editor's changes. */
  private redrawWindow: () => void = () => {};

  constructor(private readonly kit: VTankKit, readonly source: VTankSource, private readonly dialogs: VTankDialogs) {
    this.loot = new VtLootEditor({
      kit, dialogs,
      // Nothing to edit while the document isn't here (ready): the editor's edits would go nowhere.
      profile: () => (this.ready ? this.profile() : null),
      changed: () => this.changed(() => {}),
      redraw: () => this.redrawWindow(),
      giveFile: (f) => this.giveFile(f),
      newProfile: () => { this.lootNew(); this.redrawWindow(); },
    });
    this.hotkeys = new VhsHotkeys({
      list: () => this.offeredHotkeys(),
      storage: () => this.kit.storage?.() ?? null,
      who: () => { const ch = this.source.character(); return ch ? { world: this.kit.world?.() ?? '', character: ch } : null; },
      retail: () => this.kit.retailKeys?.() ?? null,
      report: (line) => this.source.report(line),
    });
  }

  /** The hotkeys (the Virindi Hotkey System's window, vhsHotkeys.ts / VhsWindow.ts). */
  readonly hotkeys: VhsHotkeys;

  get document(): RoutineDoc | null { return this.doc; }

  /** The character the loaded document's selection was made for. */
  private loadedFor: string | null = null;
  /**
   * The stored document the window's copy was last in step with (a load, a re-check taken in, a save): the
   * base a save merges from, so a change another tab or device stored meanwhile is kept (RoutineSync.save).
   */
  private base: RoutineDoc | null = null;
  /** Edits not yet stored: set by every change, cleared by the save that stores the last of them. */
  private unsaved = false;
  private editGen = 0;
  private saving = false;
  private lastCheck = -Infinity;
  private checking: Promise<boolean> | null = null;
  /** The load that is out (source.load() not answered yet), and the redraws to run when it lands. */
  private loading: Promise<void> | null = null;
  private loadRedraws = new Set<() => void>();

  /**
   * The account's document is here for the character now in the world, and no load is about to replace it:
   * the only state the windows' controls edit in (BUG.vtank-edit-before-load, production 2026-12-12: a switch
   * changed 12 s after entering the world, the document still loading, threw "not loaded" and the change was
   * lost). Otherwise (loading, a load that failed, a character change not loaded for yet) the windows draw
   * the message line alone, and every edit is refused without touching or saving anything.
   */
  get ready(): boolean { return this.doc !== null && this.loading === null && this.loadedFor === this.source.character(); }

  /**
   * An edit may go ahead (ready). When not, nothing is changed: the message line says why ('Loading…'), and
   * with no load out one starts, so a failed load is tried again by the click that needed it and the controls
   * come back when it lands.
   */
  private editable(redraw: () => void): boolean {
    if (this.ready) return true;
    void this.load(redraw);
    return false;
  }

  /**
   * A window is drawing itself: false while there is no document to show or edit. With no load out and none
   * failed (a failed load's reason stays on the message line until a tab click or a control clears it), the
   * load starts here, so a window left open across a character change never sits on a stale document.
   */
  shownReady(redraw: () => void): boolean {
    if (this.ready) return true;
    // A load out: this window is drawn again when it lands. None out and none failed: it starts here.
    if (this.loading) this.loadRedraws.add(redraw);
    else if (!this.message) void this.load(redraw);
    return false;
  }

  /**
   * Edits here that the store doesn't have yet, or an editor open on the document (the meta rule editor, the
   * loot editor): a document changed elsewhere is not taken in over them.
   */
  get busyEditing(): boolean { return this.unsaved || this.saving || this.saveTimer !== null || this.editing !== null || this.loot.open; }

  /**
   * The routines may have changed outside this page (another tab or device, `ac_routines set` writing the
   * bridge's files): re-check the stored document and take it in when it differs and nothing here is unsaved.
   * Cheap: the bridge answers "unchanged" to a document it has. `maxAgeMs` skips a check made that recently
   * (null then, as with no document or character yet; standbyProfile loads those). Resolves true when the
   * document was replaced. Called as the window opens, before a plugin uses the loot sets for a player's
   * action (Mag-Tools Autopack, Auto Add To Trade), and every 30 s (GameUI's automation tick).
   */
  refreshStored(maxAgeMs = 0): Promise<boolean> | null {
    const ch = this.source.character();
    if (!this.doc || !ch || this.loadedFor !== ch) return null;
    if (this.checking) return this.checking;
    const t = this.source.now();
    if (t - this.lastCheck < maxAgeMs) return null;
    this.lastCheck = t;
    const since = this.doc.updatedAt;
    this.checking = Promise.resolve().then(() => (this.source.check ? this.source.check(since) : this.source.load())).then((r) => {
      if (!r.ok || 'unchanged' in r || this.loadedFor !== this.source.character()) return false;
      return this.adoptStored(r.doc as RoutineDoc);
    }, () => false).finally(() => { this.checking = null; });
    return this.checking;
  }

  /**
   * A document this page stored (RoutineSync's onStored: Claude's `ac_routines set` through the connector
   * lands here). The window's own saves are its document already.
   */
  storedElsewhere(doc: RoutineDoc): void {
    if (this.saving || !this.doc || this.loadedFor !== this.source.character()) return;
    this.adoptStored(structuredClone(doc));
  }

  /** Take in a stored document that differs from this one, unless edits here are unsaved (said on the message line). */
  private adoptStored(stored: RoutineDoc): boolean {
    if (!this.doc || !stored || !Array.isArray(stored.profiles)) return false;
    const body = (d: RoutineDoc) => JSON.stringify({ ...d, updatedAt: '' });
    if (body(stored) === body(this.doc)) {
      if (!this.busyEditing) this.doc.updatedAt = stored.updatedAt;
      this.base = structuredClone(stored);
      return false;
    }
    if (this.busyEditing) {
      // A refused save's line stays: it says why these edits aren't stored.
      if (!this.message) this.message = 'Your routines were changed elsewhere; your edits here are kept and replace them when saved.';
      this.redrawWindow();
      return false;
    }
    this.doc = stored;
    this.base = structuredClone(stored);
    const ch = this.source.character();
    if (!this.profileName || !stored.profiles.some((p) => p.name === this.profileName)) {
      this.profileName = this.source.status().profile ?? startingProfile(stored, ch);
    }
    const p = this.profile();
    if (this.routeName !== null && !p?.routes.some((r) => r.name === this.routeName)) { this.routeName = null; this.waypoint = -1; }
    // The running macro takes its new profile as it takes an edit made here.
    const st = this.source.status();
    const run = st.running ? stored.profiles.find((x) => x.name === st.profile) : undefined;
    if (run) this.source.update(run);
    this.message = '';
    this.redrawWindow();
    return true;
  }
  private standbyTry = -Infinity;
  private standbyLoading = false;

  /**
   * VTank's M. Charges When Off runs with the macro off: the macro settings
   * profile this window has selected for the character in the world (the
   * engine's stand-by profile). Loads the account's document the first time
   * it's asked for a character (again every 30 s while that fails).
   */
  standbyProfile(): RoutineProfile | null {
    const ch = this.source.character();
    if (!ch) return null;
    if (this.loadedFor !== ch || !this.doc) {
      const t = this.source.now();
      if (!this.standbyLoading && t - this.standbyTry >= 30_000) {
        this.standbyTry = t;
        this.standbyLoading = true;
        void this.load(() => {}).finally(() => { this.standbyLoading = false; });
      }
      return null;
    }
    return this.profile();
  }

  /** The window opened: the first load (or a new character's), else a re-check that keeps unsaved edits. */
  async opened(redraw: () => void): Promise<void> {
    const ch = this.source.character();
    if (!this.doc || !ch || this.loadedFor !== ch) { await this.load(redraw); return; }
    redraw();
    await this.refreshStored();
  }

  /**
   * Load the account's document for the character in the world. One load at a time: a call while one is out
   * joins it (its redraw runs when it lands too). The main window is redrawn at both ends, so no control
   * drawn from the document being replaced stays on screen.
   */
  load(redraw: () => void): Promise<void> {
    this.loadRedraws.add(redraw);
    if (this.loading) { redraw(); return this.loading; }
    this.message = 'Loading…';
    const all = () => { for (const f of new Set([...this.loadRedraws, this.redrawWindow])) f(); };
    const run = this.loadOnce().finally(() => {
      this.loading = null;
      all();
      this.loadRedraws.clear();
    });
    this.loading = run;
    all();
    return run;
  }

  private async loadOnce(): Promise<void> {
    let r: Awaited<ReturnType<VTankSource['load']>>;
    try { r = await this.source.load(); } catch (e) { r = { ok: false, message: `Your routines could not be loaded (${e instanceof Error ? e.message : String(e)}).` }; }
    if (r.ok) {
      this.doc = r.doc as RoutineDoc;
      this.base = structuredClone(this.doc);
      const ch = this.source.character();
      this.loadedFor = ch;
      this.standbyTry = -Infinity;
      this.lastCheck = this.source.now();
      this.unsaved = false;
      // The profile this character last chose (BUG.routine-settings-reset), else its Mine only one, else the first.
      this.profileName = this.source.status().profile ?? startingProfile(this.doc, ch);
      this.message = '';
    } else this.message = r.message || 'Your routines could not be loaded.';
  }

  /** The macro settings profile shown (VirindiTank's "Macro Settings"). */
  profile(): RoutineProfile | null { return this.doc?.profiles.find((p) => p.name === this.profileName) ?? null; }
  private running(): boolean { const s = this.source.status(); return s.running && s.profile === this.profileName; }

  /**
   * A profile to edit: the shown one, or a new "Default" one (VTank always has a profile). Only with the
   * document loaded: every way in checks `editable` / `ready` first, since a "Default" made over a document
   * that has not loaded would be saved over the player's stored settings.
   */
  private ensureProfile(): RoutineProfile {
    let p = this.profile();
    if (p) return p;
    if (!this.doc) throw new Error('not loaded');
    p = { ...newProfile('Default'), initialState: 'Default', states: [{ name: 'Default', rules: [] }], macro: true, ruleFiring: 'once', settings: {}, vtank: emptyVtankData() };
    p.modules = { buffs: true, vitals: true, combat: true, looting: true, navigation: true, inventory: true, service: false };
    this.doc.profiles.push(p);
    this.profileName = p.name;
    return p;
  }

  /** VirindiTank saves every change at once: apply it to the run, then save the account's document (debounced). */
  changed(redraw: () => void): void {
    // Nothing is marked or saved without the loaded document (an editor left open over a load, a character change).
    if (!this.ready) { redraw(); return; }
    this.unsaved = true;
    this.editGen++;
    const p = this.profile();
    if (p && this.running()) this.source.update(p);
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => { this.saveTimer = null; void this.saveNow(redraw); }, 400);
    redraw();
  }

  /**
   * The page is going (pagehide: a reload, the tab closed): an edit still inside the 400 ms debounce is saved
   * now instead of lost. In browser storage the write lands before the page goes (BUG.routine-settings-reset).
   */
  flushPendingSave(): void {
    if (this.saveTimer === null) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    void this.saveNow(this.redrawWindow);
  }

  async saveNow(redraw: () => void): Promise<boolean> {
    if (!this.doc) return false;
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    this.doc.schemaVersion = ROUTINE_SCHEMA_VERSION;
    this.doc.updatedAt = new Date(this.source.now() > 1e12 ? this.source.now() : Date.now()).toISOString();
    // The profile shown is this character's choice, kept for its next login (BUG.routine-settings-reset): the
    // character the document was loaded for, so a save still pending when another character enters never
    // writes this one's choice as the other's.
    const ch = this.loadedFor;
    if (ch && this.profileName && this.doc.profiles.some((p) => p.name === this.profileName) && this.doc.selected?.[ch] !== this.profileName) {
      this.doc.selected = { ...(this.doc.selected ?? {}), [ch]: this.profileName };
    }
    const issues = validateRoutineDoc(this.doc);
    if (issues.length) { this.message = `Not saved: ${issues[0].path}: ${issues[0].message}`; redraw(); return false; }
    const doc = this.doc;
    const sent = structuredClone(doc);
    const gen = this.editGen;
    this.unsaved = true;
    this.saving = true;
    let r: Awaited<ReturnType<VTankSource['save']>>;
    try { r = await this.source.save(doc, this.base); } finally { this.saving = false; }
    // Still this document (no load replaced it while the save was out).
    const current = doc === this.doc;
    const stored = r.ok ? r.doc as RoutineDoc | null : null;
    if (current && stored && typeof stored === 'object' && Array.isArray(stored.profiles)) {
      const body = (d: RoutineDoc) => JSON.stringify({ ...d, updatedAt: '' });
      if (body(stored) !== body(sent)) {
        // The store kept changes another tab or device made (RoutineSync.save merged them): take them in,
        // with any edit made here while the save was out on top.
        this.doc = mergeRoutineDocs(sent, doc, stored);
        if (!this.profileName || !this.doc.profiles.some((p) => p.name === this.profileName)) this.profileName = this.source.status().profile ?? startingProfile(this.doc, ch);
        const st = this.source.status();
        const run = st.running ? this.doc.profiles.find((x) => x.name === st.profile) : undefined;
        if (run) this.source.update(run);
      }
      this.base = structuredClone(stored);
    }
    if (r.ok && gen === this.editGen) {
      this.unsaved = false;
      // The store's stamp: the next re-check (refreshStored) asks "changed since this one?".
      const at = (r.doc as RoutineDoc | null)?.updatedAt;
      if (current && this.doc && typeof at === 'string') this.doc.updatedAt = at;
    }
    // The store's own check (a bridge on an older build can refuse what this one allows): name the field.
    this.message = r.ok ? '' : r.issues?.length ? `${r.message} (${r.issues[0].path}: ${r.issues[0].message})` : r.message;
    redraw();
    return r.ok;
  }

  /** An option the engine acts on and the active era can use (Cast Dispel Self needs the era's self Life dispel). */
  private shown(o: VtOption): boolean {
    if (!o.engine || !this.optionShown(o.name)) return false;
    if (o.name === 'CastDispelSelf' || o.name === 'UseDispelItems') return dispelOptionsAvailable(this.source.spellTable?.() ?? null)[o.name];
    return true;
  }

  /** A setting's value now: the running macro's, else the profile's, else VirindiTank's default. */
  value(name: string): string | number | boolean {
    const o = vtOption(name);
    const key = o?.name ?? name;
    if (this.running()) { const v = this.source.setting(key); if (v !== undefined) return v; }
    const s = this.profile()?.settings?.[key];
    return s !== undefined ? s : (o?.default ?? '');
  }
  /** The era has Summoning (unknown counts as yes: the table isn't loaded yet). */
  hasSummoning(): boolean { return this.source.hasSkill?.('Summoning') !== false; }
  hasVoid(): boolean { return this.source.hasSkill?.('Void Magic') !== false; }
  /** An option the era can't use (Summon Pets without Summoning) is not drawn. */
  optionShown(name: string): boolean { return !VT_PET_OPTIONS.has(name) || this.hasSummoning(); }
  /** Dmg type's cycle in this era: Void needs Void Magic, Fists needs Tusker Fists (2934). */
  damageCycle(): number[] {
    return VT_DAMAGE_CYCLE.filter((v) => (v !== 9 || this.hasVoid()) && (v !== 13 || this.source.hasSpell?.(2934) !== false));
  }
  /** A profile the window's macro tabs edit runs VirindiTank's macro (its tabs' data and planners). */
  private macroProfile(): RoutineProfile {
    const p = this.ensureProfile();
    p.macro = true;
    p.vtank ??= emptyVtankData();
    return p;
  }

  setValue(name: string, v: string | number | boolean, redraw: () => void): void {
    if (!this.editable(redraw)) return;
    const p = this.macroProfile();
    const key = vtOption(name)?.name ?? name;
    p.settings = { ...(p.settings ?? {}), [key]: v };
    if (this.running()) this.source.setSetting(key, v);
    this.changed(redraw);
    // Navigation switched on: say what it still needs, here where it was switched (BUG.vtank-nav-stands-still: a
    // player's character "just stands there" after Enable Navigation, and nothing said why).
    if (key === 'EnableNav' && v === true) {
      const st = this.source.status();
      const r = this.route();
      const pts = r && r.mode !== 'follow' ? r.points.length : null;
      const need = !this.running() ? 'Turn Run Macro on (Options tab) to start walking the route.'
        : st.paused ? 'Run Macro is paused: turn it on again to walk the route.'
        : !p.navRoute ? 'No route loaded: Add waypoints on the Route tab where you stand, or pick one under Auto-Navigation.'
        : pts === 0 ? `Route "${r!.name}" has no waypoints: Add them on the Route tab where you stand.` : '';
      if (need) { this.message = need; redraw(); }
    }
  }

  /** The waypoint the running macro walks to next on route `r` (-1: none). */
  private currentWaypoint(r: Route | null, st: RoutineStatus): number {
    return this.running() && st.nav && r && st.nav.route === r.name && !st.nav.done ? st.nav.point : -1;
  }

  /**
   * What the drawn view takes from the run, less what paintLive changes in place (the Options tab's status
   * line, the Route tab's current waypoint). The once-a-second tick redraws the window only when this differs
   * from the key it was drawn with (BUG.automation-window-canvas-churn: the window was rebuilt whatever tab was
   * open on every line the macro logged, about once a second for a whole run). Every edit, tab click and load
   * redraws by itself as before.
   */
  private liveKey(): string {
    const st = this.source.status();
    const running = this.running();
    const view = this.advanced ? 'advanced' : this.tab;
    const parts: unknown[] = [
      this.ready, this.message, view, this.profileName, this.source.character(), running, st.running, st.paused, st.profile,
      // A running macro's settings (a meta rule sets them): every tab shows some.
      running ? VT_OPTIONS.map((o) => this.source.setting(o.name)) : 0,
      // What the era has (its tables load after the window can open): options and columns come and go with it.
      this.source.hasSkill?.('Summoning'), this.source.hasSkill?.('Void Magic'), this.source.hasSpell?.(2934), !!this.source.spellTable?.(),
    ];
    if (view === 'meta') parts.push(st.state, running ? st.spent ?? [] : 0);
    if (view === 'route') {
      const r = this.route();
      parts.push(r?.name, r?.mode, r?.mode === 'follow' ? [r.follow, running && st.follow ? [st.follow.target, st.follow.inSight] : 0] : 0);
    }
    return JSON.stringify(parts);
  }
  private drawnLive = '';
  /** The Route tab's rows as drawn: which one is marked current. */
  private drawnWaypoint = -1;
  /** The window shows something other than what it was drawn for: it needs a whole redraw. */
  get liveStale(): boolean { return this.liveKey() !== this.drawnLive; }

  /** What follows the run from second to second, changed where it is (the window drawn in `body` and not stale). */
  paintLive(body: HTMLElement): void {
    if (!this.ready || this.advanced) return;
    const { kit } = this;
    const c = kit.colors;
    const st = this.source.status();
    if (this.tab === 'options') {
      const box = body.querySelector<HTMLElement>('[data-vtank="status"]');
      if (box) keepKitText(kit, box.firstElementChild as HTMLElement | null, vtStatusText(st, this.running()), { color: c.dim });
    } else if (this.tab === 'route') {
      const r = this.route();
      if (!r || r.mode === 'follow') return;
      const current = this.currentWaypoint(r, st);
      if (current === this.drawnWaypoint) return;
      const wps = routeWaypoints(r);
      for (const i of [this.drawnWaypoint, current]) {
        const line = i >= 0 ? body.querySelector<HTMLElement>(`[data-vtank-waypoint="${i}"]`) : null;
        const wp = wps[i];
        if (!line || !wp) continue;
        if (i === current) line.dataset.current = '1'; else delete line.dataset.current;
        keepKitText(kit, line.firstElementChild as HTMLElement | null, `${i + 1}. ${waypointText(wp)}`, { color: i === current ? c.good : c.text });
      }
      this.drawnWaypoint = current;
    }
  }

  render(body: HTMLElement, w: number, h: number, redraw: () => void): void {
    this.redrawWindow = redraw;
    // Before anything is built: a load started here draws the window itself (its 'Loading…').
    const ready = this.shownReady(redraw);
    this.drawnLive = this.liveKey();
    this.drawnWaypoint = -1;
    // A list keeps its place across the rebuild (a pick in Advanced Options' combo box re-rendered it at the top,
    // 2026-11-17): each list box is keyed by its view (VTankWindow.list), so another tab's list starts at the top.
    const scroll = captureScroll(body);
    body.innerHTML = '';
    const { kit } = this;
    const root = el('div', { position: 'absolute', left: '0', top: '0', width: `${w}px`, height: `${h}px` }, { vtank: 'window' });
    body.appendChild(root);
    const tabs = row(9);
    at(tabs, 4, 0);
    tabs.style.width = `${w - 8}px`;
    for (const t of VT_TABS) {
      if (!VT_TAB_READY[t.id]) continue;
      tabs.appendChild(tag(kit.textTab(t.label, this.tab === t.id, () => { this.tab = t.id; this.advanced = false; this.message = ''; redraw(); }), { vtankTab: t.id }));
    }
    // The window's message line: in the tab strip's free space, right of the tabs, so it never covers a control
    // (it was drawn over the tab's bottom row, 2026-11-17). One line; the whole text is its tooltip. A message
    // belongs to the view it came from: changing tabs or opening / closing Advanced Options clears it.
    if (ready && this.message) {
      const line = el('div', { flex: '1 1 auto', minWidth: '0', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis', paddingLeft: '12px' }, { vtank: 'message' });
      line.title = this.message;
      const t = kit.text(this.message, { color: kit.colors.warn });
      Object.assign(t.style, { overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' });
      line.appendChild(t);
      tabs.appendChild(line);
    }
    root.appendChild(tabs);
    const area = el('div', { position: 'absolute', left: '0', top: '18px', width: `${w}px`, height: `${h - 18}px` });
    root.appendChild(area);
    // No document to edit (loading, a failed load, another character's): the message alone, no controls.
    if (!ready) { area.appendChild(at(tag(kit.text(this.message || 'Loading…', { color: kit.colors.dim }), { vtank: 'not-loaded' }), 8, 8)); return; }
    const ch = h - 18;
    if (this.advanced) this.renderAdvanced(area, w, ch, redraw);
    else if (this.tab === 'options') this.renderOptions(area, w, ch, redraw);
    else if (this.tab === 'profiles') this.renderProfiles(area, w, ch, redraw);
    else if (this.tab === 'route') this.renderRoute(area, w, ch, redraw);
    else if (this.tab === 'meta') this.renderMeta(area, w, ch, redraw);
    else if (this.tab === 'vitals') this.renderVitals(area, w, ch, redraw);
    else if (this.tab === 'monsters') this.renderMonsters(area, w, ch, redraw);
    else if (this.tab === 'items') this.renderItems(area, w, ch, redraw);
    else if (this.tab === 'consumables') this.renderConsumables(area, w, ch, redraw);
    else if (this.tab === 'buffs') this.renderBuffs(area, w, ch, redraw);
    restoreScroll(body, scroll);
  }

  /** A list box with VVS's scrollbar, keyed by its view so a rebuild keeps its scroll (render). */
  private list(box: HTMLElement): void {
    box.dataset.scrollKey = box.dataset.vtank ?? box.dataset.vtankList ?? 'list';
    this.kit.list(box);
  }

  // ── Options ──

  private check(label: string, on: boolean, onChange: (v: boolean) => void, data: Record<string, string>): HTMLElement {
    const r = row(5);
    r.appendChild(this.kit.check(on, onChange));
    r.appendChild(this.kit.text(label, { color: this.kit.colors.text }));
    return tag(r, { ...data, on: on ? '1' : '0' });
  }
  private optionCheck(o: VtOption, redraw: () => void): HTMLElement {
    // A two-value enum drawn as a switch (Custom Pet Range is PetRangeMode 0 / 1).
    if (o.kind === 'enum') return this.check(o.label ?? o.name, Number(this.value(o.name)) === 1, (v) => this.setValue(o.name, v ? 1 : 0, redraw), { vtankOption: o.name });
    return this.check(o.label ?? o.name, this.value(o.name) === true || this.value(o.name) === 'true', (v) => this.setValue(o.name, v, redraw), { vtankOption: o.name });
  }
  /**
   * Every editable box in the window (BUG.vtank-advanced-options-reset, 2026-11-17: a player typed "true"
   * into UseArcs, the box read "1true", the profile kept 1 and nothing said so; "the settings reset
   * constantly"). Each keystroke that reads as a value is kept at once (a running macro follows it); one that
   * doesn't is not kept. On Enter or leaving the box it shows what is kept: normalised ("5.5" in a
   * whole-number box reads 6), or, for an entry that isn't a value, the value kept, with a line saying why.
   * So the box never shows something other than what's stored.
   */
  box(text: string, width: number, spec: VtBoxSpec): HTMLElement {
    const input = this.kit.input(text, width, (t) => { const r = spec.parse(t); if (r.ok) spec.store(r.value, t); });
    // The kit's box may wrap its text field (a plate around it): the events are the field's own.
    const field = (input.tagName === 'INPUT' ? input : input.querySelector('input') ?? input) as HTMLInputElement;
    const commit = () => {
      const typed = field.value;
      const r = spec.parse(typed);
      const shown = spec.shown();
      if (typed === shown) return;
      if (!r.ok) { field.value = shown; spec.say(`${spec.label}: "${typed.trim()}" ${r.why}; it stays ${shown || '(blank)'}.`); return; }
      field.value = shown;
    };
    field.addEventListener('change', commit);
    field.addEventListener('blur', commit);
    field.addEventListener('keydown', (e) => { if ((e as KeyboardEvent).key === 'Enter') commit(); });
    return input;
  }

  /** An option's control: a check for a bool, VTank's value names for an enum, else a box. */
  private optionField(o: VtOption, width: number, redraw: () => void): HTMLElement {
    if (o.kind === 'bool') return tag(this.kit.check(this.value(o.name) === true || this.value(o.name) === 'true', (v) => this.setValue(o.name, v, redraw)), { vtankOption: o.name });
    if (o.kind === 'enum') return this.optionChoice(o, width, redraw);
    return tag(this.box(String(vtDisplayValue(o.name, this.value(o.name))), width, {
      label: (o.label ?? o.name).replace(/:$/, ''),
      parse: (t) => vtParseOption(o.name, t),
      store: (v) => {
        const p = this.macroProfile();
        // The Approach box sets the corpse approach range too (vtLinkedSettings).
        const set = vtLinkedSettings(o.name, v);
        p.settings = { ...(p.settings ?? {}), ...set };
        if (this.running()) for (const [k, x] of Object.entries(set)) this.source.setSetting(k, x);
        this.changed(() => {});
      },
      shown: () => String(vtDisplayValue(o.name, this.value(o.name))),
      say: (m) => { this.message = m; redraw(); },
    }), { vtankOption: o.name });
  }

  /**
   * An enum option: the window's combo box listing VTank's names for its values (UseArcs: No / At Range /
   * Yes), writing the number VTank stores. A value the list doesn't name (an imported file's) shows as its number.
   */
  private optionChoice(o: VtOption, width: number, redraw: () => void): HTMLElement {
    const { kit } = this;
    const cur = this.value(o.name);
    const label = o.values?.[Number(cur)] ?? String(cur);
    return tag(kit.dropdown(label, (a) => kit.menu(a, Object.entries(o.values ?? {}).map(([k, name]) => ({ label: name, value: k })), (k) => this.setValue(o.name, Number(k), redraw)), width), { vtankOption: o.name, value: String(cur) });
  }

  private renderOptions(area: HTMLElement, _w: number, h: number, redraw: () => void): void {
    const { kit } = this;
    const c = kit.colors;
    // Where each control sits on VirindiTank's Options tab (Vtank_Main.PNG, its y less the tab strip's 48 px).
    for (const L of VT_OPTIONS_LAYOUT) {
      const o = vtOption(L.name);
      if (!o || !this.shown(o)) continue;
      if (L.kind === 'range') {
        area.appendChild(at(kit.text(o.label ?? o.name, { color: c.text }), L.x, L.y));
        area.appendChild(at(this.optionField(o, 40, redraw), L.x, L.y + 14));
      } else if (L.kind === 'check') area.appendChild(at(this.optionCheck(o, redraw), L.x, L.y));
      else if (L.kind === 'box') area.appendChild(at(this.optionField(o, 40, redraw), L.x, L.y));
      else {
        const r = row(6);
        r.appendChild(kit.text(o.label ?? o.name, { color: c.text }));
        r.appendChild(this.optionField(o, 40, redraw));
        area.appendChild(at(r, L.x, L.y));
      }
    }
    // Force Buff / Cancel Force Buff (left of the switches, Vtank_Main.PNG).
    const say = (r: { ok: boolean; message: string }) => { this.message = r.ok ? '' : r.message; redraw(); };
    area.appendChild(at(tag(kit.flatButton('Force Buff', () => say(this.running() ? this.source.forceBuff() : { ok: false, message: 'Turn Run Macro on to buff.' }), 110, 22), { vtank: 'force-buff' }), 97, 2));
    area.appendChild(at(tag(kit.flatButton('Cancel Force Buff', () => say(this.source.cancelForceBuff()), 110, 22), { vtank: 'cancel-force-buff' }), 97, 34));
    // Advanced Options and Run Macro, bottom right.
    area.appendChild(at(this.check('Advanced Options', false, () => { this.advanced = true; this.message = ''; redraw(); }, { vtank: 'advanced' }), 620, Math.min(129, h - 44)));
    const st = this.source.status();
    const on = this.running() && !st.paused;
    area.appendChild(at(this.check('Run Macro', on, (v) => this.runMacro(v, redraw), { vtank: 'run-macro' }), 620, Math.min(149, h - 24)));
    // What the macro is doing, the Action History and the remote (MOSS's Options tab: a status line and History
    // beside Run Macro; here in the free space under Summon Pets, as VTank's tab has no room by Run Macro).
    area.appendChild(at(tag(kit.flatButton('History', () => this.openHistory(), 60), { vtank: 'history' }), 560, 89));
    if (this.dialogs.window) area.appendChild(at(tag(kit.flatButton('Remote', () => this.openRemote(), 60), { vtank: 'remote' }), 626, 89));
    if (this.dialogs.window) area.appendChild(at(tag(kit.flatButton('Hotkeys', () => this.openHotkeys(), 60), { vtank: 'hotkeys' }), 692, 89));
    const status = el('div', { position: 'absolute', left: '560px', top: '111px', width: '170px', height: '16px', overflow: 'hidden', whiteSpace: 'nowrap' }, { vtank: 'status' });
    status.appendChild(keepKitText(kit, null, vtStatusText(st, this.running()), { color: c.dim }));
    area.appendChild(status);
  }

  /** Run Macro: on starts the profile (or resumes it); off pauses it, as VirindiTank's switch does. */
  runMacro(on: boolean, redraw: () => void): void {
    // Starting needs the profile; stopping never does.
    if (on && !this.editable(redraw)) return;
    const st = this.source.status();
    let r: { ok: boolean; message: string };
    if (on) r = this.running() && st.paused ? this.source.resume() : st.running && st.profile !== this.profileName ? { ok: false, message: `"${st.profile}" is running` } : this.source.run(this.ensureProfile());
    else r = this.running() ? this.source.pause() : { ok: true, message: '' };
    // The first start this session: the window is open to every player on public servers, whose own rules decide macroing.
    if (on && r.ok && !this.rulesNoted) { this.rulesNoted = true; this.source.report(VT_SERVER_RULES_NOTE); }
    this.message = r.ok ? '' : r.message;
    redraw();
  }

  /** Advanced Options: every option the engine acts on, by VirindiTank's name, grouped as its list. */
  private renderAdvanced(area: HTMLElement, w: number, h: number, redraw: () => void): void {
    const { kit } = this;
    const c = kit.colors;
    const head = row(10);
    head.appendChild(kit.text('Advanced Options', { color: c.gold }));
    head.appendChild(tag(kit.flatButton('Close', () => { this.advanced = false; this.message = ''; redraw(); }, 60), { vtank: 'advanced-close' }));
    area.appendChild(at(head, 8, 2));
    const box = el('div', { position: 'absolute', left: '8px', top: '24px', width: `${w - 16}px`, height: `${h - 30}px` }, { vtank: 'advanced-list' });
    const list = el('div', { display: 'flex', flexDirection: 'column', gap: '2px', paddingRight: '20px' });
    let group = '';
    for (const o of VT_OPTIONS.filter((x) => this.shown(x))) {
      if (o.group !== group) { group = o.group; list.appendChild(kit.text(group, { color: c.gold })); }
      const r = row(8);
      tag(r, { vtankAdvanced: o.name });
      const name = el('div', { width: '230px', flexShrink: '0' });
      name.appendChild(kit.text(o.name, { color: c.text }));
      r.appendChild(name);
      // A check, a combo box of the enum's names, or a box; ranges in yards (= our metres) as on VTank's Options tab.
      r.appendChild(this.optionField(o, o.kind === 'bool' ? 80 : 110, redraw));
      if (o.help) r.appendChild(kit.text(o.help, { color: c.dim, maxWidth: w - 410 }));
      list.appendChild(r);
    }
    box.appendChild(list);
    area.appendChild(box);
    this.list(box);
  }

  // ── Profiles ──

  private renderProfiles(area: HTMLElement, w: number, _h: number, redraw: () => void): void {
    const { kit } = this;
    const c = kit.colors;
    const doc = this.doc!;
    const p = this.profile();
    const ch = this.source.character();
    const label = (t: string, y: number) => area.appendChild(at(kit.text(t, { color: c.text }), 26, y));
    // Macro Settings: [Default], [By char] (the generated templates, VTank's first two entries), then the saved
    // profiles; CopyTo pastes VTank's save command into the chat box for the player to name.
    label('Macro Settings', 6);
    // Each dropdown ends with the player's own VirindiTank files (VTank listed its folder's here).
    const fromFile = { label: VT_LOAD_FROM_FILE_LABEL, value: VT_LOAD_FROM_FILE };
    const byChar = ch ? vtByCharName(ch) : null;
    const shownName = p ? (p.name === byChar ? VT_BY_CHAR : p.name) : '[None]';
    const choices = [VT_DEFAULT_PROFILE, ...(byChar ? [VT_BY_CHAR] : []), ...doc.profiles.filter((x) => x.name !== VT_DEFAULT_PROFILE && !x.name.startsWith(`${VT_BY_CHAR} `)).map((x) => x.name)];
    area.appendChild(at(tag(kit.dropdown(shownName, (a) => kit.menu(a, [...choices.map((x) => ({ label: x, value: x })), fromFile], (v) => {
      if (v === VT_LOAD_FROM_FILE) { this.loadFromFile(redraw); return; }
      if (this.source.status().running) { this.message = 'Turn Run Macro off (and stop) before changing profiles.'; redraw(); return; }
      if (v === VT_DEFAULT_PROFILE || v === VT_BY_CHAR) { void this.useTemplate(v, redraw); return; }
      // Kept as this character's choice for its next login (saveNow; BUG.routine-settings-reset).
      this.profileName = v; this.routeName = null; this.changed(redraw);
    }), 130), { vtank: 'macro-profile' }), 146, 4));
    area.appendChild(at(tag(kit.flatButton('CopyTo', () => {
      // VTank: /vt settings save (Mine Only off) or savechar (Mine Only on), for the player to name (BBG).
      const mine = !!(ch && p && doc.characters?.[ch] === p.name);
      this.paste(mine ? '/vt settings savechar ' : '/vt settings save ', redraw);
    }, 40), { vtank: 'copy-profile' }), 285, 4));
    // Enable Auto-Navigation: the route the macro walks.
    const nav = this.value('EnableNav') === true;
    area.appendChild(at(this.check('Enable Auto-Navigation', nav, (v) => this.setValue('EnableNav', v, redraw), { vtankOption: 'EnableNav' }), 10, 30));
    area.appendChild(at(tag(kit.dropdown(p?.navRoute ?? '[None]', (a) => kit.menu(a, [{ label: '[None]', value: '' }, ...(p?.routes ?? []).map((r) => ({ label: r.name, value: r.name })), fromFile], (v) => {
      if (v === VT_LOAD_FROM_FILE) { this.loadFromFile(redraw); return; }
      const q = this.ensureProfile();
      if (v) q.navRoute = v; else delete q.navRoute;
      // [None] loads no route (the Route tab shows none, and /vt nav save makes a new empty one: "[None], CopyTo, name it").
      this.routeName = v;
      this.changed(redraw);
    }), 130), { vtank: 'nav-profile' }), 146, 28));
    // CopyTo pastes /vt nav save for the player to name (BBG): a copy of the chosen route, or with [None] a new
    // empty one ("[None], CopyTo, name it"). Named with VTank's extension (runback.nav) the file comes too.
    area.appendChild(at(tag(kit.flatButton('CopyTo', () => this.paste('/vt nav save ', redraw), 40), { vtank: 'copy-nav' }), 285, 28));
    // Enable Looting: which loot profile (an imported VTClassic file, or this profile's own rules).
    const loot = this.value('EnableLooting') === true;
    area.appendChild(at(this.check('Enable Looting', loot, (v) => this.setValue('EnableLooting', v, redraw), { vtankOption: 'EnableLooting' }), 10, 54));
    const sets = Object.keys(p?.lootSets ?? {});
    area.appendChild(at(tag(kit.dropdown(p?.lootSet ?? (p?.loot.length ? '[This profile]' : '[None]'), (a) => kit.menu(a, [{ label: '[This profile]', value: '' }, ...sets.map((s) => ({ label: s, value: s })), fromFile], (v) => {
      if (v === VT_LOAD_FROM_FILE) { this.loadFromFile(redraw); return; }
      const q = this.ensureProfile();
      if (v) q.lootSet = v; else delete q.lootSet;
      this.changed(redraw);
    }), 130), { vtank: 'loot-profile' }), 146, 52));
    // New (VTank's place): VTank pastes "/vt loot new " for the player to name the profile (CHG .172); the
    // command makes the blank VTClassic profile and opens its editor. Without a chat box, a "Loot N" one at once.
    area.appendChild(at(tag(kit.flatButton('New', () => { this.lootNew(); redraw(); }, 40), { vtank: 'loot-new' }), 285, 52));
    // CopyTo: the loot rules in use as a VTClassic .utl (with its salvage bands).
    area.appendChild(at(tag(kit.flatButton('CopyTo', () => {
      const q = this.profile();
      if (!q) { this.message = 'No profile to copy from.'; redraw(); return; }
      const f = exportVTank(q, 'utl');
      this.message = f ? this.giveFile(f).join(' ') : 'No loot profile.';
      redraw();
    }, 40), { vtank: 'copy-loot' }), 330, 52));
    // Show Editor: the loot profile chosen above in VTClassic's editor (VTank calls the loot plugin's editor here).
    area.appendChild(at(this.check('Show Editor', this.loot.open, (v) => {
      if (!v) { this.loot.hide(); redraw(); return; }
      const q = this.ensureProfile();
      this.loot.show(q.lootSet && q.lootSets?.[q.lootSet] ? q.lootSet : null);
      redraw();
    }, { vtank: 'loot-show-editor' }), 446, 54));
    // Enable Meta Actions: the profile's rules run.
    const meta = this.value('EnableMeta') === true;
    area.appendChild(at(this.check('Enable Meta Actions', meta, (v) => this.setValue('EnableMeta', v, redraw), { vtankOption: 'EnableMeta' }), 10, 78));
    // The meta dropdown (VTank's lists its .met files; BBG "loads a .met"): the metas kept here (profiles with
    // rules, as /vt meta save keeps them), then Load from file…. Picking one is /vt meta load: it replaces the
    // shown profile's meta, so a meta with rules that isn't kept elsewhere is asked about first.
    const metaNames = doc.profiles.filter((x) => x !== p && x.states.some((s) => s.rules.length)).map((x) => x.name);
    area.appendChild(at(tag(kit.dropdown('[This profile]', (a) => kit.menu(a, [{ label: '[This profile]', value: '' }, ...metaNames.map((x) => ({ label: x, value: x })), fromFile], (v) => {
      if (v === VT_LOAD_FROM_FILE) { this.loadFromFile(redraw); return; }
      if (v) void this.loadMetaFrom(v, redraw);
    }), 130), { vtank: 'meta-profile' }), 146, 76));
    // CopyTo pastes /vt meta save for the player to name (INF from the other two; with .met the file comes too).
    area.appendChild(at(tag(kit.flatButton('CopyTo', () => this.paste('/vt meta save ', redraw), 40), { vtank: 'copy-meta' }), 285, 78));
    // Clear profile!: back to VirindiTank's defaults. Clear nav profile!: an empty route.
    area.appendChild(at(tag(kit.flatButton('Clear profile!', () => { const q = this.ensureProfile(); q.settings = {}; if (this.running()) for (const o of VT_OPTIONS) this.source.setSetting(o.name, o.default); this.changed(redraw); }, 98), { vtank: 'clear-profile' }), 336, 4));
    area.appendChild(at(tag(kit.flatButton('Clear nav profile!', () => {
      const q = this.ensureProfile();
      const r = q.routes.find((x) => x.name === q.navRoute);
      if (r) { r.points = []; delete r.stops; this.changed(redraw); }
    }, 98), { vtank: 'clear-nav' }), 336, 28));
    // Mine only: this character starts with this profile.
    if (ch && p) {
      const mine = doc.characters?.[ch] === p.name;
      area.appendChild(at(this.check('Mine only', mine, (v) => {
        doc.characters = { ...(doc.characters ?? {}) };
        if (v) doc.characters[ch] = p.name; else delete doc.characters[ch];
        this.changed(redraw);
      }, { vtank: 'mine-only' }), 446, 6));
    }
    void w;
  }

  // ── Route ──

  private route(): Route | null {
    const p = this.profile();
    if (!p) return null;
    const name = this.routeName ?? p.navRoute ?? p.routes[0]?.name ?? null;
    return p.routes.find((r) => r.name === name) ?? null;
  }
  private ensureRoute(): Route {
    const r = this.route();
    if (r) return r;
    const p = this.ensureProfile();
    const nr: Route = { name: 'Route 1', mode: 'circular', points: [] };
    let i = 1;
    while (p.routes.some((x) => x.name === nr.name)) nr.name = `Route ${++i}`;
    p.routes.push(nr);
    p.navRoute ??= nr.name;
    this.routeName = nr.name;
    return nr;
  }

  /** Add a waypoint where the insert menu says (Add to End / Insert Above / Insert Below the selected one). */
  addWaypoint(wp: Waypoint, redraw: () => void): void {
    if (!this.editable(redraw)) return;
    const r = this.ensureRoute();
    const wps = routeWaypoints(r);
    const sel = this.waypoint;
    const i = this.insertMode === 'end' || sel < 0 ? wps.length : this.insertMode === 'above' ? sel : sel + 1;
    wps.splice(i, 0, wp);
    setRouteWaypoints(r, wps);
    this.waypoint = i;
    this.changed(redraw);
  }

  private renderRoute(area: HTMLElement, w: number, h: number, redraw: () => void): void {
    const { kit } = this;
    const c = kit.colors;
    const r = this.route();
    const p = this.profile();
    area.appendChild(at(kit.text('Navigation Waypoints', { color: c.text }), 120, 2));
    if (p && p.routes.length > 1) {
      area.appendChild(at(tag(kit.dropdown(r?.name ?? '', (a) => kit.menu(a, p.routes.map((x) => ({ label: x.name, value: x.name })), (v) => { this.routeName = v; this.waypoint = -1; redraw(); }), 120), { vtank: 'route-pick' }), 230, 0));
    }
    const listH = h - 44;
    const box = el('div', { position: 'absolute', left: '0', top: '18px', width: '370px', height: `${listH}px` }, { vtank: 'waypoints' });
    const list = el('div', { display: 'flex', flexDirection: 'column', paddingRight: '18px' });
    const st = this.source.status();
    const current = this.currentWaypoint(r, st);
    this.drawnWaypoint = r?.mode === 'follow' ? -1 : current;
    if (r?.mode === 'follow') {
      // Out of sight, the macro stands still until the leader is back; the line says so.
      const lost = this.running() && st.follow && st.follow.target === r.follow && !st.follow.inSight;
      list.appendChild(tag(kit.text(r.follow ? `Following: ${r.follow}${lost ? ' (out of sight: standing still)' : ''}` : 'Follow: select a player or creature and press Add', { color: lost ? c.bad : c.text }), { vtankFollow: r.follow ?? '', ...(lost ? { lost: '1' } : {}) }));
    } else (r ? routeWaypoints(r) : []).forEach((wp, i) => {
      const line = kit.row(i === this.waypoint, () => { this.waypoint = i; redraw(); });
      tag(line, { vtankWaypoint: String(i), ...(i === current ? { current: '1' } : {}) });
      // The point the macro walks to next shows in the "good" colour (VTank marks the current waypoint).
      line.appendChild(keepKitText(kit, null, `${i + 1}. ${waypointText(wp)}`, { color: i === current ? c.good : c.text }));
      list.appendChild(line);
    });
    box.appendChild(list);
    area.appendChild(box);
    this.list(box);
    // Bottom: route type, insert mode, and the waypoint arrows.
    const by = h - 22;
    const modes: Array<{ v: Route['mode']; l: string }> = [{ v: 'circular', l: 'Circular' }, { v: 'linear', l: 'Linear' }, { v: 'follow', l: 'Follow' }, { v: 'once', l: 'Once' }];
    area.appendChild(at(tag(kit.dropdown(modes.find((m) => m.v === (r?.mode ?? 'circular'))!.l, (a) => kit.menu(a, modes.map((m) => ({ label: m.l, value: m.v })), (v) => { this.ensureRoute().mode = v as Route['mode']; this.changed(redraw); }), 90), { vtank: 'route-mode' }), 4, by));
    const ins = { end: 'Add to End', above: 'Insert Above', below: 'Insert Below' } as const;
    area.appendChild(at(tag(kit.dropdown(ins[this.insertMode], (a) => kit.menu(a, (Object.keys(ins) as Array<keyof typeof ins>).map((k) => ({ label: ins[k], value: k })), (v) => { this.insertMode = v as keyof typeof ins; redraw(); }), 120), { vtank: 'insert-mode' }), 200, by));
    const move = (d: -1 | 1) => {
      const rr = this.route();
      if (!rr || this.waypoint < 0) return;
      const wps = routeWaypoints(rr);
      const j = this.waypoint + d;
      if (j < 0 || j >= wps.length) return;
      [wps[this.waypoint], wps[j]] = [wps[j], wps[this.waypoint]];
      setRouteWaypoints(rr, wps);
      this.waypoint = j;
      this.changed(redraw);
    };
    area.appendChild(at(tag(kit.icon(VT_ICON.down, 15, () => move(1)), { vtank: 'wp-down' }), 326, by + 2));
    area.appendChild(at(tag(kit.icon(VT_ICON.up, 15, () => move(-1)), { vtank: 'wp-up' }), 343, by + 2));
    area.appendChild(at(tag(kit.icon(VT_ICON.remove, 15, () => {
      const rr = this.route();
      if (!rr || this.waypoint < 0) return;
      const wps = routeWaypoints(rr);
      wps.splice(this.waypoint, 1);
      setRouteWaypoints(rr, wps);
      this.waypoint = Math.min(this.waypoint, wps.length - 1);
      this.changed(redraw);
    }), { vtank: 'wp-remove' }), 360, by + 2));
    // The curly arrow (VTank: circular routes only): the running macro walks next to the waypoint nearest you.
    // On other route types it does nothing in VTank, so it isn't drawn.
    if ((r?.mode ?? 'circular') === 'circular') area.appendChild(at(tag(kit.icon(VT_ICON.current, 15, () => {
      if (!this.running()) { this.message = 'Turn Run Macro on first.'; redraw(); return; }
      const res = this.source.setNearestWaypoint();
      this.message = res.ok ? '' : res.message;
      redraw();
    }), { vtank: 'wp-current' }), 377, by + 2));
    // Right: the add buttons.
    const bx = 380;
    const here2 = () => this.source.coords();
    const needHere = (f: (coords: string) => void) => { const h2 = here2(); if (!h2) { this.message = 'Your position is not known yet.'; redraw(); return; } f(h2); };
    // VirindiTank records each point's height (Z, map units: metres / 240): in a dungeon it says which storey the point
    // is on, so the walk to it doesn't take the floor above or below.
    const hereZ = (): { z?: number } => { const hz = this.source.height?.() ?? null; return typeof hz === 'number' && Number.isFinite(hz) ? { z: hz / 240 } : {}; };
    area.appendChild(at(tag(kit.flatButton('Add', () => {
      // In Follow mode, Add sets the follow target to the selection (a player or a creature), as VirindiTank's does.
      if (r?.mode === 'follow') {
        const s = this.source.selection();
        if (!s || !FOLLOW_KINDS.has(s.kind)) { this.message = 'Select the player or creature to follow first.'; redraw(); return; }
        r.follow = s.name;
        this.changed(redraw);
        return;
      }
      needHere((co) => this.addWaypoint({ coords: co, ...hereZ(), step: null }, redraw));
    }, 86), { vtank: 'add-point' }), bx, 18));
    area.appendChild(at(tag(kit.flatButton('Open Vendor', () => needHere((co) => {
      const s = this.source.selection();
      if (!s) { this.message = 'Select the vendor first.'; redraw(); return; }
      this.addWaypoint({ coords: co, ...hereZ(), step: [{ kind: 'use-object', name: s.name }, { kind: 'sell-by-loot-rules', vendor: s.name }] }, redraw);
    }), 86), { vtank: 'add-vendor' }), bx + 94, 18));
    area.appendChild(at(tag(kit.flatButton('Add Portal/NPC', () => needHere((co) => {
      const s = this.source.selection();
      if (!s) { this.message = 'Select the portal or NPC first.'; redraw(); return; }
      const cls = VT_OBJECT_CLASS[s.kind];
      this.addWaypoint({ coords: co, ...hereZ(), step: [{ kind: 'use-object', name: s.name, ...(cls !== undefined ? { vt: { objectClass: cls } } : {}) }] }, redraw);
    }), 86), { vtank: 'add-portal' }), bx, 40));
    area.appendChild(at(tag(kit.flatButton('Add NPC Talk', () => needHere((co) => {
      const s = this.source.selection();
      if (!s || (s.kind !== 'npc' && s.kind !== 'vendor')) { this.message = 'Select the NPC first.'; redraw(); return; }
      this.addWaypoint({ coords: co, ...hereZ(), step: [{ kind: 'talk-to', name: s.name, vt: { objectClass: 37 } }] }, redraw);
    }), 86), { vtank: 'add-npc-talk' }), bx + 94, 40));
    area.appendChild(at(tag(kit.flatButton('Add Recall', () => needHere((co) => this.addWaypoint({ coords: co, ...hereZ(), step: [{ kind: 'cast', spell: this.recall, target: 'self' }] }, redraw)), 86), { vtank: 'add-recall' }), bx, 62));
    area.appendChild(at(tag(kit.dropdown(this.recall, (a) => kit.menu(a, VT_RECALLS.map((x) => ({ label: x, value: x })), (v) => { this.recall = v; redraw(); }), 210), { vtank: 'recall' }), bx + 94, 62));
    area.appendChild(at(tag(kit.flatButton('Add Pause', () => needHere((co) => this.addWaypoint({ coords: co, ...hereZ(), step: [{ kind: 'wait', seconds: Math.max(0, Number(this.pauseSeconds) || 0) }] }, redraw)), 86), { vtank: 'add-pause' }), bx, 84));
    area.appendChild(at(tag(this.box(this.pauseSeconds, 66, {
      label: 'Pause',
      parse: (t) => (/^\+?(\d+(\.\d*)?|\.\d+)$/.test(t.trim()) ? { ok: true, value: Number(t.trim()) } : { ok: false, why: 'is not a number of seconds' }),
      store: (v) => { this.pauseSeconds = String(v); },
      shown: () => this.pauseSeconds,
      say: (m) => { this.message = m; redraw(); },
    }), { vtank: 'pause-seconds' }), bx + 94, 84));
    area.appendChild(at(kit.text('seconds', { color: c.text }), bx + 166, 86));
    area.appendChild(at(tag(kit.flatButton('Add Chat', () => needHere((co) => this.addWaypoint({ coords: co, ...hereZ(), step: [{ kind: 'say', text: this.chatText }] }, redraw)), 86), { vtank: 'add-chat' }), bx, 106));
    area.appendChild(at(tag(kit.input(this.chatText, 120, (v) => { this.chatText = v; }), { vtank: 'chat-text' }), bx + 94, 106));
    void w;
  }

  // ── Vitals ──

  private renderVitals(area: HTMLElement, _w: number, _h: number, redraw: () => void): void {
    const { kit } = this;
    // Three groups of sliders (Vtank_vitals.PNG): in combat, top-off with no target, helping others;
    // 17 px rows and a 4 px gap between groups, as there.
    let group = 0;
    let row2 = 0;
    VT_VITALS_LAYOUT.forEach((name) => {
      if (!name) { group++; return; }
      const o = vtOption(name)!;
      const y = row2++ * 17 + group * 4 + 2;
      const v = Math.max(0, Math.min(100, Number(this.value(name)) || 0));
      area.appendChild(at(kit.text(o.label ?? name, { color: kit.colors.text }), 6, y));
      area.appendChild(at(tag(kit.slider(v, 0, 100, 145, (nv) => this.setValue(name, nv, redraw)), { vtankOption: name }), 94, y + 2));
      area.appendChild(at(tag(kit.text(`${v}%`, { color: kit.colors.dim }), { vtankValue: name }), 246, y));
    });
  }

  // ── the tab data (Monsters, Items, Consumables, Buffs) ──

  private data(): VtankProfileData { return this.macroProfile().vtank!; }
  private dataView(): VtankProfileData { return this.profile()?.vtank ?? emptyVtankData(); }

  /**
   * A list box with a header and rows of names. A click on a name removes that row: VTank's lists have no
   * delete buttons (Vtank_items.PNG, Vtank_consumables.PNG), and MOSS's facts say a name click removes it.
   * `extra` draws a row's other column (the Items tab's Hands) at `extraX`.
   */
  private nameList(area: HTMLElement, x: number, y: number, w: number, h: number, title: string, names: string[], onRemove: (i: number) => void, key: string, extra?: (i: number) => HTMLElement | null, extraX = w - 110): void {
    const { kit } = this;
    area.appendChild(at(kit.text(title, { color: kit.colors.text }), x + 22, y));
    const box = el('div', { position: 'absolute', left: `${x}px`, top: `${y + 16}px`, width: `${w}px`, height: `${h}px` }, { vtankList: key });
    const list = el('div', { display: 'flex', flexDirection: 'column', paddingRight: '18px' });
    names.forEach((nm, i) => {
      const line = el('div', { position: 'relative', height: '18px' }, { vtankRow: `${key}#${i}` });
      const name = el('div', { position: 'absolute', left: '2px', top: '2px', width: `${Math.max(40, extraX - 8)}px`, height: '16px', overflow: 'hidden', whiteSpace: 'nowrap', cursor: 'pointer' }, { vtankRemove: '1' });
      name.appendChild(kit.text(nm, { color: kit.colors.text }));
      name.addEventListener('click', (e) => { e.stopPropagation(); onRemove(i); });
      line.appendChild(name);
      const ex = extra?.(i);
      if (ex) line.appendChild(at(ex, extraX, 2));
      list.appendChild(line);
    });
    box.appendChild(list);
    area.appendChild(box);
    this.list(box);
  }

  /** Take an Items-tab entry off; a Monsters row whose Weapon / Offhand was that entry goes back to <AUTO>. */
  private removeItem(i: number): void {
    const d = this.data();
    const [gone] = d.items.splice(i, 1);
    if (!gone) return;
    for (const r of d.monsters) {
      if (r.weapon === gone.name && (gone.id === undefined ? r.weaponId === undefined : r.weaponId === gone.id)) { r.weapon = null; delete r.weaponId; }
      if (r.offhand === gone.name && (gone.id === undefined ? r.offhandId === undefined : r.offhandId === gone.id)) { r.offhand = null; delete r.offhandId; }
    }
  }

  /** The selected item you carry, or a message why not. */
  private selectedItem(redraw: () => void): string | null {
    const s = this.source.selection();
    if (!s || s.kind !== 'item') { this.message = 'Select an item in your inventory first.'; redraw(); return null; }
    return s.name;
  }

  // ── Monsters ──

  private renderMonsters(area: HTMLElement, w: number, h: number, redraw: () => void): void {
    const { kit } = this;
    const c = kit.colors;
    const rows = this.dataView().monsters;
    // The header (Vtank_monsters.PNG): attack columns in red, debuffs in white.
    // The void columns and PetDmg are drawn only where the era has Void Magic / Summoning (its SkillTable).
    const colShown = (col: string) => !VT_VOID_COLUMNS.has(col) || this.hasVoid();
    const pets = this.hasSummoning();
    VT_MONSTER_COLUMNS.forEach((col, i) => { if (colShown(col)) area.appendChild(at(tag(kit.text(col, { color: VT_ATTACK_COLUMNS.has(col) ? c.bad : c.text }), { vtankColumn: col }), 6 + i * 19, 0)); });
    const head: Array<[string, number]> = [['Name', 300], ['P', 412], ['Dmg type', 432], ['Ex. Vuln', 500], ['Weapon', 566], ['Offhand', 646], ...(pets ? [['PetDmg', 712] as [string, number]] : [])];
    for (const [t, x] of head) area.appendChild(at(kit.text(t, { color: c.text }), x, 0));
    const box = el('div', { position: 'absolute', left: '0', top: '16px', width: `${w}px`, height: `${h - 44}px` }, { vtankList: 'monsters' });
    const list = el('div', { display: 'flex', flexDirection: 'column', paddingRight: '18px' });
    // Weapon / Offhand step through <AUTO> and each Items-tab entry (two same-named weapons are two steps, kept by id).
    const entries: Array<{ name: string; id?: number }> = [{ name: '<AUTO>' }, ...this.dataView().items.map((x) => ({ name: x.name, ...(x.id !== undefined ? { id: x.id } : {}) }))];
    const stepFrom = (name: string | null, id: number | undefined) => {
      const j = entries.findIndex((e, k) => k > 0 && e.name === name && (id === undefined || e.id === id));
      return entries[((j < 0 ? 0 : j) + 1) % entries.length];
    };
    rows.forEach((r, i) => {
      const line = el('div', { position: 'relative', height: '18px' }, { vtankMonster: String(i) });
      const edit = (f: (row: VtMonsterRow) => void) => { f(this.data().monsters[i]); this.changed(redraw); };
      VT_MONSTER_COLUMNS.forEach((col, ci) => colShown(col) && line.appendChild(at(tag(kit.check(r.on.includes(col), (v) => edit((row) => { row.on = v ? [...row.on, col].filter((x, k, a) => a.indexOf(x) === k) : row.on.filter((x) => x !== col); })), { vtankCell: col }), 4 + ci * 19, 2)));
      line.appendChild(at(kit.text(r.name === '<DEFAULT>' ? '<< DEFAULT >>' : r.name, { color: c.text, maxWidth: 108 }), 300, 2));
      const cycle = (key: string, x: number, label: string, next: () => void) => {
        const t = tag(kit.text(label, { color: c.text }), { vtankCycle: key });
        t.style.cursor = 'pointer';
        t.addEventListener('click', (e) => { e.stopPropagation(); next(); });
        line.appendChild(at(t, x, 2));
      };
      cycle('priority', 414, String(r.priority), () => edit((row) => { row.priority = row.priority >= 4 ? -1 : row.priority + 1; }));
      cycle('damage', 436, vtDamageName(r.damage), () => edit((row) => { row.damage = nextIn(this.damageCycle(), row.damage); }));
      cycle('exVuln', 504, vtDamageName(r.exVuln), () => edit((row) => { row.exVuln = nextIn(VT_EXVULN_CYCLE, row.exVuln); }));
      cycle('weapon', 570, r.weapon ?? '<AUTO>', () => edit((row) => {
        const nx = stepFrom(row.weapon, row.weaponId);
        row.weapon = nx.id === undefined && nx.name === '<AUTO>' ? null : nx.name;
        if (nx.id !== undefined) row.weaponId = nx.id; else delete row.weaponId;
      }));
      cycle('offhand', 650, r.offhand ?? '<AUTO>', () => edit((row) => {
        const nx = stepFrom(row.offhand, row.offhandId);
        row.offhand = nx.id === undefined && nx.name === '<AUTO>' ? null : nx.name;
        if (nx.id !== undefined) row.offhandId = nx.id; else delete row.offhandId;
      }));
      // PetDmg: which essence's element Summon Pets uses for this monster (combatPlan planPet).
      if (pets) cycle('petDamage', 716, vtPetDamageName(r.petDamage), () => edit((row) => { row.petDamage = nextIn(VT_PET_CYCLE, row.petDamage); }));
      if (i > 0) line.appendChild(at(tag(kit.icon(VT_ICON.remove, 14, () => { this.data().monsters.splice(i, 1); this.changed(redraw); }), { vtankRemove: '1' }), w - 22, 2));
      list.appendChild(line);
    });
    box.appendChild(list);
    area.appendChild(box);
    this.list(box);
    // Under the list: a name box, Add (that name) and Add Sel (the selected monster).
    const by = h - 22;
    let typed = '';
    area.appendChild(at(tag(kit.input('', 385, (v) => { typed = v; }), { vtank: 'monster-name' }), 10, by));
    const add = (name: string) => { const d = this.data(); d.monsters.push({ ...structuredClone(VT_DEFAULT_MONSTER), name }); this.changed(redraw); };
    area.appendChild(at(tag(kit.flatButton('Add', () => { const t = typed.trim(); if (t) add(t); }, 60), { vtank: 'add-monster' }), 404, by));
    area.appendChild(at(tag(kit.flatButton('Add Sel', () => {
      const s2 = this.source.selection();
      if (!s2 || s2.kind !== 'monster') { this.message = 'Select a monster first.'; redraw(); return; }
      add(s2.name);
    }, 60), { vtank: 'add-selected-monster' }), 470, by));
  }

  // ── Items ──

  private renderItems(area: HTMLElement, w: number, h: number, redraw: () => void): void {
    const { kit } = this;
    const d = this.dataView();
    const lw = Math.min(430, w - 8);
    // The Hands column (Vtank_items.PNG's second header; MOSS: a click cycles Auto / 1-Handed / 2-Handed).
    // Auto reads the item (a TwoHanded slot) and shows blank, as the screenshot's rows do; 2-Handed keeps the
    // offhand empty while that weapon is wielded (combatPlan isTwoHanded).
    area.appendChild(at(tag(kit.text('Hands', { color: kit.colors.text }), { vtankColumn: 'Hands' }), 346, 0));
    const handsText = (v: 1 | 2 | undefined) => (v === 1 ? '1-Handed' : v === 2 ? '2-Handed' : '');
    this.nameList(area, 4, 0, lw, h - 44, this.hasSummoning() ? 'Weapons / Wands / Shields / Pets' : 'Weapons / Wands / Shields', d.items.map((x) => (x.noBuffs ? `${x.name}  (no buffs)` : x.name)), (i) => { this.removeItem(i); this.changed(redraw); }, 'items',
      (i) => {
        const cell = el('div', { width: '90px', height: '16px', cursor: 'pointer' }, { vtankHands: String(i) });
        cell.appendChild(kit.text(handsText(d.items[i].hands), { color: kit.colors.text }));
        cell.addEventListener('click', (e) => {
          e.stopPropagation();
          const it = this.data().items[i];
          const nx = it.hands === undefined ? 1 : it.hands === 1 ? 2 : undefined;
          if (nx === undefined) delete it.hands; else it.hands = nx;
          this.changed(redraw);
        });
        return cell;
      }, 342);
    const by = h - 22;
    // An item added from the pack is kept by its object id too, so two weapons of one name are two rows.
    const add = (noBuffs: boolean) => {
      const sel = this.source.selection();
      const n = this.selectedItem(redraw);
      if (!n) return;
      const dd = this.data();
      const id = sel?.guid !== undefined ? sel.guid >>> 0 : undefined;
      const dup = dd.items.some((x) => (id !== undefined && x.id !== undefined ? x.id === id : x.name === n));
      if (!dup) dd.items.push({ name: n, ...(id !== undefined ? { id } : {}), ...(noBuffs ? { noBuffs: true } : {}) });
      this.changed(redraw);
    };
    area.appendChild(at(tag(kit.flatButton('Add', () => add(false), 140), { vtank: 'add-item' }), 14, by));
    area.appendChild(at(tag(kit.flatButton('Add (no buffs)', () => add(true), 140), { vtank: 'add-item-nobuffs' }), 174, by));
  }

  // ── Consumables ──

  private renderConsumables(area: HTMLElement, w: number, h: number, redraw: () => void): void {
    const { kit } = this;
    const d = this.dataView();
    const half = Math.floor((w - 12) / 2);
    this.nameList(area, 4, 0, half - 10, h - 44, 'Gems / Food / Kits / Potions / Charges / Grenades / Lockpicks', d.consumables, (i) => { this.data().consumables.splice(i, 1); this.changed(redraw); }, 'consumables');
    this.nameList(area, half + 8, 0, half - 10, h - 44, 'Excluded Scarab Types:', d.excludedScarabs, (i) => { this.data().excludedScarabs.splice(i, 1); this.changed(redraw); }, 'scarabs');
    const by = h - 22;
    // Add, and beside it Add All Peas (Vtank_consumables.PNG): every pea you carry, so SplitPeas keeps its component supplied.
    const peasW = Math.min(70, Math.floor((half - 10) / 3));
    area.appendChild(at(tag(kit.flatButton('Add', () => { const n = this.selectedItem(redraw); if (!n) return; const dd = this.data(); if (!dd.consumables.includes(n)) dd.consumables.push(n); this.changed(redraw); }, half - 15 - peasW), { vtank: 'add-consumable' }), 4, by));
    area.appendChild(at(tag(kit.flatButton('Add All Peas', () => {
      const add = addAllPeas(this.data().consumables, this.source.items());
      if (!add.length) { this.message = 'You carry no peas.'; redraw(); return; }
      this.data().consumables.push(...add);
      this.changed(redraw);
    }, peasW), { vtank: 'add-peas' }), half - 6 - peasW, by));

    area.appendChild(at(tag(kit.flatButton('Add Selected', () => { const n = this.selectedItem(redraw); if (!n) return; const dd = this.data(); if (!dd.excludedScarabs.includes(n)) dd.excludedScarabs.push(n); this.changed(redraw); }, half - 10), { vtank: 'add-scarab' }), half + 8, by));
  }

  // ── Buffs ──

  private renderBuffs(area: HTMLElement, w: number, h: number, redraw: () => void): void {
    const { kit } = this;
    const d = this.dataView();
    const half = Math.floor((w - 12) / 2);
    this.nameList(area, 4, 0, half - 10, h - 44, 'Extra Buff Spells (best similar will be used)', d.extraBuffs, (i) => { this.data().extraBuffs.splice(i, 1); this.changed(redraw); }, 'extra-buffs');
    this.nameList(area, half + 8, 0, half - 10, h - 44, 'Blacklisted Buff Families', d.blacklistedBuffs, (i) => { this.data().blacklistedBuffs.splice(i, 1); this.changed(redraw); }, 'blacklisted-buffs');
    const by = h - 22;
    // Add…: a spell you know, from a searchable menu.
    const pickSpell = (anchor: HTMLElement, into: 'extraBuffs' | 'blacklistedBuffs') => kit.menu(anchor, this.source.spells().map((sp) => ({ label: sp.name, value: sp.name, hint: sp.school })), (v) => {
      const dd = this.data();
      if (!dd[into].includes(v)) dd[into].push(v);
      this.changed(redraw);
    }, { search: true, width: 280 });
    let a1: HTMLElement | null = null;
    a1 = tag(kit.flatButton('Add...', () => pickSpell(a1!, 'extraBuffs'), 140), { vtank: 'add-extra-buff' });
    area.appendChild(at(a1, 14, by));
    let a2: HTMLElement | null = null;
    a2 = tag(kit.flatButton('Add...', () => pickSpell(a2!, 'blacklistedBuffs'), 140), { vtank: 'add-blacklisted-buff' });
    area.appendChild(at(a2, half + 18, by));
  }

  // ── Meta ──

  private renderMeta(area: HTMLElement, w: number, h: number, redraw: () => void): void {
    const { kit } = this;
    const c = kit.colors;
    const p = this.profile();
    const st: RoutineStatus = this.source.status();
    const spent = new Set(this.running() ? st.spent ?? [] : []);
    const box = el('div', { position: 'absolute', left: '0', top: '2px', width: `${w}px`, height: `${h - 30}px` }, { vtank: 'meta-list' });
    const list = el('div', { display: 'flex', flexDirection: 'column', paddingRight: '18px' });
    for (const r of p ? metaRows(p) : []) {
      const line = el('div', { position: 'relative', height: '18px', cursor: 'pointer' }, { vtankRule: `${r.state}#${r.index}` });
      const ran = spent.has(`${r.state}#${r.index}`);
      const color = ran ? c.bad : r.rule.disabled ? c.dim : c.text;
      const moveIn = (d: -1 | 1) => {
        const s = p!.states.find((x) => x.name === r.state)!;
        const j = r.index + d;
        [s.rules[r.index], s.rules[j]] = [s.rules[j], s.rules[r.index]];
        this.changed(redraw);
      };
      if (!r.first) line.appendChild(at(tag(kit.icon(VT_ICON.up, 14, () => moveIn(-1)), { vtankRuleUp: '1' }), 6, 2));
      if (!r.last) line.appendChild(at(tag(kit.icon(VT_ICON.down, 14, () => moveIn(1)), { vtankRuleDown: '1' }), 26, 2));
      line.appendChild(at(tag(kit.icon(VT_ICON.remove, 14, () => {
        p!.states.find((x) => x.name === r.state)!.rules.splice(r.index, 1);
        this.changed(redraw);
      }), { vtankRuleRemove: '1' }), 46, 2));
      // One line per rule, each column clipped at the next (VTank's list never wraps).
      const cell = (text: string, x: number, width: number) => {
        const box2 = el('div', { position: 'absolute', left: `${x}px`, top: '2px', width: `${width}px`, height: '16px', overflow: 'hidden', whiteSpace: 'nowrap' });
        box2.appendChild(kit.text(text, { color }));
        line.appendChild(box2);
      };
      cell(r.state, 70, 152);
      cell(vtConditionText(ruleCondition(r.rule)), 230, 268);
      cell(vtActionText(r.rule.do), 505, Math.max(60, w - 525));
      line.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('[data-vtank-rule-up],[data-vtank-rule-down],[data-vtank-rule-remove]')) return;
        this.editRule(r.state, r.index, redraw);
      });
      list.appendChild(line);
    }
    box.appendChild(list);
    area.appendChild(box);
    this.list(box);
    const by = h - 24;
    area.appendChild(at(kit.text('Current State:', { color: c.text }), 8, by + 2));
    const cur = this.running() ? st.state ?? '' : p?.initialState ?? 'Default';
    area.appendChild(at(tag(kit.dropdown(cur, (a) => kit.menu(a, (p?.states ?? []).map((s) => ({ label: s.name, value: s.name })), (v) => {
      if (this.running()) { const r = this.source.setState(v); this.message = r.ok ? '' : r.message; redraw(); return; }
      this.ensureProfile().initialState = v;
      this.changed(redraw);
    }), 120), { vtank: 'current-state' }), 140, by));
    area.appendChild(at(tag(kit.flatButton('Create', () => {
      const q = this.ensureProfile();
      const stName = this.running() ? st.state ?? q.initialState : q.initialState;
      const s = q.states.find((x) => x.name === stName) ?? q.states[0];
      s.rules.push({ label: `Rule ${s.rules.length + 1}`, when: [{ kind: 'not', condition: { kind: 'always' } }], do: [] });
      this.changed(redraw);
      this.editRule(s.name, s.rules.length - 1, redraw);
    }, 50), { vtank: 'create-rule' }), 468, by));
  }

  /** Edit Meta Rule (Vtguide-meta.png): condition and its state on the left, the action on the right, Close. */
  editRule(state: string, index: number, redraw: () => void): void {
    if (!this.editable(redraw)) return;
    this.editing = { state, index };
    this.ruleHelp = null;
    // One dialog at a time: the loot editor gives way.
    this.loot.forget();
    this.dialogs.open('Edit Meta Rule', 630, 458, (body, dredraw, close) => this.renderRuleEditor(body, dredraw, () => { this.editing = null; close(); redraw(); }, redraw));
  }

  get editingRule(): { state: string; index: number } | null { return this.editing; }

  private renderRuleEditor(body: HTMLElement, dredraw: () => void, close: () => void, redraw: () => void): void {
    body.innerHTML = '';
    const { kit } = this;
    const c = kit.colors;
    const p = this.profile();
    const ed = this.editing;
    const s = p?.states.find((x) => x.name === ed?.state);
    const rule = s?.rules[ed?.index ?? -1];
    if (!p || !s || !rule || !ed) { close(); return; }
    const root = el('div', { position: 'absolute', left: '0', top: '0', width: '622px', height: '430px' }, { vtank: 'rule-editor' });
    body.appendChild(root);
    const both = () => { this.changed(redraw); dredraw(); };
    const cond = ruleCondition(rule);
    // Condition type (top left) and the rule's state with New State….
    root.appendChild(at(tag(kit.dropdown(vtCondDef(cond)?.label ?? vtConditionText(cond), (a) => kit.menu(a, VT_CONDITIONS.map((d) => ({ label: d.label, value: d.id })), (v) => {
      const d = VT_CONDITIONS.find((x) => x.id === v)!;
      setRuleCondition(rule, d.make());
      both();
    }, { search: true, width: 260 }), 278), { vtank: 'rule-condition' }), 4, 4));
    // "?" (VTank 0.3.1.172: help text on its meta pages): what the chosen condition / action does, from its wiki.
    const help = (which: 'condition' | 'action') => { this.ruleHelp = this.ruleHelp === which ? null : which; dredraw(); };
    root.appendChild(at(tag(kit.flatButton('?', () => help('condition'), 18, 19), { vtank: 'condition-help' }), 286, 4));
    root.appendChild(at(tag(kit.dropdown(s.name, (a) => kit.menu(a, p.states.map((x) => ({ label: x.name, value: x.name })), (v) => {
      if (v === s.name) return;
      s.rules.splice(ed.index, 1);
      const to = p.states.find((x) => x.name === v)!;
      to.rules.push(rule);
      this.editing = { state: v, index: to.rules.length - 1 };
      both();
    }), 150), { vtank: 'rule-state' }), 4, 24));
    root.appendChild(at(tag(kit.flatButton('New State...', () => {
      let i = 1;
      while (p.states.some((x) => x.name === `State ${i}`)) i++;
      p.states.push({ name: `State ${i}`, rules: [] });
      s.rules.splice(ed.index, 1);
      p.states.at(-1)!.rules.push(rule);
      this.editing = { state: `State ${i}`, index: 0 };
      both();
    }, 136), { vtank: 'new-state' }), 160, 22));
    // State name (renaming follows it everywhere it's named).
    root.appendChild(at(kit.text('State name', { color: c.dim }), 4, 48));
    // A blank name or another state's is not kept (the box goes back to the name, with a line saying why).
    const say = (m: string) => { this.message = m; dredraw(); };
    this.ruleSay = say;
    root.appendChild(at(tag(this.box(s.name, 150, {
      label: 'State name',
      parse: (t) => { const nv = t.trim(); return !nv ? { ok: false, why: 'is blank' } : p.states.some((x) => x !== s && x.name === nv) ? { ok: false, why: 'is another state\'s name' } : { ok: true, value: nv }; },
      store: (v) => {
        if (v === s.name) return;
        renameState(p, s.name, String(v));
        this.editing = { state: String(v), index: ed.index };
        this.changed(redraw);
      },
      shown: () => s.name,
      say,
    }), { vtank: 'state-name' }), 80, 46));
    // The condition's values (left pane).
    const left = el('div', { position: 'absolute', left: '4px', top: '72px', width: '300px', height: '326px' }, { vtank: 'condition-pane' });
    root.appendChild(left);
    this.conditionPane(left, p, cond, (nc) => { setRuleCondition(rule, nc); both(); });
    // Action (top right) and its values.
    const act = vtActDef(rule.do);
    root.appendChild(at(tag(kit.dropdown(act?.label ?? vtActionText(rule.do), (a) => kit.menu(a, VT_ACTIONS.map((d) => ({ label: d.label, value: d.id })), (v) => {
      const d = VT_ACTIONS.find((x) => x.id === v)!;
      rule.do = d.id === 'all' ? (rule.do.length ? [...rule.do] : []) : d.make(p);
      if (d.id === 'all' && rule.do.length < 2) rule.do = [...rule.do, ...(rule.do.length ? [] : [{ kind: 'set-state', state: s.name } as RoutineAction]), { kind: 'say', text: '' }];
      both();
    }, { width: 240 }), 278), { vtank: 'rule-action' }), 312, 4));
    root.appendChild(at(tag(kit.flatButton('?', () => help('action'), 18, 19), { vtank: 'action-help' }), 594, 4));
    const right = el('div', { position: 'absolute', left: '312px', top: '30px', width: '306px', height: '368px' }, { vtank: 'action-pane' });
    root.appendChild(right);
    this.actionPane(right, p, rule, both);
    root.appendChild(at(tag(kit.flatButton('Close', close, 62), { vtank: 'rule-close' }), 4, 408));
    if (this.ruleHelp) {
      const label = this.ruleHelp === 'condition' ? vtCondDef(cond)?.label ?? '' : act?.label ?? '';
      const text = (this.ruleHelp === 'condition' ? VT_CONDITION_HELP : VT_ACTION_HELP)[label] ?? 'No help for this one.';
      root.appendChild(tag(at(kit.text(`${label}: ${text}`, { color: c.dim, maxWidth: 540 }), 74, 404), { vtank: 'rule-help' }));
    } else if (this.message) root.appendChild(tag(at(kit.text(this.message, { color: c.warn, maxWidth: 540 }), 74, 410), { vtank: 'rule-message' }));
  }

  /** Prints a refused Meta value in Edit Meta Rule (set as it draws). */
  private ruleSay: (m: string) => void = (m) => { this.message = m; };

  /** A Meta value box: what's typed goes through the condition's or action's own set; the box shows what it kept. */
  private paramBox(prm: Param, width: number, read: () => Record<string, string | number>, write: (cur: Record<string, string>) => void): HTMLElement {
    return tag(this.box(String(read()[prm.key] ?? ''), width, {
      label: prm.label,
      parse: vtParamParse(prm, read),
      store: (_v, t) => { const cur = Object.fromEntries(Object.entries(read()).map(([k, x]) => [k, String(x)])); cur[prm.key] = t; write(cur); },
      shown: () => String(read()[prm.key] ?? ''),
      say: (m) => this.ruleSay(m),
    }), { vtankParam: prm.key });
  }

  /** Which "?" of Edit Meta Rule is showing its help. */
  private ruleHelp: 'condition' | 'action' | null = null;

  private params(host: HTMLElement, p: RoutineProfile, read: () => Record<string, string | number>, defs: Param[], commit: (v: Record<string, string>) => void): void {
    const { kit } = this;
    const cur: Record<string, string> = Object.fromEntries(Object.entries(read()).map(([k, v]) => [k, String(v)]));
    defs.forEach((d, i) => {
      host.appendChild(at(kit.text(d.label, { color: kit.colors.dim }), 0, i * 24 + 2));
      if (d.type === 'state' || d.type === 'route') {
        const names = d.type === 'state' ? p.states.map((s) => s.name) : p.routes.map((r) => r.name);
        host.appendChild(at(tag(kit.dropdown(cur[d.key] || '[None]', (a) => kit.menu(a, names.map((x) => ({ label: x, value: x })), (v) => { cur[d.key] = v; commit(cur); }), 170), { vtankParam: d.key }), 110, i * 24));
      } else {
        host.appendChild(at(this.paramBox(d, 180, read, commit), 110, i * 24));
      }
    });
  }

  private conditionPane(host: HTMLElement, p: RoutineProfile, cond: RoutineCondition, set: (c: RoutineCondition) => void): void {
    const { kit } = this;
    const d = vtCondDef(cond);
    if (cond.kind === 'all' || cond.kind === 'any' || (d?.id === 'not' && cond.kind === 'not')) {
      // A list of conditions (Not holds one), each picked from the same menu; Add… appends one.
      const subs = cond.kind === 'not' ? [cond.condition] : cond.conditions;
      const put = (xs: RoutineCondition[]) => set(cond.kind === 'not' ? { kind: 'not', condition: xs[0] ?? { kind: 'always' } } : { kind: cond.kind, conditions: xs });
      subs.forEach((sc, i) => {
        const line = row(4);
        tag(line, { vtankSubCondition: String(i) });
        line.appendChild(kit.dropdown(vtConditionText(sc), (a) => kit.menu(a, VT_CONDITIONS.filter((x) => x.id !== 'all' && x.id !== 'any' && x.id !== 'not').map((x) => ({ label: x.label, value: x.id })), (v) => {
          const next = [...subs]; next[i] = VT_CONDITIONS.find((x) => x.id === v)!.make(); put(next);
        }, { search: true, width: 260 }), 240));
        if (cond.kind !== 'not') line.appendChild(kit.icon(VT_ICON.remove, 14, () => { const next = [...subs]; next.splice(i, 1); put(next); }));
        host.appendChild(at(line, 0, i * 22));
        const sd = vtCondDef(sc);
        if (sd?.params && sd.get && sd.set) {
          // A sub-condition's values: one compact line under it.
          const vals = row(4);
          let now: RoutineCondition = sc;
          for (const prm of sd.params) vals.appendChild(this.paramBox(prm, 70, () => sd.get!(now), (cur) => { now = sd.set!(cur); const next = [...subs]; next[i] = now; put(next); }));
          host.appendChild(at(vals, 16, i * 22 + 18));
        }
      });
      if (cond.kind !== 'not') host.appendChild(at(tag(kit.flatButton('Add...', () => put([...subs, { kind: 'always' }]), 100), { vtank: 'add-condition' }), 0, Math.max(0, subs.length) * 44 + 4));
      return;
    }
    let now: RoutineCondition = cond;
    if (d?.params && d.get && d.set) this.params(host, p, () => d.get!(now), d.params, (v) => { now = d.set!(v); set(now); });
  }

  private actionPane(host: HTMLElement, p: RoutineProfile, rule: RoutineRule, both: () => void): void {
    const { kit } = this;
    const d = vtActDef(rule.do);
    if (d?.id === 'all') {
      rule.do.forEach((a, i) => {
        const line = row(4);
        tag(line, { vtankSubAction: String(i) });
        line.appendChild(kit.dropdown(vtActionText([a]), (anchor) => kit.menu(anchor, VT_ACTIONS.filter((x) => x.id !== 'all' && x.id !== 'none').map((x) => ({ label: x.label, value: x.id })), (v) => {
          const made = VT_ACTIONS.find((x) => x.id === v)!.make(p);
          rule.do.splice(i, 1, ...made);
          both();
        }, { width: 240 }), 250));
        line.appendChild(kit.icon(VT_ICON.remove, 14, () => { rule.do.splice(i, 1); both(); }));
        host.appendChild(at(line, 0, i * 44));
        const sd = vtActDef([a]);
        if (sd?.params && sd.get && sd.set) {
          const vals = row(4);
          for (const prm of sd.params) vals.appendChild(this.paramBox(prm, 90, () => sd.get!([rule.do[i]]), (cur) => {
            rule.do.splice(i, 1, ...sd.set!(cur, p));
            this.changed(() => {});
          }));
          host.appendChild(at(vals, 16, i * 44 + 20));
        }
      });
      host.appendChild(at(tag(kit.flatButton('Add...', () => { rule.do.push({ kind: 'say', text: '' }); both(); }, 100), { vtank: 'add-action' }), 0, rule.do.length * 44 + 4));
      return;
    }
    if (d?.params && d.get && d.set) this.params(host, p, () => d.get!(rule.do), d.params, (v) => { rule.do = d.set!(v, p); this.changed(() => {}); });
  }

  menuItems(items: string[]): MenuItem[] { return items.map((x) => ({ label: x, value: x })); }

  // ── CopyTo, the generated profiles, the remote, the history and the nav lines ──

  /** VTank's CopyTo / New: a /vt command in the chat box for the player to finish (CHG .172). */
  paste(text: string, redraw: () => void): void {
    const ok = this.source.pasteChat?.(text) ?? false;
    this.message = ok ? '' : `Type ${text.trim()} <name> in chat.`;
    redraw();
  }

  /**
   * [Default] / [By char]: VTank's generated profile, its options at VTank's defaults and its Items and
   * Consumables filled from what you carry (defaultLoadout.ts). [Default] is made again each time it is
   * chosen (VTank's resets at logout); [By char] is this character's own, made once, and selecting it turns
   * Mine only on (BBG: "[By char]: Creates a profile for that character only, same as Toggling Mine Only").
   */
  async useTemplate(which: string, redraw: () => void): Promise<void> {
    if (!this.editable(redraw)) return;
    const doc = this.doc;
    const ch = this.source.character();
    if (!doc) return;
    const name = which === VT_BY_CHAR ? (ch ? vtByCharName(ch) : null) : VT_DEFAULT_PROFILE;
    if (!name) { this.message = 'Log in a character first.'; redraw(); return; }
    const existing = doc.profiles.find((x) => x.name === name);
    if (existing && which === VT_BY_CHAR) {
      this.profileName = name;
    } else {
      this.message = 'Examining what you carry…';
      redraw();
      const vt = emptyVtankData();
      let skipped: string[] = [];
      if (this.source.loadout) {
        try {
          const l = generateLoadout(await this.source.loadout());
          vt.items = l.items;
          vt.consumables = l.consumables;
          skipped = l.unexamined;
        } catch { /* nothing carried is known: an empty template */ }
      }
      const p: RoutineProfile = { ...newProfile(name), initialState: 'Default', states: [{ name: 'Default', rules: [] }], macro: true, ruleFiring: 'once', settings: {}, vtank: vt };
      p.modules = { buffs: true, vitals: true, combat: true, looting: true, navigation: true, inventory: true, service: false };
      doc.profiles = [...doc.profiles.filter((x) => x.name !== name), p];
      this.profileName = name;
      this.message = '';
      // Said in chat: the window's message line clears with the save that follows.
      if (skipped.length) this.source.report(`${name}: not examined in time, so left out: ${skipped.slice(0, 4).join(', ')}${skipped.length > 4 ? ` and ${skipped.length - 4} more` : ''}.`);
    }
    this.routeName = null;
    if (which === VT_BY_CHAR && ch) doc.characters = { ...(doc.characters ?? {}), [ch]: name };
    this.changed(redraw);
  }

  /** The macro's activity: the status line, the Action History, /vt log (vtActivity.ts). */
  readonly activity = new VtActivity();

  /** One look at the run (GameUI's automation tick): the history, and /vt log's lines into chat. */
  observe(): void {
    this.activity.observe(this.source.status(), this.running(), this.source.history(), (line) => this.source.report(line));
  }

  /**
   * POLICY.no-automation-worlds — the line to answer with while the world forbids automation (GameUI), else null.
   * While it is set this window, its remote and Action History are not opened (GameUI), `/vt` answers with the
   * line, the hotkeys that act are not offered, and the only window a hotkey can toggle is the hotkey list.
   */
  actingBlock: () => string | null = () => null;

  /** The hotkeys offered now: every one, or on a world that forbids automation those that only show or hide something. */
  offeredHotkeys(): VhsHotkey[] {
    const all = vtankHotkeys(this);
    return this.actingBlock() === null ? all : all.filter((h) => !h.acts);
  }

  /** A hotkey that acts is bound to this key but not offered here (the world forbids automation): the key would have fired it. */
  actingHotkeyBlockedOn(code: string): boolean {
    return this.actingBlock() !== null && this.hotkeys.boundTo(code, vtankHotkeys(this).filter((h) => h.acts));
  }

  /** The Action History window (Options → History). */
  openHistory(): void {
    if (this.actingBlock() !== null) return;
    if (!this.dialogs.window) { this.message = this.activity.lines.slice(-3).join(' · '); return; }
    this.dialogs.window('history', 'Action History', VT_HISTORY_SIZE.w, VT_HISTORY_SIZE.h, (body, redraw) => renderVTankHistory(body, this.kit, this.activity, vtStatusText(this.source.status(), this.running()), redraw),
      () => [this.activity.lines.length, this.activity.lines[0], this.activity.lines.at(-1), vtStatusText(this.source.status(), this.running())]);
  }

  /** The remote (Options → Remote): the main window gives way to it; its M brings the main window back. */
  openRemote(): void {
    if (!this.dialogs.window || this.actingBlock() !== null) return;
    this.dialogs.showMain?.(false);
    this.dialogs.window('remote', 'Automation', VT_REMOTE_SIZE.w, VT_REMOTE_SIZE.h, (body, redraw, close) => renderVTankRemote(body, this.kit, this, redraw, () => { close(); this.dialogs.showMain?.(true); }),
      () => [this.ready, this.message, this.macroOn, VT_REMOTE_SWITCHES.map((sw) => (sw.option ? this.ready && this.isOn(sw.option) : 0))]);
  }

  /** The hotkey window (Options → Hotkeys, /vt hotkeys): VHS's list with Set, Unset, Reset and Add VVS. */
  openHotkeys(): void {
    if (!this.dialogs.window) return;
    this.dialogs.window('hotkeys', 'Hotkeys', VHS_SIZE.w, VHS_SIZE.h, (body, redraw) => {
      this.hotkeys.onChange = redraw;
      this.hotkeys.windowOpen = () => body.isConnected;
      renderVhsWindow(body, this.kit, this.hotkeys, redraw, () => this.openAddVvs());
    });
  }

  /** VHS's Add VVS: the windows a hotkey can open or close. */
  private openAddVvs(): void {
    if (!this.dialogs.window) return;
    const titles = this.vvsWindows().map((w) => w.title);
    this.dialogs.window('hotkeys-vvs', 'Add VVS...', VHS_ADD_VVS_SIZE.w, VHS_ADD_VVS_SIZE.h, (body, redraw, close) => renderVhsAddVvs(body, this.kit, this.hotkeys, titles, redraw, close));
  }

  /** The VVS-style windows a hotkey can open or close (Add VVS): the main window, the Action History, the remote, the hotkeys. */
  vvsWindows(): Array<{ title: string; toggle(): void }> {
    const d = this.dialogs;
    if (!d.window || !d.closeWindow || !d.isOpen) return [];
    const open = (k: string) => d.isOpen!(k);
    const hotkeys = { title: 'Hotkeys', toggle: () => { if (open('hotkeys')) d.closeWindow!('hotkeys'); else this.openHotkeys(); } };
    if (this.actingBlock() !== null) return [hotkeys];
    return [
      { title: 'Automation', toggle: () => d.showMain?.(!open('main')) },
      { title: 'Action History', toggle: () => { if (open('history')) d.closeWindow!('history'); else this.openHistory(); } },
      { title: 'Remote', toggle: () => { if (open('remote')) { d.closeWindow!('remote'); d.showMain?.(true); } else this.openRemote(); } },
      hotkeys,
    ];
  }

  /** The meta states a hotkey can set: the running profile's, else the shown one's. */
  metaStates(): string[] {
    const p = (this.source.status().running ? this.source.current() : null) ?? this.profile();
    return p ? p.states.map((s) => s.name) : [];
  }

  /** Whether this tab has UtilityBelt's network (VitalSharing's hotkey). */
  ubNetAvailable(): boolean { return !!this.kit.net?.(); }

  /** Whether a switch is on (the running macro's value, else the profile's, else VTank's default). */
  isOn(name: string): boolean { const v = this.value(name); return v === true || v === 'true'; }

  /** Is the shown profile the running one (and not paused)? The remote's On. */
  get macroOn(): boolean { return this.running() && !this.source.status().paused; }

  /**
   * The remote's FC (VTank's Virindi HUDs remote, BBG: "Select who you want to follow and Press the FC
   * button"): the selected player becomes the profile's follow route, loaded as its route. The route the
   * profile had stays in its list.
   */
  followSelected(redraw: () => void): void {
    if (!this.editable(redraw)) return;
    const s = this.source.selection();
    if (!s || s.kind !== 'player') { this.message = 'Select the player to follow first.'; redraw(); return; }
    const p = this.ensureProfile();
    const name = '[Follow]';
    const r = p.routes.find((x) => x.name === name);
    if (r) { r.mode = 'follow'; r.follow = s.name; r.points = []; delete r.stops; delete r.z; } else p.routes.push({ name, mode: 'follow', follow: s.name, points: [] });
    p.navRoute = name;
    this.routeName = name;
    this.message = `Following ${s.name}.${this.isOn('EnableNav') ? '' : ' Turn Enable Navigation on to start.'}`;
    this.changed(redraw);
  }

  /**
   * What Show Nav Lines draws (scene/NavLines.ts): the route the running macro walks with the point it walks
   * to next, else the shown profile's loaded route; null with the switch off or no route with points.
   */
  navLinesRoute(): { route: Route; current: number; radius: number } | null {
    if (!this.isOn('ShowNavLines')) return null;
    const st = this.source.status();
    const running = this.running() ? this.source.current() ?? this.profile() : this.profile();
    const name = this.running() && st.nav ? st.nav.route : running?.navRoute;
    const route = name ? running?.routes.find((r) => r.name === name) : undefined;
    if (!route || route.mode === 'follow' || !route.points.length) return null;
    const current = this.running() && st.nav && st.nav.route === route.name && !st.nav.done ? st.nav.point : -1;
    return { route, current, radius: Number(this.value('NavCloseStopRange')) || 0 };
  }

  /** Looting's New: "/vt loot new " in the chat box to finish (VTank CHG .172); with no chat box, "Loot N" at once. */
  lootNew(): void {
    if (this.kit.pasteChat) { this.kit.pasteChat('/vt loot new '); return; }
    if (!this.editable(this.redrawWindow)) return;
    const q = this.ensureProfile();
    let i = 1;
    while (q.lootSets?.[`Loot ${i}`]) i++;
    this.newLootProfile(`Loot ${i}`);
  }

  /** A blank loot profile under `name`, made the Looting profile and opened in the loot editor. */
  newLootProfile(name: string): void {
    if (!this.editable(this.redrawWindow)) return;
    const p = this.ensureProfile();
    p.lootSets = { ...(p.lootSets ?? {}), [name]: [] };
    p.lootSet = name;
    this.changed(() => {});
    this.loot.show(name);
  }

  /**
   * Hand the player an exported VirindiTank file (a download named as VTank
   * names it) and say what it couldn't hold: the first line, then up to five
   * of the problems (the rest counted).
   */
  giveFile(f: VTankExport): string[] {
    this.kit.download(f.fileName, f.text);
    if (!f.problems.length) return [`${f.fileName} saved to your downloads.`];
    const shown = f.problems.slice(0, 5);
    return [`${f.fileName} saved to your downloads; not carried over exactly (${f.problems.length}):`, ...shown.map((x) => `  ${x}`), ...(f.problems.length > shown.length ? [`  … and ${f.problems.length - shown.length} more`] : [])];
  }

  // ── Files in: the player's own VirindiTank folder (AGENT.vtank-import-files, 2026-11-04) ──

  /**
   * "Load from file…" (the Profiles tab's dropdowns) and `/vt … load` of a name not here yet: VTank read these
   * from its folder; here the browser's file picker (several files at once) stands in for it. False when the
   * browser wouldn't open the picker (no click or key press just before); the message line then says where
   * the button is.
   */
  loadFromFile(redraw: () => void = () => this.redrawWindow()): boolean {
    const opened = this.kit.openFiles?.((files) => { void this.importAndReport(files, redraw); }) ?? false;
    if (!opened) {
      this.message = VT_LOAD_FROM_FILE_HINT;
      redraw();
    }
    return opened;
  }

  /**
   * The Meta dropdown's pick (VTank's meta load): `name`'s meta into the shown profile. Its own meta, when it
   * has rules no other profile keeps, is asked about first (VTank's lived in its .met file; ours only here).
   */
  async loadMetaFrom(name: string, redraw: () => void): Promise<void> {
    if (!this.editable(redraw)) return;
    const doc = this.doc;
    const from = doc?.profiles.find((x) => x.name === name);
    if (!doc || !from) return;
    const p = this.ensureProfile();
    const n = p.states.reduce((k, s) => k + s.rules.length, 0);
    const same = JSON.stringify(p.states);
    const kept = doc.profiles.some((x) => x !== p && JSON.stringify(x.states) === same);
    if (n > 0 && !kept && (await this.askReplace([`the meta loaded in "${p.name}" (${n} rule${n === 1 ? '' : 's'}; "${from.name}" takes its place)`], false)) !== 'replace') {
      this.message = `Kept "${p.name}"'s meta (/vt meta save <name> keeps a copy of it).`;
      redraw();
      return;
    }
    if (this.doc !== doc || this.profile() !== p) return;
    copyMeta(from, p);
    this.message = `meta "${from.name}" loaded`;
    this.changed(redraw);
  }

  /**
   * `/vt <kind> load <name>` of one not here: VTank read <name> from its folder. Here the picker opens (the
   * Enter that sent the command is the key press a browser asks for); else the message says where to go.
   */
  private loadMissing(kind: 'nav' | 'meta' | 'loot' | 'settings', name: string): string[] {
    const ext = { nav: '.nav', meta: '.met', loot: '.utl', settings: '.usd' }[kind];
    const what = { nav: 'route', meta: 'meta', loot: 'loot profile', settings: 'settings profile' }[kind];
    const stem = name.replace(/\.(met|nav|utl|usd|af)$/i, '');
    const file = stem === name ? `${name}${ext}` : name;
    if (this.loadFromFile()) return [`No ${what} "${stem}" here yet: choose ${file} from your VirindiTank folder (you can pick several files at once).`];
    this.tab = 'profiles';
    this.advanced = false;
    this.dialogs.showMain?.(true);
    return [`No ${what} "${stem}" here yet. ${VT_LOAD_FROM_FILE_HINT}`];
  }

  /** Import files (the picker's, or dropped on the window) and print what came in to chat; the summary stays on the message line. */
  async importAndReport(files: Array<{ name: string; text: string }>, redraw: () => void = () => this.redrawWindow()): Promise<string[]> {
    const lines = await this.importFiles(files);
    for (const l of lines) this.source.report(l);
    redraw();
    return lines;
  }

  /**
   * The player's VirindiTank files into the routines, in VTank's terms, through the same importer as the
   * docked panel's Import (importVTankFiles: what can't be carried over is imported switched off and said):
   * - `.utl`: a loot profile (the Looting dropdown), loaded;
   * - `.nav` (or a nav `.af`): a route (the Auto-Navigation dropdown), loaded;
   * - `.met` (or a meta `.af`): a meta kept under its name (`/vt meta load <name>`, the Meta dropdown); a lone
   *   one is also loaded into the shown profile;
   * - `.usd`: a Macro Settings profile with the shown profile's nav, loot and meta (VTank keeps those loaded
   *   across a settings change), shown unless the macro runs. A `.met` of the same name joins it.
   * Nothing is replaced without asking (Replace / Keep both / Cancel); a file that can't be read is said and
   * changes nothing. Returns the lines to show: the summary first.
   */
  async importFiles(files: Array<{ name: string; text: string }>): Promise<string[]> {
    if (!files.length) return [];
    if (!this.ready) await this.load(() => {});
    else await this.refreshStored(5000);
    const doc = this.doc;
    if (!doc || !this.ready) return [this.message || 'Your routines have not loaded.'];
    const names = this.kit.names?.() ?? {};
    const S = this.ensureProfile();
    type In = { file: string; stem: string; name: string; text: string };
    const failed: string[] = [];
    const sets: Array<In & { rules: RoutineProfile['loot']; combine?: SalvageCombineBlock; problems: string[] }> = [];
    const navs: Array<In & { route: Route; problems: string[] }> = [];
    const usds: Array<In & { problems: string[] }> = [];
    const mets: In[] = [];
    // A file the importer couldn't read at all: its own line, and nothing of it is applied.
    const unread = (problems: string[], ...fileNames: string[]) => problems.find((x) => fileNames.some((n) => x.startsWith(`${n}: could not read it`) || x.startsWith(`${n}: not a VirindiTank`)));
    for (const f of files) {
      const file = f.name.replace(/^.*[\\/]/, '');
      const stem = file.replace(/\.(met|nav|utl|usd|af)$/i, '') || file;
      let kind = vtankFileKind(f.name, f.text);
      if (kind === 'af') {
        try { kind = afToVTankText(f.text).kind; } catch (e) { failed.push(`${file}: could not read it (${(e as Error).message})`); continue; }
      }
      if (!kind) { failed.push(`${file}: not a VirindiTank .met, .nav, .utl or .usd file, or a metaf .af`); continue; }
      const one: In = { file, stem, name: f.name, text: f.text };
      // The importer reads an .af as the .met / .nav it stands for, under that name.
      const as = [f.name, `${f.name.replace(/\.af$/i, '')}.${kind}`];
      if (kind === 'utl') {
        const r = importVTankFiles([f], null, stem);
        const key = Object.keys(r.value.lootSets ?? {})[0];
        const bad = unread(r.problems, ...as);
        if (bad || key === undefined) { failed.push(bad ?? `${file}: no loot rules in it`); continue; }
        sets.push({ ...one, rules: r.value.lootSets![key], combine: r.value.salvageCombineSets?.[key], problems: r.problems });
      } else if (kind === 'nav') {
        const r = importVTankFiles([f], null, stem);
        const route = r.value.routes[0];
        const bad = unread(r.problems, ...as);
        if (bad || !route) { failed.push(bad ?? `${file}: no route in it`); continue; }
        navs.push({ ...one, route, problems: r.problems });
      } else if (kind === 'usd') {
        // Read now so a bad one is refused before anything changes; applied below onto its real base.
        const r = importVTankFiles([f], structuredClone(S), S.name, names);
        const bad = unread(r.problems, ...as);
        if (bad) { failed.push(bad); continue; }
        usds.push({ ...one, problems: r.problems });
      } else mets.push(one);
    }
    // Metas read after the loot: a rule's "load loot profile" finds the shown profile's and this batch's.
    const lootPool: NonNullable<RoutineProfile['lootSets']> = { ...structuredClone(S.lootSets ?? {}), ...Object.fromEntries(sets.map((s) => [s.stem, s.rules])) };
    const combinePool: NonNullable<RoutineProfile['salvageCombineSets']> = { ...structuredClone(S.salvageCombineSets ?? {}) };
    for (const s of sets) { if (s.combine) combinePool[s.stem] = s.combine; else delete combinePool[s.stem]; }
    const metas: Array<In & { profile: RoutineProfile; problems: string[] }> = [];
    for (const m of mets) {
      const shell: RoutineProfile = { ...newProfile(m.stem), initialState: 'Default', states: [{ name: 'Default', rules: [] }], lootSets: structuredClone(lootPool), salvageCombineSets: structuredClone(combinePool) };
      const r = importVTankFiles([{ name: m.name, text: m.text }], shell, m.stem);
      const bad = unread(r.problems, m.name, `${m.name.replace(/\.af$/i, '')}.met`);
      if (bad) { failed.push(bad); continue; }
      metas.push({ ...m, profile: keepReferencedLoot(r.value), problems: r.problems });
    }
    const fileNames = files.map((f) => f.name.replace(/^.*[\\/]/, ''));
    if (!sets.length && !navs.length && !usds.length && !metas.length) {
      this.kit.imported?.('failed', fileNames);
      this.message = `Nothing imported: ${failed.length === 1 ? failed[0] : `${failed.length} files couldn't be read`}.`;
      return [this.message, ...(failed.length > 1 ? failed.map((x) => `  ${x}`) : [])];
    }

    // Where they land: a .usd's profile (shown, when the macro isn't running), else the shown profile.
    const lower = (n: string) => n.toLowerCase();
    const byName = (n: string) => doc.profiles.find((p) => lower(p.name) === lower(n));
    const running = this.source.status().running;
    const switchTo = usds.length && !running ? usds[0] : null;
    const target = (switchTo && byName(switchTo.stem)) || S;
    const ruleCount = (p: RoutineProfile) => p.states.reduce((n, s) => n + s.rules.length, 0);
    const conflicts: string[] = [];
    for (const u of usds) if (byName(u.stem)) conflicts.push(`Macro Settings "${byName(u.stem)!.name}" (${u.file})`);
    for (const s of sets) if (target.lootSets?.[s.stem] !== undefined) conflicts.push(`loot profile "${s.stem}" (${s.file})`);
    for (const n of navs) { const r = target.routes.find((x) => lower(x.name) === lower(n.stem)); if (r) conflicts.push(`route "${r.name}" (${n.file})`); }
    for (const m of metas) if (byName(m.stem) && !usds.some((u) => lower(u.stem) === lower(m.stem))) conflicts.push(`meta "${byName(m.stem)!.name}" (${m.file})`);
    const lone = metas.length === 1 ? metas[0] : null;
    const loneIsTarget = !!lone && lower(lone.stem) === lower(switchTo?.stem ?? target.name);
    if (lone && !loneIsTarget && ruleCount(target) > 0) conflicts.push(`the meta loaded in "${target.name}" (${ruleCount(target)} rules; ${lone.file} takes its place)`);
    const mode = conflicts.length ? await this.askReplace(conflicts) : 'replace';
    if (mode === 'cancel') { this.message = 'Import cancelled; nothing changed.'; return [this.message]; }
    if (this.doc !== doc) { this.message = 'Your routines changed meanwhile; nothing imported. Load the files again.'; return [this.message]; }
    const keep = mode === 'keep';
    const unique = (stem: string, taken: (n: string) => boolean) => { let n = stem; for (let i = 2; taken(n); i++) n = `${stem} (${i})`; return n; };
    const before = structuredClone(doc);
    const lines: string[] = [];
    const problems: string[] = [];

    // Settings (.usd): a profile carrying the shown one's nav, loot and meta, or the same-named one updated.
    let T = S;
    const usdProfiles = new Map<string, RoutineProfile>();
    for (const u of usds) {
      const existing = byName(u.stem);
      const replace = !!existing && !keep;
      const name = replace ? existing!.name : existing ? unique(u.stem, (n) => !!byName(n)) : u.stem;
      const r = importVTankFiles([{ name: u.name, text: u.text }], structuredClone(replace ? existing! : S), name, names);
      const prof: RoutineProfile = { ...r.value, name, macro: true };
      prof.vtank ??= emptyVtankData();
      if (replace) doc.profiles[doc.profiles.indexOf(existing!)] = prof; else doc.profiles.push(prof);
      if (existing === S && replace) T = prof;
      usdProfiles.set(lower(u.stem), prof);
      if (u === switchTo) T = prof;
      problems.push(...r.problems);
      lines.push(`${u.file}: Macro Settings "${name}"${replace ? ' (replaced)' : ''}${u === switchTo ? ', loaded' : running && u === usds[0] ? ' (turn Run Macro off to switch to it)' : ''}`);
    }
    // Loot (.utl): the Looting dropdown's entries; the last one is loaded.
    let lastSet: string | null = null;
    for (const s of sets) {
      const had = T.lootSets?.[s.stem] !== undefined;
      const name = had && keep ? unique(s.stem, (n) => T.lootSets?.[n] !== undefined) : s.stem;
      T.lootSets = { ...(T.lootSets ?? {}), [name]: s.rules };
      const combine = { ...(T.salvageCombineSets ?? {}) };
      if (s.combine) combine[name] = s.combine; else delete combine[name];
      T.salvageCombineSets = combine;
      lastSet = name;
      problems.push(...s.problems);
      lines.push(`${s.file}: loot profile "${name}"${had && !keep ? ' (replaced)' : ''}, ${s.rules.length} rule${s.rules.length === 1 ? '' : 's'}`);
    }
    if (lastSet) T.lootSet = lastSet;
    // Routes (.nav): the Auto-Navigation dropdown's entries; the last one is loaded.
    let lastNav: string | null = null;
    for (const n of navs) {
      const i = T.routes.findIndex((x) => lower(x.name) === lower(n.stem));
      const replace = i >= 0 && !keep;
      const name = replace ? T.routes[i].name : i >= 0 ? unique(n.stem, (x) => T.routes.some((r) => lower(r.name) === lower(x))) : n.stem;
      const route: Route = { ...n.route, name };
      if (replace) T.routes[i] = route; else T.routes.push(route);
      lastNav = name;
      problems.push(...n.problems);
      lines.push(`${n.file}: route "${name}"${replace ? ' (replaced)' : ''}, ${route.points.length} point${route.points.length === 1 ? '' : 's'}`);
    }
    if (lastNav) T.navRoute = lastNav;
    // Metas (.met): each kept under its name (/vt meta load); a lone one is loaded into the profile shown.
    const holders: RoutineProfile[] = [];
    for (const m of metas) {
      const own = usdProfiles.get(lower(m.stem));
      const existing = own ?? byName(m.stem);
      let holder: RoutineProfile;
      if (existing && (own || !keep)) { copyMeta(m.profile, existing, true); holder = existing; }
      else { holder = { ...m.profile, name: existing ? unique(m.stem, (n) => !!byName(n)) : m.stem }; doc.profiles.push(holder); }
      holders.push(holder);
      problems.push(...m.problems);
      lines.push(`${m.file}: meta "${holder.name}"${existing && !own && !keep ? ' (replaced)' : ''}, ${ruleCount(holder)} rule${ruleCount(holder) === 1 ? '' : 's'}`);
    }
    if (holders.length === 1 && holders[0] !== T) {
      if (keep && ruleCount(T) > 0) lines.push(`  kept beside "${T.name}"'s own meta: /vt meta load ${holders[0].name} loads it`);
      else { copyMeta(holders[0], T, false); lines[lines.length - 1] += ', loaded'; }
    } else if (holders.length === 1) lines[lines.length - 1] += ', loaded';
    else if (holders.length > 1) lines.push(`  /vt meta load <name> (or the Meta dropdown) loads one of them`);

    if (switchTo) { this.profileName = T.name; this.waypoint = -1; }
    if (lastNav) { this.routeName = lastNav; this.waypoint = -1; } else if (switchTo) this.routeName = T.navRoute ?? null;
    // Never store what the account can't hold: put everything back and say why.
    const issues = validateRoutineDoc(doc);
    if (issues.length) {
      this.doc = before;
      if (!this.doc.profiles.some((p) => p.name === this.profileName)) this.profileName = S.name;
      this.message = `Nothing imported: ${issues[0].path}: ${issues[0].message}`;
      this.kit.imported?.('failed', fileNames);
      return [this.message];
    }
    this.changed(() => {});
    await this.saveNow(() => {});
    const ok = [...usds, ...sets, ...navs, ...metas].map((x) => x.file);
    this.kit.imported?.(problems.length || failed.length ? 'partial' : 'ok', fileNames);
    const summary = `Imported ${ok.join(', ')}${problems.length ? `; ${problems.length} thing${problems.length === 1 ? '' : 's'} couldn't be carried over exactly (switched off)` : ''}${failed.length ? `; couldn't read ${failed.length === 1 ? failed[0].split(':')[0] : `${failed.length} files`}` : ''}.`;
    if (!this.message.startsWith('Not saved')) this.message = summary;
    const shown = problems.slice(0, 8);
    return [summary, ...lines, ...shown.map((x) => `  ${x}`), ...(problems.length > shown.length ? [`  … and ${problems.length - shown.length} more`] : []), ...failed.map((x) => `  ${x}; nothing changed for it`)];
  }

  /** Names already here: Replace, Keep both (the import takes "name (2)"), or Cancel (the window's own dialog). */
  private askReplace(conflicts: string[], allowKeep = true): Promise<'replace' | 'keep' | 'cancel'> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v: 'replace' | 'keep' | 'cancel') => { if (!done) { done = true; resolve(v); } };
      const shown = conflicts.slice(0, 8);
      const h = 96 + 16 * (shown.length + (conflicts.length > shown.length ? 1 : 0));
      this.dialogs.open('Virindi Tank', 380, h, (body, _redraw, close) => {
        body.innerHTML = '';
        const { kit } = this;
        const root = el('div', { position: 'absolute', left: '0', top: '0', width: '368px', height: `${h - 35}px` }, { vtank: 'import-confirm' });
        body.appendChild(root);
        root.appendChild(at(kit.text('These are already here:', { color: kit.colors.text }), 8, 6));
        shown.forEach((c, i) => root.appendChild(at(kit.text(c, { color: kit.colors.gold, maxWidth: 350 }), 16, 24 + i * 16)));
        if (conflicts.length > shown.length) root.appendChild(at(kit.text(`… and ${conflicts.length - shown.length} more`, { color: kit.colors.dim }), 16, 24 + shown.length * 16));
        const by = h - 35 - 28;
        const button = (label: string, v: 'replace' | 'keep' | 'cancel', x: number, key: string) => root.appendChild(at(tag(kit.flatButton(label, () => { finish(v); close(); }, 80, 22), { vtank: key }), x, by));
        button('Replace', 'replace', 8, 'import-replace');
        if (allowKeep) button('Keep both', 'keep', 96, 'import-keep');
        button('Cancel', 'cancel', 280, 'import-cancel');
      }, () => finish('cancel'));
    });
  }

  /**
   * VirindiTank's /vt commands (Virindi_Tank_Commands on its wiki), typed in
   * chat or run by a meta's Chat Command: the profile, option and action
   * commands a player uses. Each answer is a line for chat.
   */
  /** UtilityBelt's networking, the debug / inventory commands (metaCommands.ts) and UB's /ub lines; null when none takes it. */
  private async toolCommand(line: string): Promise<string[] | null> {
    // UtilityBelt networking between this browser's tabs (ubNet.ts): /ub bc, bct, netclients, its opt keys.
    const net = this.kit.net?.();
    const netLines = net ? ubNetCommand(line, net) : null;
    if (netLines) return netLines;
    return this.source.tools ? metaCommand(line, this.source.tools, {
      download: (f, t) => this.kit.download(f, t),
      // A loot profile by name (/ub count profile, the equipment commands): from the routines when they are loaded.
      lootRules: (n) => { const p = this.profile(); if (!p) return null; return n ? p.lootSets?.[Object.keys(p.lootSets ?? {}).find((k) => k.toLowerCase() === n.toLowerCase()) ?? ''] ?? null : activeLoot(p).rules; },
    }) : null;
  }

  /** A /ub line: answered whether or not the routines have loaded (a loot-profile argument needs them; the rest don't). */
  private async ubCommand(line: string): Promise<string[]> {
    return (await this.toolCommand(line)) ?? [`unknown command ${line.trim()} (/ub autostack, autocram, count, clearbugged)`];
  }

  async command(line: string): Promise<string[]> {
    // UtilityBelt's /ub lines need none of VTank's routines: they run without waiting on the routine store,
    // whose load can take seconds or fail (no token, bridge unreachable). Before, a failed load answered
    // every /ub line (/ub dungeonmaps too) with "Your routines have not loaded." and a hung one answered nothing.
    // A world that forbids automation: VirindiTank's commands and the /ub verbs that act answer with its line.
    const block = this.actingBlock();
    if (block !== null && pluginCommandActs(line)) return [block];
    if (/^\s*\/ub(\s|$)/i.test(line)) return this.ubCommand(line);
    if (!this.ready) await this.load(() => {});
    // A command reads the document and may save it: take in one stored elsewhere first, so it isn't saved over.
    else await this.refreshStored(5000);
    const doc = this.doc;
    if (!doc || !this.ready) return [this.message || 'Your routines have not loaded.'];
    const extra = await this.toolCommand(line);
    if (extra) return extra;
    const args = line.trim().replace(/^\/(vt|vtank)\s*/i, '').split(/\s+/).filter(Boolean);
    const [cmd = '', ...rest] = args;
    const tail = line.trim().replace(/^\/(vt|vtank)\s+\S+\s*/i, '');
    const done = (r: { ok: boolean; message: string }) => [r.message];
    const saved = async (text: string) => { this.changed(() => {}); await this.saveNow(() => {}); return [text]; };
    const byName = (n: string) => doc.profiles.find((p) => p.name.toLowerCase() === n.toLowerCase());
    switch (cmd.toLowerCase()) {
      case 'start': this.runMacro(true, () => {}); return [this.message || 'macro on'];
      case 'stop': this.runMacro(false, () => {}); return [this.message || 'macro off'];
      case 'forcebuff': return done(this.source.forceBuff());
      case 'cancelforcebuff': return done(this.source.cancelForceBuff());
      case 'setmetastate': return done(this.source.setState(tail));
      case 'fakedeath': return done(this.source.fakeDeath());
      case 'setattackbar': {
        if (!this.source.setAttackBar) return ['this client has no combat bar to set'];
        return done(this.source.setAttackBar(rest.length === 1 && /^\d*\.?\d+$/.test(rest[0]) ? Number(rest[0]) : NaN));
      }
      case 'reverseroute': {
        // VTank: /vt reverseroute [true/false] — no argument flips it.
        const [v] = rest;
        if (v !== undefined && !/^(true|false)$/i.test(v)) return ['/vt reverseroute [true|false]'];
        return done(this.source.reverseRoute(v === undefined ? undefined : /^true$/i.test(v)));
      }
      case 'reverseroutequery': return [`reverseroute is ${this.source.routeReversed?.() ? 'true' : 'false'}`];
      // The loot rules in use (the profile's loaded loot set), as VTank tests against its current loot profile.
      case 'testitem': return this.source.testItem ? this.source.testItem(activeLoot(this.ensureProfile()).rules) : ['/vt testitem is not available here'];
      case 'propertydump': return this.source.propertyDump ? this.source.propertyDump() : ['/vt propertydump is not available here'];
      case 'mexec': try { return [this.source.mexec(tail)]; } catch (e) { return [`expression failed: ${(e as Error).message}`]; }
      case 'echo': return [tail];
      // Ours: VHS opened from Decal's bar and had no chat command.
      case 'hotkeys': this.openHotkeys(); return this.dialogs.window ? [] : ['/vt hotkeys is not available here'];
      case 'jump': {
        const [h, shift, ms] = rest;
        return done(this.source.jump({ ...(h !== undefined ? { heading: Number(h) } : {}), ...(shift !== undefined ? { walk: /^true$/i.test(shift) } : {}), ...(ms !== undefined ? { holdMs: Number(ms) } : {}) }));
      }
      case 'opt': {
        const [sub = 'list', name = '', ...v] = rest;
        const o = vtOption(name);
        if (sub.toLowerCase() === 'list') return [VT_OPTIONS.filter((x) => this.shown(x)).map((x) => `${x.name}=${String(this.value(x.name))}`).join(', ')];
        if (!o) return [`no option "${name}"`];
        if (sub.toLowerCase() === 'get') return [`${o.name} = ${String(vtToVTank(o.name, this.value(o.name)))}`];
        if (sub.toLowerCase() === 'set' || sub.toLowerCase() === 'setinall') {
          // VTank's own units here (ranges ÷ 240), as /vt opt set takes them.
          // A value that isn't one of the option's is refused, not quietly turned into its default.
          const r = vtParseOption(o.name, v.join(' '), 'vtank');
          if (!r.ok) return [`${o.name}: "${v.join(' ').trim()}" ${r.why}; it stays ${String(vtToVTank(o.name, this.value(o.name)))}`];
          const val = r.value;
          if (sub.toLowerCase() === 'setinall') for (const p of doc.profiles) p.settings = { ...(p.settings ?? {}), [o.name]: val };
          this.setValue(o.name, val, () => {});
          await this.saveNow(() => {});
          return [`${o.name} = ${String(vtToVTank(o.name, val))}`];
        }
        return [`/vt opt list | get <option> | set <option> <value> | setinall <option> <value>`];
      }
      case 'settings': {
        const [sub = '', ...nm] = rest;
        const name = nm.join(' ');
        if (/^load(char)?$/i.test(sub)) {
          const p = byName(name.replace(/\.usd$/i, ''));
          if (!p) return name ? this.loadMissing('settings', name) : ['/vt settings load <name>[.usd]'];
          if (this.source.status().running) return ['turn the macro off (/vt stop) and stop it before loading a profile'];
          this.profileName = p.name;
          if (/char/i.test(sub)) { const ch = this.source.character(); if (ch) doc.characters = { ...(doc.characters ?? {}), [ch]: p.name }; }
          return saved(`settings "${p.name}" loaded`);
        }
        if (/^save(char)?$/i.test(sub) && name) {
          // With VTank's extension (/vt settings save hunter.usd) the settings file comes too.
          const file = /\.usd$/i.test(name);
          const stem = name.replace(/\.usd$/i, '');
          const base = this.ensureProfile();
          const copy = { ...structuredClone(base), name: stem };
          doc.profiles = [...doc.profiles.filter((p) => p.name !== stem), copy];
          this.profileName = stem;
          if (/char/i.test(sub)) { const ch = this.source.character(); if (ch) doc.characters = { ...(doc.characters ?? {}), [ch]: stem }; }
          const out = await saved(`settings saved as "${stem}"`);
          return file ? [...out, ...this.giveFile(exportUsd(copy, this.kit.names?.() ?? {}))] : out;
        }
        return ['/vt settings load|save|loadchar|savechar <name>[.usd] (with .usd: also download the file)'];
      }
      case 'nav': {
        const [sub = '', ...nm] = rest;
        const name = nm.join(' ');
        const p = this.ensureProfile();
        if (/^load$/i.test(sub)) {
          const want = name.replace(/\.(nav|af)$/i, '').toLowerCase();
          const r = p.routes.find((x) => x.name.toLowerCase() === want);
          if (!r) return name ? this.loadMissing('nav', name) : ['/vt nav load <name>[.nav]'];
          p.navRoute = r.name;
          this.routeName = r.name;
          if (this.running()) this.source.update(p);
          return saved(`nav "${r.name}" loaded`);
        }
        if (/^save$/i.test(sub) && name) {
          // A name with VTank's extension (/vt nav save runback.nav) also hands over the file.
          const file = /\.nav$/i.test(name);
          // metaf's form (/vt nav save runback.af): the route as a nav-only .af.
          const af = /\.af$/i.test(name);
          const stem = name.replace(/\.(nav|af)$/i, '');
          // The loaded route; with [None] chosen on the Profiles tab, a new empty one.
          const r = this.route();
          const copy: Route = { ...(r ? structuredClone(r) : { mode: 'circular' as const, points: [] }), name: stem };
          p.routes = [...p.routes.filter((x) => x.name !== stem), copy];
          p.navRoute = stem;
          this.routeName = stem;
          const out = await saved(`nav saved as "${stem}"`);
          return file ? [...out, ...this.giveFile(exportNav(copy))] : af ? [...out, ...this.giveFile(exportNavAf(copy))] : out;
        }
        return ['/vt nav load <name> | save <name>[.nav|.af] (with an extension: also download the file)'];
      }
      case 'loot': {
        const [sub = '', ...nm] = rest;
        const name = nm.join(' ').replace(/\.utl$/i, '');
        const p = this.ensureProfile();
        if (/^load$/i.test(sub)) {
          const key = Object.keys(p.lootSets ?? {}).find((k) => k === name) ?? Object.keys(p.lootSets ?? {}).find((k) => k.toLowerCase() === name.toLowerCase());
          if (key === undefined) return name ? this.loadMissing('loot', nm.join(' ')) : ['/vt loot load <name>[.utl]'];
          p.lootSet = key;
          return saved(`loot "${key}" loaded`);
        }
        if (/^new$/i.test(sub)) {
          // A blank VTClassic profile, loaded, in its editor (VTClassic LootCore.LoadProfile(newprofile): "Created blank profile <file>.").
          if (!name) return ['/vt loot new <name>[.utl]'];
          if (p.lootSets?.[name]) return [`loot profile "${name}" already exists (/vt loot load ${name})`];
          this.newLootProfile(name);
          return saved(`Created blank profile ${name}.utl.`);
        }
        if (/^save$/i.test(sub) && name) {
          // The loot rules in use, kept as a named loot profile (and, given as name.utl, downloaded).
          const rules = structuredClone(activeLoot(p).rules);
          p.lootSets = { ...(p.lootSets ?? {}), [name]: rules };
          p.lootSet = name;
          const out = await saved(`loot saved as "${name}"`);
          return /\.utl$/i.test(nm.join(' ')) ? [...out, ...this.giveFile(exportUtl(name, rules))] : out;
        }
        return ['/vt loot load <name> | new <name> | save <name>[.utl] (with .utl: also download the file)'];
      }
      case 'meta': {
        const [sub = '', ...nm] = rest;
        const name = nm.join(' ').replace(/\.(met|af)$/i, '');
        const p = this.ensureProfile();
        // Meta profiles are a profile's states: load copies another profile's, save makes a profile of these.
        if (/^load$/i.test(sub)) {
          const from = byName(name);
          if (!from) return name ? this.loadMissing('meta', nm.join(' ')) : ['/vt meta load <name>[.met]'];
          // With the routes and loot sets its rules load (before 2026-11-04 the loot sets stayed behind and the save was refused).
          copyMeta(from, p);
          if (this.running()) this.source.update(p);
          return saved(`meta "${from.name}" loaded`);
        }
        if (/^save$/i.test(sub) && name) {
          const existing = byName(name);
          const copy: RoutineProfile = existing ?? { ...newProfile(name), states: [], initialState: p.initialState };
          // The routes and loot sets its rules load come along, as meta load brings them (else the document no longer validates).
          copyMeta(p, copy);
          if (!existing) doc.profiles.push(copy);
          const out = await saved(`meta saved as "${name}"`);
          // With VTank's extension (/vt meta save hunt.met) the file comes too: this profile's meta, its routes embedded.
          // metaf's form (/vt meta save hunt.af): the same meta as metaf text.
          return /\.met$/i.test(nm.join(' ')) ? [...out, ...this.giveFile(exportMet({ ...p, name }))] : /\.af$/i.test(nm.join(' ')) ? [...out, ...this.giveFile(exportAf({ ...p, name }))] : out;
        }
        return ['/vt meta load <name> | save <name>[.met|.af] (with an extension: also download the file)'];
      }
      case 'addnavpt': case 'addnavcheckpoint': {
        const checkpoint = cmd.toLowerCase() === 'addnavcheckpoint';
        const coords = !checkpoint && tail ? tail : this.source.coords();
        if (!coords) return ['your position is not known yet'];
        const r = this.ensureRoute();
        // A checkpoint is a point the route holds at until the server has you there.
        // Where you stand carries your height (VTank's Z), as the Route tab's Add does; typed coordinates have none.
        const hz = coords === tail ? null : this.source.height?.() ?? null;
        setRouteWaypoints(r, [...routeWaypoints(r), { coords, ...(typeof hz === 'number' && Number.isFinite(hz) ? { z: hz / 240 } : {}), step: checkpoint ? [{ kind: 'checkpoint' }] : null }]);
        return saved(`${checkpoint ? 'checkpoint' : 'point'} ${r.points.length} added to "${r.name}"`);
      }
      case 'addnavjump': {
        // VTank: /vt addnavjump [heading] [shift: true or false] [milliseconds] (0–5000 ms of charge), then optionally
        // a direction. Its own jump point jumps in place; a forward one is UtilityBelt's /ub jumpw, which we also walk.
        const [h, shift, ms, dir] = rest;
        const heading = Number(h), hold = Number(ms);
        const usage = ['/vt addnavjump [heading] [shift: true or false] [milliseconds] [forward]'];
        if (rest.length < 3 || rest.length > 4 || !Number.isFinite(heading) || !/^(true|false)$/i.test(shift ?? '') || !Number.isInteger(hold) || hold < 0 || hold > 5000) return usage;
        if (dir !== undefined && !/^forward$/i.test(dir)) return [/^(backward|strafeleft|straferight)$/i.test(dir) ? `a ${dir.toLowerCase()} jump isn't supported here (forward or in place)` : usage[0]];
        const coords = this.source.coords();
        if (!coords) return ['your position is not known yet'];
        const r = this.ensureRoute();
        const jump: RoutineAction = { kind: 'jump', heading: ((heading % 360) + 360) % 360, holdMs: hold, ...(/^true$/i.test(shift) ? { walk: true } : {}), ...(dir ? { forward: true } : {}) };
        const hz = this.source.height?.() ?? null;
        setRouteWaypoints(r, [...routeWaypoints(r), { coords, ...(typeof hz === 'number' && Number.isFinite(hz) ? { z: hz / 240 } : {}), step: [jump] }]);
        return saved(`jump ${r.points.length} added to "${r.name}"`);
      }
      case 'testmonster': {
        const sel = this.source.selection();
        if (!sel || sel.kind !== 'monster') return ['select a monster first'];
        const row = matchMonsterRow(this.dataView().monsters, { guid: 0, name: sel.name, dist: 0, relBearing: 0 }, { settings: this.profile()?.settings ?? {} });
        return [`${sel.name}: row ${row.name === '<DEFAULT>' ? '<< DEFAULT >>' : row.name}, priority ${row.priority}, ${row.on.join(' ') || 'no columns'}`];
      }
      case 'listmonstervariables': return ['true, false, name, typeid, species, maxhp, range, hasshield, metastate, setting_<option>'];
      // VTank's refresh re-reads its profile files: here the routines saved on the account.
      case 'refresh': { await this.load(() => {}); return [this.message || 'profiles reloaded']; }
      // VTank's debug logging: /vt log shows the state, /vt log <type> on|off sets it (vtActivity.ts).
      case 'log': return this.activity.command(rest);
      default: return [`unknown command /vt ${cmd} (start, stop, forcebuff, cancelforcebuff, setmetastate, opt, settings, nav, loot, meta, addnavpt, addnavcheckpoint, addnavjump, reverseroute, reverseroutequery, mexec, echo, jump, setattackbar, fakedeath, testmonster, refresh, dumpmetavars, listmetafunctions, metafunchelp, testspell, dumpspells, dumpskills, testitem, propertydump, log)`];
    }
  }
}

/** Rename a state everywhere it is named (its rules' Set / Call / Watchdog targets and where the profile starts). */
export function renameState(p: RoutineProfile, from: string, to: string): void {
  for (const st of p.states) {
    if (st.name === from) st.name = to;
    for (const r of st.rules) for (const a of r.do) {
      if ((a.kind === 'set-state' || a.kind === 'set-watchdog') && a.state === from) a.state = to;
      if (a.kind === 'call-state') { if (a.state === from) a.state = to; if (a.returnTo === from) a.returnTo = to; }
    }
  }
  if (p.initialState === from) p.initialState = to;
}
